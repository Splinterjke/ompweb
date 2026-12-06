import { createHash, randomUUID } from "crypto";
import { clearBackendErrors, recordBackendError, recentBackendErrors } from "./backend-errors";
import { validateAgentImages } from "./image-attachments";
import { applyMessageDelta, isDeltaUpdate, withStreamedArguments } from "./message-delta";
import { hasVisibleAssistantContent } from "./assistant-response";
import { invalidateModelsCache } from "./models-cache";
import { RpcCommandError, RpcCommandTimeoutError, RpcProcess, type RpcFrame } from "./omp/rpc-process";
import type { RpcTransport } from "./omp/rpc-transport";
import { SubagentStreamLimiter } from "./subagent-stream";
import { scanSessionInfo } from "./omp/session-files";
import { sanitizeSessionTitle } from "./session-title";
import { cacheSessionPath, invalidateSessionListCache, resolveSessionPath } from "./session-reader";
import { allowFileRoot } from "./file-access";
import {
  AGENT_TOOL_DEFINITIONS,
  AGENT_TOOL_NAMES,
  AgentToolGuard,
  executeAgentTool,
  type AgentToolContext,
  type AgentToolDeliverInput,
  type AgentToolDeliverResult,
  type AgentToolSessionOps,
} from "./agent-tools";
import { checkSavedSessionModel, classifyStartupFailure, type SessionStartupBinding } from "./session-model-check";
import { findSessionFileHolders, partitionSessionHolders, terminateHoldersAndWait } from "./session-watcher";
import type { AgentToolHost } from "./agent-tool-hosts";
import { createGithubToolOps, GITHUB_REPLAY_SAFE_TOOLS, GITHUB_TOOL_NAMES } from "./github/tools";
import { markShuttingDown, recordRunningSessions, resumeOnHostLink, takeInterruptedSessions, type InterruptibleSession } from "./session-resume";
import { RESUME_PROMPT } from "./hosts/host-resume";
import { clearChatActionRunState, dispatchChatEvent, type ChatEventPayload } from "./chat-event-actions-dispatcher";
import { taskCompletedDiff } from "./todo-completion";
import { normalizeTodoPhases } from "./todo-phases";
import { samePath } from "./paths";
import { isRecord } from "./type-guards";
import type { MessageOrigin } from "./message-origin";
import { isClientMessageId, readQueueSnapshot } from "./client-message-ids";
import { createNotificationDetector, DIALOG_UI_METHODS, isNotificationAnswerable } from "./notification-events";
import { publishNotification, publishNotificationDismiss, publishNotificationForgotten } from "./notification-hub";
import { eventWithToolResultImageUrls } from "./media-cache";
import { loadWebServerSettings } from "./web-settings";
import type {
  BashResultInfo,
  ExtensionUiResponse,
  OmpModel,
  RpcAskDialogQuestion,
  RpcAvailableSlashCommand,
  RpcSessionState,
  SessionStatsInfo,
  TodoPhase,
  WebSessionState,
} from "./pi-types";
import type { AgentConfirmPayload, AgentMessage, CrossSessionHostToolCall, CrossSessionHostToolEvent, ExitedRpcSession, ExtensionWidgetItem } from "./types";
import { parseSkillDiagnosticsSnapshot, type SkillDiagnosticsSnapshot } from "./skill-diagnostics";
import { isLinkUp, type Host, type HostStatus, type SpawnRequest, type SpawnResult } from "./hosts/host";
import { freezeHostLinks, getHost, hostOwnsLifecycle, isNotifier, killOrphan, lastUplinkAt, listHosts, orphanExit } from "./hosts/hub";
import { CREATION_ID_RE, HISTORY_MUTATING_COMMANDS, HostOpError, PEER_MESSAGE_FRAME, PEER_PROMPT_OUTCOME_FRAME } from "./hosts/link-protocol";
import { LOCAL_HOST_ID } from "./hosts/registry";
import type { OpResult } from "./hosts/session-ops";
import { hostForSessionId, invalidateHostSessionList, listSessionsAllHosts, sessionSpawnTarget } from "./hosts/session-index";
import { loadPools, poolProjectBindings } from "./hosts/pools";
import { PoolStartError, startPooledSession } from "./hosts/pool-starts";
import { comparableProjectPath } from "./comparable-path";
import { buildTitleModelChain, generateOpenerTitle, isLowSignalOpener, isWeakPointerOpener } from "./omp/title-generator";
import { readNativeSettings } from "./omp/settings-config";

// ============================================================================
// Types
// ============================================================================

export interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

/** A frame before this wrapper stamps its `web` cursor (native frames must
 *  never carry one — the web keys sequencing off this process only). */
type UnsequencedAgentEvent = { type: string; [key: string]: unknown };

/** Ordering within one web-owned RPC process; resets when that process changes. */
export interface SessionStreamCursor {
  streamId: string;
  sequence: number;
}

export interface SessionLiveToolEvent {
  type: "tool_execution_start" | "tool_execution_update";
  toolCallId: string;
  [key: string]: unknown;
}

export interface SessionLiveSnapshot {
  cursor: SessionStreamCursor;
  isStreaming: boolean;
  isPromptRunning: boolean;
  isCompacting: boolean;
  streamingMessage: Partial<AgentMessage> | null;
  /** The streamed message's id: what deltas and the replay snapshot must match. */
  streamingMessageId: string | null;
  toolEvents: SessionLiveToolEvent[];
  /** Positive run-scoped evidence survives message_end's delayed file write. */
  responseObserved?: boolean;
}

type EventListener = (event: AgentEvent) => void;

interface CompactionResultLike {
  summary?: string;
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  /** omp ≥17.4 reports the real post-compaction count when available. */
  tokensAfter?: number;
}

// Test/E2E override: the idle backstop window (see OMP_WEB_DISCONNECT_DESTROY_MS
// below for the same knob on the disconnect reaper).
const IDLE_DESTROY_MS = process.env.OMP_WEB_IDLE_DESTROY_MS
  ? Math.max(1000, Number(process.env.OMP_WEB_IDLE_DESTROY_MS) || 0)
  : 10 * 60 * 1000;
/**
 * How long a session may sit with **no web UI attached** before its omp child is
 * torn down. IDLE_DESTROY_MS (10min) is the backstop for a session that keeps
 * receiving traffic; this is the much faster path for "the user closed the tab
 * and walked away", so abandoned children don't hold a slot for 10 minutes.
 *
 * The floor is set by the *client*, not the server: when a session stream dies
 * the tab reconnects it (`connectEvents`' retry in `hooks/useAgentSession.ts`),
 * and a backgrounded tab clamps its timers
 * to ~1/min. A window anywhere near 60s therefore races the reconnect and turns
 * a returning tab into a 409 "Session is not managed by omp-web" plus a cold
 * respawn. 120s keeps ~2x the retry ceiling and still reclaims 5x faster than
 * the idle backstop. Set `OMP_WEB_DISCONNECT_DESTROY_MS=0` to disable reaping
 * and fall back to IDLE_DESTROY_MS alone.
 */
const DISCONNECT_DESTROY_MS = process.env.OMP_WEB_DISCONNECT_DESTROY_MS !== undefined
  ? Math.max(0, Number(process.env.OMP_WEB_DISCONNECT_DESTROY_MS) || 0)
  : 120_000;
const READY_TIMEOUT_MS = 120_000;
const MCP_LIST_TIMEOUT_MS = 15_000;
const EDIT_TIMEOUT_MS = 15_000;
/** The runner's `edit_message` result: the leaf moved to just before the edited user message. */
export interface SessionEditResult {
  sessionId: string;
  cancelled: boolean;
  leafId: string | null;
}

/** State reads drive UI reconciliation and must never leave a stale spinner
 * waiting on a child that has stopped responding. */
const GET_STATE_TIMEOUT_MS = 5_000;
/**
 * Wedged-run watchdog. An omp worker can deadlock inside its post-turn
 * maintenance routing (observed on 18.12.6: the log's last lines are
 * "agent_end maintenance routing" + "Auto-compaction threshold decision" with
 * a stale `async-result` yield entry) and never emit the terminal agent_end.
 * A wedged worker keeps ANSWERING get_state and keeps claiming
 * `isStreaming: true` forever, so liveness is not the oracle — only PROGRESS
 * is. While a run is active, child-originated frames reset the silence
 * window; once it exceeds STALL_SILENCE_MS the watchdog probes get_state
 * twice (baseline, then confirmation): if the child reports the run finished
 * but the wrapper still claims it, the swallowed terminal is completed
 * locally; if the child still claims streaming while `messageCount` is frozen
 * across both probes, one notice arms the user with `/reload` guidance.
 * Never auto-restarts — a legitimately long silent tool (a build, a slow
 * subagent) costs at most a dismissible warning.
 * `OMP_WEB_STALL_SILENCE_MS=0` disables the watchdog; both values exist as
 * test seams (the shipped defaults are 30s checks / 10min silence).
 */
const STALL_CHECK_MS = 30_000;
const STALL_SILENCE_MS = 10 * 60_000;
const SET_MODEL_TIMEOUT_MS = 30_000;
/** The handshake of a just-started or rejoined child: omp's post-`ready` startup work (model refresh, plugin and
 * marketplace updates, hooks) can hold its first answers well past GET_STATE_TIMEOUT_MS. */
const STARTUP_COMMAND_TIMEOUT_MS = 30_000;
/** Cap on the *acknowledgement* of a prompt frame — not on model execution.
 * omp acks a prompt as soon as it accepts it and the run then reports through
 * events (agent_start/agent_end), so an ack that never arrives means the child
 * is wedged: without this the API request (and the UI spinner behind it) would
 * stay pending forever. Generous enough to cover slow local startup work the
 * child does before acking. Finite pooled model/thinking/name setup shares
 * this budget; ordinary commands keep their existing semantics. */
const PROMPT_ACK_TIMEOUT_MS = 30_000;
/** Title generation is an LLM call on omp's side. */
const GENERATE_TITLE_TIMEOUT_MS = 60_000;
/** omp's argument-less `/rename` result lines; swallowed from the chat stream
 * while a background title generation is quiet (see quietRenameUntil). */
const RENAME_OUTPUT_RE = /^(Session renamed to |Could not generate a session title|Session name not changed|Rename failed:)/;
const RENAME_POLL_INTERVAL_MS = 500;
const RENAME_POLL_TIMEOUT_MS = 20_000;
/** Background title requests per session. omp declines low-signal openers
 * (a bare greeting), so a later turn of the same session retries. */
const AUTO_TITLE_MAX_ATTEMPTS = 3;
/** Cap on the opener text handed to the web-side title generator mid-run:
 *  the native TUI generator passes the whole opener; this keeps a gateway
 *  request sane while covering any opener worth naming. */
const EARLY_TITLE_INPUT_MAX_CHARS = 4000;
const AWAITING_AGENT_START_TIMEOUT_MS = 10_000;

// ── RPC 健康信号 ──────────────────────────────────────────────────────────
// 记录 omp 子进程异常退出与"会话分裂"（--resume 后 omp 返回了不同的会话，
// 说明会话文件正被其他 omp/ompweb 实例占用——旧实例扰乱新实例的典型症状）。
// /api/diagnostics 与顶栏健康指示据此反映"消息能否真正发出"。
// 实现收编在 lib/backend-errors.ts（Phase 1）：RPC 失败只是后端错误的一种
// kind，host 不可用/崩溃/session 扫描失败同样入环，App 级横幅据此可见。
export function recordRpcFailure(detail: string): void {
  recordBackendError("rpc_failure", detail);
}

/** 最近 windowMs 内的 RPC 失败（默认 60s，供健康指示使用）。 */
export function recentRpcFailures(windowMs = 60_000): Array<{ at: number; detail: string }> {
  return recentBackendErrors(windowMs, "rpc_failure");
}

/** Clear failures after an explicit recovery action succeeded. */
export function clearRpcFailures(): void {
  clearBackendErrors();
}

const RESTARTING_MESSAGE = "This session is restarting — retry in a moment.";
const BASH_EXCLUDE_MESSAGE =
  "Nothing was run: this session cannot confirm shell output exclusion (`!!`). Use OMP 18.18.1 or newer, update and restart the ompweb host daemon (including This machine), then reload the session.";
/** Answer to a replayed server agent tool call that changes things: it may have run before the restart. */
const AGENT_TOOL_UNKNOWN_OUTCOME = "omp-web restarted while this ran; the outcome is unknown, check with list_sessions before retrying";
const GITHUB_UNKNOWN_OUTCOME = "omp-web restarted while this ran; the outcome is unknown. Inspect workflow runs with github_run_list or github_read; inspect comments or threads with github_read for other writes. Do not automatically repeat a dispatch or rerun.";
/** A GitHub write is checked on GitHub, not in the session list. */
const unknownOutcome = (toolName: unknown) => (typeof toolName === "string" && GITHUB_TOOL_NAMES.has(toolName) ? GITHUB_UNKNOWN_OUTCOME : AGENT_TOOL_UNKNOWN_OUTCOME);

/**
 * Failure raised by omp-web itself (not by omp) carrying a stable snake_case
 * code. API routes forward `{ error, code }` so the client dictionary can
 * localize it via `errors.<code>` while unknown codes fall back to the text.
 */
export class WebRpcError extends Error {
  readonly code: string;
  /** Structured payload for the client (e.g. the unrestorable model id);
   * routes serialize it beside `error` + `code`. */
  readonly data?: unknown;
  /** `host_offline` only: "refused" when nothing was sent, "unknown" when the
   * link dropped after the command left, so it may still run on the host. */
  readonly delivery?: "refused" | "unknown";

  constructor(message: string, code: string, data?: unknown, delivery?: "refused" | "unknown") {
    super(message);
    this.name = "WebRpcError";
    this.code = code;
    this.data = data;
    if (delivery) this.delivery = delivery;
  }
}

/** Reads `.goal.status` from a goal_updated frame or a `goal` command reply,
 *  runtime-narrowing the wire shape (external data). */
function readGoalStatus(source: unknown): string | null {
  if (!source || typeof source !== "object" || !("goal" in source)) return null;
  const goal = source.goal;
  if (!goal || typeof goal !== "object" || !("status" in goal)) return null;
  return typeof goal.status === "string" ? goal.status : null;
}

/** Shape check for an ask-dialog `answers` payload. */
export function isAskAnswers(value: unknown): boolean {
  return Array.isArray(value) && value.every((answer: unknown) =>
    isRecord(answer)
    && typeof answer.id === "string"
    && Array.isArray(answer.selectedOptions)
    && answer.selectedOptions.every((option: unknown) => typeof option === "string")
    && (answer.customInput === undefined || typeof answer.customInput === "string"));
}

/**
 * Convert a notification answer to the `ui_response` command the desktop
 * dialog sends, checking it against the pending dialog's own arguments. A
 * cancel carries no `value` (omp reads a missing value as cancelled).
 */
function uiResponseCommand(
  pending: { type: string; [key: string]: unknown },
  response: ExtensionUiResponse,
): { type: "ui_response"; id: number | string; value?: unknown } {
  const id = pending.id as number | string;
  const method = typeof pending.method === "string" ? pending.method : "";
  const args = Array.isArray(pending.args) ? pending.args : [];
  if ("cancelled" in response) return { type: "ui_response", id };
  if (method === "askDialog") {
    if (!("answers" in response) || !isAskAnswers(response.answers)) {
      throw new WebRpcError("Invalid ask dialog answers", "invalid_ask_answers");
    }
    const questions = Array.isArray(args[0]) ? args[0] as RpcAskDialogQuestion[] : [];
    const problem = askAnswersProblem(response.answers, questions);
    if (problem) throw new WebRpcError(`Invalid ask dialog answers: ${problem}`, "invalid_ask_answers");
    return {
      type: "ui_response",
      id,
      value: {
        kind: "submit",
        results: response.answers.map((answer, index) => {
          const question = questions[index];
          return {
            id: answer.id,
            question: question.question,
            options: Array.isArray(question.options) ? question.options.map((option) => option.label) : [],
            multi: question.multi === true,
            selectedOptions: answer.selectedOptions,
            ...(answer.customInput !== undefined ? { customInput: answer.customInput } : {}),
          };
        }),
      },
    };
  }
  if ("answers" in response) throw new WebRpcError("This dialog does not take answers", "invalid_ask_answers");
  if (method === "confirm") {
    if (!("confirmed" in response)) throw new WebRpcError("This dialog takes a confirmation", "invalid_dialog_answer");
    return { type: "ui_response", id, value: response.confirmed };
  }
  if (method === "select") {
    const items = Array.isArray(args[1]) ? args[1] : [];
    const labels = items
      .map((item) => (typeof item === "string" ? item : isRecord(item) && typeof item.label === "string" ? item.label : undefined))
      .filter((label): label is string => label !== undefined);
    if (!("value" in response) || !labels.includes(response.value)) {
      throw new WebRpcError("The selected option is not offered by this dialog", "invalid_dialog_answer");
    }
    return { type: "ui_response", id, value: response.value };
  }
  if (!("value" in response)) throw new WebRpcError("This dialog takes a text answer", "invalid_dialog_answer");
  return { type: "ui_response", id, value: response.value };
}

/**
 * Why `answers` cannot answer `questions`, or null when they can. Mirrors omp's
 * `parseAskDialogResponse` (rpc-mode.ts), which throws on any mismatch: one
 * answer per question in request order, each naming its own question, only
 * labels that question offers, no label twice, and a single-select question
 * takes either one option or free text, never both. omp trims `customInput`, so
 * blank free text counts as absent. Checking here keeps a rejected payload from
 * consuming the pending dialog, which would leave the ask tool failed.
 */
export function askAnswersProblem(answers: unknown, questions: unknown): string | null {
  if (!Array.isArray(questions)) return "the pending ask carries no questions";
  if (!Array.isArray(answers)) return "answers must be an array";
  if (answers.length !== questions.length) return `answers must carry ${questions.length} entries in question order`;
  for (const [index, raw] of questions.entries()) {
    const question = isRecord(raw) ? raw : {};
    const id = typeof question.id === "string" ? question.id : "";
    const answer = answers[index];
    if (!isRecord(answer)) return `answer ${index} must be an object`;
    if (answer.id !== id) return `answer ${index} must have id ${JSON.stringify(id)}`;
    const options = Array.isArray(question.options) ? question.options : [];
    const labels = options.flatMap((option) => (isRecord(option) && typeof option.label === "string" ? [option.label] : []));
    const selected = answer.selectedOptions;
    if (!Array.isArray(selected)) return `answer ${JSON.stringify(id)} must carry a selectedOptions array`;
    const chosen: string[] = [];
    for (const label of selected) {
      if (typeof label !== "string" || !labels.includes(label)) return `answer ${JSON.stringify(id)} selected unknown option ${JSON.stringify(label)}`;
      if (chosen.includes(label)) return `answer ${JSON.stringify(id)} selected ${JSON.stringify(label)} twice`;
      chosen.push(label);
    }
    const custom = answer.customInput;
    if (custom !== undefined && typeof custom !== "string") return `answer ${JSON.stringify(id)} customInput must be a string`;
    const text = typeof custom === "string" ? custom.trim() : "";
    if (question.multi !== true && (chosen.length > 1 || (chosen.length > 0 && text !== ""))) {
      return `answer ${JSON.stringify(id)} is single-select but carries more than one answer`;
    }
  }
  return null;
}

// Commands forwarded to omp verbatim (request shape already matches rpc-types).
const PASSTHROUGH_COMMANDS = new Set([
  "abort",
  "abort_and_prompt",
  "cycle_model",
  "get_available_models",
  "set_auto_compaction",
  "set_auto_retry",
  "abort_retry",
  "abort_bash",
  "set_todos",
  "set_steering_mode",
  "set_follow_up_mode",
  "set_interrupt_mode",
  "get_branch_messages",
  "get_messages",
  "get_messages_page",
  "export_html",
  "handoff",
  "get_subagents",
  "get_subagent_messages",
  "set_subagent_subscription",
  "get_login_providers",
  "login",
  // Ghost-text prediction passthrough. NOTE: no public omp release
  // (verified through v18.3.5, 2026-09-27) registers these RPC commands —
  // the word-completion engine is in-process in the TUI and exposed to Node
  // hosts via the TextPredictor N-API binding instead. These entries are kept
  // for the upstream fork's patched omp build; stock omp answers "Unknown
  // command" and the client degrades to no ghost text. See
  // lib/word-prediction.ts for the full provenance note.
  "predict_word",
  "predict_word_feedback",
  "btw",
  "btw_cancel",
  "get_btw_history",
  // Goal mode (omp ≥18.4.11) and subagent controls (omp ≥18.4.9): raw
  // commands the composer bar / subagent hub send; omp answers, the
  // wrapper only forwards.
  "goal",
  "cancel_subagent",
  "steer_subagent",
  "get_client_message_status",
]);

// Outlasts omp's cold prediction-daemon start (up to 3 × 30 s start rounds plus a
// 30 s first completion), so omp's answer or error decides; a wedged daemon still
// cannot pin the request forever.
const PREDICT_WORD_TIMEOUT_MS = 125_000;

// Commands that can carry user-attached images to the model. All of them must
// pass the same server-side per-image/count/aggregate validation before the
// payload reaches omp — a client is free to POST any of them directly.
const IMAGE_BEARING_COMMANDS = new Set(["prompt", "steer", "follow_up", "abort_and_prompt"]);

// pi-web commands with no omp RPC equivalent. The UI tolerates these failing.
const UNSUPPORTED_COMMANDS: Record<string, string> = {
  navigate_tree: "Branch navigation is not supported over the omp RPC protocol",
  clear_queue: "Recalling queued messages is not supported over the omp RPC protocol",
  get_tools: "Per-session tool listing is not supported over the omp RPC protocol",
  set_tools: "Changing tools on a running session is not supported over the omp RPC protocol; tool presets apply to new sessions",
};

function toImageContents(value: unknown): Array<{ type: "image"; data: string; mimeType: string }> | undefined {
  const images = value as Array<{ type: "image"; data: string; mimeType: string }> | undefined;
  return images?.length ? images : undefined;
}

/** omp's CompactionResult historically omitted any post-compaction token
 * count; approximate it from the summary so the compaction banner can show
 * savings instead of "→ 0 tokens". Newer omp reports a real `tokensAfter` —
 * prefer it when present. */
function patchEstimatedTokensAfter(result: unknown): void {
  if (!result || typeof result !== "object") return;
  const compaction = result as CompactionResultLike;
  if (compaction.estimatedTokensAfter === undefined) {
    // Prefer omp ≥17.4's real post-compaction count; fall back to the
    // summary-length estimate for older builds.
    const rawTokensAfter = typeof compaction.tokensAfter === "number"
      ? Math.max(0, compaction.tokensAfter)
      : (compaction.summary?.length ?? 0) / 4;
    compaction.estimatedTokensAfter = Math.round(rawTokensAfter);
  }
}

// ============================================================================
// AgentSessionWrapper
// Wraps one session's ompweb-omp runner (its channel, packages/ompweb-runner/src/channel.ts of the oh-my-pi fork) with the interface the rest of
// the app expects (same command surface pi-web's in-process wrapper offered).
// ============================================================================

function titleFromResult(result: unknown): string | null {
  const value = typeof result === "string" ? result : isRecord(result) ? (result.title ?? result.name ?? result.sessionName) : null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

interface IdentityChangeOptions {
  /** The old id still names this wrapper (session moved files, not switched). */
  keepOldId?: boolean;
}

/** No replacing frame after a successful prompt reply: expose uncertainty rather than leave it delivering. */
export const HANDOFF_FALLBACK_MS = 2 * 60_000;
type HandOff = { error?: string; mayHaveBeenSent?: boolean };
export interface MessageReplacementWatch {
  handOff(): Promise<HandOff>;
  /** omp answered `command` under wire `id`: its `prompt_result` can settle the hand-off. */
  replied(command: object, id: string): void;
  stop(): void;
}
const CHILD_EXITED: HandOff = { error: "omp exited before it showed the message", mayHaveBeenSent: true };

function queueTexts(value: unknown): string[] {
  if (!isRecord(value)) return [];
  return [value.steering, value.followUp].flatMap((list) => Array.isArray(list) ? list.filter((text): text is string => typeof text === "string") : []);
}

function messageText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content) ? message.content.flatMap((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("") : "";
}

/** Current native skill echoes carry the original draft in details.prompt; older echoes retain native skill name and
 * argument metadata. Only used by the active command watcher, never to settle an uncertain stored row. */
function matchesNativeSkill(message: Record<string, unknown>, submitted: string): boolean {
  if (message.role !== "custom" || message.customType !== "skill-prompt" || message.attribution !== "user") return false;
  const details = isRecord(message.details) ? message.details : {};
  if (typeof details.prompt === "string") return details.prompt.trim() === submitted.trim();
  const invocation = /^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/.exec(submitted.trim());
  if (!invocation) return false;
  const content = messageText(message);
  const name = typeof details.name === "string" ? details.name : /User invoked the "([^"]+)" skill/.exec(content)?.[1];
  const parts = content.split(/\nUser:\s*/);
  const args = typeof details.args === "string" ? details.args : parts.length > 1 ? parts[parts.length - 1] : "";
  return name === invocation[1] && args.trim() === (invocation[2] ?? "").trim();
}

/** Every mode requires both its command reply and a replacing frame. Baseline occurrence counts distinguish a new
 * identical queue chip from a stale one; pre-existing identical messages must echo before this one can claim an echo.
 * The command is shared with attachment preparation, so comparison uses the final text, never an empty prefix. */
function watchReplacement(wrapper: AgentSessionWrapper, command: Record<string, unknown>, baseline: unknown, generation: number, competingPending: boolean, previousEntryIds?: string[]): MessageReplacementWatch {
  const { promise, resolve } = Promise.withResolvers<HandOff>();
  const ambiguous: HandOff = { error: "Another message was dispatched while this message's native replacement was being confirmed", mayHaveBeenSent: true };
  const clientMessageId = isClientMessageId(command.clientMessageId) ? command.clientMessageId : null;
  // A peer server's admission (the daemon's marker) also contends: its identical echo is not this command's proof. An
  // exact ID names this command's message whoever else writes meanwhile, so only text inference needs the sole window.
  const peers = wrapper.peerMessageCommands;
  const ownsWindow = () => clientMessageId !== null || (!competingPending && wrapper.getMessageCommandGeneration() === generation + 1 && wrapper.peerMessageCommands === peers);
  // The text rules need omp's user attribution. An exact ID identifies a native custom message by itself, but only a
  // displayed one: the browser never shows a hidden message, so it cannot replace the pending row there.
  const isUserInput = (message: Record<string, unknown>) => message.role === "user"
    || (message.role === "custom" && (clientMessageId !== null ? message.display !== false : message.attribution === "user"));
  const initialQueue = clientMessageId ? [] : queueTexts(baseline);
  let priorQueue = initialQueue;
  let echoDebt: number | undefined;
  let seen = false;
  let stopped = false;
  let checkingExpansion = false;
  const boundary = previousEntryIds ? new Set(previousEntryIds) : null;
  const openedUserMessages = new Set<string>();
  let userMessageSeen = false;
  const gapsAtStart = wrapper.getFrameGaps();
  let timer: NodeJS.Timeout | undefined;
  let commandId: string | undefined;
  let expansionRetry: NodeJS.Timeout | undefined;
  let retryPending = false;
  /** This command's `prompt_result` came while a slash template's context check still had to decide. */
  let resultArrived = false;
  const unshown: HandOff = { error: "omp finished this message without showing it", mayHaveBeenSent: true };
  const expectedText = () => typeof command.message === "string" && command.message ? command.message : Array.isArray(command.images) && command.images.length ? "[Image]" : "";
  const finish = (outcome: HandOff) => {
    if (seen || stopped) return;
    seen = true;
    clearTimeout(expansionRetry);
    // Every channel receives the replacement before the removal, even if this listener was registered first.
    queueMicrotask(() => resolve(!outcome.error && !ownsWindow() ? ambiguous : outcome));
  };
  // Ordinary native templates don't echo their original slash token. While this idle claim is active, correlate its
  // new native user lifecycle to the sole new persisted user entry beyond the pre-dispatch boundary; the caller still
  // waits for THIS command's successful reply. Ambiguous/missing persisted context proves nothing.
  const checkExpandedUser = async (message: Record<string, unknown>) => {
    if (checkingExpansion || stopped || seen || !boundary || initialQueue.length || command.type !== "prompt"
      || command.streamingBehavior || !expectedText().trimStart().startsWith("/")) return;
    checkingExpansion = true;
    clearTimeout(expansionRetry);
    retryPending = false;
    let retry = false;
    try {
      const context = await wrapper.withPendingCommand(() => wrapper.host.sessionOps.readContext(wrapper.sessionId, undefined, {
        boundary: false, deferThinking: true, deferMedia: true, includePreCompaction: false,
      }));
      if (!context.ok || !isRecord(context.value)) { retry = !context.ok && context.status >= 500; return; }
      const { entryIds, messages } = context.value;
      if (!Array.isArray(entryIds) || !Array.isArray(messages)) return;
      const added = messages.filter((item, index) => typeof entryIds[index] === "string" && !boundary.has(entryIds[index])
        && isRecord(item) && item.role === "user");
      if (added.length === 1 && isRecord(added[0]) && messageText(added[0]) === messageText(message)) finish({});
      // Native echo can precede the file flush. Re-read only this active candidate, never infer a missing entry.
      retry = added.length === 0;
    } catch {
      // No post-dispatch state is guessed from a failed read; keep waiting for a proven replacement.
      retry = true;
    } finally {
      checkingExpansion = false;
      if (retry && !stopped && !seen) {
        retryPending = true;
        expansionRetry = setTimeout(() => { void checkExpandedUser(message); }, 100);
        expansionRetry.unref?.();
      } else if (resultArrived) finish(unshown);
    }
  };
  const detach = wrapper.onEvent((event) => {
    if (seen) return;
    if (!clientMessageId && (competingPending || wrapper.getMessageCommandGeneration() > generation + 1 || wrapper.peerMessageCommands !== peers)) { finish(ambiguous); return; }
    if (!ownsWindow() && event.type !== "process_exit") return;
    const text = expectedText();
    if (!clientMessageId && echoDebt === undefined) echoDebt = initialQueue.filter((item) => item === text).length;
    if ((event.type === "message_start" || event.type === "message_end") && isRecord(event.message) && isUserInput(event.message)
      && (!clientMessageId || event.clientMessageId === clientMessageId)) userMessageSeen = true;
    if (event.type === "message_start" && typeof event.messageId === "string" && isRecord(event.message) && event.message.role === "user") {
      openedUserMessages.add(event.messageId);
    } else if (event.type === "queue_update") {
      if (clientMessageId) {
        const ids = readQueueSnapshot(event)?.clientMessageIds;
        if (ids?.steering.includes(clientMessageId) || ids?.followUp.includes(clientMessageId)) finish({});
        return;
      }
      const next = queueTexts(event);
      const counts = new Map<string, number>();
      for (const item of priorQueue) counts.set(item, (counts.get(item) ?? 0) + 1);
      const added: string[] = [];
      for (const item of next) {
        const remaining = counts.get(item) ?? 0;
        if (remaining) counts.set(item, remaining - 1);
        else added.push(item);
      }
      if (text && (added.includes(text) || (command.type === "prompt" && text.trimStart().startsWith("/") && added.length === 1))) finish({});
      priorQueue = next;
    } else if (event.type === "message_end" && isRecord(event.message) && isUserInput(event.message)) {
      if (clientMessageId) {
        if (event.clientMessageId === clientMessageId) finish({});
      } else if (text && (messageText(event.message) === text || matchesNativeSkill(event.message, text))) {
        const debt = echoDebt ?? 0;
        if (debt > 0) echoDebt = debt - 1;
        else finish({});
      } else if (event.message.role === "user" && (typeof event.messageId !== "string" || openedUserMessages.has(event.messageId))) {
        void checkExpandedUser(event.message);
      }
    } else if (event.type === "process_exit") finish(CHILD_EXITED);
    else if (event.type === "prompt_result" && commandId !== undefined && event.id === commandId) {
      // omp finished this prompt with no echo, so none will come. An expanded slash template's context check decides
      // first; once it has nothing left to try, the message may still be in the transcript.
      if (userMessageSeen && text.trimStart().startsWith("/")) {
        resultArrived = true;
        if (!checkingExpansion && !retryPending) finish(unshown);
        return;
      }
      // It reached no transcript when omp showed no user message (an input hook may rewrite the text) and ran no turn
      // for it: Stop or a refusal during setup, an aborted or failed run. A slash command may have acted on its own, and
      // frames lost meanwhile (a link drop, a daemon `resync`) may have carried the echo.
      const dropped = !userMessageSeen && !text.trimStart().startsWith("/") && wrapper.getFrameGaps() === gapsAtStart
        && (event.agentInvoked === false || event.status === "aborted" || event.status === "error");
      // A failed hand-off needs a non-empty error: callers treat an empty one as delivered.
      const reason = isRecord(event.error) && typeof event.error.message === "string" && event.error.message.trim() ? event.error.message
        : dropped ? "Stopped before omp showed it" : unshown.error;
      finish({ error: reason, mayHaveBeenSent: !dropped });
    } else if (event.type === "agent_end" && event.isTerminal !== false && !wrapper.isAlive()) finish(CHILD_EXITED);
    // Session-wide prompt failures may belong to an older run; only this command's reply can prove rejection.
  }, { internal: true });
  return {
    async handOff() {
      if (!ownsWindow()) return ambiguous;
      timer = setTimeout(() => finish({ error: "omp acknowledged this message but has not shown it yet", mayHaveBeenSent: true }), HANDOFF_FALLBACK_MS);
      timer.unref?.();
      const outcome = await promise;
      return ownsWindow() ? outcome : ambiguous;
    },
    replied(watched, id) { if (watched === command) commandId = id; },
    stop() { stopped = true; clearTimeout(timer); clearTimeout(expansionRetry); detach(); },
  };
}
export class AgentSessionWrapper {
  private listeners: EventListener[] = [];
  private pendingUiRequests = new Map<string, AgentEvent>();
  private uiExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Session id each `input` notification was published under, keyed by request id: omp can move the conversation to a new file before the dialog settles, and the retraction tag must still match. */
  private inputNotificationSessions = new Map<string, string>();
  /** Dialogs omp-web itself raised (confirmFromServer): answered here, never forwarded to omp. */
  private serverUiRequests = new Map<string, (confirmed: boolean) => void>();
  private extensionStatuses = new Map<string, string>();
  private extensionWidgets = new Map<string, ExtensionWidgetItem>();
  private promptRunning = false;
  /** In-flight prompt acks keep reconciliation from clearing a new turn. */
  private promptDispatchPendingCount = 0;
  private historyMutationPendingCount = 0;
  private messageCommandGeneration = 0;
  /** Times this child's frames may have been lost (`reconcileAfterGap`). */
  private frameGaps = 0;
  private confirmedMessageCommandGeneration = 0;
  private pendingMessageCommands = 0;
  /** The settle read in flight (clearMessageProofTaintIfSettled): a send during it joins it instead of seeing it as busy. */
  private taintRead: Promise<boolean> | null = null;
  private nativeQueuedMessages: unknown = { steering: [], followUp: [] };
  private readonly startedEmpty: boolean;
  private messageReplacement: MessageReplacementWatch | null = null;
  private historyEditInFlight = false;
  /** OMP can acknowledge just before emitting agent_start. */
  private awaitingAgentStart = false;
  private awaitingAgentStartDeadline = 0;
  /** A non-terminal agent_end announces an async continuation (e.g. a
   *  backgrounded bash job): the turn resumes with a later agent_start —
   *  sometimes minutes later. The flag stays set until that continuation's
   *  turn ends terminally (or the session is aborted/restarted/destroyed),
   *  so state reconciliation does not clear promptRunning while the job is
   *  pending and clients keep their SSE stream attached. */
  private continuationPending = false;
  /** True while a terminal agent_end from an interrupted turn is still
   *  incoming: abort / abort_and_prompt ends the current turn, but that end
   *  is not a completion — conversation_interrupted already fired from the
   *  command. Consumed by the interrupted turn's terminal agent_end so it
   *  does not dispatch conversation_completed; cleared on the next
   *  agent_start so a no-op abort (no active turn) cannot swallow the next
   *  real run's completion. */
  private _interruptEndPending = false;
  /** True while the current turn is a resume of an async continuation: it
   *  started right after a non-terminal agent_end (e.g. a backgrounded bash
   *  job finished and omp injected the result). Such a turn is not a
   *  user-prompt completion, so its terminal agent_end does not fire
   *  conversation_completed. */
  private _continuationRun = false;
  /** A terminal agent_end completed a user-prompted turn; the completion
   *  dispatch waits one frame for the `prompt_result` that follows it (omp
   *  emits both, the result via setImmediate) so the settle flag decides
   *  when `conversation_completed` fires. */
  private _completionPending = false;
  /** The prompt did not settle (`prompt_result.sessionSettled:false`, omp
   *  >= 18.5): background work (async subagents, jobs, deliveries) can
   *  still wake the session, so `conversation_completed` is held until the
   *  `session_settled` frame — or, if that never arrives, the next
   *  agent_start, so the event fires late but is never lost. */
  private _completionDeferred = false;
  /** Last goal status seen from the child (goal_updated frames and `goal`
   *  command replies). Drives whether a pause/drop must also stop a running
   *  goal-driven turn. */
  private _goalStatus: string | null = null;
  /** True while the active run was started by a host (web) prompt; false for
   *  child-initiated runs (goal continuation, async wake). A host goal
   *  pause/drop interrupts only non-host runs — never the user's own prompt. */
  private _hostRun = false;
  private bashRunning = false;
  private streaming = false;
  private compacting = false;
  /** Calls that returned: omp keeps sending `tool_execution_update` for a backgrounded job with no later end. */
  private endedToolCalls = new Set<string>();
  private fastModeEnabled = false;
  /** Wedged-run watchdog state: last child-originated frame, the messageCount
   *  captured at the first confirmation probe, and the per-run check timer.
   *  A get_state reply from our own poll proves nothing — only child frames
   *  and a moving messageCount count as progress. */
  private _lastChildFrameAt = 0;
  private _stallBaselineCount: number | null = null;
  private _stallTimer: ReturnType<typeof setInterval> | null = null;
  private _stallTickBusy = false;
  private _stalledSuspected = false;
  private _stallNotified = false;
  private readonly stallCheckMs: number;
  private readonly stallSilenceMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Lazily-armed deadline for tearing down a session nobody is watching. */
  private reapTimer: ReturnType<typeof setTimeout> | null = null;
  private reapDeadline = 0;
  private lastActivityAt = 0;
  /** In-flight `send()` calls: the reaper must never dispose the child out from
   * under a command that is still awaiting its response. */
  private pendingCommands = 0;
  /** The start handshake (ready + protocol negotiation + get_state) is in flight. */
  private handshaking = false;
  private readonly disconnectDestroyMs: number;
  private onDestroyCallback: (() => void) | null = null;
  private onIdentityChangeCallback: ((oldId: string, newId: string, options?: IdentityChangeOptions) => void) | null = null;
  /** omp reported a `session-persistence` notice: its next identity change is
   * the same conversation moving to a sibling file, not a session switch. */
  private sessionMovePending = false;
  private unsubscribeFrames: (() => void) | null = null;
  /** Slims and rate-limits subagent frames before they reach any tab (lib/subagent-stream.ts). */
  private readonly subagentStream = new SubagentStreamLimiter((frame) => {
    if (this._alive) this.emit(frame);
  });
  private readonly detectNotification = createNotificationDetector();
  /** Agent activity since the last `session_settled`: background work may still run after the turn ended. */
  private unsettled = false;
  /** Ids this conversation had before omp moved it to a new file. */
  private readonly movedFromIds: string[] = [];
  private initPromise: Promise<void> | null = null;
  /** Retained until native adoption has replayed pending requests and released live frames. */
  private adoptionReplay?: string[];
  private restarting = false;
  private restartingProc: RpcProcess | null = null;
  private mcpListWaiter: { resolve: (text: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Synchronous mutex for getMcpList: checked+set before any await, so two
   *  concurrent callers can never both enter (the waiter/promptRunning
   *  bookkeeping alone is not an atomic gate). */
  private mcpListInFlight = false;
  /** A /mcp command whose output wait timed out, but whose child may still
   * deliver that command's output later. While set, command_output frames are
   * swallowed instead of leaking into the chat stream, and a retry of the MCP
   * command is refused (see runMcpCommand): the suppression belongs to the
   * timed-out command, so a retry must not clear it and receive the earlier
   * command's late output as its own. It clears when the orphaned output
   * arrives (handleFrame) or at the next prompt boundary (emit), which in
   * stream order follows any output the child still owes for that command. */
  private mcpListOutputDiscarded = false;
  private _alive = true;
  /** Host tools the web UI registered via set_host_tools (agent-callable). */
  private hostToolNames: Set<string> = new Set();
  /** Accepted browser definitions only: registered again, with server tools under the current enablement policy, when a shared child is restarted or adopted. */
  private registeredHostTools: Array<{ name?: unknown; [key: string]: unknown }> | null = null;
  /** Feeding an adopted child's open requests (see adopt): server agent tools there may already have run. */
  private replaying = false;
  /** Adopted, and no tab has registered host tools since: omp may call tools the
   * wrapper a restart lost registered, so every call routes as registered. */
  private hostToolsUnknown = false;
  private _adopted = false;
  /** host_tool_call ids awaiting a host_tool_result from the browser. */
  private pendingHostTools = new Map<string, { event: UnsequencedAgentEvent; crossSessionId?: string }>();
  /** Server-side agent tool calls in flight (answerServerAgentTool); host_tool_cancel aborts them. */
  private serverToolCalls = new Map<string, AbortController>();
  /** Own host calls no tab has seen yet (see parkHostTool), with their deadlines. */
  private parkedHostTools = new Map<string, ReturnType<typeof setTimeout>>();
  /** Listeners omp-web attaches itself (waitForTurnEnd), not tabs: a parked host call waits for a tab. */
  private readonly internalListeners = new WeakSet<EventListener>();
  /** URI schemes the web UI registered via set_host_uri_schemes. */
  private hostUriSchemes: Map<string, { writable?: boolean }> = new Map();
  private registeredHostUriSchemes: Array<{ scheme?: unknown; writable?: unknown; [key: string]: unknown }> | null = null;
  /** host_uri_request ids awaiting a host_uri_result from the browser. */
  private pendingHostUris: Map<string, UnsequencedAgentEvent> = new Map();
  /** Callback delivery is not permission to repeat an action after a snapshot/reconnect. */
  private deliveredCallbacks = new Set<string>();
  /** Message commands other servers wrote to this shared child (PEER_MESSAGE_FRAME markers). */
  peerMessageCommands = 0;
  /** Last observed `get_state.todoPhases` snapshot — the baseline for the
   * `task_completed` diff (a todo tool call transitions tasks; the next
   * snapshot shows which became completed). */
  private _todoPhases: TodoPhase[] | null = null;
  /** Resolves once an in-flight destroyAndWait finishes; null when idle. Read
   * by startRpcSession so a replacement spawn awaits the old child's exit. */
  destroyPromise: Promise<void> | null = null;
  /** Ordering epoch of this wrapper's outbound event stream; replaced when
   *  the child process or the session identity underneath it changes. */
  private streamId = randomUUID();
  private streamSequence = 0;
  /** Latest in-flight assistant partial, kept for reconnecting tabs. */
  private streamingMessage: Partial<AgentMessage> | null = null;
  /** The message id of `streamingMessage`: tags its snapshot and the tabs' deltas. */
  private streamingMessageId: string | null = null;
  /** Assistant messages omp is streaming, by messageId: what its delta updates apply to (lib/message-delta.ts). */
  private openMessages = new Map<string, Partial<AgentMessage>>();
  /** False once omp's deltas did not fit a message it started, or switching updates failed: full updates for good. */
  private deltasFit = true;
  /** A delta found no message to apply to: omp sends full updates until the message ends. */
  private recoveringUpdates = false;
  /** Latest progress snapshot per in-flight tool call. */
  private liveToolEvents = new Map<string, SessionLiveToolEvent>();
  /** Positive evidence the current run answered (visible assistant content). */
  private responseObserved = false;
  /** True between agent_start and the run's terminal frame. */
  private responseRunActive = false;
  private _sessionId = "";
  private _sessionFile = "";
  private _sessionName: string | undefined;
  /** Most recent assistant text reply (captured at message_end) — fed to
   *  chat event actions as the $last_reply variable. */
  private _lastAssistantReply: string | null = null;
  /** First operator prompt text (one line, truncated) — the sidebar uses it
   *  as the display title for a running session whose JSONL file does not
   *  exist yet, instead of a bare session-id fragment. */
  firstPrompt = "";
  private proc: RpcProcess;
  /** Process whose exit is expected because reload/restart is deliberately
   *  disposing it — its exit must not be recorded as a crash. */
  private expectedExitProc: RpcProcess | null = null;
  /** A reload gave up waiting for the old child behind a dropped link; it may still run, so commands answer host_offline until it exits. */
  private oldChildExiting = false;
  readonly cwd: string;
  /** Whether the child was spawned with --advisor. The flag is spawn-time
   * only (no runtime RPC toggles it), so applying a changed advisor setting
   * means replacing an idle child on the next startRpcSession call. */
  readonly advisorSpawned: boolean;
  /** Spawn-time model binding kept for restarts so a rebound session never
   * falls back onto its unrestorable saved model. */
  readonly startupModelOverride?: { provider: string; modelId: string };
  /** The host's project launch config forced --advisor at spawn. Read by
   * startRpcSession's replace gate, which cannot ask the host before spawning. */
  readonly launchAdvisor: boolean;
  /** Machine the child runs on; every machine-local action goes through it. */
  readonly host: Host;
  /** The cwd recorded in the session file header; null for brand-new sessions
   * or when the header lacks one. A restart asks the host to start there again. */
  private readonly recordedCwd: string | null;
  /** The host could not start the child in its directory and used another
   * one (spawn fallback): a notice warns the user once it is ready. */
  private readonly fellBack: boolean;
  private unsubscribeHostStatus: (() => void) | null = null;

  // Plain field assignments (not TS parameter properties) keep this module
  // runnable under Node's strip-only TypeScript mode for probes/tests.
  constructor(
    proc: RpcProcess,
    cwd: string,
    recordedCwd?: string | null,
    advisorSpawned = false,
    expectedSessionId = "",
    /** Test seam: the real value is DISCONNECT_DESTROY_MS (120s), far too long
     *  for a unit test. 0 disables reaping for that wrapper. */
    disconnectDestroyMs: number = DISCONNECT_DESTROY_MS,
    host: Host = getHost(LOCAL_HOST_ID),
    launchAdvisor = false,
    fellBack = false,
    startupModelOverride?: { provider: string; modelId: string },
  ) {
    this.proc = proc;
    this.cwd = cwd;
    this.recordedCwd = recordedCwd ?? null;
    this.advisorSpawned = advisorSpawned;
    this._sessionId = expectedSessionId;
    this.startedEmpty = expectedSessionId === "";
    this.disconnectDestroyMs = disconnectDestroyMs;
    // Per-instance (not module-level) so tests can shrink the windows without
    // racing other suites that import this module in the same process.
    this.stallCheckMs = Math.max(20, Number(process.env.OMP_WEB_STALL_CHECK_MS) || STALL_CHECK_MS);
    this.stallSilenceMs = process.env.OMP_WEB_STALL_SILENCE_MS === undefined
      ? STALL_SILENCE_MS
      : Math.max(0, Number(process.env.OMP_WEB_STALL_SILENCE_MS) || 0);
    this.startupModelOverride = startupModelOverride;
    this.host = host;
    this.launchAdvisor = launchAdvisor;
    this.fellBack = fellBack;
  }

  get sessionId(): string {
    return this._sessionId;
  }

  get sessionFile(): string {
    return this._sessionFile;
  }

  get hostOwnedLifecycle(): boolean {
    return this.proc.transport?.hostOwnedLifecycle === true;
  }

  private reportInterest(): void {
    this.proc.transport?.setInterest?.(this._alive && (this.hasSubscribers() || this.pendingCommands > 0 || this.handshaking));
  }

  isAlive(): boolean {
    return this._alive && this.proc.isAlive;
  }

  isRunning(): boolean {
    // A human/host response can outlive the current streaming turn. Reaping it
    // closes stdin and OMP records "Request was aborted", even without a Stop.
    return this.isAlive() && (this.promptRunning || this.streaming || this.compacting || this.bashRunning
      || this.pendingUiRequests.size > 0 || this.pendingHostTools.size > 0 || this.pendingHostUris.size > 0);
  }

  /** The prompt command's text blocks joined and whitespace-normalized; the
   *  sidebar label caps at 160, the title-generator input at
   *  {@link EARLY_TITLE_INPUT_MAX_CHARS}. */
  private promptText(command: Record<string, unknown>, maxChars: number): string {
    const raw = command.message;
    let text = "";
    if (typeof raw === "string") text = raw;
    else if (Array.isArray(raw)) {
      text = raw
        .map((block) => {
          if (!block || typeof block !== "object") return "";
          if (!("type" in block) || block.type !== "text") return "";
          if (!("text" in block) || typeof block.text !== "string") return "";
          return block.text;
        })
        .join(" ");
    }
    return text.replace(/\s+/g, " ").trim().slice(0, maxChars);
  }

  /** Remember the first prompt's text for the sidebar placeholder row. */
  private notePromptText(command: Record<string, unknown>): void {
    if (this.firstPrompt) return;
    const text = this.promptText(command, 160);
    if (text) this.firstPrompt = text;
  }

  isAwaitingInput(): boolean {
    return this.pendingUiRequests.size > 0;
  }

  /** An open ask dialog: omp's ask tool aborts on a user steer ("Ask interrupted by message"). */
  isAwaitingAsk(): boolean {
    for (const event of this.pendingUiRequests.values()) if (isAskRequest(event)) return true;
    return false;
  }

  private notifyAskClosed(): void {
    for (const listener of globalThis.__ompAskClosedListeners ?? []) listener(this._sessionId);
  }

  /** Local history navigation is busy control work, not an interruptible model turn. */
  isEditingHistory(): boolean {
    return this.historyEditInFlight;
  }

  /** A native terminal event can leave background work unsettled; advisor changes wait for it too. */
  canReplaceAdvisor(): boolean {
    return this.isAlive() && !this.restarting && !this.handshaking && !this.unsettled && !this.messageBoundaryBusy();
  }

  async replaceAdvisorIfIdle(launch: SpawnRequest, preparing: boolean): Promise<SpawnResult | null> {
    if (!this.hostOwnedLifecycle || !this.canReplaceAdvisor()) return null;
    const old = this.proc;
    this.restarting = true;
    this.restartingProc = old;
    this.expectedExitProc = old;
    try {
      const spawned = await this.host.spawnRpc(launch, this._sessionId, { replaceAdvisor: true, preparing });
      if (spawned.transport === old.transport) return null; // A peer became busy before the daemon's atomic check.
      await this.destroyAndWait("advisor");
      return spawned;
    } catch (error) {
      // The daemon stopped the old child before the replacement failed; its exit was ignored as expected.
      if (!old.isAlive) await this.destroyAndWait("advisor-failed");
      throw error;
    } finally {
      if (this.expectedExitProc === old) this.expectedExitProc = null;
      if (this.restartingProc === old) this.restartingProc = null;
      this.restarting = false;
    }
  }

  /** Any event observer is attached, including internal work that protects the session lifetime. */
  hasSubscribers(): boolean {
    return this.listeners.length > 0;
  }

  private hasBrowserSubscribers(): boolean {
    return this.listeners.some((listener) => !this.internalListeners.has(listener));
  }

  /**
   * Any real use of the session: an attached UI, a command from an API route, or
   * a frame from the child. `resetIdleTimer()` is the single choke point for all
   * three (start(), handleFrame(), send()), so driving reaping from here means
   * the deadline can never drift away from what the session is actually doing.
   *
   * Deliberately does NOT touch a timer: only the *deadline* moves, and
   * `armReap` keeps at most one timer alive, so a 100fps token stream costs a
   * timestamp write instead of clearTimeout/setTimeout churn.
   */
  private noteActivity(): void {
    if (this.hostOwnedLifecycle) return;
    this.lastActivityAt = Date.now();
    this.reapDeadline = this.lastActivityAt + this.disconnectDestroyMs;
    this.armReap();
  }

  private armReap(): void {
    if (this.hostOwnedLifecycle) return;
    if (this.reapTimer || this.disconnectDestroyMs <= 0) return;
    if (this.hasSubscribers() || !this.isAlive()) return;
    this.reapTimer = setTimeout(() => {
      this.reapTimer = null;
      this.reapIfDisconnected();
    }, Math.max(0, this.reapDeadline - Date.now()));
    // Never pin the event loop for a cleanup deadline (cf. the MCP waiter and
    // lib/session-resume.ts): an unref'd reap must not delay process exit.
    this.reapTimer.unref?.();
  }

  /**
   * Tear the child down only when nobody can observe the loss. Every condition
   * here is a hard invariant, not a heuristic:
   *  - a subscriber means an open HTTP 200 stream that `destroy()` would leave
   *    half-open (the route holds its own detach + heartbeat), so the run would
   *    vanish silently and the tab would only notice via a later 409;
   *  - isRunning() covers an in-flight turn that no listener is watching;
   *  - handshaking covers a spawn that has not finished its startup handshake;
   *  - pendingCommands covers command preparation and dispatch, including a
   *    response the child still owes us;
   *  - the deadline check absorbs activity that landed while this fired.
   * Anything else keeps the session and re-arms for the remaining window.
   */
  private reapIfDisconnected(): void {
    if (this.hostOwnedLifecycle) return;
    if (!this.isAlive() || this.hasSubscribers() || this.isRunning()
      || this.handshaking || this.pendingCommands > 0 || this.hostDown()) {
      // A paused human dialog produces no frames. Do not spin a zero-delay
      // timer once the old deadline has passed while protected work remains.
      this.reapDeadline = Math.max(this.reapDeadline, Date.now() + this.disconnectDestroyMs);
      this.armReap();
      return;
    }
    if (Date.now() < this.reapDeadline) {
      this.reapDeadline = this.lastActivityAt + this.disconnectDestroyMs;
      this.armReap();
      return;
    }
    console.info("[omp-web] automatic-session-cleanup", JSON.stringify({ sessionId: this._sessionId, reason: "disconnected-idle", at: new Date().toISOString() }));
    this.destroy("disconnected-idle");
  }

  hasActiveTurn(): boolean {
    return this.isAlive() && (this.promptRunning || this.streaming);
  }

  private endTool(toolCallId: string): void {
    this.liveToolEvents.delete(toolCallId);
    this.endedToolCalls.add(toolCallId);
  }

  start(): void {
    const proc = this.proc;
    this.unsubscribeFrames = proc.onFrame((frame) => this.handleFrame(frame, proc));
    this.watchResync(proc);
    this.unsubscribeHostStatus = this.host.onStatus((status) => this.handleHostStatus(status));
    this.reportInterest();
    this.resetIdleTimer();
    notifyRunningChange();
  }

  /** The host's link is down ("transport down", never "exited"): the child runs on, unreachable. */
  private hostDown(): boolean {
    return !isLinkUp(this.host.status());
  }

  private hostOfflineError(delivery: "refused" | "unknown"): WebRpcError {
    return new WebRpcError(`${this.host.label} is offline. The run continues there; it reconnects automatically.`, "host_offline", undefined, delivery);
  }

  /** The command timed out because its host's link went quiet, not because omp
   * wedged: the child runs on there, so it is not recycled (the kill would wait
   * for the link anyway), and the reconcile on reconnect settles the run. */
  private linkLostDuring(timeout: RpcCommandTimeoutError): boolean {
    const lastUplink = lastUplinkAt(this.host.id);
    // A linked host that sent anything after the command went down has a live
    // link: omp itself is wedged, and the caller recycles the child as before.
    return lastUplink !== null && (this.hostDown() || lastUplink <= timeout.dispatchedAt);
  }

  /** A remote link that dropped this child's buffered output asks for a reconcile.
   * Duck-typed: a `bun --hot` re-evaluation can leave live transports on an older class. */
  private watchResync(proc: RpcProcess): void {
    proc.transport?.onResync?.(() => {
      if (this.proc !== proc) return;
      if (this.hostOwnedLifecycle) {
        this.clearLiveSnapshots();
        this.recoveringUpdates = false;
        for (const [id, event] of [...this.pendingUiRequests]) {
          if (this.serverUiRequests.has(id)) continue;
          // The frames that were lost may have answered a dialog, and the replay
          // that follows may restore it: forget it now (its notification must not
          // keep offering an answer this server no longer holds), but as a
          // *forgotten* settlement, so the replayed request is published again.
          this.settlePendingUiRequest(id, "forgotten");
          this.emit({ type: "ui_end", id: event.id });
        }
      }
      void this.reconcileAfterGap();
    });
  }

  private handleHostStatus(status: HostStatus): void {
    if (!this._alive) return;
    this.emit({ type: "host_status", hostId: this.host.id, status });
    if (!isLinkUp(status)) return;
    if (this.hostOwnedLifecycle) return; // The hub reopens at an ordered snapshot boundary.
    // The idle and disconnect timers held off while the link was down; give them a full window again.
    this.resetIdleTimer();
    void this.reconcileAfterGap();
  }

  /** Frames may have been lost (link down, `resync`): re-read omp's state, as the client's get_state reconcile poll does. */
  private async reconcileAfterGap(): Promise<void> {
    this.frameGaps += 1;
    // A lost delta would corrupt its message silently: rebuild from the next full update instead.
    this.openMessages.clear();
    try {
      const state = await this.getStateWithTimeout();
      if (!this._alive) return;
      const wasRunning = this.streaming || this.promptRunning;
      const oldId = this._sessionId;
      const moved = this.sessionMovePending;
      // A shared reopen can install the new identity's snapshot while this read is in flight (cleared when it started).
      const live = this.hostOwnedLifecycle ? { open: new Map(this.openMessages), message: this.streamingMessage, id: this.streamingMessageId } : null;
      this.applyIdentity(state);
      if (oldId && oldId !== this._sessionId && !moved) {
        if (live) {
          for (const [messageId, message] of live.open) this.openMessages.set(messageId, message);
          this.streamingMessage = live.message;
          this.streamingMessageId = live.id;
        }
        this.onIdentityChangeCallback?.(oldId, this._sessionId);
      }
      // The run ended while its frames were lost: end it for clients, as on exit.
      if (wasRunning && !state.isStreaming && !state.isCompacting && !this.awaitingAgentStart && this.promptDispatchPendingCount === 0) {
        // Settle the wrapper's own run flags exactly like the terminal
        // `agent_end` frame case — emitting alone would leave isRunning()
        // true forever (the sidebar badge and the Stop button would stick).
        this.streaming = false;
        this.promptRunning = false;
        this.awaitingAgentStart = false;
        this.awaitingAgentStartDeadline = 0;
        this.continuationPending = false;
        this.clearStallWatchdog();
        this.emit({ type: "agent_end", isTerminal: true, messages: [] });
      }
      notifyRunningChange({ refreshSessionList: true });
    } catch {
      // The client's own reconcile poll catches up.
    }
  }

  /** Resolves once the child announced readiness and identity is known. */
  waitUntilReady(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.initialize();
    return this.initPromise;
  }

  private async initialize(): Promise<void> {
    // READY_TIMEOUT_MS and the reap window are the same order of magnitude, so
    // the handshake itself counts as in-flight work: a child that is slow to
    // announce itself must be torn down by its own startup timeout (which
    // reports a real error), never by the reaper.
    this.handshaking = true;
    this.reportInterest();
    try {
      if (!this.hostOwnedLifecycle) {
        await this.proc.waitReady(READY_TIMEOUT_MS);
        await this.proc.sendCommand({ type: "set_subagent_subscription", level: "events" }).catch(() => {});
        await this.enableDeltaUpdates(this.proc);
      }
      const state = await this.getStateWithTimeout(STARTUP_COMMAND_TIMEOUT_MS);
      this.applyIdentity(state);
      // Warn when the spawn cwd differs from the session's recorded directory.
      // This happens when the recorded cwd was deleted (removed worktree, moved
      // repo, different machine): resolveSpawnCwd silently substituted a live
      // directory so omp can spawn, but without a notice the user would see the
      // sidebar/header still advertise the (gone) recorded path while file tool
      // calls operate on a different tree.
      if (this.fellBack) {
        this.emit({
          type: "notice",
          level: "warning",
          message: `This session's working directory no longer exists; the agent is running in ${this.cwd}.`,
        });
      }
    } finally {
      this.handshaking = false;
      this.reportInterest();
      // The handshake is real activity, so the reap clock restarts from here
      // rather than from spawn (a slow start must not eat the whole window).
      this.noteActivity();
    }
  }

  /**
   * omp >= 18.4.5 accepts `messageUpdates: "delta"`; from 18.13.2 its deltas carry the block shells that make them
   * rebuildable (an omp in between is caught at its first block, see loseDeltaBase). An older omp rejects or
   * ignores the option and keeps full updates.
   */
  private async enableDeltaUpdates(proc: RpcProcess): Promise<void> {
    if (proc.transport?.hostOwnedLifecycle) return;
    this.recoveringUpdates = false;
    this.deltasFit = true;
    await proc.sendCommand({ type: "set_event_filter", events: null, messageUpdates: "delta" }, GET_STATE_TIMEOUT_MS).catch(() => {});
  }

  private setMessageUpdates(messageUpdates: "full" | "delta"): void {
    if (this.hostOwnedLifecycle) return;
    void this.proc.sendCommand({ type: "set_event_filter", events: null, messageUpdates }, GET_STATE_TIMEOUT_MS).catch(() => {
      // The next delta that finds no base asks again; nothing switches back to deltas.
      this.recoveringUpdates = false;
      this.deltasFit = false;
    });
  }

  /**
   * A delta found no message to apply to (attached mid-message, adopted child,
   * frames lost on the link): full updates until the message ends rebuild it.
   * `incompatible`: the message was there, so this omp's deltas do not fit
   * what it started (one before 18.13.2 sends no block shells): full updates for good.
   */
  private loseDeltaBase(incompatible: boolean): void {
    if (this.hostOwnedLifecycle) {
      if (!this.recoveringUpdates) {
        this.recoveringUpdates = true;
        void this.proc.transport.resync?.();
      }
      return;
    }
    if (incompatible) this.deltasFit = false;
    if (this.recoveringUpdates) return;
    this.recoveringUpdates = true;
    this.setMessageUpdates("full");
  }

  private resumeDeltaUpdates(): void {
    if (!this.recoveringUpdates) return;
    this.recoveringUpdates = false;
    if (this.deltasFit) this.setMessageUpdates("delta");
  }

  /**
   * Re-sync a child that outlived the server that spawned it (adoptRpcSession):
   * the startup handshake minus the ready wait, every command bounded so a
   * wedged child fails the adoption, then the daemon's lines of its open requests.
   * `joined`: false when this open started the shared child, so no other server's history precedes it.
   */
  async adopt(replay?: string[], joined = true): Promise<void> {
    if (replay !== undefined) this.adoptionReplay = replay;
    this.handshaking = true;
    this.reportInterest();
    this._adopted = joined;
    this.hostToolsUnknown = true;
    // A refusal is tolerated, as at startup; a timeout or an exit fails the adoption.
    const optional = (command: { type: string; [key: string]: unknown }, timeoutMs = STARTUP_COMMAND_TIMEOUT_MS) => this.proc.sendCommand(command, timeoutMs).then(() => {}, (error) => {
      if (!(error instanceof RpcCommandError)) throw error;
    });
    // Adoption always targets the NDJSON process: its buffered-line replay
    // and held-request release are not part of the Rust-host transport.
    const proc = this.proc as RpcProcess;
    try {
      if (!this.hostOwnedLifecycle) {
        await proc.waitReady();
        await optional({ type: "set_subagent_subscription", level: "events" });
        await this.enableDeltaUpdates(this.proc);
      }
      // omp's state has no shell-command flag: a `!!` command the lost server started
      // leaves bashRunning false, and its result arrives as an unsolicited response.
      this.applyIdentity(await this.getStateWithTimeout(STARTUP_COMMAND_TIMEOUT_MS));
      // The wrapper keeps neither (a tab reads both when it attaches): a child that cannot answer them fails here instead.
      // get_state answered, so omp's startup work is over: these reads keep the status-poll budget.
      await optional({ type: "get_subagents" }, GET_STATE_TIMEOUT_MS);
      await optional({ type: "get_btw_history" }, GET_STATE_TIMEOUT_MS);
      this.replaying = true;
      try {
        proc.replay(this.adoptionReplay ?? []);
      } finally {
        this.replaying = false;
      }
      // Frames omp sent during the handshake are live: its agent tool calls there run normally.
      this.proc.release();
      this.adoptionReplay = undefined;
      if (this.hostOwnedLifecycle && loadWebServerSettings().agentToolsEnabled) {
        await this.dispatchCommand({ type: "set_host_tools", tools: this.registeredHostTools ?? [] });
      }
    } finally {
      this.handshaking = false;
      this.reportInterest();
      this.noteActivity();
    }
  }

  /** Joined an existing protocol endpoint; only legacy adoption loses spawn-time advisor metadata. */
  get adopted(): boolean {
    return this._adopted;
  }

  private applyIdentity(state: RpcSessionState): void {
    if (state.queuedMessages !== undefined) this.nativeQueuedMessages = state.queuedMessages;
    const oldId = this._sessionId;
    const identityChanged = Boolean(oldId) && state.sessionId !== oldId;
    // omp >= 18.5 moves a session it does not own onto a sibling file on its
    // first write (`session-persistence` notice). The conversation continues,
    // so stream/run state is kept and only the registry key changes; the old
    // id stays routable (other tabs still address it).
    const moved = identityChanged && this.sessionMovePending;
    if (identityChanged && !moved) {
      this.abortServerToolCalls();
      this.resetStream();
      this.promptRunning = false;
      this.awaitingAgentStart = false;
      this.awaitingAgentStartDeadline = 0;
      this.continuationPending = false;
      // A different conversation now: the old one's ids must not suppress its notifications.
      this.movedFromIds.length = 0;
    }
    this._sessionId = state.sessionId;
    this._sessionFile = state.sessionFile ?? "";
    // omp's get_state carries no sessionName; keep whatever we already know.
    if (state.sessionName) this._sessionName = state.sessionName;
    this.streaming = state.isStreaming;
    this.compacting = state.isCompacting;
    this.fastModeEnabled = state.fastModeEnabled ?? state.fastMode ?? this.fastModeEnabled;
    // The path cache resolves ids to files on this machine only (file authorization).
    if (this._sessionFile && this.host.id === LOCAL_HOST_ID) cacheSessionPath(this._sessionId, this._sessionFile);
    if (moved) {
      this.sessionMovePending = false;
      // Tabs still showing the old id are still viewing this conversation.
      this.movedFromIds.push(oldId);
      this.onIdentityChangeCallback?.(oldId, this._sessionId, { keepOldId: true });
      this.invalidateSessionLists();
    }
  }

  /** Background title requests made per session id: omp declines low-signal
   *  openers (a bare greeting), so a later settled run of the same session
   *  retries, up to AUTO_TITLE_MAX_ATTEMPTS. */
  private autoTitleAttempts = new Map<string, number>();
  private autoTitleInFlight = false;
  /** The mid-run (first-prompt) title attempt gets one shot per wrapper:
   *  retries for later turns are the settle path's job, not the gateway's. */
  private earlyAutoTitleTried = false;
  /** Whether omp answered `generate_title` with "Unknown command" (cached per child). */
  private generateTitleUnsupported = false;
  /** Set while the web-initiated argument-less `/rename` run is in flight. Its
   *  `command_output` echo — the "Renamed" line or "Could not generate a session
   *  title…" — is web-mechanic noise, not conversation, so it never reaches the
   *  chat; the failure text also settles the title poll immediately. */
  private renameOutputPending = false;
  private renameRunFailed = false;
  /** Until this instant, swallow omp's `/rename` result lines (see
   *  RENAME_OUTPUT_RE): a quiet title generation whose poll finished before
   *  the output frame arrived would otherwise leak the echo into the chat. */
  private quietRenameUntil = 0;

  /**
   * Ask omp to generate a title for this session with its own title generator.
   * Prefers the native `generate_title` RPC command and falls back to the
   * argument-less `/rename` slash command. Returns null when omp cannot do
   * either right now (older omp, or the session is mid-run, where `/rename`
   * would be queued as a prompt). With `quiet`, the `/rename` fallback skips
   * the prompt bookkeeping (the UI never sees a run) and its output stays out
   * of the chat.
   */
  async generateTitle({ quiet = false }: { quiet?: boolean } = {}): Promise<string | null> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    if (!this.isAlive()) throw new Error("Session is no longer running");

    if (this.historyEditInFlight) throw new WebRpcError("Wait for the history edit to finish", "session_busy");
    this.historyMutationPendingCount += 1;
    try {
      return await this.generateSessionTitle(quiet);
    } finally {
      this.historyMutationPendingCount -= 1;
    }
  }

  private async generateSessionTitle(quiet = false): Promise<string | null> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    if (!this.isAlive()) throw new Error("Session is no longer running");
    if (!this.generateTitleUnsupported) {
      try {
        const result = await this.proc.sendCommand<unknown>({ type: "generate_title" }, GENERATE_TITLE_TIMEOUT_MS);
        const title = titleFromResult(result) ?? (await this.readSessionName());
        if (title) this.adoptSessionName(title);
        return title;
      } catch (error) {
        if (!(error instanceof Error && error.message.includes("Unknown command"))) throw error;
        this.generateTitleUnsupported = true;
      }
    }
    // `/rename` without arguments generates a title (omp >= 18.6). It is a
    // prompt, so it must never be sent while a run is in flight.
    if (this.isRunning()) return null;
    const before = (await this.readSessionName()) ?? "";
    this.renameRunFailed = false;
    this.renameOutputPending = true;
    try {
      if (quiet) {
        // Bypass send()'s prompt bookkeeping so the background title never
        // shows as a run; the renameOutputPending flag still hides the echo,
        // and the time window catches an echo that arrives after the poll has
        // already read the saved title (omp saves it before printing it).
        this.quietRenameUntil = Date.now() + GENERATE_TITLE_TIMEOUT_MS;
        await this.sendNativeMessageCommand({ type: "prompt", message: "/rename" }, PROMPT_ACK_TIMEOUT_MS);
      } else {
        await this.send({ type: "prompt", message: "/rename" });
      }
      const deadline = Date.now() + RENAME_POLL_TIMEOUT_MS;
      let title = await this.readSessionName();
      while (!(title && title !== before) && !this.renameRunFailed && Date.now() < deadline && this.isAlive()) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, RENAME_POLL_INTERVAL_MS);
        await promise;
        title = await this.readSessionName();
      }
      // Unchanged means the generator failed (omp echoed its failure text) —
      // never report the PREVIOUS title as a generated one.
      const generated = title && title !== before ? title : null;
      if (generated) this.adoptSessionName(generated);
      return generated;
    } finally {
      this.renameOutputPending = false;
    }
  }

  /**
   * Automatic naming at session start: when a settled run of a brand-new
   * session leaves it untitled, ask omp for a generated one — the same
   * generator the top-bar wand uses (title model roles tried in order:
   * tiny → commit → smol; no title model answers before the first response
   * starts, which is why this waits for the run to settle). omp declines
   * low-signal openers (a bare greeting), so a later settled turn retries, up
   * to AUTO_TITLE_MAX_ATTEMPTS. Gated by the Interface & Behavior setting;
   * best-effort — a failure leaves the session titled by its first message,
   * and the wand stays available.
   */
  private maybeAutoTitleOnStart(): void {
    const sessionId = this._sessionId;
    if (!sessionId || this._sessionName || this.autoTitleInFlight) return;
    // Only brand-new web sessions: a session resumed from a file may already
    // carry a stored title (and re-titling an existing conversation is the
    // wand's job, never a side effect of continuing it).
    if (this.recordedCwd !== null) return;
    // Every server sharing the child sees the same turn end: only the elected notifier titles it.
    if (this.hostOwnedLifecycle && !isNotifier(this.host.id)) return;
    if (!loadWebServerSettings().autoGenerateSessionTitles) return;
    const sessionFile = this._sessionFile;
    if (!sessionFile) return;
    // Held across the async file check so a second agent_end cannot start a parallel run.
    this.autoTitleInFlight = true;
    void this.host.sessionFileExists(sessionFile)
      .then(async (exists) => {
        // omp writes the session file once the history holds an assistant message.
        const attempts = this.autoTitleAttempts.get(sessionId) ?? 0;
        if (!exists || this._sessionName || attempts >= AUTO_TITLE_MAX_ATTEMPTS) return;
        this.autoTitleAttempts.set(sessionId, attempts + 1);
        await this.generateTitle({ quiet: true });
      })
      .catch((error) => {
        // The automatic title must never surface as an error.
        console.warn(`[omp-web] could not title session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => { this.autoTitleInFlight = false; });
  }

  /**
   * Automatic naming DURING the first run (the TUI's timing, which the settle
   * path above cannot have): omp titles interactive sessions itself the moment
   * the first assistant reply starts, but wires that generator only for the
   * TUI — an `omp --mode rpc-ui` child never runs it, and no released omp has
   * a title-generation RPC. So when the first real agent run of a brand-new
   * session is dispatched, generate the name through omp's own auth gateway
   * (lib/omp/title-generator.ts) from the opening message and apply it
   * mid-run with `set_session_name` — the same apply the TUI's own generator
   * performs. Best-effort like the settle path: a failure (gateway, no title
   * model, an untitlable opener) leaves naming to the run's settle-time
   * quiet-`/rename` attempt, and the same web setting gates both. Local-host
   * only: the gateway reads THIS machine's omp config and credentials, so a
   * remote session's title stays with the generator running on its machine.
   */
  private maybeAutoTitleDuringFirstRun(command: Record<string, unknown>): void {
    if (this.earlyAutoTitleTried) return;
    this.earlyAutoTitleTried = true;
    const sessionId = this._sessionId;
    if (!sessionId || this._sessionName || this.autoTitleInFlight) return;
    // Brand-new web sessions only — a resumed session may already carry a
    // stored title, and naming the opener of an old conversation is wrong.
    if (this.recordedCwd !== null) return;
    if (this.host.id !== LOCAL_HOST_ID) return;
    if (!loadWebServerSettings().autoGenerateSessionTitles) return;
    const text = this.promptText(command, EARLY_TITLE_INPUT_MAX_CHARS);
    // A slash prompt is a command, not a task: the wand's `/rename` run (and
    // any other native slash command) must never be named FROM its own text —
    // that title comes from the history, via the settle path or the wand.
    if (!text || text.startsWith("/")) return;
    // The native generator's own gates (`eE` / `wRt`): a bare greeting or a
    // pure "look at this [Image #1]" carries nothing to name.
    if (isLowSignalOpener(text) || isWeakPointerOpener(text)) return;
    const attempts = this.autoTitleAttempts.get(sessionId) ?? 0;
    if (attempts >= AUTO_TITLE_MAX_ATTEMPTS) return;
    this.autoTitleAttempts.set(sessionId, attempts + 1);
    // Held across generation so the settle path cannot race a quiet `/rename`
    // against this attempt and land a second title over the first.
    this.autoTitleInFlight = true;
    void this.generateAndApplyOpenerTitle(sessionId, text)
      .catch((error) => {
        // Like the settle path, an automatic title never surfaces as an error.
        console.warn(`[omp-web] could not title session ${sessionId} at its first run: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.autoTitleInFlight = false;
        // A run may have settled while this attempt was in flight (its settle
        // hook skipped, this flag was held). Hand the naming back to the
        // settle path when the early attempt produced nothing.
        if (!this._sessionName) this.maybeAutoTitleOnStart();
      });
  }

  /** Name the opener with omp's own gateway models and apply the result to
   *  the live child. Anything that moved on meanwhile — a dying child, a
   *  restart, a history edit, a session-id change, a title that arrived from
   *  elsewhere — drops the apply: naming the wrong conversation is worse
   *  than waiting for the settle path's. */
  private async generateAndApplyOpenerTitle(sessionId: string, text: string): Promise<void> {
    let sessionModel: string | null = null;
    try {
      const state = await this.getStateWithTimeout();
      if (state.model?.provider && state.model.id) sessionModel = `${state.model.provider}/${state.model.id}`;
    } catch {
      // The role chain still names the session without the session model.
    }
    let generator: "fork" | "tiny" | undefined;
    try {
      generator = readNativeSettings().settings.title?.generator;
    } catch {
      // An unreadable config file keeps the native default chain order.
    }
    const generated = await generateOpenerTitle({
      text,
      modelChain: buildTitleModelChain({ sessionModel, generator }),
    });
    if (!generated) return;
    if (!this.isAlive() || this.restarting || this.historyEditInFlight) return;
    if (this._sessionId !== sessionId || this._sessionName) return;
    // `set_session_name` appends a title entry — the same history-mutation
    // fence `generateTitle()` wraps its own sends in.
    this.historyMutationPendingCount += 1;
    try {
      await this.proc.sendCommand({ type: "set_session_name", name: generated.title }, GENERATE_TITLE_TIMEOUT_MS);
    } finally {
      this.historyMutationPendingCount -= 1;
    }
    this.adoptSessionName(generated.title);
  }

  private async readSessionName(): Promise<string | null> {
    const state = await this.getStateWithTimeout();
    const name = typeof state.sessionName === "string" ? state.sessionName.trim() : "";
    // get_state on this omp build carries no sessionName; the frame-cached
    // title (updated by `session_info_update`) is the local source of truth.
    return name || (this._sessionName?.trim() || null);
  }

  private adoptSessionName(title: string): void {
    this._sessionName = title;
    this.invalidateSessionLists();
    notifyRunningChange({ refreshSessionList: true });
    // omp reports the new title before rewriting the file's fixed-width title
    // slot, so the sidebar refresh signalled above can win the race and
    // re-cache the OLD title for the whole list-cache TTL. Re-signal once the
    // slot actually carries it.
    this.signalWhenSessionTitleLands(title);
  }

  /** Re-read identity after omp reported that it moved this session to a new file. */
  private async followSessionMove(): Promise<void> {
    this.sessionMovePending = true;
    try {
      const state = await this.getStateWithTimeout();
      if (this._alive) this.applyIdentity(state);
    } catch {
      // The next get_state-driven refresh still applies the pending move.
    } finally {
      // A persistence warning that is not a move changes no identity; do not
      // let it mask a later genuine session switch.
      if (this.sessionMovePending && this._alive) this.sessionMovePending = false;
      notifyRunningChange({ refreshSessionList: true });
    }
  }

  handleProcessExit(
    { code, signal, stderrTail }: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string },
    sourceProc: RpcProcess = this.proc,
  ): void {
    // A restart disposes the old child on purpose — not a crash.
    if (!this._alive || sourceProc === this.expectedExitProc) return;
    // The shared host stopped it on purpose (abandoned, idle, another server's request): not a crash.
    const planned = this.hostOwnedLifecycle ? sourceProc.transport?.stopReason : undefined;
    if (planned) {
      if (this.streaming || this.promptRunning) this.emit({ type: "agent_end", isTerminal: true, messages: [] });
      this.destroy(`host-${planned}`);
      return;
    }
    const detail = (stderrTail.trim().split("\n").pop() ?? "").slice(-500);
    const status = signal ? `signal ${signal}` : `code ${code ?? "null"}`;
    recordRpcFailure(`omp process exited unexpectedly (${status})${detail ? `: ${detail}` : ""}`);
    // Spec Rules → Reattach: a run whose child vanished while its host link was
    // down starts again on that host, like a local run after a restart.
    const resume: InterruptibleSession | null = !this.hostOwnedLifecycle && sourceProc.transport?.lost === true && this._sessionId && (this.streaming || this.promptRunning)
      ? { id: this._sessionId, advisor: this.advisorSpawned, hostId: this.host.id }
      : null;
    // Recorded before destroy(): its running-change broadcast must carry the
    // record so sidebars that missed the notice below still see the exit.
    if (this._sessionId) getExitedMap().set(this._sessionId, { id: this._sessionId, cwd: this.cwd, ...(this.host.id === LOCAL_HOST_ID ? {} : { hostId: this.host.id }), at: Date.now(), code, signal, detail });
    this.emit({
      type: "notice",
      level: "error",
      message: `The omp process for this session exited unexpectedly (${status})${detail ? `: ${detail}` : "."}`,
    });
    // Terminal agent_end so a client mid-stream stops spinning immediately
    // instead of waiting for the reconcile poll.
    if (this.streaming || this.promptRunning) this.emit({ type: "agent_end", isTerminal: true, messages: [] });
    if (this.streaming || this.promptRunning || this.unsettled) {
      this.publishNotifications({ type: "process_exit", detail: detail || status });
    }
    this.destroy();
    if (resume && loadWebServerSettings().autoResumeSessions) void resumeSession(resume);
  }

  private publishNotifications(frame: Record<string, unknown>): void {
    const session = {
      sessionId: this._sessionId,
      sessionName: this._sessionName || this.cwd.split(/[\\/]/).filter(Boolean).pop() || null,
    };
    const notifications = this.detectNotification(frame, session);
    if (this.hostOwnedLifecycle && !isNotifier(this.host.id)) return;
    for (const notification of notifications) {
      // Remember the id it is published under: a later move changes
      // `_sessionId`, and the retraction must still name the same tag.
      if (notification.type === "input" && notification.requestId) {
        this.inputNotificationSessions.set(notification.requestId, notification.sessionId);
      }
      publishNotification(this.movedFromIds.length ? { ...notification, aliases: this.movedFromIds } : notification);
    }
  }

  private handleFrame(frame: RpcFrame, sourceProc: RpcProcess = this.proc): void {
    this.resetIdleTimer();
    this.noteChildProgress(frame.type);
    const event = frame;
    if (event.type === PEER_MESSAGE_FRAME) {
      this.peerMessageCommands += 1;
      return;
    }
    if (event.type === PEER_PROMPT_OUTCOME_FRAME) {
      // Another server's prompt ended: only the notification detector reads it (that server owns the prompt's state).
      const { t: type, ...outcome } = isRecord(event.outcome) ? event.outcome : {};
      if (type === "prompt_result") this.publishNotifications({ ...outcome, type });
      else if (type === "prompt_error") this.publishNotifications({ ...outcome, type, errorMessage: typeof outcome.error === "string" ? outcome.error : "Prompt failed" });
      return;
    }
    if (this.hostOwnedLifecycle && (event.type === "host_tool_call" || event.type === "host_uri_request") && typeof event.id === "string") {
      const key = `${event.type}:${event.id}`;
      if (this.deliveredCallbacks.has(key)) return;
      this.deliveredCallbacks.add(key);
      // Only the read-only listing and the idempotent GitHub tools run again (handled below); anything else may already have run.
      if (this.replaying && !(event.type === "host_tool_call" && typeof event.toolName === "string" && (event.toolName === "list_sessions" || GITHUB_REPLAY_SAFE_TOOLS.has(event.toolName)))) {
        this.proc.sendFrame(event.type === "host_tool_call"
          ? { type: "host_tool_result", id: event.id, isError: true, result: { content: [{ type: "text", text: unknownOutcome(event.toolName) }] } }
          : { type: "host_uri_result", id: event.id, isError: true, error: AGENT_TOOL_UNKNOWN_OUTCOME });
        return;
      }
    }
    if (event.type === "goal_updated") {
      this._goalStatus = readGoalStatus(event);
    }
    let refreshSessionList = false;

    switch (event.type) {
      case "command_output": {
        // `/mcp list` is a local OMP command. Capture its authoritative text for
        // Settings instead of adding an invisible command to the chat stream.
        const waiter = this.mcpListWaiter;
        if (waiter && typeof event.text === "string") {
          clearTimeout(waiter.timer);
          this.mcpListWaiter = null;
          waiter.resolve(event.text);
          notifyRunningChange();
          return;
        }
        // The output of a timed-out /mcp command, arriving late. Swallow it
        // (and consume the suppression: one command_output frame is the whole
        // output, matching the waiter contract) instead of leaking a Settings
        // command's output into the chat stream. A retry cannot be running
        // while this flag is set, so this frame is the orphan's, not the
        // retry's — a fresh runMcpCommand never clears the flag.
        if (this.mcpListOutputDiscarded) {
          this.mcpListOutputDiscarded = false;
          return;
        }
        // The web's `/rename` (title generation): the run's echo stays out
        // of the chat, and its failure text settles generateTitle's poll early.
        // Checked before the time-windowed quiet-rename guard below so the
        // failure line still raises `renameRunFailed` for the polling loop.
        if (this.renameOutputPending) {
          this.renameOutputPending = false;
          const output = typeof event.text === "string" ? event.text.toLowerCase() : "";
          if (output.includes("could not generate a session title")) this.renameRunFailed = true;
          return;
        }
        // The output of a background `/rename` (see autoTitle) is not chat content.
        // The window also covers echoes that arrive after generateTitle's poll
        // has already read the new title and cleared renameOutputPending.
        if (Date.now() < this.quietRenameUntil && typeof event.text === "string" && RENAME_OUTPUT_RE.test(event.text)) {
          this.quietRenameUntil = 0;
          return;
        }
        break;
      }
      case "agent_start":
        this.unsettled = true;
        // Record the run's origin before promptRunning is set: a goal wake or
        // an async resume starts with no host prompt awaiting its start.
        this._hostRun = this.awaitingAgentStart || this.promptDispatchPendingCount > 0;
        this.promptRunning = true;
        this.streaming = true;
        this.awaitingAgentStart = false;
        this.awaitingAgentStartDeadline = 0;
        // A turn that resumes an async continuation (the previous agent_end
        // was non-terminal, e.g. a background job just finished) is not a
        // fresh user-prompt completion.
        this._continuationRun = this.continuationPending;
        this.continuationPending = false;
        // A completion still held back from the previous run fires now
        // rather than being dropped: its `session_settled` never arrived.
        if (this._completionPending || this._completionDeferred) {
          this._completionPending = false;
          this._completionDeferred = false;
          dispatchChatEvent("conversation_completed", this.chatEventPayload({ type: "session_settled", settled: true }));
        }
        // A new run starting means the interrupted turn's end has either
        // been consumed already or was a no-op abort (nothing to interrupt).
        this._interruptEndPending = false;
        // The session file can appear just after the prompt acknowledgement.
        // Invalidate and signal the sidebar now rather than waiting for the
        // agent's first reply or terminal event.
        this.invalidateSessionLists();
        refreshSessionList = true;
        // If the file is not on disk yet, the sidebar refresh above may walk
        // the sessions dir before it exists — and the mtime-keyed walk cache
        // then stays stale (NTFS does not bump the sessions-root mtime for
        // files added inside a project subdirectory), hiding the running
        // session from the list until the next invalidation (agent_end).
        // Re-signal once the file actually lands.
        if (this._sessionFile) {
          void this.host.sessionFileExists(this._sessionFile).then((exists) => {
            if (!exists && this._alive) this.signalWhenSessionFileAppears();
          }, () => {});
        }
        // Chat event action: user_prompt_sent (one per submitted prompt).
        dispatchChatEvent("user_prompt_sent", this.chatEventPayload());
        this.armStallWatchdog();
        break;
      case "agent_end":
        if (event.isTerminal !== false) {
          // A server dialog belongs to a tool call of this run; nobody can answer it after the run.
          this.dropServerUiRequests();
          // Held-back progress must land before the run's end, never after it.
          this.subagentStream.flushAll();
          this.streaming = false;
          this.promptRunning = false;
          this.awaitingAgentStart = false;
          this.awaitingAgentStartDeadline = 0;
          this.continuationPending = false;
          this.invalidateSessionLists();
          clearChatActionRunState(this._sessionId);
          // A finished run's todo baseline is stale for the next prompt.
          this._todoPhases = null;
          this.clearStallWatchdog();
          // An interrupted turn also ends with a terminal agent_end (probe:
          // stopReason null — indistinguishable from a real completion), but
          // it is not a completion: conversation_interrupted already fired
          // from the abort command. Skip the completion dispatch for it.
          const wasInterrupted = this._interruptEndPending;
          this._interruptEndPending = false;
          // A resume turn (after a background job finishes) closes the job,
          // not the conversation — no conversation_completed for it.
          const wasContinuation = this._continuationRun;
          this._continuationRun = false;
          if (!wasInterrupted && !wasContinuation) {
            // The decision moves to the `prompt_result` frame that follows
            // (next tick): it carries whether the session has settled.
            this._completionPending = true;
          }
        } else {
          // The turn is paused for an async continuation (e.g. a
          // backgrounded bash job); it resumes with a later agent_start.
          this.continuationPending = true;
        }
        break;
      case "queue_update":
        this.nativeQueuedMessages = event;
        break;

      case "prompt_result":
        // Terminal per-prompt outcome (omp >= 18.3.1; also sent for
        // local-only slash commands with agentInvoked:false). For agent
        // runs this decides the completion held at agent_end:
        // `sessionSettled:false` (omp >= 18.5) means background work can
        // still wake the session, so the dispatch waits for the
        // `session_settled` frame instead.
        if (event.agentInvoked === true) {
          const wasPending = this._completionPending;
          this._completionPending = false;
          if (wasPending && event.status !== "aborted") {
            if (event.sessionSettled === false) this._completionDeferred = true;
            // Chat event action: conversation_completed (the same signal the
            // built-in completion notification uses).
            else {
              dispatchChatEvent("conversation_completed", this.chatEventPayload({ type: "prompt_result", settled: true }));
              this.maybeAutoTitleOnStart();
            }
          }
        }
        // Local-only prompt (builtin/extension slash command) — no agent run.
        this.promptRunning = false;
        this.awaitingAgentStart = false;
        this.awaitingAgentStartDeadline = 0;
        break;
      case "session_settled":
        this.unsettled = false;
        this.deliveredCallbacks.clear();
        // Each run's end may lift the taint, so a user who only sends during runs is not stuck with it.
        if (this.hasPendingMessageCommands()) {
          void this.clearMessageProofTaintIfSettled().catch((error) => {
            console.warn(`[omp-web] could not read whether session ${this._sessionId} settled: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        this.clearStallWatchdog();
        // The session went quiet: nothing can wake it anymore (omp >= 18.5).
        // Releases a completion held back by an unsettled prompt_result.
        if (this._completionDeferred) {
          this._completionDeferred = false;
          dispatchChatEvent("conversation_completed", this.chatEventPayload({ type: "session_settled", settled: true }));
          this.maybeAutoTitleOnStart();
        }
        break;
      // omp >= 18.13.3 announces RPC `compact` / extension ctx.compact() with
      // manual_compaction_start/end. Mirror the compaction state (isCompacting
      // must be right for tabs that did not start it and for extension-driven
      // compactions); context_compacted keeps dispatching from the `compact`
      // command path only, so a manual compaction fires the chat-event action
      // exactly once.
      case "manual_compaction_start":
        this.compacting = true;
        break;
      case "manual_compaction_end":
        this.compacting = false;
        patchEstimatedTokensAfter(event.result);
        this.invalidateSessionLists();
        break;
      case "auto_compaction_start":
        this.compacting = true;
        break;
      case "auto_compaction_end":
        this.compacting = false;
        // Same patch the manual `compact` path applies — the client reads
        // event.result.estimatedTokensAfter for the banner.
        patchEstimatedTokensAfter(event.result);
        this.invalidateSessionLists();
        // Chat event action: context_compacted (a compaction finished).
        // Compaction is not a conversation turn — it emits no terminal
        // agent_end, so conversation_completed never fires for it.
        dispatchChatEvent("context_compacted", this.chatEventPayload());
        break;
      case "session_info_update":
        if (typeof event.title === "string") this._sessionName = event.title;
        this.invalidateSessionLists();
        refreshSessionList = true;
        break;
      case "prompt_error": {
        // An async prompt failure: terminal, no agent_end follows. Tabs and notifications read `errorMessage`.
        this.promptRunning = false;
        this.awaitingAgentStart = false;
        this.awaitingAgentStartDeadline = 0;
        const promptError = { ...event, errorMessage: typeof event.error === "string" ? event.error : "Prompt failed" };
        this.publishNotifications(promptError);
        this.emit(promptError);
        notifyRunningChange();
        return;
      }
      case "skill_diagnostics_update":
        this.emit({
          type: "skill_diagnostics_update",
          data: parseSkillDiagnosticsSnapshot(event.data),
        });
        notifyRunningChange();
        return;
      case "response": {
        // Unsolicited failed responses surface async prompt failures (omp
        // reuses the original command id after the immediate ack).
        if (event.success === false && event.command === "prompt") {
          this.promptRunning = false;
          this.awaitingAgentStart = false;
          this.awaitingAgentStartDeadline = 0;
          const promptError = {
            type: "prompt_error",
            errorMessage: (event.error as string) ?? "Prompt failed",
            ...(typeof event.code === "string" ? { errorCode: event.code } : {}),
            ...(typeof event.status === "number" || typeof event.status === "string" ? { errorStatus: event.status } : {}),
          };
          this.publishNotifications(promptError);
          this.emit(promptError);
          // Chat event action: provider_api_error (deduped per run against
          // the level:error notice frames; auto_retry_start is a retry, not
          // a failure — never dispatched here).
          dispatchChatEvent("provider_api_error", this.chatEventPayload());
          notifyRunningChange();
          return;
        }
        break;
      }
      case "notice": {
        if (event.source === "session-persistence") void this.followSessionMove();
        // level:error notices are the other provider_api_error source (e.g.
        // the model request failed and omp reported it as a notice instead of
        // a failed prompt response).
        if (event.level === "error") {
          dispatchChatEvent("provider_api_error", this.chatEventPayload());
        }
        break;
      }
      case "message_end": {
        // Completed message commit: the content-block discriminator
        // ({ type: "thinking" } / { type: "text" } entries in the content
        // array, verified against real session files) decides which chat
        // events fire. assistant_text fires for the final turn's text too —
        // intended per the plan.
        const message = event.message as { role?: string; content?: unknown } | undefined;
        if (message && typeof message === "object") {
          const content = Array.isArray(message.content) ? message.content : [];
          let hasThinking = false;
          let hasText = false;
          for (const block of content) {
            if (typeof block !== "object" || block === null) continue;
            const b = block as { type?: unknown; text?: unknown };
            if (b.type === "thinking") hasThinking = true;
            // A text block that is only whitespace (omp emits "\n" separator
            // blocks between turns) is not real assistant text — it must not
            // fire assistant_text.
            else if (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "") hasText = true;
          }
          if (hasThinking) dispatchChatEvent("thinking_completed", this.chatEventPayload());
          if (message.role === "assistant" && hasText) {
            // Capture the latest assistant text so $last_reply can be
            // substituted into event actions fired later in this run.
            const texts: string[] = [];
            for (const block of content) {
              if (typeof block === "object" && block !== null) {
                const b = block as { type?: unknown; text?: unknown };
                if (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "") texts.push(b.text);
              }
            }
            if (texts.length > 0) this._lastAssistantReply = texts.join("\n");
            dispatchChatEvent("assistant_text", this.chatEventPayload());
          }
        }
        break;
      }
      case "subagent_lifecycle": {
        // Terminal subagent statuses (completed/failed/aborted) are the
        // subagent_completed event; the client's parseSubagentLifecycle
        // uses the same statuses.
        const payload = event.payload as Record<string, unknown> | undefined;
        const status = typeof payload?.status === "string" ? payload.status : "";
        if (status === "completed" || status === "failed" || status === "aborted") {
          dispatchChatEvent("subagent_completed", this.chatEventPayload());
        }
        break;
      }
      case "tool_execution_end": {
        // A todo tool call mutates the todo list; the frame carries no
        // arguments (they are stringified JSON in the tool call), so diff the
        // authoritative get_state.todoPhases against the last snapshot to see
        // which tasks transitioned to completed (task_completed).
        if (event.toolName === "todo") {
          void (async () => {
            try {
              const state = await this.getStateWithTimeout();
              const phases = Array.isArray(state.todoPhases) ? state.todoPhases : [];
              if (taskCompletedDiff(this._todoPhases, phases)) {
                dispatchChatEvent("task_completed", this.chatEventPayload());
              }
              // Store unconditionally: a null baseline is recorded on the
              // first observation (e.g. right after op:"init") so init alone
              // never fires.
              this._todoPhases = phases;
            } catch {
              // get_state can time out; a missed diff only skips one event —
              // never throw into the frame loop.
            }
          })();
        }
        break;
      }
      case "tool_execution_start": {
        // Chat event action: question_asked — the assistant called the `ask`
        // tool (args: { i, questions: [{ id, question, options, … }] }), i.e.
        // it is asking the user something. The start frame is the only tool
        // frame carrying the call arguments (tool_execution_update repeats
        // them but _end carries the result), so the question text is read
        // here. Multiple questions are joined with newlines.
        if (event.toolName === "ask") {
          const args = typeof event.args === "object" && event.args !== null ? (event.args as Record<string, unknown>) : null;
          let question = "";
          if (args) {
            if (Array.isArray(args.questions)) {
              for (const q of args.questions) {
                if (typeof q === "object" && q !== null && typeof (q as Record<string, unknown>).question === "string") {
                  question = question ? `${question}\n${(q as Record<string, unknown>).question}` : String((q as Record<string, unknown>).question);
                }
              }
            }
            // Defensive fallback for a flat single-question shape.
            if (!question) {
              for (const key of ["question", "message", "prompt"]) {
                const v = args[key];
                if (typeof v === "string" && v.trim()) {
                  question = v;
                  break;
                }
              }
            }
          }
          dispatchChatEvent("question_asked", this.chatEventPayload({ type: "question_asked" }, question || undefined));
        }
        break;
      }
      case "ui_request":
        if (this.trackUiRequest(event)) {
          notifyRunningChange();
          return;
        }
        break;
      case "ui_end":
        this.settlePendingUiRequest(String(event.id));
        break;
      case "ui":
        this.trackPresentation(event);
        break;
      case "host_tool_call": {
        const id = typeof event.id === "string" ? event.id : "";
        const toolName = typeof event.toolName === "string" ? event.toolName : "";
        // Server-side agent tools (#275) are answered here, before any
        // browser routing, so they work with no tab open. A disabled gate
        // is an explicit error, not a silent hang and not a browser call.
        if (id && toolName && AGENT_TOOL_NAMES.has(toolName)) {
          // Independent pooled creations have durable native-request identity; other mutations stay unknown.
          if (this.replaying && toolName !== "list_sessions" && !GITHUB_REPLAY_SAFE_TOOLS.has(toolName) && (toolName !== "new_session" || !loadWebServerSettings().agentToolsEnabled)) {
            this.proc.sendFrame({
              type: "host_tool_result",
              id,
              isError: true,
              result: { content: [{ type: "text", text: unknownOutcome(toolName) }] },
            });
          } else if (loadWebServerSettings().agentToolsEnabled) {
            void this.answerServerAgentTool(event, sourceProc);
          } else {
            this.proc.sendFrame({
              type: "host_tool_result",
              id,
              isError: true,
              result: {
                content: [{
                  type: "text",
                  text: "Agent tools are disabled. Enable \"Agent tools\" in omp-web Settings (System) first.",
                }],
              },
            });
            this.emit({ type: "notice", level: "warning", message: `Rejected disabled agent tool: ${toolName}` });
          }
          return;
        }
        // Route REGISTERED host tools to an attached UI (the browser answers
        // via host_tool_result). With no tab on this session, hand the call to
        // any open omp-web tab (the user switched sessions mid-run). Otherwise
        // reject immediately so the agent never hangs on a tool nobody will
        // answer.
        if (id && toolName && (this.hostToolNames.has(toolName) || this.hostToolsUnknown)) {
          const ownTab = this.hasBrowserSubscribers();
          if (ownTab) {
            this.pendingHostTools.set(id, { event });
            this.emit(event);
            notifyRunningChange();
            return;
          }
          const otherTabs = getHostToolListeners();
          if (otherTabs.size > 0) {
            this.pendingHostTools.set(id, { event, crossSessionId: this.sessionId });
            const args = event.arguments && typeof event.arguments === "object" ? event.arguments as Record<string, unknown> : {};
            const call: CrossSessionHostToolCall = { sessionId: this.sessionId, hostId: this.host.id, cwd: this.cwd, id, toolName, arguments: args };
            for (const listener of otherTabs) {
              try { listener(call); } catch { /* ignore listener errors */ }
            }
            notifyRunningChange();
            return;
          }
          // Adopted with every tab gone with the old server: the next tab to attach answers it.
          if (this.hostToolsUnknown) {
            this.parkHostTool(id, event);
            notifyRunningChange();
            return;
          }
        }
        // Unregistered tool / no listener: reject (emits a notice) and do NOT
        // re-emit the frame — the UI must not answer a call nobody routed.
        this.rejectUnexpectedHostTool(event);
        return;
      }
      case "host_tool_cancel": {
        const targetId = typeof event.targetId === "string" ? event.targetId : "";
        this.serverToolCalls.get(targetId)?.abort();
        if (targetId && this.cancelPendingHostTool(targetId)) {
          notifyRunningChange();
          return;
        }
        break;
      }
      case "host_uri_request": {
        const id = typeof event.id === "string" ? event.id : "";
        const url = typeof event.url === "string" ? event.url : "";
        // Route registered schemes to an attached UI (the browser answers via
        // host_uri_result); unknown schemes / no listener are rejected so the
        // agent's read/write never hangs.
        const scheme = url.split(":")[0] ?? "";
        const operation = event.operation === "write" ? "write" : "read";
        const registered = this.hostUriSchemes.get(scheme);
        if (id && scheme && registered && (operation !== "write" || registered.writable) && this.hasBrowserSubscribers()) {
          this.pendingHostUris.set(id, event);
          this.emit(event);
          notifyRunningChange();
          return;
        }
        this.proc.sendFrame({
          type: "host_uri_result",
          id,
          isError: true,
          error: `URI scheme \"${scheme}\" is not registered by omp-web`,
        });
        return;
      }
      case "host_uri_cancel": {
        const targetId = typeof event.targetId === "string" ? event.targetId : "";
        if (targetId && this.pendingHostUris.delete(targetId)) {
          this.emit(event);
          notifyRunningChange();
          return;
        }
        break;
      }
    }

    this.publishNotifications(event);
    // Subagent frames are slimmed or held back (newest progress per child per second) before any tab sees them.
    if (!this.subagentStream.push(event)) this.emit(event);
    notifyRunningChange({ refreshSessionList });
  }

  /** Forget a pending dialog, its expiry timer and the id its notification was published under. */
  private forgetPendingUiRequest(id: string): void {
    const wasAsk = isAskRequest(this.pendingUiRequests.get(id));
    this.inputNotificationSessions.delete(id);
    // An answered or expired dialog no longer waits on the user: the sidebar follows.
    if (this.pendingUiRequests.delete(id)) notifyRunningChange();
    if (wasAsk && !this.isAwaitingAsk()) this.notifyAskClosed();
    const timer = this.uiExpiryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.uiExpiryTimers.delete(id);
    }
  }

  /**
   * A pending dialog is settled (answered, cancelled, expired or its child is
   * gone): forget it and retract the `input` notification it produced, so no
   * other tab or device keeps offering an answer to a question that is gone.
   *
   * `forgotten` is the same for a dialog this server only *dropped*: a resync
   * lost it, and the frames the host replays can restore the very same request
   * id. The notification is retracted now (nothing on screen may keep offering
   * an answer to a question this server no longer holds), but the retraction is
   * temporary, so a replay of that request announces and pushes it again
   * instead of being suppressed for the retraction TTL.
   */
  private settlePendingUiRequest(id: string, reason: "settled" | "forgotten" = "settled"): boolean {
    if (!this.pendingUiRequests.has(id)) return false;
    // Read before forgetting: the tag is the one the notification went out with.
    const publishedSession = this.inputNotificationSessions.get(id);
    this.forgetPendingUiRequest(id);
    // One server publishes a notification and its retraction: a former
    // notifier must not close what the elected one still owns.
    if (publishedSession && (!this.hostOwnedLifecycle || isNotifier(this.host.id))) {
      if (reason === "forgotten") publishNotificationForgotten(publishedSession, id);
      else publishNotificationDismiss(publishedSession, id);
    }
    return true;
  }

  /**
   * Answer a blocking dialog from a notification action. The answer is checked
   * against the pending dialog first (a select takes one of its own options, a
   * confirm takes a confirmation, an ask takes answers), then it goes through
   * the same `ui_response` command the desktop dialog sends: that path resolves
   * a server-owned confirm and applies the offline/restarting gate, so an
   * answer is never reported when it could not be delivered.
   */
  async answerExtensionUiRequest(id: string, response: ExtensionUiResponse): Promise<"answered" | "alreadySettled"> {
    const pending = this.pendingUiRequests.get(id);
    if (!pending) return "alreadySettled";
    const method = typeof pending.method === "string" ? pending.method : "";
    // Some requests are stored as pending only so they are replayed; omp
    // registers no resolver for them, so an "answer" would be dropped there
    // while this server reported success and retracted the notification.
    if (!DIALOG_UI_METHODS.has(method)) {
      throw new WebRpcError("This request does not take an answer", "invalid_dialog_answer");
    }
    // Keep the route in step with what the notification promised: a dialog the
    // push had to omit (over-long confirm message, ask question or title, an
    // oversized payload) is not answerable through the notification route.
    if (!isNotificationAnswerable(pending)) {
      throw new WebRpcError("This dialog cannot be answered from a notification", "invalid_dialog_answer");
    }
    await this.send(uiResponseCommand(pending, response));
    return "answered";
  }

  private clearPendingUiRequests(): void {
    this.dropServerUiRequests();
    for (const timer of this.uiExpiryTimers.values()) clearTimeout(timer);
    this.uiExpiryTimers.clear();
    // The child is going away (restart, destroy, process exit): every dialog it
    // waited on is settled, and its notification must not outlive it.
    for (const id of [...this.pendingUiRequests.keys()]) this.settlePendingUiRequest(id);
  }

  /** Settle every server dialog as declined and close it in attached tabs. */
  private dropServerUiRequests(): void {
    for (const [id, resolve] of this.serverUiRequests) {
      this.serverUiRequests.delete(id);
      this.settlePendingUiRequest(id);
      this.emit({ type: "ui_end", id });
      resolve(false);
    }
  }

  /**
   * Ask this session's user to confirm, as an omp dialog would: same tabs,
   * replay and input-needed notification. Resolves false when declined, when
   * the run ends, or when the session stops.
   */
  confirmFromServer(title: string, payload?: AgentConfirmPayload, signal?: AbortSignal): Promise<boolean> {
    if (!this._alive || signal?.aborted) return Promise.resolve(false);
    const id = `omp-web:${randomUUID()}`;
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const finish = (confirmed: boolean) => {
      signal?.removeEventListener("abort", abort);
      resolve(confirmed);
    };
    const abort = () => {
      if (!this.serverUiRequests.delete(id)) return;
      this.settlePendingUiRequest(id);
      this.emit({ type: "ui_end", id });
      finish(false);
    };
    this.serverUiRequests.set(id, finish);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else this.handleFrame({ type: "ui_request", id, method: "confirm", args: [title, ""], ...(payload ? { serverPayload: payload } : {}) });
    return promise;
  }

  /** Records a runner dialog as pending; true when it was answered here (auto-approve) and must not reach the browser. */
  private trackUiRequest(event: UnsequencedAgentEvent): boolean {
    const id = String(event.id);
    if (!this.serverUiRequests.has(id) && "serverPayload" in event) delete event.serverPayload;
    const args = Array.isArray(event.args) ? event.args : [];
    if (this.host.autoApproveExtension()) {
      // Only tool approvals and the “Allow tool: <name>” confirmation are covered.
      // Other extension prompts, including login/editor confirmations, remain interactive.
      const value = event.method === "approve" ? "once"
        : event.method === "confirm" && typeof args[0] === "string" && /^allow tool\s*:/i.test(args[0]) ? true
        : undefined;
      if (value !== undefined) {
        this.forgetPendingUiRequest(id);
        this.proc.sendFrame({ type: "ui_response", id: event.id, value });
        return true;
      }
    }
    // Pending until answered or ended (replayed to newly-attached SSE listeners so dialogs survive reconnects).
    this.forgetPendingUiRequest(id);
    // The dialog options are the last positional argument: (questions|html|prompt, options) or (title, x, options).
    const options = args[event.method === "askDialog" || event.method === "formDialog" || event.method === "approve" ? 1 : 2];
    const timeout = isRecord(options) && typeof options.timeout === "number" ? options.timeout : undefined;
    if (timeout && timeout > 0) {
      event.expiresAt = Date.now() + timeout;
      const timer = setTimeout(() => this.settlePendingUiRequest(id), timeout);
      timer.unref?.();
      this.uiExpiryTimers.set(id, timer);
    }
    this.pendingUiRequests.set(id, event);
    return false;
  }

  /** Keeps the extension status/widget state a newly attached tab is sent. */
  private trackPresentation(event: UnsequencedAgentEvent): void {
    const method = event.method;
    if (method === "setStatus") {
      const key = event.statusKey as string;
      const text = event.statusText as string | undefined;
      if (text === undefined) this.extensionStatuses.delete(key);
      else this.extensionStatuses.set(key, text);
    } else if (method === "setWidget") {
      const key = event.widgetKey as string;
      const lines = event.widgetLines as string[] | undefined;
      if (lines === undefined) {
        this.extensionWidgets.delete(key);
      } else {
        this.extensionWidgets.set(key, {
          key,
          lines,
          placement: (event.widgetPlacement as "aboveEditor" | "belowEditor" | undefined) ?? "aboveEditor",
        });
      }
    }
  }

  /**
   * Settle a host_tool_call the UI did not register (or arrived with no
   * attached listener) with an explicit error so its agent turn cannot hang
   * forever waiting for a response. Registered host tools are routed to
   * listeners in handleFrame (see the host_tool_call case).
   */
  private rejectUnexpectedHostTool(event: AgentEvent): void {
    const id = typeof event.id === "string" ? event.id : "";
    if (!id) return;
    const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
    this.proc.sendFrame({
      type: "host_tool_result",
      id,
      isError: true,
      result: {
        content: [{
          type: "text",
          text: `Host tool \"${toolName}\" is not available in omp-web. Use OMP's built-in tools within the selected workspace.`,
        }],
      },
    });
    this.emit({ type: "notice", level: "warning", message: `Rejected unavailable host tool: ${toolName}` });
  }

  /** Withdraw the browser operation using the identity under which it was delivered. */
  private cancelPendingHostTool(id: string): boolean {
    const pending = this.pendingHostTools.get(id);
    if (!pending) return false;
    this.pendingHostTools.delete(id);
    this.unparkHostTool(id);
    const event = { type: "host_tool_cancel", targetId: id };
    this.emit(event);
    if (pending.crossSessionId !== undefined) {
      for (const listener of getHostToolListeners()) {
        try { listener({ type: "host_tool_cancel", targetId: id, sessionId: pending.crossSessionId }); } catch { /* ignore listener errors */ }
      }
    }
    return true;
  }

  /**
   * Reject outstanding host tool calls (browser disconnected / destroy): "own" ones went to this session's
   * stream, "cross" ones to other open tabs (see subscribeHostToolCalls).
   */
  private rejectPendingHostTools(message: string, which: "all" | "own" | "cross" = "all"): void {
    for (const [id, pending] of this.pendingHostTools) {
      const cross = pending.crossSessionId !== undefined;
      if ((which === "own" && cross) || (which === "cross" && !cross)) continue;
      // No tab ever received it: its own deadline settles it (see parkHostTool).
      if (which === "own" && this.parkedHostTools.has(id)) continue;
      this.cancelPendingHostTool(id);
      this.proc.sendFrame({
        type: "host_tool_result",
        id,
        isError: true,
        result: { content: [{ type: "text", text: message }] },
      });
    }
  }

  /**
   * Hold an own host call no tab can answer yet (adopted: every tab went with
   * the old server) for the next tab to attach (see onEvent). If none attaches
   * within the disconnect window it is settled, so the agent never waits forever.
   */
  private parkHostTool(id: string, event: UnsequencedAgentEvent): void {
    this.pendingHostTools.set(id, { event });
    const timer = setTimeout(() => {
      this.parkedHostTools.delete(id);
      if (!this.pendingHostTools.delete(id)) return;
      this.proc.sendFrame({
        type: "host_tool_result",
        id,
        isError: true,
        result: { content: [{ type: "text", text: "No omp-web tab reconnected to answer this host tool" }] },
      });
      notifyRunningChange();
    }, this.disconnectDestroyMs);
    timer.unref?.();
    this.parkedHostTools.set(id, timer);
  }

  private unparkHostTool(id: string): void {
    clearTimeout(this.parkedHostTools.get(id));
    this.parkedHostTools.delete(id);
  }

  /** The last other tab left: settle calls routed to other tabs. */
  rejectCrossSessionHostTools(): void {
    this.rejectPendingHostTools("The web UI disconnected while the agent was waiting for this host tool", "cross");
  }

  /** Reject every outstanding host URI request (browser disconnected / destroy). */
  private rejectPendingHostUris(message: string): void {
    for (const id of this.pendingHostUris.keys()) {
      this.proc.sendFrame({
        type: "host_uri_result",
        id,
        isError: true,
        error: message,
      });
    }
    this.pendingHostUris.clear();
  }

  private emit(nativeEvent: UnsequencedAgentEvent): void {
    // A discarded /mcp list output is swallowed in handleFrame, but the flag
    // itself also clears here, at the next prompt boundary: in stream order
    // the child emits any output it still owes for the timed-out command
    // before starting another prompt, so past this boundary the flag can only
    // be stale — and leaving it set would swallow a later genuine
    // command_output. This is what unblocks a retry when the orphan never
    // arrives at all.
    if (
      nativeEvent.type === "agent_start" ||
      nativeEvent.type === "agent_end" ||
      nativeEvent.type === "prompt_result" ||
      nativeEvent.type === "prompt_error"
    ) {
      this.mcpListOutputDiscarded = false;
    }
    // Tool-result images go out (and into the replay snapshot) as media URLs:
    // big screenshots must never sit in the browser's chat state as base64.
    const event = eventWithToolResultImageUrls(nativeEvent);
    // `web` belongs to this wrapper, never to native/extension-supplied frames.
    // Strip it before caching tool snapshots as well as before wire emission.
    delete event.web;
    switch (event.type) {
      case "agent_start":
        this.responseObserved = false;
        this.responseRunActive = true;
        this.clearLiveSnapshots();
        break;
      case "agent_end":
        if (event.isTerminal === false) break;
        this.responseRunActive = false;
        this.streaming = false;
        this.promptRunning = false;
        this.compacting = false;
        this.clearLiveSnapshots();
        this.resumeDeltaUpdates();
        break;
      case "prompt_error":
      case "prompt_result":
        this.responseRunActive = false;
        this.streaming = false;
        this.compacting = false;
        this.promptRunning = false;
        this.clearLiveSnapshots();
        this.resumeDeltaUpdates();
        break;
      case "message_start":
      case "message_update": {
        let message = event.message as Partial<AgentMessage> | undefined;
        const messageId = typeof event.messageId === "string" ? event.messageId : null;
        if (isDeltaUpdate(event)) {
          const base = messageId === null ? undefined : this.openMessages.get(messageId);
          const rebuilt = applyMessageDelta(base, event.assistantMessageEvent);
          // Never forward a delta nobody can apply: tabs get the message again from omp's full updates.
          if (!rebuilt) {
            this.loseDeltaBase(base !== undefined);
            return;
          }
          message = rebuilt;
        }
        // Daemon snapshots are ordered delta bases (including partialJson); legacy full updates are not.
        if (messageId !== null && message?.role === "assistant") {
          if (this.hostOwnedLifecycle || event.type === "message_start" || isDeltaUpdate(event)) this.openMessages.set(messageId, message);
          else this.openMessages.delete(messageId);
        }
        if (message && message.role !== "user") {
          this.streamingMessage = message;
          this.streamingMessageId = messageId;
        }
        if (this.responseRunActive && hasVisibleAssistantContent(message)) this.responseObserved = true;
        break;
      }
      case "message_end": {
        const message = event.message as Partial<AgentMessage> | undefined;
        if (this.responseRunActive && hasVisibleAssistantContent(message)) this.responseObserved = true;
        if (typeof event.messageId === "string") this.openMessages.delete(event.messageId);
        if (message?.role && message.role === this.streamingMessage?.role) {
          this.streamingMessage = null;
          this.streamingMessageId = null;
        }
        if (message?.role === "toolResult" && message.toolCallId) this.endTool(message.toolCallId);
        if (message?.role === "assistant") this.resumeDeltaUpdates();
        break;
      }
      case "tool_execution_start":
      case "tool_execution_update":
        if (typeof event.toolCallId !== "string") break;
        // A start is always a new execution, even of a reused id. A returned call's updates are stale: its row
        // shows the committed result, so tabs and the snapshot both drop them (a tab would show it running again).
        // shortcut: a wrapper adopted after a server restart never saw the ends and still passes those updates; filter against committed results if adopted chats show them.
        if (event.type === "tool_execution_start") this.endedToolCalls.delete(event.toolCallId);
        else if (this.endedToolCalls.has(event.toolCallId)) return;
        this.liveToolEvents.set(event.toolCallId, {
          ...this.liveToolEvents.get(event.toolCallId),
          ...event,
          type: event.type,
          toolCallId: event.toolCallId,
        } as SessionLiveToolEvent);
        break;
      case "tool_execution_end":
        if (typeof event.toolCallId === "string") this.endTool(event.toolCallId);
        break;
    }
    event.web = { streamId: this.streamId, sequence: ++this.streamSequence };
    this.dispatchToListeners(event);
  }

  private dispatchToListeners(event: AgentEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // A throwing subscriber (SSE encode failure, UI handler bug) must not
        // starve the remaining subscribers — same isolation RpcProcess and
        // notifyRunningChange apply to their listener sets.
      }
    }
    for (const tap of globalThis.__ompFrameTaps ?? []) {
      try {
        tap(this, event as AgentEvent);
      } catch {
        // Same isolation as the listeners above.
      }
    }
  }
  /** Best-effort display name: the in-memory name (session_info_update /
   *  set_session_name) first, else the session file's display title (title
   *  slot, auto/task summary, or the first-message fallback that the
   *  session list already shows). omp's get_state carries no sessionName
   *  and the title slot is frequently empty — the client's auto-namer runs
   *  only after conversation_completed — so without the file fallback
   *  $session_name would be empty for most sessions. */
  private resolveSessionName(): string | undefined {
    if (this._sessionName) return this._sessionName;
    if (!this._sessionFile) return undefined;
    try {
      const info = scanSessionInfo(this._sessionFile, false);
      return sanitizeSessionTitle(info?.title);
    } catch {
      return undefined;
    }
  }

  /** Invalidate session-list metadata plus ONLY this session's parse caches
   * when the file path is known, else fall back to the full invalidation.
   * Use this on the hot event paths (agent_end, auto_compaction_end,
   * session_info_update, …) so a busy session does not flush every other
   * open session's parsed-entry cache. List metadata (sidebar order/counts)
   * still always refreshes. Local sessions keep the fork's combined sweep
   * (list TTL + walk cache); remote sessions ask their host. */
  private invalidateSessionLists(): void {
    if (this.host.id === LOCAL_HOST_ID) invalidateSessionListCache();
    this.host.invalidateSessionLists(this._sessionFile || undefined);
    invalidateHostSessionList(this.host.id);
  }

  /** Build the payload handed to the chat-event dispatcher: the session id,
   *  its display name (notification defaults), and a per-session frame
   *  relay (the notification executor uses it to reach the session's own
   *  SSE stream; it returns how many listeners received the frame). */
  private chatEventPayload(frame?: Record<string, unknown>, question?: string): ChatEventPayload {
    const payload: ChatEventPayload = { sessionId: this._sessionId };
    const sessionName = this.resolveSessionName();
    if (sessionName) payload.sessionName = sessionName;
    if (this._lastAssistantReply) payload.lastAssistantReply = this._lastAssistantReply;
    if (question) payload.question = question;
    if (frame) {
      payload.emitToSession = (f) => {
        let count = 0;
        for (const l of this.listeners) {
          try {
            l(f as AgentEvent);
            count += 1;
          } catch {
            // A throwing subscriber must not block the other streams.
          }
        }
        return count;
      };
    }
    return payload;
  }


  private sessionFileSignalTimer: NodeJS.Timeout | null = null;

  /** Poll briefly for the session file to appear after agent_start, then
   *  invalidate the session-list caches and re-signal the sidebar so the
   *  running session shows up even though the file landed after the first
   *  refresh (see the agent_start case). Bounded (max ~10s) and stops on
   *  destroy. */
  private signalWhenSessionFileAppears(): void {
    if (this.sessionFileSignalTimer) return;
    let attempts = 0;
    const check = () => {
      const sessionFile = this._sessionFile;
      if (!this._alive || !sessionFile) {
        this.sessionFileSignalTimer = null;
        return;
      }
      // The fired handle stays set across the async check so a re-entrant
      // call cannot start a second poll; destroy() still clears it.
      void this.host.sessionFileExists(sessionFile).then((exists) => {
        if (!this._alive) return;
        this.sessionFileSignalTimer = null;
        if (!exists) {
          attempts += 1;
          if (attempts < 40) {
            this.sessionFileSignalTimer = setTimeout(check, 250);
          }
          return;
        }
        this.invalidateSessionLists();
        notifyRunningChange({ refreshSessionList: true });
      }, () => {
        this.sessionFileSignalTimer = null;
      });
    };
    this.sessionFileSignalTimer = setTimeout(check, 250);
  }

  private sessionTitleSignalTimer: NodeJS.Timeout | null = null;

  /** omp generates/adopts a title before rewriting the file's fixed-width
   *  title slot, so a sidebar refresh that wins the race reads — and the
   *  30s list cache re-caches — the OLD title, leaving the row stale until
   *  a page reload. Poll (250ms steps, max ~5s) until the on-disk slot
   *  carries the adopted title, then invalidate + re-signal the sidebar;
   *  on timeout still invalidate once so the next refresh converges. */
  private signalWhenSessionTitleLands(title: string): void {
    if (this.sessionTitleSignalTimer) clearTimeout(this.sessionTitleSignalTimer);
    const wanted = sanitizeSessionTitle(title);
    let attempts = 0;
    const check = () => {
      this.sessionTitleSignalTimer = null;
      if (!this._alive || !this._sessionFile) return;
      const onDisk = sanitizeSessionTitle(scanSessionInfo(this._sessionFile, false)?.title);
      if (onDisk === wanted || attempts >= 20) {
        this.invalidateSessionLists();
        notifyRunningChange({ refreshSessionList: true });
        return;
      }
      attempts += 1;
      this.sessionTitleSignalTimer = setTimeout(check, 250);
    };
    this.sessionTitleSignalTimer = setTimeout(check, 250);
  }

  // ---------------------------------------------------------------------
  // Wedged-run watchdog (see STALL_CHECK_MS doc)
  // ---------------------------------------------------------------------

  /** Progress oracle: a child-originated frame means the run moved. `response`
   *  frames are replies to OUR commands (rpc-process matches them before
   *  listeners, but the Rust transport may not) and must never count — a
   *  reconciliation poll answering proves nothing about the run. */
  private noteChildProgress(type: string): void {
    if (type === "response") return;
    this._lastChildFrameAt = Date.now();
    this._stallBaselineCount = null;
    if (this._stalledSuspected) {
      this._stalledSuspected = false;
      this._stallNotified = false;
      this.emit({ type: "notice", level: "info", message: "The omp worker resumed: new activity cleared the stall warning." });
    }
  }

  private armStallWatchdog(): void {
    if (this.stallSilenceMs <= 0) return;
    this._lastChildFrameAt = Date.now();
    this._stallBaselineCount = null;
    this._stalledSuspected = false;
    this._stallNotified = false;
    if (this._stallTimer) clearInterval(this._stallTimer);
    this._stallTimer = setInterval(() => { void this.stallTick(); }, this.stallCheckMs);
    this._stallTimer.unref?.();
  }

  private clearStallWatchdog(): void {
    if (this._stallTimer) {
      clearInterval(this._stallTimer);
      this._stallTimer = null;
    }
    this._stallBaselineCount = null;
    this._stallTickBusy = false;
    this._stalledSuspected = false;
    this._stallNotified = false;
  }

  private async stallTick(): Promise<void> {
    if (!this._alive || this.restarting || this._stallTickBusy) return;
    if (!this.isRunning()) {
      this.clearStallWatchdog();
      return;
    }
    // One notice per stall episode; progress re-arms it (see noteChildProgress).
    if (this._stallNotified) return;
    // Human-wait and compaction windows are legitimately silent for minutes:
    // an open ask dialog, an outstanding host tool/URI request, compaction.
    if (
      this.compacting
      || this.pendingUiRequests.size > 0
      || this.pendingHostTools.size > 0
      || this.pendingHostUris.size > 0
    ) return;
    if (Date.now() - this._lastChildFrameAt < this.stallSilenceMs) {
      this._stallBaselineCount = null;
      return;
    }
    this._stallTickBusy = true;
    try {
      const state = await this.getStateWithTimeout();
      if (!this._alive || !this.isRunning()) return;
      const pendingAsync = state.hasPendingAsyncWork === true;
      if (
        state.isStreaming === false
        && state.isCompacting !== true
        && !this.continuationPending
        && !this.bashRunning
      ) {
        // The child says nothing is running but the wrapper still claims the
        // run: the terminal agent_end was swallowed. Reconcile via the same
        // path /state uses, then hand the clients the missing terminal frame.
        const wasRunning = this.isRunning();
        this.streaming = false;
        this.buildWebState(state);
        if (wasRunning && !this.isRunning()) this.completeSwallowedTerminalRun();
        return;
      }
      if (state.isCompacting === true || state.isStreaming !== true) return;
      const count = typeof state.messageCount === "number" ? state.messageCount : null;
      if (count === null) {
        this._stallBaselineCount = null;
        return;
      }
      if (this._stallBaselineCount === null) {
        // Probe #1: capture the baseline; confirm on the next tick.
        this._stallBaselineCount = count;
        return;
      }
      if (count !== this._stallBaselineCount) {
        // Messages committed during the silence: real progress, new window.
        this._stallBaselineCount = null;
        this._lastChildFrameAt = Date.now();
        return;
      }
      // Silence across two probes, messageCount frozen, child claims streaming.
      this._stalledSuspected = true;
      this._stallNotified = true;
      const minutes = Math.max(1, Math.round((Date.now() - this._lastChildFrameAt) / 60_000));
      this.emit({
        type: "notice",
        level: "warning",
        stall: "suspected",
        message: `No activity from the omp worker for ${minutes} minutes while a run is active${pendingAsync ? " (background work reported pending)" : ""} — the worker may be stuck. /reload restarts the session worker without touching the transcript; queued prompts return to the composer. If the run is only busy with a long silent tool, it is safe to ignore.`,
      });
    } catch {
      // Unreachable probe is the send() recycle path's hard-wedge case; retry.
      this._stallBaselineCount = null;
    } finally {
      this._stallTickBusy = false;
    }
  }

  /** Emits the missing terminal events for a run whose terminal agent_end
   *  never arrived. Mirrors handleProcessExit's settle (no crash record, the
   *  child stays alive) and the agent_start flush of a held completion. */
  private completeSwallowedTerminalRun(): void {
    this.streaming = false;
    this.promptRunning = false;
    this.awaitingAgentStart = false;
    this.awaitingAgentStartDeadline = 0;
    this.continuationPending = false;
    this.unsettled = false;
    this.clearStallWatchdog();
    this.invalidateSessionLists();
    clearChatActionRunState(this._sessionId);
    this._todoPhases = null;
    this.emit({ type: "agent_end", isTerminal: true, messages: [] });
    if (this._completionPending || this._completionDeferred) {
      this._completionPending = false;
      this._completionDeferred = false;
      dispatchChatEvent("conversation_completed", this.chatEventPayload({ type: "session_settled", settled: true }));
      this.maybeAutoTitleOnStart();
    }
    notifyRunningChange();
  }

  /** NDJSON messages are fresh snapshots; copy containers, not token payloads. */
  getStreamSnapshot(): SessionLiveSnapshot {
    return {
      cursor: { streamId: this.streamId, sequence: this.streamSequence },
      isStreaming: this.streaming,
      isPromptRunning: this.promptRunning,
      isCompacting: this.compacting,
      responseObserved: this.responseObserved,
      streamingMessage: this.streamingMessage ? { ...withStreamedArguments(this.streamingMessage) } : null,
      streamingMessageId: this.streamingMessageId,
      toolEvents: Array.from(this.liveToolEvents.values(), (event) => ({ ...event })),
    };
  }

  private clearLiveSnapshots(): void {
    this.streamingMessage = null;
    this.streamingMessageId = null;
    this.openMessages.clear();
    this.liveToolEvents.clear();
    this.streamSequence += 1;
  }

  private resetStream(): void {
    this.clearLiveSnapshots();
    this.responseObserved = false;
    this.responseRunActive = false;
    this.endedToolCalls.clear();
    this.streamId = randomUUID();
    this.streamSequence = 0;
  }

  private resetIdleTimer(): void {
    // A shared child's idle lifecycle belongs to the host that owns it; the
    // reaper here would tear down a run another server is driving.
    if (this.hostOwnedLifecycle) return;
    // The single activity choke point: start(), every child frame, and every
    // send() land here, so this is where "someone is using this session" is
    // observed. Tracked first, before anything below can defer or replace the
    // idle timer — it must never hide activity from the reaper.
    this.noteActivity();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.isRunning() || this.handshaking || this.pendingCommands > 0 || this.hostDown()) {
        this.resetIdleTimer();
        return;
      }
      console.info("[omp-web] automatic-session-cleanup", JSON.stringify({ sessionId: this._sessionId, reason: "idle-timeout", at: new Date().toISOString() }));
      this.destroy("idle-timeout");
    }, IDLE_DESTROY_MS);
    // A cleanup deadline must not keep the process alive; the registry's
    // process-exit handler disposes every child anyway.
    this.idleTimer.unref?.();
  }

  /** `internal`: omp-web's own listener (waitForTurnEnd), never handed a parked host call. */
  onEvent(listener: EventListener, { internal = false }: { internal?: boolean } = {}): () => void {
    if (internal) this.internalListeners.add(listener);
    this.listeners.push(listener);
    this.reportInterest();
    this.noteActivity();
    const now = Date.now();
    // A tab attaching mid-message needs the whole message before omp's next delta.
    if (!internal && this.streamingMessage?.role === "assistant" && this.streamingMessageId !== null) {
      listener({
        type: "message_update",
        messageId: this.streamingMessageId,
        message: withStreamedArguments(this.streamingMessage),
        web: { streamId: this.streamId, sequence: this.streamSequence },
      });
    }
    for (const [id, event] of this.pendingUiRequests) {
      const expiresAt = event.expiresAt as number | undefined;
      if (expiresAt !== undefined && expiresAt <= now) {
        this.settlePendingUiRequest(id);
        continue;
      }
      listener({ ...event, web: { streamId: this.streamId, sequence: ++this.streamSequence } });
    }
    // Own host calls parked while no tab could answer go to the first tab that attaches, once.
    for (const id of internal ? [] : [...this.parkedHostTools.keys()]) {
      this.unparkHostTool(id);
      const event = this.pendingHostTools.get(id)?.event;
      if (event) listener({ ...event, web: { streamId: this.streamId, sequence: ++this.streamSequence } });
    }
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i !== -1) this.listeners.splice(i, 1);
      this.reportInterest();
      // No UI attached anymore: reject outstanding host tool calls so the
      // agent never waits forever on a tool nobody will answer.
      if (!this.hasBrowserSubscribers()) {
        this.rejectPendingHostTools("The web UI disconnected while the agent was waiting for this host tool", "own");
        this.rejectPendingHostUris("The web UI disconnected while the agent was waiting for this URI request");
        // The last tab left. Start (not extend) the reap clock, so a session
        // that was never watched at all — predict_word, /api/agent/new — is
        // cleaned up on the same schedule as one whose tab just closed.
        this.reapDeadline = Date.now() + this.disconnectDestroyMs;
        this.armReap();
      }
    };
  }

  onDestroy(cb: () => void): void {
    this.onDestroyCallback = cb;
  }

  /** Record an id this conversation was reached by before omp moved it; tabs still on it are still viewing it. */
  keepMovedFromId(id: string): void {
    if (!this.movedFromIds.includes(id)) this.movedFromIds.push(id);
  }

  /**
   * Wait for the next `terminalEndsNeeded` terminal turn ends after this
   * call (terminal agent_end, prompt_result, or prompt_error). The caller
   * registers the waiter BEFORE sending the prompt/steer/follow_up, so a
   * fast turn cannot end before the waiter exists. Rejects on timeout;
   * the target is left running (never aborted by a waiter timeout).
   * A follow_up sent to a running target needs two ends: the running
   * turn ends first, then the queued message's own turn ends.
   */
  waitForTurnEnd(timeoutMs: number, terminalEndsNeeded = 1): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let done = false;
      let endsSeen = 0;
      const timer = setTimeout(() => finish(new Error("Timed out waiting for the target session's response.")), timeoutMs);
      timer.unref?.();
      const detach = this.onEvent((event) => {
        if (event.type === "agent_end" && event.isTerminal === false) return;
        if (event.type === "agent_end" || event.type === "prompt_result") {
          endsSeen += 1;
          if (endsSeen >= terminalEndsNeeded) finish(null);
        } else if (event.type === "prompt_error") {
          finish(new Error(typeof event.errorMessage === "string" ? event.errorMessage : "Target session turn failed."));
        }
      }, { internal: true });
      const finish = (error: Error | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        detach();
        if (error) reject(error);
        else resolve();
      };
    });
  }

  /**
   * Answer a server-side agent tool call (#275) from this wrapper's child.
   * Runs on the server, with no browser involved, and answers directly
   * with host_tool_result — never via pendingHostTools, so a later tab
   * disconnect cannot settle it as a UI call.
   */
  private async answerServerAgentTool(event: UnsequencedAgentEvent, sourceProc: RpcProcess): Promise<void> {
    const id = typeof event.id === "string" ? event.id : "";
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    if (!id) return;
    const proc = sourceProc;
    const sendResult = (text: string, isError = false) => {
      proc.sendFrame({
        type: "host_tool_result",
        id,
        isError,
        result: { content: [{ type: "text", text }] },
      });
    };
    if (!this._alive || sourceProc === this.restartingProc) {
      sendResult(this._alive ? RESTARTING_MESSAGE : "Session is no longer running", true);
      return;
    }
    const sourceSessionId = this.sessionId;
    const sourceSessionFile = this._sessionFile;
    const cancel = new AbortController();
    const sendToolResult = (text: string, isError = false) => {
      if (cancel.signal.aborted && (this.sessionId !== sourceSessionId || this._sessionFile !== sourceSessionFile)) return;
      sendResult(text, isError);
    };
    this.serverToolCalls.set(id, cancel);
    try {
      const args = event.arguments && typeof event.arguments === "object" ? event.arguments as Record<string, unknown> : {};
      const getSessionId = () => this.sessionId;
      const context: AgentToolContext = {
        get sourceSessionId() { return getSessionId(); },
        sourceSessionName: this._sessionName ?? null,
        sourceRequestId: id,
        sourceCwd: this.cwd,
        sourceHostId: this.host.id,
        sourceHostLabel: this.host.label,
        enabled: loadWebServerSettings().agentToolsEnabled,
        maxChainDepth: loadWebServerSettings().agentToolChainDepth,
        guard: getAgentToolGuard(),
        confirm: (title, payload) => this.confirmFromServer(title, payload, cancel.signal),
        signal: cancel.signal,
      };
      if (this.replaying && toolName === "new_session" && (
        args.shareWorkspace === true || args.host != null || !poolProjectBindings(loadPools()).get(this.host.id)?.size
      )) throw new Error(AGENT_TOOL_UNKNOWN_OUTCOME);
      const result = await executeAgentTool(toolName, args, createAgentToolOps(context, this.replaying), context);
      sendToolResult(typeof result === "string" ? result : JSON.stringify(result));
    } catch (error) {
      if (error instanceof PoolStartError) {
        sendToolResult(JSON.stringify({
          error: error.message.slice(0, 1024), code: error.code.slice(0, 128),
          sessionId: error.sessionId, hostId: error.hostId, cwd: error.cwd, delivery: error.delivery,
        }), true);
      } else {
        sendToolResult(error instanceof Error ? error.message : String(error), true);
      }
    } finally {
      if (this.serverToolCalls.get(id) === cancel) this.serverToolCalls.delete(id);
    }
  }

  private abortServerToolCalls(): void {
    for (const controller of this.serverToolCalls.values()) controller.abort();
  }

  /** Called when a session-changing command re-keyed this wrapper (branch/new_session/switch_session). */
  onIdentityChange(cb: (oldId: string, newId: string, options?: IdentityChangeOptions) => void): void {
    this.onIdentityChangeCallback = cb;
  }

  private async withFinalRunningNotification<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } finally {
      notifyRunningChange();
    }
  }

  /** Get OMP's own complete MCP inventory and live connection states. */
  async getMcpList(): Promise<string> {
    return this.runMcpCommand("list");
  }

  /** RPC /mcp reload refreshes command metadata only. Reboot the idle child
   * against its saved session to actually rediscover MCP tools. */
  async changeMcp(action: "enable" | "disable" | "reload", name?: string): Promise<void> {
    if (!["enable", "disable", "reload"].includes(action)) throw new Error("Invalid MCP action");
    if (action !== "reload" && (!name || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name))) throw new Error("Invalid MCP server name");
    await this.runMcpCommand(action, name, true);
  }

  private async runMcpCommand(action: "list" | "enable" | "disable" | "reload", name?: string, apply = false): Promise<string> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    if (!this.isAlive()) throw new Error("Session is no longer running");
    if (this.isRunning() || this.historyEditInFlight || this.pendingUiRequests.size > 0 || this.pendingHostTools.size > 0 || this.pendingHostUris.size > 0) throw new WebRpcError("Wait for the current operation to finish", "session_busy");
    if (this.mcpListWaiter || this.mcpListInFlight || this.mcpListOutputDiscarded) throw new WebRpcError("MCP list is already loading", "mcp_list_loading");

    // Dedicated synchronous mutex: promptRunning alone is not atomic — two
    // concurrent callers could both pass the isRunning() check, and the second
    // would steal the waiter so the first hangs to timeout (or receives the
    // other's output). This flag is checked+set before any await.
    this.mcpListInFlight = true;
    this.historyMutationPendingCount += 1;
    this.promptRunning = true;
    notifyRunningChange();
    let resolveOutput!: (text: string) => void;
    let rejectOutput!: (error: Error) => void;
    const output = new Promise<string>((resolve, reject) => {
      resolveOutput = resolve;
      rejectOutput = reject;
    });
    // The timeout, destroy, and sendCommand-failure paths all reject this
    // promise while the only `await output` (success path) may never run —
    // swallow the orphan so it cannot surface as an unhandledRejection.
    void output.catch(() => {});
    const waiter = {
      resolve: resolveOutput,
      reject: rejectOutput,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    };
    waiter.timer = setTimeout(() => {
        if (this.mcpListWaiter !== waiter) return;
        this.mcpListWaiter = null;
        // The child may still deliver this command's output later; mark it
        // orphaned so handleFrame swallows it instead of leaking it into the
        // chat stream (or into a retry's waiter). A fresh runMcpCommand does
        // NOT clear this flag — the retry stays blocked until the output
        // drains or the next prompt boundary clears it.
        this.mcpListOutputDiscarded = true;
        rejectOutput(new WebRpcError("Timed out while loading MCP servers", "mcp_list_timeout"));
      }, MCP_LIST_TIMEOUT_MS);
    // Don't pin the event loop if the caller never awaits (route aborted): the
    // pending-UI timers already unref, this one should too.
    waiter.timer.unref?.();
    this.mcpListWaiter = waiter;

    try {
      // Bounded like the prompt ack: a child that accepts the frame but never
      // acks it would otherwise suspend this call forever — the `finally` below
      // would never run and the wrapper would keep reporting itself as busy
      // (later calls fail with session_busy) until unrelated traffic cleared
      // the wedge. The 15s output wait above stays a separate concern.
      await this.sendNativeMessageCommand({ type: "prompt", message: action === "list" ? "/mcp list" : `/mcp ${action}${name ? ` ${name}` : ""}` }, PROMPT_ACK_TIMEOUT_MS);
      const result = await output;
      if (action !== "list" && /^(?:Failed|Usage:|Server .* not found|Unknown)/m.test(result)) {
        throw new WebRpcError("OMP could not update this MCP server. Check its source configuration.", "mcp_change_failed");
      }
      if (apply) {
        try { await this.restart(); }
        catch { throw new WebRpcError("MCP configuration was saved, but session reload failed. Reopen the session to apply it.", "mcp_reload_failed"); }
      }
      return result;
    } catch (error) {
      const expired = error instanceof RpcCommandTimeoutError;
      if (this.mcpListWaiter === waiter) {
        clearTimeout(waiter.timer);
        this.mcpListWaiter = null;
        waiter.reject(
          expired
            ? new WebRpcError("The OMP session stopped responding and was reset.", "session_unresponsive")
            : error instanceof Error
              ? error
              : new Error(String(error)),
        );
      }
      if (expired) {
        if (error instanceof RpcCommandTimeoutError && this.linkLostDuring(error)) throw this.hostOfflineError("unknown");
        // Nothing on this child will ever resolve the waiter; recycle it like
        // the prompt-ack timeout path so the next request gets a fresh child.
        await this.destroyAndWait("session-unresponsive", true);
        throw new WebRpcError("The OMP session stopped responding and was reset.", "session_unresponsive");
      }
      throw error;
    } finally {
      if (this.mcpListWaiter === waiter) {
        clearTimeout(waiter.timer);
        this.mcpListWaiter = null;
      }
      this.mcpListInFlight = false;
      this.historyMutationPendingCount -= 1;
      this.promptRunning = false;
      notifyRunningChange();
    }
  }

  private buildWebState(state: RpcSessionState, includeSystemPrompt = true): WebSessionState {
    const wasRunning = this.isRunning();

    // Reconcile process-side flags with authoritative child state.
    this.streaming = state.isStreaming;
    this.compacting = state.isCompacting;
    if (state.sessionName) this._sessionName = state.sessionName;
    if (state.sessionId) {
      this._sessionId = state.sessionId;
      this._sessionFile = state.sessionFile ?? this._sessionFile;
    }
    this.streamSequence += 1;

    // `get_state` is authoritative once no command or browser-owned request
    // is still in flight and no async continuation is pending. A non-terminal
    // agent_end (e.g. a backgrounded bash job) means the turn resumes with a
    // later agent_start — minutes later, not immediately — so while
    // continuationPending the idle reconciliation must not clear promptRunning,
    // or a client re-attaching mid-pause would see an idle session and drop
    // its stream. This is the recovery path for a lost terminal SSE event,
    // while the agent-start grace prevents it from erasing a prompt that was
    // accepted milliseconds earlier.
    const awaitingExpired = !this.awaitingAgentStart || Date.now() >= this.awaitingAgentStartDeadline;
    const hasPendingWork =
      this.promptDispatchPendingCount > 0
      || this.historyEditInFlight
      || (this.awaitingAgentStart && !awaitingExpired)
      || this.continuationPending
      || this.mcpListWaiter !== null
      || this.pendingUiRequests.size > 0
      || this.pendingHostTools.size > 0
      || this.pendingHostUris.size > 0;
    if (
      state.isStreaming === false
      && state.isCompacting === false
      && !hasPendingWork
    ) {
      this.promptRunning = false;
      this.awaitingAgentStart = false;
      this.awaitingAgentStartDeadline = 0;
      this.clearLiveSnapshots();
    }

    if (wasRunning && !this.isRunning()) notifyRunningChange();
    const skillDiagnostics = parseSkillDiagnosticsSnapshot(state.skillDiagnostics);
    return {
      sessionId: state.sessionId,
      sessionFile: state.sessionFile ?? "",
      sessionName: this._sessionName,
      isStreaming: state.isStreaming,
      isPromptRunning: this.promptRunning,
      stalledSuspected: this._stalledSuspected,
      isBashRunning: this.bashRunning,
      responseObserved: this.responseObserved,
      isCompacting: state.isCompacting,
      autoCompactionEnabled: state.autoCompactionEnabled,
      autoRetryEnabled: state.autoRetryEnabled,
      interruptMode: state.interruptMode,
      steeringMode: state.steeringMode,
      followUpMode: state.followUpMode,
      model: state.model
        ? {
            id: state.model.id,
            provider: state.model.provider,
            name: state.model.name,
            reasoning: state.model.reasoning,
            thinking: state.model.thinking ? { efforts: state.model.thinking.efforts } : undefined,
          }
        : undefined,
      messageCount: state.messageCount,
      queuedMessageCount: state.queuedMessageCount,
      queuedMessages: state.queuedMessages ?? { steering: [], followUp: [] },
      ...(state.supportsClientMessageIds === true ? { supportsClientMessageIds: true } : {}),
      tokensPerSecond: state.tokensPerSecond ?? null,
      contextUsage: state.contextUsage ?? null,
      // `?systemPrompt=0` drops the ~13 KB prompt from the 15 s state poll.
      ...(includeSystemPrompt ? { systemPrompt: state.systemPrompt?.join("\n\n") ?? "" } : {}),
      thinkingLevel: state.thinkingLevel ?? "off",
      observedThinkingLevel: state.thinkingLevel,
      configuredThinkingLevel: state.configuredThinkingLevel ?? state.configured,
      // The child's per-family tier map is authoritative: it changes when the
      // model switches families (isFastModeEnabled is family-scoped) or when
      // the runtime auto-disables priority (e.g. after an Anthropic reject).
      // The wrapper's own flag is only the spawn-time cache.
      fastModeEnabled: state.fastModeEnabled ?? state.fastMode ?? this.fastModeEnabled,
      fastModeActive: state.fastModeActive,
      // omp < slow-mode RPC reports the legacy name; dual-read so the badge
      // survives both wire spellings (pinned omp 18.6.1 still emits anthropicSlowMode).
      usageLimit: state.usageLimit ?? state.anthropicSlowMode,
      slowModeSupported: state.slowModeSupported ?? false,
      slowModeEnabled: state.slowModeEnabled ?? false,
      slowModeScope: state.slowModeScope,
      ...(skillDiagnostics ? { skillDiagnostics } : {}),
      // Insurance until native OMP validates the todo tool's `items` and
      // prunes emptied phases (see lib/todo-phases.ts): rescue mangled task
      // text and drop zero-task phases before the snapshot reaches any client.
      todoPhases: normalizeTodoPhases(state.todoPhases) ?? [],
      extensionStatuses: Array.from(this.extensionStatuses, ([key, text]) => ({ key, text })),
      extensionWidgets: Array.from(this.extensionWidgets.values()),
      // The browser coalescer re-bases held deltas on this (seed): the message
      // omp is streaming and the cursor its `web` stamps reached exactly here.
      // Tool partials stay off this path — every reconcile poll pays for it.
      stream: {
        cursor: { streamId: this.streamId, sequence: this.streamSequence },
        streamingMessage: this.streamingMessage ? { ...withStreamedArguments(this.streamingMessage) } : null,
        streamingMessageId: this.streamingMessageId,
      },
    };
  }

  private requireSkillDiagnostics(value: unknown): SkillDiagnosticsSnapshot {
    const snapshot = parseSkillDiagnosticsSnapshot(value);
    if (!snapshot) {
      throw new WebRpcError(
        "Skill diagnostics are unavailable for this OMP session",
        "skill_diagnostics_unsupported",
      );
    }
    return snapshot;
  }

  private async getStateWithTimeout(timeoutMs = GET_STATE_TIMEOUT_MS): Promise<RpcSessionState> {
    return this.proc.sendCommand<RpcSessionState>({ type: "get_state" }, timeoutMs);
  }

  /** After branch/new_session/switch_session the child is on a different
   * session file — re-read identity and re-register in the registry. */
  private async refreshIdentityAfterSessionChange(): Promise<string> {
    const oldId = this._sessionId;
    const state = await this.getStateWithTimeout();
    this.applyIdentity(state);
    if (oldId && oldId !== this._sessionId) {
      this.onIdentityChangeCallback?.(oldId, this._sessionId);
    }
    this.invalidateSessionLists();
    return this._sessionId;
  }

  private async editMessage(entryId: unknown): Promise<SessionEditResult> {
    if (typeof entryId !== "string" || !entryId.trim()) {
      throw new WebRpcError("The edit target must be a user message", "invalid_edit_target");
    }
    if (this.isRunning() || this.historyMutationPendingCount > 1) {
      throw new WebRpcError("Wait for the current operation to finish before editing", "session_busy");
    }

    // Set synchronously, before the first native query: a second tab must not
    // send a prompt, fork, or switch the process during either preflight await.
    this.historyEditInFlight = true;
    const proc = this.proc;
    // Other web apps sharing the child are fenced by the host's lease, acquired before preflight and held through postflight.
    let leased = false;
    const sessionId = this._sessionId;
    const sessionFile = this._sessionFile;
    let persistenceError: Error | null = null;
    // Keep observing through the authoritative post-edit state query too.
    // The ordinary notice path still emits the native error to every observer.
    const unsubscribe = proc.onFrame((frame) => {
      if (frame.type === "notice" && frame.source === "session-persistence" && frame.level === "error") {
        persistenceError ??= new Error(typeof frame.message === "string" ? frame.message : "OMP could not persist the history edit");
      }
    });
    notifyRunningChange();
    try {
      if (proc.transport?.setEditing) {
        leased = await proc.transport.setEditing(true).then(() => true, (error: unknown) => {
          if (error instanceof HostOpError && error.code === "session_busy") throw new WebRpcError(error.message, "session_busy");
          // shortcut: pre-release v7 daemons (62a195b) lack the op; edit unfenced across servers until they restart.
          if (error instanceof HostOpError && error.code === "unknown_op") return false;
          throw error;
        });
      }
      const before = await this.getStateWithTimeout();
      if (persistenceError) throw persistenceError;
      if (before.sessionId !== sessionId || before.sessionFile !== sessionFile
        || this._sessionId !== sessionId || this._sessionFile !== sessionFile) {
        throw new WebRpcError("The session changed before the history edit", "session_changed");
      }
      if (typeof before.isSettled !== "boolean") {
        throw new WebRpcError("Editing history requires a newer OMP that reports full session settlement", "session_edit_unsupported");
      }
      if (!before.isSettled || before.hasPendingAsyncWork === true
        || before.isStreaming || before.isCompacting || before.queuedMessageCount > 0
        || this.promptRunning || this.streaming || this.compacting || this.bashRunning) {
        throw new WebRpcError("Wait for the current run to finish before editing", "session_busy");
      }

      const result = await proc.sendCommand<SessionEditResult>({ type: "edit_message", entryId }, EDIT_TIMEOUT_MS);
      if (!isRecord(result) || typeof result.sessionId !== "string" || !result.sessionId.trim() || typeof result.cancelled !== "boolean"
        || (result.leafId !== null && typeof result.leafId !== "string")) {
        throw new Error("OMP returned an invalid history edit result");
      }
      const after = await this.getStateWithTimeout();
      if (persistenceError) throw persistenceError;
      const unchanged = after.sessionId === sessionId && after.sessionFile === sessionFile;
      // Only applyIdentity's native move path can retain the originating id.
      // A reply naming a different conversation is never sufficient evidence.
      const moved = this.movedFromIds.includes(sessionId) && after.sessionId !== sessionId;
      if (!this.isAlive() || this.proc !== proc || result.sessionId !== after.sessionId
        || (!unchanged && !moved) || this._sessionId !== after.sessionId || this._sessionFile !== after.sessionFile) {
        throw new WebRpcError("The session changed during the history edit", "session_changed");
      }
      if (result.cancelled) return result;

      this.awaitingAgentStart = false;
      this.awaitingAgentStartDeadline = 0;
      this.continuationPending = false;
      this.clearLiveSnapshots();
      this.responseObserved = false;
      this.responseRunActive = false;
      // Invalidate the confirmed edited conversation, not its preserved source.
      this.invalidateSessionLists();
      this.emit({ type: "session_history_changed", leafId: result.leafId });
      notifyRunningChange({ refreshSessionList: true });
      return result;
    } catch (error) {
      if (error instanceof RpcCommandTimeoutError) {
        if (this.linkLostDuring(error)) throw this.hostOfflineError("unknown");
        // A timed-out edit may still be navigating inside the runner. Do not
        // let a later mutation race it once the web-side fence is released.
        await this.destroyAndWait("session-unresponsive", true);
        if (persistenceError) throw persistenceError;
        throw new WebRpcError("The OMP session stopped responding and was reset.", "session_unresponsive");
      }
      throw persistenceError ?? error;
    } finally {
      unsubscribe();
      this.historyEditInFlight = false;
      if (leased) void proc.transport?.setEditing?.(false).catch(() => {}); // A lost release ends when this link drops.
      notifyRunningChange();
    }
  }

  /** Full restart of the child process against the same session file. This is
   * omp-web's `reload`: extensions, skills, prompts, and tools are rediscovered
   * on boot, matching a fresh CLI launch. */
  private async restart(): Promise<void> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    const sessionFile = this._sessionFile;
    const old = this.proc;
    // Stays true for the whole restart so send() rejects commands that would
    // otherwise hit the disposed or half-built child.
    this.restarting = true;
    this.restartingProc = old;
    this.abortServerToolCalls();
    let resumable: boolean;
    try {
      // Asked before touching the live child: a remote host can be offline,
      // and the child must then keep running with its frames still read.
      resumable = !!sessionFile && await this.host.sessionFileExists(sessionFile);
    } catch (error) {
      this.restarting = false;
      this.restartingProc = null;
      throw error;
    }
    this.resetStream();
    this.streaming = false;
    this.promptRunning = false;
    this.unsubscribeFrames?.();
    try {
      this.expectedExitProc = old;
      let exited = false;
      const disposing = old.dispose(5_000, true).then(() => {
        exited = true;
      });
      // Behind a dropped link the old child's exit arrives only when the link
      // returns: the reload must not hold `restarting` through the outage.
      await untilHostDown(this.host, disposing);
      if (!exited) {
        // It may still run there, so nothing starts beside it: commands answer
        // host_offline until its exit (via the link, or `lost` on the next hello)
        // ends this wrapper, and the next request then spawns afresh.
        this.oldChildExiting = true;
        void disposing.then(() => {
          if (this.proc === old) this.destroy("reload-old-child-exited");
        });
        throw this.hostOfflineError("unknown");
      }
      if (this.expectedExitProc === old) this.expectedExitProc = null;
      if (!this._alive) return;

      this.extensionStatuses.clear();
      this.extensionWidgets.clear();
      this.clearPendingUiRequests();
      this.promptRunning = false;
      this.promptDispatchPendingCount = 0;
      this.awaitingAgentStart = false;
      this.awaitingAgentStartDeadline = 0;
      this.continuationPending = false;
      this.bashRunning = false;
      this.streaming = false;
      this.compacting = false;
      this._interruptEndPending = false;
      this._continuationRun = false;
      this._completionPending = false;
      this._completionDeferred = false;
      this.clearStallWatchdog();

      let proc: RpcProcess;
      let spawned: SpawnResult;
      try {
        spawned = await this.host.spawnRpc({
          cwd: this.cwd,
          recordedCwd: this.recordedCwd,
          sessionFile: resumable ? sessionFile : "",
          toolNames: undefined,
          advisor: this.advisorSpawned,
          // A restart must not fall back onto the unrestorable saved model:
          // keep the binding this wrapper was spawned with.
          spawnModel: this.startupModelOverride
            ? `${this.startupModelOverride.provider}/${this.startupModelOverride.modelId}`
            : undefined,
        }, resumable ? this._sessionId : null);
        proc = new RpcProcess({
          cwd: spawned.cwd,
          transport: spawned.transport,
          ...(spawned.transport.hostOwnedLifecycle ? { adopted: true as const } : {}),
          onExit: (info) => {
            if (this.proc === proc) this.handleProcessExit(info, proc);
          },
        });
      } catch (error) {
        // Same classification as startRpcSession: a failed spawn on this
        // machine means its local daemon link is down — make it App-visible.
        if (this.host.id === LOCAL_HOST_ID) {
          recordBackendError("host_unavailable", `session restart failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        throw error;
      }
      // Destroyed while the host was spawning: nobody will ever read this child.
      if (!this._alive) {
        void proc.dispose();
        return;
      }
      this.proc = proc;
      // Callback ids belong to the old child; the replacement's must not be suppressed.
      this.deliveredCallbacks.clear();
      this.messageCommandGeneration += 1;
      this.confirmedMessageCommandGeneration = this.messageCommandGeneration;
      this.unsubscribeFrames = proc.onFrame((frame) => this.handleFrame(frame, proc));
      this.watchResync(proc);
      this.reportInterest();
      try {
        if (this.hostOwnedLifecycle) {
          await this.adopt([...(spawned.pending ?? []), ...(spawned.streaming ? [spawned.streaming] : [])]);
        } else {
          await proc.waitReady(READY_TIMEOUT_MS);
          await proc.sendCommand({ type: "set_subagent_subscription", level: "events" }).catch(() => {});
          await this.enableDeltaUpdates(proc);
        }
        const state = await proc.sendCommand<RpcSessionState>({ type: "get_state" }, STARTUP_COMMAND_TIMEOUT_MS);
        this.applyIdentity(state);
        // Same fresh-spawn guard as startRpcSession: a sessionless wrapper
        // restarts bare, and omp's startup resume handling could land it on the
        // cwd's most recent session. An on-disk session file is the resume
        // signal (fresh children report a not-yet-created path).
        if (!resumable && this._sessionFile && await this.host.sessionFileExists(this._sessionFile)) {
          await proc.sendCommand({ type: "new_session" });
          this.applyIdentity(await proc.sendCommand<RpcSessionState>({ type: "get_state" }, GET_STATE_TIMEOUT_MS));
        }
        if (this.hostOwnedLifecycle) {
          if (this.registeredHostTools !== null) {
            await this.dispatchCommand({ type: "set_host_tools", tools: this.registeredHostTools });
          } else if (loadWebServerSettings().agentToolsEnabled) {
            // Like initial startup, a runtime that never accepted host tools may reject this optional registration.
            await this.dispatchCommand({ type: "set_host_tools", tools: [] }).catch(() => {});
          }
          if (this.registeredHostUriSchemes !== null) {
            await this.dispatchCommand({ type: "set_host_uri_schemes", schemes: this.registeredHostUriSchemes });
          }
        }
      } catch (error) {
        // Never leave the replacement running with nobody reading its frames.
        this.unsubscribeFrames?.();
        this.unsubscribeFrames = null;
        void proc.dispose();
        // The wrapper has no usable child left; drop it from the registry so the
        // next request starts a fresh session instead of reusing a corpse.
        this.destroy();
        throw error;
      }
    } finally {
      this.restartingProc = null;
      this.restarting = false;
    }
    notifyRunningChange();
  }

  /** Protect submitted command work, including route preparation, from both idle reapers.
   * `takeOverOpen`: this is the command its open requested a preparation lease for. */
  async withPendingCommand<T>(callback: () => Promise<T>, takeOverOpen = false): Promise<T> {
    this.resetIdleTimer();
    this.pendingCommands += 1;
    this.reportInterest();
    const preparing = this.proc.transport;
    preparing?.setPreparing?.(true, takeOverOpen);
    try {
      return await callback();
    } finally {
      this.pendingCommands -= 1;
      preparing?.setPreparing?.(false);
      this.reportInterest();
    }
  }
  /** Process-local admission only, not a native message id: overlapping writes make echo inference uncertain. */
  getMessageCommandGeneration(): number { return this.messageCommandGeneration; }
  /** Changes whenever frames may have been lost, so a missing echo then proves nothing. */
  getFrameGaps(): number { return this.frameGaps; }
  /** ACKs and settlement events aren't command-specific echo receipts: earlier writes need an uncontended replacement
   * proof, or a settled native read after every one of them was answered (clearMessageProofTaintIfSettled). */
  hasPendingMessageCommands(): boolean {
    return this.pendingMessageCommands > 0 || this.confirmedMessageCommandGeneration !== this.messageCommandGeneration;
  }

  /** Only advance a contiguous, uncontended admission after its replacing frame (or a no-agent builtin receipt). */
  confirmMessageCommandGeneration(generation: number): void {
    if (generation === this.messageCommandGeneration && generation === this.confirmedMessageCommandGeneration + 1) {
      this.confirmedMessageCommandGeneration = generation;
    }
  }

  private messageBoundaryBusy(ownedPendingCommands = 0): boolean {
    return this.isRunning() || this.historyEditInFlight || this.historyMutationPendingCount > 0
      || this.pendingCommands > ownedPendingCommands
      || this.pendingMessageCommands > 0 || this.pendingUiRequests.size > 0
      || this.pendingHostTools.size > 0 || this.pendingHostUris.size > 0;
  }

  /** Lifts the taint of OLD uncertain admissions once none can echo any more; never confirms or replays them. Settlement
   * events and elapsed time alone never clear it: only a get_state read after every admission was answered, reporting
   * no live, admitted or scheduled run, queued message or background work (omp's isSettled). One read at a time: a
   * caller arriving while it runs gets the same answer. True only when the taint is gone. */
  clearMessageProofTaintIfSettled(): Promise<boolean> {
    if (this.taintRead) return this.taintRead;
    if (!this.hasPendingMessageCommands() || this.restarting || this.hostDown() || this.messageBoundaryBusy()) return Promise.resolve(false);
    const read = this.withPendingCommand(async () => {
      // A restart (the only child swap) advances the generation, so it needs no separate check. An admission
      // completed during the read advances it too; the taint then remains and the answer must be false.
      const generation = this.messageCommandGeneration;
      const peers = this.peerMessageCommands;
      const state = await this.getStateWithTimeout();
      if (state.isSettled !== true || state.hasPendingAsyncWork === true
        || state.isStreaming !== false || state.isCompacting !== false
        || state.queuedMessageCount > 0 || queueTexts(state.queuedMessages).length > 0
        || state.sessionId !== this._sessionId || state.sessionFile !== this._sessionFile
        || this.messageCommandGeneration !== generation || this.peerMessageCommands !== peers
        || this.restarting || this.messageBoundaryBusy(1) || !this.hasPendingMessageCommands()) return false;
      this.confirmedMessageCommandGeneration = generation;
      return true;
    }).finally(() => { this.taintRead = null; });
    this.taintRead = read;
    return read;
  }

  /** The outbox supplies its persisted pre-dispatch boundary; direct writes reuse this same proof below. */
  watchMessageReplacement(command: Record<string, unknown>, baseline: unknown, generation: number, competingPending: boolean, previousEntryIds?: string[]): MessageReplacementWatch {
    const proof = watchReplacement(this, command, baseline, generation, competingPending, previousEntryIds);
    this.messageReplacement = proof;
    return {
      handOff: proof.handOff,
      replied: proof.replied,
      stop: () => {
        proof.stop();
        if (this.messageReplacement === proof) this.messageReplacement = null;
      },
    };
  }

  /** `correlationKey`: the command a caller submitted through `send`; marked once its native message write begins. */
  private async sendNativeMessageCommand<T = unknown>(command: { type: string; [key: string]: unknown }, timeoutMs?: number, correlationKey?: object): Promise<T> {
    const message = IMAGE_BEARING_COMMANDS.has(command.type);
    const proof = message && !this.messageReplacement && !this.hasPendingMessageCommands()
      ? watchReplacement(this, command, this.nativeQueuedMessages, this.messageCommandGeneration, false,
        this.startedEmpty && !this.adopted && this.messageCommandGeneration === 0 ? [] : undefined)
      : null;
    if (message) {
      this.messageCommandGeneration += 1;
      this.pendingMessageCommands += 1;
      if (correlationKey) nativeWrites().add(correlationKey);
    }
    const generation = this.messageCommandGeneration;
    try {
      const replacement = proof ?? this.messageReplacement;
      const result = await this.proc.sendCommand<T>(command, timeoutMs, message && replacement
        ? (_ok, id) => replacement.replied(proof ? command : correlationKey ?? command, id)
        : undefined);
      if (message && isRecord(result) && result.agentInvoked === false) {
        this.confirmMessageCommandGeneration(generation);
        proof?.stop();
      } else if (proof) {
        void proof.handOff().then((outcome) => {
          if (!outcome.error || outcome.mayHaveBeenSent === false) this.confirmMessageCommandGeneration(generation);
        }).finally(proof.stop);
      }
      return result;
    } catch (error) {
      proof?.stop();
      if (message && error instanceof RpcCommandError) this.confirmMessageCommandGeneration(generation);
      throw error;
    } finally {
      if (message) this.pendingMessageCommands -= 1;
    }
  }


  async send(command: Record<string, unknown>, options?: { preserveUnknownDelivery?: boolean; origin?: MessageOrigin }): Promise<unknown> {
    if (this.restarting) throw new WebRpcError(RESTARTING_MESSAGE, "session_restarting");
    if (this.mcpListWaiter) throw new WebRpcError("MCP management is in progress. Try again when it finishes.", "session_busy");
    if (!this.isAlive()) throw new Error("Session is no longer running");
    if (this.hostDown() || this.oldChildExiting) throw this.hostOfflineError("refused");
    if (command.origin !== undefined) throw new WebRpcError("Message origin is server-owned.", "origin_not_allowed");
    const trustedCommand = options?.origin ? { ...command, origin: options.origin } : command;
    const mutatesHistory = HISTORY_MUTATING_COMMANDS.has(command.type as string);
    if (mutatesHistory && this.historyEditInFlight) {
      throw new WebRpcError("Wait for the history edit to finish", "session_busy");
    }
    if (mutatesHistory) this.historyMutationPendingCount += 1;
    if (typeof command.type === "string" && command.type.startsWith("abort")) {
      console.info("[omp-web] cancellation-command", JSON.stringify({ sessionId: this._sessionId, type: command.type, at: new Date().toISOString() }));
    }
    try {
      return await this.withPendingCommand(() => this.dispatchCommand(trustedCommand, options?.preserveUnknownDelivery === true, command));
    } finally {
      if (mutatesHistory) this.historyMutationPendingCount -= 1;
    }
  }

  private async dispatchCommand(command: Record<string, unknown>, preserveUnknownDelivery = false, correlationKey: object = command): Promise<unknown> {
    const type = command.type as string;

    if (type === "prompt" || type === "steer" || type === "follow_up" || type === "abort_and_prompt") {
      const imageError = validateAgentImages(command.images);
      if (imageError) throw new Error(imageError);
    }

    const unsupported = UNSUPPORTED_COMMANDS[type];
    if (unsupported) throw new RpcCommandError(type, unsupported, "unsupported");

    switch (type) {
      case "set_subagent_subscription":
        if (this.hostOwnedLifecycle) return null;
        return this.proc.sendCommand(command as { type: string; [key: string]: unknown });
      case "prompt": {
        // Remember the first prompt's text for the sidebar placeholder row:
        // until this session's JSONL lands on disk, the row shows this instead
        // of a session-id fragment (and it belongs to the spawning workspace).
        this.notePromptText(command);
        // A `!!` shell command owns the session until it exits (omp rejects a
        // prompt then, and treating that as a hard error tore down the client's
        // optimistic turn and lost the message). Degrade into omp's own
        // follow-up queue instead: omp keeps owning the chips and delivers the
        // message once the shell command releases the session.
        if (this.bashRunning && !this.streaming) return await this.queueWhileShellRunning(command, correlationKey);
        const streamingBehavior = command.streamingBehavior as "steer" | "followUp" | undefined;
        if (!streamingBehavior) {
          this.responseObserved = false;
          this.responseRunActive = false;
          if (!this.isRunning()) this.clearLiveSnapshots();
          this.streamSequence += 1;
          this.promptRunning = true;
          this.promptDispatchPendingCount += 1;
          this.awaitingAgentStart = false;
          this.awaitingAgentStartDeadline = 0;
          this.continuationPending = false;
          notifyRunningChange();
        }
        try {
          // omp acks immediately; agent output streams as events, completion is
          // agent_end (agent runs) or prompt_result (local-only slash commands).
          const ack = await this.sendNativeMessageCommand<{ agentInvoked?: boolean } | undefined>({
            type: "prompt",
            message: command.message as string,
            ...(toImageContents(command.images) ? { images: toImageContents(command.images) } : {}),
            ...(streamingBehavior ? { streamingBehavior } : {}),
            ...(isClientMessageId(command.clientMessageId) ? { clientMessageId: command.clientMessageId } : {}),
            ...(isRecord(command.origin) ? { origin: command.origin } : {}),
          }, PROMPT_ACK_TIMEOUT_MS, correlationKey);
          // Slash commands fully consumed by a builtin report agentInvoked:false
          // in the ack itself — no prompt_result frame follows.
          if (ack?.agentInvoked === false && !streamingBehavior) {
            this.promptRunning = false;
            this.awaitingAgentStart = false;
            this.awaitingAgentStartDeadline = 0;
            this.emit({ type: "prompt_result", agentInvoked: false });
            notifyRunningChange();
          } else if (!streamingBehavior && ack?.agentInvoked !== false) {
            this.awaitingAgentStart = true;
            this.awaitingAgentStartDeadline = Date.now() + AWAITING_AGENT_START_TIMEOUT_MS;
            // TUI parity: the session titles itself the moment its first
            // reply starts there; an rpc-ui child never runs omp's own
            // generator, so name it mid-run from this dispatch (the run's
            // settle path stays the fallback, see maybeAutoTitleOnStart).
            this.maybeAutoTitleDuringFirstRun(command);
          }
          if (ack?.agentInvoked === false) return ack;
        } catch (error) {
          if (preserveUnknownDelivery && error instanceof RpcCommandTimeoutError) {
            throw new WebRpcError("The initial prompt may have reached its session; check that session before sending it again.", "host_offline", undefined, "unknown");
          }
          this.promptRunning = false;
          this.awaitingAgentStart = false;
          this.awaitingAgentStartDeadline = 0;
          this.streaming = false;
          this.clearLiveSnapshots();
          notifyRunningChange();
          if (error instanceof RpcCommandTimeoutError || (error instanceof Error && error.name === "RpcCommandTimeoutError")) {
            if (error instanceof RpcCommandTimeoutError && this.linkLostDuring(error)) throw this.hostOfflineError("unknown");
            // The child took the frame but never acked it, so nothing will ever
            // report this run: recycle the unacknowledged prompt. A read-only
            // get_state timeout deliberately does not take this destructive path.
            await this.destroyAndWait("session-unresponsive", true);
            throw new WebRpcError("The OMP session stopped responding and was reset.", "session_unresponsive");
          }
          throw error;
        } finally {
          if (!streamingBehavior) {
            this.promptDispatchPendingCount = Math.max(0, this.promptDispatchPendingCount - 1);
          }
        }
        return null;
      }

      case "steer":
      case "follow_up": {
        // `steer` has the same collision while a web shell command runs — and
        // there is no live turn to steer anyway, so it joins the follow-up
        // queue like a prompt would.
        if (type === "steer" && this.bashRunning && !this.streaming) return await this.queueWhileShellRunning(command, correlationKey);
        await this.sendNativeMessageCommand({
          type,
          message: command.message as string,
          ...(toImageContents(command.images) ? { images: toImageContents(command.images) } : {}),
          ...(isClientMessageId(command.clientMessageId) ? { clientMessageId: command.clientMessageId } : {}),
          ...(isRecord(command.origin) ? { origin: command.origin } : {}),
        }, undefined, correlationKey);
        return null;
      }

      case "remove_queued_message":
      case "promote_queued_message": {
        // Queue mutations are synchronous control operations, like get_state.
        // Expiry must not abort unrelated work or replay a possibly applied
        // mutation.
        const result = await this.proc.sendCommand(command as { type: string }, GET_STATE_TIMEOUT_MS);
        return result ?? null;
      }

      // abort_and_restore_queue is omp's Esc: it takes queued user input back
      // atomically, then aborts, and returns the withdrawn messages.
      case "abort":
      case "abort_and_restore_queue": {
        // Mark the interrupted turn's upcoming terminal agent_end so it does
        // not dispatch conversation_completed (see agent_end handler).
        this._interruptEndPending = true;
        this.responseObserved = false;
        this.responseRunActive = false;
        const result = await this.withFinalRunningNotification(async () => {
          const response: unknown = await this.proc.sendCommand({ type });
          // If the prompt was aborted before the agent loop started, no
          // agent_end will arrive to clear the flag; the streaming flag still
          // tracks a live turn that ends with its own agent_end.
          this.promptRunning = false;
          this.continuationPending = false;
          this.clearLiveSnapshots();
          return response;
        });
        // Chat event action: conversation_interrupted (command accepted by omp).
        dispatchChatEvent("conversation_interrupted", this.chatEventPayload());
        return type === "abort" ? null : result ?? null;
      }

      case "goal": {
        // A goal pause/drop must also stop the child's own run: while the
        // goal was ACTIVE and is driving an in-flight continuation turn, the
        // status change alone only prevents FUTURE wakes — the agent keeps
        // working on the objective and the pause/drop reads as "not working".
        // Host-prompt runs belong to the user's prompt and are stopped only
        // by Stop (the web never interrupts a user-prompted turn here).
        const op = command.op as string;
        const goalWasActive = this._goalStatus === "active";
        const result = await this.proc.sendCommand(command as { type: string });
        this._goalStatus = readGoalStatus(result);
        if ((op === "pause" || op === "drop") && goalWasActive && this.streaming && !this._hostRun) {
          this._interruptEndPending = true;
          await this.withFinalRunningNotification(async () => {
            await this.proc.sendCommand({ type: "abort" });
            this.promptRunning = false;
            this.continuationPending = false;
          });
          dispatchChatEvent("conversation_interrupted", this.chatEventPayload());
        }
        return result ?? null;
      }

      case "get_state": {
        try {
          const state = await this.getStateWithTimeout();
          return this.buildWebState(state, command.systemPrompt !== false);
        } catch (error) {
          if (error instanceof RpcCommandTimeoutError || (error instanceof Error && error.name === "RpcCommandTimeoutError")) {
            // This is only an observer poll. A busy event loop or delayed RPC
            // response is not authority to stop generation or a pending tool.
            console.warn("[omp-web] status-query-timeout", JSON.stringify({ sessionId: this._sessionId, timeoutMs: GET_STATE_TIMEOUT_MS, running: this.isRunning(), action: "preserved", at: new Date().toISOString() }));
            throw new WebRpcError("The OMP status query timed out. The session was left running; retry shortly.", "session_state_timeout");
          }
          throw error;
        }
      }

      case "get_skill_diagnostics": {
        const result = await this.proc.sendCommand<unknown>({ type: "get_skill_diagnostics" }, GET_STATE_TIMEOUT_MS);
        return this.requireSkillDiagnostics(result);
      }

      case "cycle_thinking_level":
      case "set_thinking_level": {
        try {
          const result = await this.proc.sendCommand(command as { type: string }, preserveUnknownDelivery ? PROMPT_ACK_TIMEOUT_MS : undefined);
          this.invalidateSessionLists();
          return result ?? null;
        } catch (error) {
          if (error instanceof RpcCommandTimeoutError) {
            throw new WebRpcError("OMP did not acknowledge the thinking level change. Check the session's current setting.", "thinking_level_timeout");
          }
          throw error;
        }
      }

      case "set_skill_startup_diagnostics": {
        if (typeof command.enabled !== "boolean") {
          throw new WebRpcError("enabled must be a boolean", "invalid_skill_startup_diagnostics");
        }
        const result = await this.proc.sendCommand<unknown>({
          type: "set_skill_startup_diagnostics",
          enabled: command.enabled,
        }, GET_STATE_TIMEOUT_MS);
        return this.requireSkillDiagnostics(result);
      }

      case "set_model": {
        const { provider, modelId } = command as { provider: string; modelId: string };
        try {
          const model = await this.proc.sendCommand<OmpModel>({ type: "set_model", provider, modelId }, preserveUnknownDelivery ? PROMPT_ACK_TIMEOUT_MS : SET_MODEL_TIMEOUT_MS);
          invalidateModelsCache();
          this.invalidateSessionLists();
          return { id: model.id, provider: model.provider };
        } catch (error) {
          if (error instanceof RpcCommandTimeoutError) {
            // A pooled/linked setup that timed out may still have landed: report
            // unknown delivery instead of recycling the shared child.
            if (preserveUnknownDelivery) {
              throw new WebRpcError("The model change may have reached its session; check that session before retrying.", "host_offline", undefined, "unknown");
            }
            await this.destroyAndWait();
            throw new WebRpcError("The OMP session stopped responding and was reset.", "session_unresponsive");
          }
          throw error;
        }
      }
      case "set_fast_mode": {
        const enabled = command.enabled === true;
        const result = await this.proc.sendCommand<{ enabled?: boolean; active?: boolean }>({ type: "set_fast_mode", enabled });
        this.fastModeEnabled = result?.enabled ?? enabled;
        return { enabled: this.fastModeEnabled, active: result?.active ?? false };
      }

      case "set_slow_mode": {
        const enabled = command.enabled === true;
        const result = await this.proc.sendCommand<{ enabled?: boolean }>({ type: "set_slow_mode", enabled });
        return { enabled: result?.enabled ?? enabled };
      }

      case "edit_message":
        return this.editMessage(command.entryId);

      case "fork": {
        // omp's `branch` is pi-web's fork: it creates a branched session file
        // and switches this live process onto it (entryId must be a user
        // message entry, matching the web UI's fork buttons).
        if (this.bashRunning) {
          throw new Error("Cannot fork while a shell command is running");
        }
        const result = await this.proc.sendCommand<{ text: string; cancelled: boolean }>({
          type: "branch",
          entryId: command.entryId as string,
        });
        if (result.cancelled) return { cancelled: true };
        const newSessionId = await this.refreshIdentityAfterSessionChange();
        // `text` is the branched prompt omp hands back for edit-and-resend.
        return { cancelled: false, newSessionId, text: result.text };
      }

      case "new_session":
      case "switch_session": {
        const result = await this.proc.sendCommand<{ cancelled: boolean }>(command as { type: string });
        if (!result.cancelled) {
          const newSessionId = await this.refreshIdentityAfterSessionChange();
          return { cancelled: false, newSessionId };
        }
        return result;
      }

      case "compact": {
        try {
          return await this.withFinalRunningNotification(async () => {
            this.compacting = true;
            notifyRunningChange();
            try {
              const result = await this.proc.sendCommand<CompactionResultLike>({
                type: "compact",
                ...(command.customInstructions ? { customInstructions: command.customInstructions } : {}),
              });
              patchEstimatedTokensAfter(result);
              // Chat event action: context_compacted. sendCommand rejects on a
              // failed response (e.g. "Nothing to compact"), so this only
              // fires when compaction actually happened.
              dispatchChatEvent("context_compacted", this.chatEventPayload());
              return result;
            } finally {
              this.compacting = false;
            }
          });
        } finally {
          this.invalidateSessionLists();
        }
      }

      case "abort_compaction":
        // No dedicated RPC command; a plain abort cancels the in-flight turn
        // including compaction work.
        // Same as abort: the interrupted turn's terminal agent_end is not a
        // completion.
        this._interruptEndPending = true;
        await this.withFinalRunningNotification(() => this.proc.sendCommand({ type: "abort" }));
        return null;

      case "set_session_name": {
        const name = (command.name as string | undefined)?.trim();
        if (!name) throw new Error("Session name cannot be empty");
        await this.proc.sendCommand({ type: "set_session_name", name }, preserveUnknownDelivery ? PROMPT_ACK_TIMEOUT_MS : undefined);
        this._sessionName = name;
        this.invalidateSessionLists();
        return null;
      }

      case "get_session_stats": {
        const stats = await this.proc.sendCommand<Omit<SessionStatsInfo, "sessionName">>({ type: "get_session_stats" });
        return { ...stats, sessionName: this.resolveSessionName() };
      }

      case "get_last_assistant_text": {
        const data = await this.proc.sendCommand<{ text: string | null }>({ type: "get_last_assistant_text" });
        return { text: data.text ?? "" };
      }

      case "get_commands": {
        return this.proc.sendCommand<{ commands: RpcAvailableSlashCommand[] }>({ type: "get_available_commands" });
      }

      case "reload": {
        await this.restart();
        return { success: true };
      }

      case "ui_response": {
        const { id, value } = command;
        if (typeof id !== "number" && typeof id !== "string") throw new WebRpcError("Invalid dialog id", "invalid_ui_response");
        const key = String(id);
        const serverRequest = this.serverUiRequests.get(key);
        // The runner numbers its dialogs and ignores any other id; only ompweb's own confirms keep string ids.
        const runnerId = serverRequest ? undefined : /^\d+$/.test(key) ? Number(key) : NaN;
        if (runnerId !== undefined && !Number.isSafeInteger(runnerId)) throw new WebRpcError("Invalid dialog id", "invalid_ui_response");
        const pending = this.pendingUiRequests.get(key);
        const method = pending?.method;
        // A malformed answer would drop the dialog from reconnect replay while omp rejects it.
        if (value !== undefined && (method === "askDialog" || method === "formDialog") && !isRecord(value)) {
          throw new WebRpcError("Invalid dialog answer", "invalid_ui_response");
        }
        // omp's ask dialog parses the submitted results exactly: one answer per
        // question, only offered labels, no duplicate on a single-select. Refuse
        // a payload omp would reject before the dialog is consumed.
        if (value !== undefined && method === "askDialog" && isRecord(value) && value.kind === "submit") {
          const questions = pending && Array.isArray(pending.args) ? (pending.args as unknown[])[0] : undefined;
          const problem = askAnswersProblem(value.results, questions);
          if (problem) throw new WebRpcError(`Invalid ask dialog answers: ${problem}`, "invalid_ask_answers");
        }
        if (value !== undefined && method === "formDialog" && isRecord(value) && !isRecord(value.data)) {
          throw new WebRpcError("Invalid form dialog answer", "invalid_ui_response");
        }
        const wasPending = this.settlePendingUiRequest(key);
        if (serverRequest) {
          this.serverUiRequests.delete(key);
          serverRequest(value === true);
        } else {
          this.proc.sendFrame({ type: "ui_response", id: runnerId, value });
        }
        // omp sends no ui_end for a dialog the host answered; other tabs on this
        // session would keep showing it, so settle it for them here.
        if (wasPending) this.emit({ type: "ui_end", id });
        return null;
      }

      case "ui_input":
        this.proc.sendFrame({ type: "ui_input", id: command.id, data: command.data });
        return null;

      case "bash": {
        const proc = this.proc;
        if (command.excludeFromContext !== undefined && typeof command.excludeFromContext !== "boolean") {
          throw new Error("excludeFromContext must be a boolean");
        }
        // OMP >= 18.18.1 advertises this on the actual child; a host's installed
        // version cannot prove that an older, still-running child supports it.
        if (command.excludeFromContext === true &&
            (await proc.waitReady(READY_TIMEOUT_MS)).supportsBashExcludeFromContext !== true) {
          throw new WebRpcError(BASH_EXCLUDE_MESSAGE, "bash_exclude_unsupported");
        }
        // A turn may be running: omp runs the command beside it and, as its
        // terminal does, records the result only when the next prompt starts.
        if (this.bashRunning) {
          throw new Error("A shell command is already running");
        }
        this.bashRunning = true;
        notifyRunningChange();
        try {
          // omp holds the result back while it streams; frames and the reply
          // share stdout, so `streaming` when the reply is read is omp's own
          // `isStreaming`. Read it then: an agent_end in the same batch is
          // applied before this await resumes.
          let deferred = this.streaming;
          const result = await proc.sendCommand<BashResultInfo>({
            type: "bash",
            command: command.command as string,
            ...(command.excludeFromContext === true ? { excludeFromContext: true } : {}),
          }, undefined, () => { deferred = this.streaming; });
          return { ...result, deferred };
        } finally {
          this.bashRunning = false;
          this.invalidateSessionLists();
          notifyRunningChange();
        }
      }

      case "set_host_tools": {
        const tools = Array.isArray(command.tools) ? command.tools as Array<{ name?: unknown; [key: string]: unknown }> : [];
        const valid = tools.filter((t) => typeof t.name === "string" && t.name);
        // Merge the server agent tools (#275) into every registration when
        // the gate is on, so a later UI registration cannot drop them and
        // a no-tab session keeps them after its startup registration.
        // With the gate off the registration is exactly what the caller
        // asked for, so existing behavior and tests are unchanged.
        const merged = loadWebServerSettings().agentToolsEnabled
          ? [...valid, ...AGENT_TOOL_DEFINITIONS.filter((t) => !valid.some((v) => v.name === t.name))]
          : valid;
        if (this.hostOwnedLifecycle) {
          const previousNames = this.hostToolNames;
          this.hostToolNames = new Set(merged.map((t) => t.name as string));
          try {
            await this.proc.transport.setHostTools!(merged, [...this.hostUriSchemes].map(([scheme, { writable }]) => ({ scheme, writable: writable === true })));
          } catch (error) {
            this.hostToolNames = previousNames;
            throw error;
          }
          this.registeredHostTools = valid.filter((tool) => !AGENT_TOOL_NAMES.has(tool.name as string));
          this.hostToolsUnknown = false;
          return null;
        }
        // Applied as the successful reply is read, before a call in the same host-link batch is routed.
        await this.proc.sendCommand({ type: "set_host_tools", tools: merged }, undefined, (success) => {
          if (!success) return;
          this.hostToolNames = new Set(merged.map((t) => t.name as string));
          this.registeredHostTools = valid.filter((tool) => !AGENT_TOOL_NAMES.has(tool.name as string));
          // omp now knows exactly these: an adopted child's lost registration is replaced.
          this.hostToolsUnknown = false;
        });
        return null;
      }

      case "host_tool_result": {
        if (typeof command.id === "string") {
          this.pendingHostTools.delete(command.id);
          this.unparkHostTool(command.id);
        }
        // Fire-and-forget frame: preserves the original request id (sendCommand
        // would mint a fresh id and await a reply the agent never sends).
        this.proc.sendFrame(command as { type: string; [key: string]: unknown });
        return null;
      }

      case "set_host_uri_schemes": {
        const schemes = Array.isArray(command.schemes) ? command.schemes as Array<{ scheme?: unknown; writable?: unknown; [key: string]: unknown }> : [];
        if (this.hostOwnedLifecycle) {
          const previous = this.hostUriSchemes;
          this.hostUriSchemes = new Map(schemes.filter((entry) => typeof entry.scheme === "string" && entry.scheme).map((entry) => [entry.scheme as string, { writable: entry.writable === true }]));
          try {
            const tools = this.registeredHostTools ?? [];
            const merged = loadWebServerSettings().agentToolsEnabled
              ? [...tools, ...AGENT_TOOL_DEFINITIONS.filter((tool) => !tools.some((entry) => entry.name === tool.name))]
              : tools;
            await this.proc.transport.setHostTools!(merged, [...this.hostUriSchemes].map(([scheme, { writable }]) => ({ scheme, writable: writable === true })));
          } catch (error) {
            this.hostUriSchemes = previous;
            throw error;
          }
          this.registeredHostUriSchemes = schemes;
          return null;
        }
        await this.proc.sendCommand({ type: "set_host_uri_schemes", schemes }, undefined, (success) => {
          if (!success) return;
          this.registeredHostUriSchemes = schemes;
          this.hostUriSchemes = new Map();
          for (const entry of schemes) {
            if (typeof entry.scheme === "string" && entry.scheme) {
              this.hostUriSchemes.set(entry.scheme, { writable: entry.writable === true });
            }
          }
        });
        return null;
      }

      case "host_uri_result": {
        if (typeof command.id === "string") this.pendingHostUris.delete(command.id);
        // Fire-and-forget frame: preserves the original request id (sendCommand
        // would mint a fresh id and await a reply the agent never sends).
        this.proc.sendFrame(command as { type: string; [key: string]: unknown });
        return null;
      }

      default: {
        if (PASSTHROUGH_COMMANDS.has(type)) {
          try {
            // Mark the interrupted turn's upcoming terminal agent_end (see
            // the abort case); must be set before the command is sent so the
            // end frame cannot arrive before the flag.
            if (type === "abort_and_prompt") {
              this._interruptEndPending = true;
              this.responseObserved = false;
              this.responseRunActive = false;
              this.streamSequence += 1;
            }
            const result: unknown = await this.sendNativeMessageCommand(
              command as { type: string },
              type === "abort_and_prompt" ? PROMPT_ACK_TIMEOUT_MS : type === "predict_word" ? PREDICT_WORD_TIMEOUT_MS : undefined,
              correlationKey,
            );
            // Chat event action: conversation_interrupted (the interrupt half
            // of abort_and_prompt was accepted).
            if (type === "abort_and_prompt") dispatchChatEvent("conversation_interrupted", this.chatEventPayload());
            return result ?? null;
          } catch (error) {
            if (type === "abort_and_prompt" && (error instanceof RpcCommandTimeoutError || (error instanceof Error && error.name === "RpcCommandTimeoutError"))) {
              await this.destroyAndWait();
              throw new WebRpcError("The OMP session stopped responding and was reset.", "session_unresponsive");
            }
            throw error;
          }
        }
        throw new Error(`Unsupported command: ${type}`);
      }
    }
  }

  /**
   * Degrade a prompt/steer frame into omp's follow-up queue while omp-web's
   * own shell command (`!`, set as `bashRunning` for the whole `bash` RPC)
   * owns the child. omp would refuse a prompt then — and aborting or erroring
   * loses the user's message mid-task — so the message is forwarded as
   * `follow_up` instead: the queue stays omp-owned (its `queue_update`/
   * `get_state` snapshots feed every client's chips) and omp delivers the
   * message after the shell command finishes, exactly as a queued follow-up
   * sent during a run. The reply carries the degradation so the client can
   * tell the user their message was queued, not steered.
   */
  private async queueWhileShellRunning(command: Record<string, unknown>, correlationKey: object = command): Promise<unknown> {
    const images = toImageContents(command.images);
    await this.sendNativeMessageCommand({
      type: "follow_up",
      message: command.message as string,
      ...(images ? { images } : {}),
      ...(isClientMessageId(command.clientMessageId) ? { clientMessageId: command.clientMessageId } : {}),
      ...(isRecord(command.origin) ? { origin: command.origin } : {}),
    }, undefined, correlationKey);
    return { queued: true, queue: "followUp", reason: "shellRunning" };
  }

  destroy(reason = "unspecified"): void {
    void this.destroyAndWait(reason);
  }

  /** Destroy and resolve only after the omp child has fully exited. Callers
   * that delete the session file afterwards must await this — omp flushes
   * session state on shutdown and would otherwise recreate the file. */
  async destroyAndWait(reason = "unspecified", stopShared = false): Promise<void> {
    // Re-entrant calls join the in-flight dispose; without this a new spawn
    // can overlap the old child's shutdown (see startRpcSession).
    if (this.destroyPromise) return untilHostDown(this.host, this.destroyPromise);
    if (!this._alive) return;
    console.info("[omp-web] session-dispose", JSON.stringify({ sessionId: this._sessionId, reason, running: this.isRunning(), pendingDialogs: this.pendingUiRequests.size, at: new Date().toISOString(), caller: new Error().stack?.split("\n").slice(2, 5).map((line) => line.trim()) }));
    this.abortServerToolCalls();
    this._alive = false;
    this.reportInterest();
    this.deliveredCallbacks.clear();
    // Early dispose settle (#403): every observer learns the run is over as
    // soon as this wrapper stops owning its child — not only once the child
    // actually exits, which can wait on a dropped host link. The wrapper's
    // own frames stop flowing at the same instant.
    this.emit({ type: "process_exit", reason });
    this.streaming = false;
    this.promptRunning = false;
    this.compacting = false;
    this.responseObserved = false;
    this.responseRunActive = false;
    this.clearLiveSnapshots();
    this.registeredHostUriSchemes = null;
    this.emit({ type: "session_destroyed" });
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.reapTimer) {
      clearTimeout(this.reapTimer);
      this.reapTimer = null;
    }
    this.clearStallWatchdog();
    if (this.sessionFileSignalTimer) {
      clearTimeout(this.sessionFileSignalTimer);
      this.sessionFileSignalTimer = null;
    }
    this.unsubscribeFrames?.();
    this.subagentStream.dispose();
    this.unsubscribeHostStatus?.();
    this.unsubscribeHostStatus = null;
    this.clearPendingUiRequests();
    this.continuationPending = false;
    // A session destroyed without a terminal agent_end (idle timeout, delete,
    // crash) must not leave a stale per-run entry in the dispatcher's
    // globalThis Map.
    clearChatActionRunState(this._sessionId);
    this._todoPhases = null;
    if (this.mcpListWaiter) {
      clearTimeout(this.mcpListWaiter.timer);
      this.mcpListWaiter.reject(new Error("Session was closed while loading MCP servers"));
      this.mcpListWaiter = null;
    }
    // The registry drops this wrapper only once the child has really exited.
    const disposed = this.proc.dispose(5_000, stopShared).catch(() => {}).then(() => this.onDestroyCallback?.());
    this.destroyPromise = disposed;
    for (const id of this.pendingHostTools.keys()) this.cancelPendingHostTool(id);
    for (const timer of this.parkedHostTools.values()) clearTimeout(timer);
    this.parkedHostTools.clear();
    this.hostToolNames.clear();
    this.registeredHostTools = null;
    this.pendingHostUris.clear();
    this.hostUriSchemes.clear();
    this.registeredHostUriSchemes = null;
    this.emit({ type: "session_destroyed" });
    notifyRunningChange();
    // Keep this registry entry discoverable until the underlying child has
    // stopped (a child behind a dropped link exits only when the link returns,
    // so waiting for it would pin the teardown). A concurrent replacement then
    // waits for destroyPromise instead of spawning a second process against
    // the same session journal.
    await untilHostDown(this.host, disposed);
  }
}

/** `promise`, or sooner once `host`'s link is down: a child behind a dropped
 * link exits only when it returns, and nothing may wait that long. */
function untilHostDown(host: Host, promise: Promise<void>): Promise<void> {
  if (!isLinkUp(host.status())) return Promise.resolve();
  const { promise: settled, resolve } = Promise.withResolvers<void>();
  const unsubscribe = host.onStatus((status) => {
    if (!isLinkUp(status)) resolve();
  });
  void promise.then(resolve);
  return settled.finally(unsubscribe);
}

// ============================================================================
// Session registry
// ============================================================================
/** Per-running-session display metadata, broadcast with the running ids so
 *  the sidebar can render a placeholder row for a session whose JSONL file
 *  does not exist yet (first turn still starting): which workspace it belongs
 *  to and what it was asked to do — never a bare session-id fragment parked
 *  under whichever workspace the user happens to be viewing. */
export interface RunningSessionMeta {
  id: string;
  cwd: string;
  prompt?: string;
  /** Absent on this machine, as on `SessionInfo`: the sidebar groups a placeholder under it. */
  hostId?: string;
  /** A blocking dialog (ask, confirm, input, …) waits for the user. */
  awaitingInput?: true;
}

export interface RunningSessionUpdate {
  ids: string[];
  meta: RunningSessionMeta[];
  refreshSessionList: boolean;
  exitedSessions: ExitedRpcSession[];
}

declare global {
  var __ompSessions: Map<string, AgentSessionWrapper> | undefined;
  var __ompStartLocks: Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> | undefined;
  var __ompRunningListeners: Set<(update: RunningSessionUpdate) => void> | undefined;
  var __ompHostToolListeners: Set<(call: CrossSessionHostToolEvent) => void> | undefined;
  var __ompExitedSessions: Map<string, ExitedRpcSession> | undefined;
  var __ompFrameTaps: Set<(wrapper: AgentSessionWrapper, event: AgentEvent) => void> | undefined;
  var __ompSessionMoveListeners: Set<(from: string, to: string) => void> | undefined;
  var __ompAskClosedListeners: Set<(sessionId: string) => void> | undefined;
  var __ompNativeWrites: WeakSet<object> | undefined;
}

function nativeWrites(): WeakSet<object> {
  return (globalThis.__ompNativeWrites ??= new WeakSet());
}

/** True once some wrapper began writing this submitted command to omp's stdin; never before. */
export function nativeWriteStarted(command: object): boolean {
  return nativeWrites().has(command);
}


function getExitedMap(): Map<string, ExitedRpcSession> {
  if (!globalThis.__ompExitedSessions) globalThis.__ompExitedSessions = new Map();
  return globalThis.__ompExitedSessions;
}

export function getExitedRpcSessions(): ExitedRpcSession[] {
  return [...getExitedMap().values()];
}

export function getExitedRpcSession(sessionId: string): ExitedRpcSession | undefined {
  return getExitedMap().get(sessionId);
}

/** Clear the visible crash state once a replacement child is ready. */
export function clearExitedRpcSession(sessionId: string): boolean {
  const cleared = getExitedMap().delete(sessionId);
  if (cleared) notifyRunningChange();
  return cleared;
}

function getRegistry(): Map<string, AgentSessionWrapper> {
  if (!globalThis.__ompSessions) {
    globalThis.__ompSessions = new Map();
    const cleanup = () => {
      // Children dying from here on are the shutdown, not finished runs.
      markShuttingDown();
      // Every child runs under a host daemon: nothing more reaches it (no kill, no
      // host tool rejection as tabs close on the way out), and the next server adopts them.
      freezeHostLinks();
    };
    process.once("exit", cleanup);
    process.once("SIGINT", cleanup);
    process.once("SIGTERM", cleanup);
  }
  return globalThis.__ompSessions;
}

function getLocks(): Map<string, Promise<{ session: AgentSessionWrapper; realSessionId: string }>> {
  if (!globalThis.__ompStartLocks) globalThis.__ompStartLocks = new Map();
  return globalThis.__ompStartLocks;
}
export function getRpcSession(sessionId: string): AgentSessionWrapper | undefined {
  return getRegistry().get(sessionId);
}

export function getRunningRpcSessionIds(): string[] {
  const ids = new Set<string>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) ids.add(session.sessionId || sessionId);
  }
  return [...ids];
}

export interface RunningRpcSession {
  id: string;
  cwd: string;
  /** Absent on this machine, as on `SessionInfo`: the sidebar groups a placeholder under it. */
  hostId?: string;
}

/** Running sessions with their spawn metadata: ids deduplicated (moved
 *  sessions report their current id; registry aliases never duplicate). */
/** Every registry key of the wrapper under `sessionId` (its id and the aliases omp's moves left), else `[sessionId]`. */
export function getRpcSessionKeys(sessionId: string): string[] {
  const wrapper = getRegistry().get(sessionId);
  if (!wrapper) return [sessionId];
  return [...getRegistry()].flatMap(([key, live]) => (live === wrapper ? [key] : []));
}

export function getRunningRpcSessions(): RunningRpcSession[] {
  const map = new Map<string, RunningRpcSession>();
  for (const [sessionId, session] of getRegistry()) {
    if (session.isRunning()) {
      const id = session.sessionId || sessionId;
      map.set(id, {
        id,
        cwd: session.cwd,
        ...(session.host.id === LOCAL_HOST_ID ? {} : { hostId: session.host.id }),
        ...(session.isAwaitingInput() ? { awaitingInput: true as const } : {}),
      });
    }
  }
  return [...map.values()];
}

/** Display metadata for every running RPC session, keyed to the ids
 *  getRunningRpcSessionIds reports (moved sessions report their current id;
 *  registry aliases never duplicate an entry). */
export function getRunningRpcSessionMeta(): RunningSessionMeta[] {
  const byId = new Map<string, RunningSessionMeta>();
  for (const [sessionId, session] of getRegistry()) {
    if (!session.isRunning()) continue;
    const id = session.sessionId || sessionId;
    if (byId.has(id)) continue;
    byId.set(id, { id, cwd: session.cwd, ...(session.firstPrompt ? { prompt: session.firstPrompt } : {}) });
  }
  return [...byId.values()];
}

/** Ids of sessions with a live omp process (turn running or idle). */
export function getLiveRpcSessionIds(): string[] {
  return [...getRegistry()].filter(([, session]) => session.isAlive?.()).map(([sessionId]) => sessionId);
}

/** Stop all live omp children after an explicit runtime update. The browser will
 * reconnect sessions on demand and start them with the updated executable. */
export async function restartAllRpcSessions(): Promise<number> {
  // An update changes this machine's omp only; remote runs keep going.
  const sessions = [...new Set(getRegistry().values())].filter((session) => session.host.id === LOCAL_HOST_ID);
  // A single session may fail to tear down (e.g. a half-open SSE stream);
  // that must not block restarting the rest.
  await Promise.all(sessions.map((session) => session.destroyAndWait("runtime-update", true)));
  return sessions.length;
}

// ----------------------------------------------------------------------------
// Running-status broadcaster
//
// Pushes the current set of running session ids to subscribers whenever any
// session's running state may have changed. This lets the sidebar receive live
// updates over SSE instead of polling. Listeners live on globalThis so they
// survive a `bun --hot` re-evaluation.
// ----------------------------------------------------------------------------

function getRunningListeners(): Set<(update: RunningSessionUpdate) => void> {
  if (!globalThis.__ompRunningListeners) globalThis.__ompRunningListeners = new Set();
  return globalThis.__ompRunningListeners;
}

/** Subscribe to running-session-id changes and session-list refreshes. */
export function subscribeRunningSessions(listener: (update: RunningSessionUpdate) => void): () => void {
  const listeners = getRunningListeners();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** See every wrapper's frames after its listeners, without counting as a subscriber (the reapers ignore it):
 * server bookkeeping such as the message outbox's late hand-off. */
export function tapSessionFrames(tap: (wrapper: AgentSessionWrapper, event: AgentEvent) => void): () => void {
  const taps = (globalThis.__ompFrameTaps ??= new Set());
  taps.add(tap);
  return () => { taps.delete(tap); };
}

const isAskRequest = (event: UnsequencedAgentEvent | undefined): boolean => event?.method === "askDialog" || event?.method === "formDialog";

/** A session's last open ask closed (answered, cancelled, expired or its child gone): the outbox's held steers may go. */
export function onAskClosed(listener: (sessionId: string) => void): () => void {
  const listeners = (globalThis.__ompAskClosedListeners ??= new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Confirmed ownership moves only, after registry aliases exist and before observers see the new identity. */
export function onSessionMove(listener: (from: string, to: string) => void): () => void {
  const listeners = (globalThis.__ompSessionMoveListeners ??= new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// ----------------------------------------------------------------------------
// Cross-session host tool calls
//
// A registered host tool called while no tab watches its session goes to every
// open omp-web tab (over the `host-tools` event-stream channel) instead of being rejected.
// ----------------------------------------------------------------------------

function getHostToolListeners(): Set<(call: CrossSessionHostToolEvent) => void> {
  if (!globalThis.__ompHostToolListeners) globalThis.__ompHostToolListeners = new Set();
  return globalThis.__ompHostToolListeners;
}

/** Subscribe to host tool calls for sessions no tab is currently watching. */
export function subscribeHostToolCalls(listener: (call: CrossSessionHostToolEvent) => void): () => void {
  const listeners = getHostToolListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      for (const session of getRegistry().values()) session.rejectCrossSessionHostTools();
    }
  };
}

let lastRunningSnapshot = "";

/**
 * Recompute the running-session-id set and, when it changes, broadcast it.
 * A session file may first appear after its id starts running, so callers can
 * force one otherwise-identical update to refresh sidebar session metadata.
 */
export function notifyRunningChange({ refreshSessionList = false }: { refreshSessionList?: boolean } = {}): void {
  const ids = getRunningRpcSessionIds();
  const meta = getRunningRpcSessionMeta();
  const exitedSessions = getExitedRpcSessions();
  const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
  // meta is part of the change signature: the first prompt's text arrives
  // after the id starts running, and the placeholder row must update then.
  const snapshot = JSON.stringify([ids.slice().sort(), meta.slice().sort(byId), exitedSessions.slice().sort(byId)]);
  if (snapshot === lastRunningSnapshot && !refreshSessionList) return;
  lastRunningSnapshot = snapshot;
  syncInterruptibleSessions();
  const update: RunningSessionUpdate = { ids, meta, refreshSessionList, exitedSessions };
  for (const listener of getRunningListeners()) {
    try { listener(update); } catch { /* ignore listener errors */ }
  }
}

/** Record which sessions are mid-run, for resume after a restart. */
export function syncInterruptibleSessions(): void {
  const registry = getRegistry();
  const running = new Map<string, InterruptibleSession>();
  for (const session of registry.values()) {
    if (!session.hostOwnedLifecycle && session.sessionId && session.isRunning()) running.set(session.sessionId, { id: session.sessionId, advisor: session.advisorSpawned, hostId: session.host.id });
  }
  recordRunningSessions([...running.values()], (id) => registry.get(id)?.isAlive() === true);
}

/**
 * Restart the sessions that were mid-run when omp-web last stopped and ask
 * each to continue. Only runs when the auto-resume setting is on. Each session,
 * this machine's included, waits for its host's hello: a child its daemon still
 * runs is adopted there, and only a dead one resumes, after its orphan's exit.
 */
export async function resumeInterruptedSessions(): Promise<void> {
  resumeOnHostLink(takeInterruptedSessions(), resumeSession);
}

/** Start an interrupted session again on its host and ask it to continue. Never rejects. */
async function resumeSession({ id, advisor, hostId }: InterruptibleSession): Promise<void> {
  try {
    const host = getHost(hostId);
    if (hostOwnsLifecycle(hostId)) return;
    const target = host && await sessionSpawnTarget(id, host);
    if (!host || !target) return;
    const { session } = await startRpcSession(id, target.sessionFile, target.cwd, undefined, advisor, target.recordedCwd, undefined, host);
    await session.send({ type: "prompt", message: RESUME_PROMPT });
    console.log(`[omp-web] resumed interrupted session ${id}`);
  } catch (error) {
    console.warn(`[omp-web] could not resume session ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Get or create the omp RPC process for the given session.
 * For new sessions (sessionFile === ""), omp generates its own id.
 * Pass toolNames to pre-configure the builtin toolset of a NEW session
 * (empty array = all tools disabled); ignored when resuming.
 */
declare global {
  var __ompAgentToolGuard: AgentToolGuard | undefined;
}

/** Process-wide loop/spam guard for server agent tools (#275). Stored on
 * globalThis like the session registry so a hot reload does not silently
 * reset the chain depths mid-loop. */
function getAgentToolGuard(): AgentToolGuard {
  if (!globalThis.__ompAgentToolGuard) globalThis.__ompAgentToolGuard = new AgentToolGuard();
  return globalThis.__ompAgentToolGuard;
}

/** A person's message reached the session (#591): every id it answers to starts a new agent-tool chain. */
export function resetAgentToolChainDepth(...sessionIds: string[]): void {
  const guard = getAgentToolGuard();
  for (const sessionId of sessionIds) {
    if (!sessionId) continue;
    for (const key of getRpcSessionKeys(sessionId)) guard.resetDepth(key);
  }
}

/** omp's command for each agent-tool delivery; the `Record` makes a new delivery fail to compile until it is mapped. */
const DELIVERY_COMMAND: Record<AgentToolDeliverInput["delivery"], string> = { prompt: "prompt", steer: "steer", followUp: "follow_up" };

/**
 * Real session operations behind lib/agent-tools executeAgentTool.
 * Reuses the existing spawn/resume and message-send paths (startRpcSession,
 * wrapper.send) instead of a second session engine. Delivery rules, kept
 * explicit because omp's commands do not all make sense in every state:
 * - prompt: only when the target is idle (starts a new turn);
 * - steer: only when the target is running (steers that turn);
 * - followUp: any state (queues behind a running turn, or starts one
 *   when idle — omp owns the queue, as with the UI's follow-ups).
 * A waited delivery registers its turn-end waiter BEFORE sending, then
 * reads the turn's final text with get_last_assistant_text.
 */
function createAgentToolOps(source: AgentToolContext, replaying: boolean): AgentToolSessionOps {
  const hosts = (): AgentToolHost[] => {
    const local = getHost(LOCAL_HOST_ID);
    return [
      { id: local.id, label: local.label, online: isLinkUp(local.status()), allowAgentStart: true },
      ...listHosts().map((h) => ({ id: h.id, label: h.label, online: isLinkUp(h.status), allowAgentStart: h.allowAgentStart })),
    ];
  };
  return {
    github: createGithubToolOps(hosts),
    async listSessions() {
      const running = new Set(getRunningRpcSessionIds());
      const sessions = await listSessionsAllHosts();
      return sessions.map((s) => ({ id: s.id, name: s.name, cwd: s.cwd, running: running.has(s.id), hostId: s.hostId ?? LOCAL_HOST_ID }));
    },

    listHosts: hosts,

    async createSession(input, authorize) {
      const authorizeHost = (host: Host) => {
        const configured = this.listHosts().find((candidate) => candidate.id === host.id);
        if (!configured) throw new Error(`Unknown host: ${host.id}`);
        return authorize(configured);
      };
      const initialize = async (session: AgentSessionWrapper, preserveUnknownDelivery: boolean, promptId = input.clientMessageId) => {
        if (input.provider && input.modelId) {
          await session.send({ type: "set_model", provider: input.provider, modelId: input.modelId }, { preserveUnknownDelivery });
        }
        if (input.name) await session.send({ type: "set_session_name", name: input.name }, { preserveUnknownDelivery });
        if (input.prompt) await session.send({
          type: "prompt",
          message: input.prompt,
          ...(promptId ? { clientMessageId: promptId } : {}),
        }, { preserveUnknownDelivery, origin: input.origin });
      };
      if (!input.shareWorkspace && !input.explicitHost && input.hostId === source.sourceHostId) {
        const sessions = await listSessionsAllHosts();
        const origin = sessions.find((session) => session.id === source.sourceSessionId && (session.hostId ?? LOCAL_HOST_ID) === source.sourceHostId);
        const bindings = poolProjectBindings(loadPools()).get(source.sourceHostId);
        const binding = bindings?.get(comparableProjectPath(input.cwd === source.sourceCwd
          ? origin?.projectRoot ?? origin?.cwd ?? source.sourceCwd : input.cwd));
        if (binding) {
          const creationId = createHash("sha256").update("ompweb:agent-creation:v1:")
            .update(JSON.stringify([source.sourceSessionId, source.sourceRequestId])).digest("hex");
          const result = await startPooledSession({
            creationId,
            poolId: binding.pool.id,
            projectId: binding.project.id,
            intent: { ...input, clientMessageId: undefined, origin: undefined },
          }, async (host, prepared, id, onStarted) => {
            const started = await startNewRpcSession(host, prepared.cwd, undefined, false, true, id);
            if (!started.ok) throw new HostOpError(started.status, started.code, started.error);
            const { session, realSessionId } = started.value;
            await onStarted(realSessionId);
            const promptId = input.prompt
              ? createHash("sha256").update(`ompweb:agent-prompt:v1:${creationId}`).digest("hex")
              : undefined;
            await session.withPendingCommand(() => initialize(session, true, promptId), true);
            return { sessionId: realSessionId, sessionName: input.name ?? null };
          }, authorizeHost);
          const placedHost = getHost(result.hostId);
          return {
            sessionId: result.sessionId,
            sessionName: input.name ?? null,
            session: {
              id: result.sessionId, name: input.name ?? null, hostId: result.hostId,
              hostLabel: placedHost?.label ?? result.hostId, cwd: result.cwd,
            },
          };
        }
      }
      // Standalone/shared creations have no durable admission identity and cannot safely be replayed.
      if (replaying) throw new Error(AGENT_TOOL_UNKNOWN_OUTCOME);
      const host = getHost(input.hostId);
      if (!host) throw new Error(`Unknown host: ${input.hostId}`);
      if (!(await authorizeHost(host))) throw new Error(`The user declined to start a session on ${host.label}.`);
      const preparing = !!(input.prompt || input.name || (input.provider && input.modelId));
      const started = await startNewRpcSession(host, input.cwd, undefined, undefined, preparing);
      if (!started.ok) throw new Error(started.error);
      const { session, realSessionId } = started.value;
      try {
        const run = () => initialize(session, false);
        if (preparing) await session.withPendingCommand(run, true);
        else await run();
      } catch (error) {
        // As /api/agent/new: behind a dropped link the prompt may be running there, so the wrapper stays.
        if (!(error instanceof WebRpcError && error.code === "host_offline")) await session.destroyAndWait();
        throw error;
      }
      return {
        sessionId: realSessionId,
        sessionName: input.name ?? null,
        session: { id: realSessionId, name: input.name ?? null, hostId: host.id, hostLabel: host.label, cwd: input.cwd },
      };
    },

    async deliver(input): Promise<AgentToolDeliverResult> {
      const live = getRpcSession(input.sessionId);
      let wrapper = live?.isAlive() ? live : undefined;
      let cold = false;
      if (!wrapper) {
        const host = await hostForSessionId(input.sessionId);
        const target = host && await sessionSpawnTarget(input.sessionId, host);
        if (!host || !target) throw new Error(`Session not found: ${input.sessionId}`);
        // The open's preparation lease keeps an idle shared child (and its advisor mode) until the message is sent.
        const started = await startRpcSession(input.sessionId, target.sessionFile, target.cwd, undefined, undefined, target.recordedCwd, undefined, host, true);
        wrapper = started.session;
        cold = true;
      }
      const target = wrapper;
      // A steer would interrupt the target's open ask: it goes as a follow-up, which the result reports.
      let delivery = input.delivery;
      const send = async () => {
        const wasRunning = target.isRunning();
        if (input.delivery === "prompt" && wasRunning) {
          throw new Error("Target session is running; use delivery \"steer\" or \"followUp\" for a running target.");
        }
        if (input.delivery === "steer" && !wasRunning) {
          throw new Error("Target session is not running; use delivery \"prompt\" to start a turn.");
        }
        if (delivery === "steer" && target.isAwaitingAsk()) delivery = "followUp";
        const terminalEndsNeeded = delivery === "followUp" && wasRunning ? 2 : 1;
        const waiter = input.wait ? target.waitForTurnEnd(input.waitTimeoutMs, terminalEndsNeeded) : null;
        await target.send({
          type: DELIVERY_COMMAND[delivery],
          message: input.message,
          clientMessageId: input.clientMessageId,
        }, { origin: input.origin });
        input.onAccepted?.();
        return { waiter }; // Boxed: the lease ends at delivery, not at the turn's end.
      };
      const { waiter } = cold ? await wrapper.withPendingCommand(send, true) : await send();
      if (!input.wait || !waiter) {
        return { accepted: true, targetSessionId: input.sessionId, delivery, waited: false, responseText: null };
      }
      await waiter;
      const last = (await wrapper.send({ type: "get_last_assistant_text" })) as { text?: unknown } | null;
      return {
        accepted: true,
        targetSessionId: input.sessionId,
        delivery,
        waited: true,
        responseText: typeof last?.text === "string" ? last.text : null,
      };
    },

    async sessionHostId(sessionId) {
      const live = getRpcSession(sessionId);
      if (live?.isAlive()) return live.host.id;
      return (await hostForSessionId(sessionId))?.id ?? null;
    },
  };
}

/** A creation uses the existing startup locks/registry, including a child whose handshake was interrupted. */
export function getRpcCreationSession(creationId: string): Promise<{ session: AgentSessionWrapper; realSessionId: string }> | null {
  const key = `__new__${creationId}`;
  const locks = getLocks();
  const pending = locks.get(key);
  if (pending) return pending;
  const session = getRegistry().get(key);
  if (!session?.isAlive()) return null;
  if (session.sessionId && getRegistry().get(session.sessionId) === session) return Promise.resolve({ session, realSessionId: session.sessionId });
  const recovering = session.adopt().then(() => {
    registerSession(session);
    getRegistry().set(key, session);
    return { session, realSessionId: session.sessionId };
  }).finally(() => { if (locks.get(key) === recovering) locks.delete(key); });
  locks.set(key, recovering);
  return recovering;
}

/**
 * Spawn a brand-new session on `host` in `cwd`, checked where it lives: the
 * host answers with the path it will use. Registers this machine's cwd with
 * its file routes, and refreshes the host's session list.
 */
export async function startNewRpcSession(
  host: Host,
  cwd: string,
  toolNames?: string[],
  advisor?: boolean,
  preparingCommand = false,
  creationId?: string,
): Promise<OpResult<{ session: AgentSessionWrapper; realSessionId: string }>> {
  if (creationId !== undefined && !CREATION_ID_RE.test(creationId)) {
    return { ok: false, status: 400, code: "invalid_creation_id", error: "Invalid creation identity" };
  }
  if (creationId !== undefined) {
    const existing = getRpcCreationSession(creationId);
    if (existing) {
      const value = await existing;
      if (value.session.host.id !== host.id || value.session.cwd !== cwd) {
        return { ok: false, status: 409, code: "creation_conflict", error: "Creation identity belongs to a different host or worktree" };
      }
      return { ok: true, value };
    }
  }
  const validated = await host.sessionOps.validateCwd(cwd);
  if (!validated.ok) return validated;
  const spawnCwd = validated.value.cwd;
  if (creationId !== undefined && spawnCwd !== cwd) {
    return { ok: false, status: 409, code: "prepared_cwd_changed", error: "The prepared worktree is no longer available" };
  }
  const tempKey = `__new__${creationId ?? randomUUID()}`;
  const started = await startRpcSession(tempKey, "", spawnCwd, toolNames, advisor, undefined, undefined, host, preparingCommand, creationId);
  // Without this a file request under a brand-new cwd would 403 for up to the allowed-roots cache TTL.
  // Never for another host: its paths do not exist on this machine.
  if (host.id === LOCAL_HOST_ID) allowFileRoot(spawnCwd);
  invalidateHostSessionList(host.id);
  return { ok: true, value: started };
}

export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string,
  toolNames?: string[],
  /** Spawn-time --advisor flag. Pass an explicit boolean to replace an idle
   * child whose flag differs; pass undefined to reuse whatever is alive. */
  advisor?: boolean,
  /** The cwd recorded in the session file header, used to detect a spawn
   * fallback (recorded dir gone) and warn the user. Omit for new sessions. */
  recordedCwd?: string | null,
  /** Spawn-time startup options: a model binding that replaces the session's
   * saved (unrestorable) model, or an explicit force past the pre-flight.
   * `startup.modelOverride` is also the spawn's `--model` binding
   * (provider/modelId): it replaces the saved model and skips its restore
   * check, so a cold set_model can recover a session whose saved model is
   * gone (#277). Ignored when a live child is reused; the caller's set_model
   * RPC then runs against that child as before. The spawn alone does not
   * rewrite the session file, so a later spawn without an override still
   * hits the old saved model until omp records a new one (a successful
   * set_model RPC or a completed turn); the picker path re-binds on each
   * cold switch, so the user is never stuck on the unrestorable model. */
  startup?: SessionStartupBinding,
  /** Machine the child runs on; defaults to this one — reached through its
   * daemon link like any other host (offline while no daemon is linked). */
  host: Host = getHost(LOCAL_HOST_ID),
  preparingCommand = false,
  /** Stable independent creation; never set for ordinary standalone starts or resumes. */
  creationId?: string,
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  const registry = getRegistry();
  const locks = getLocks();
  const launch: SpawnRequest = {
    cwd,
    recordedCwd: recordedCwd ?? null,
    sessionFile,
    toolNames,
    advisor: advisor === true,
    // The fork binds the caller's startup override (a rebind dialog, a cold
    // set_model, or a rename the pre-flight finds) at spawn time; the loop
    // below stamps the checked value before each spawn.
    spawnModel: startup?.modelOverride
      ? `${startup.modelOverride.provider}/${startup.modelOverride.modelId}`
      : undefined,
    ...(creationId === undefined ? {} : { creationId }),
  };
  let replacement: SpawnResult | undefined;

  // A child of this session the host still ran from before a restart of this
  // server is being adopted or killed. Waiting here, before the registry and
  // the lock, lets a start join an adopted child; a killed one must exit first:
  // two children must never write one session file. A live wrapper is past that.
  if (sessionFile && !registry.get(sessionId)?.isAlive()) await orphanExit(host.id, sessionId);

  const existing = registry.get(sessionId);
  // Union semantics, matching the spawn below and the wrapper identity:
  // workspace advisor=true forces the flag on. The gate must compare this
  // same effective value — comparing the raw toggle would destroy+respawn a
  // workspace-forced child on every toggle-off prompt. The workspace half is
  // what the host reported at the live child's spawn: asking it again would
  // cost a remote host a round trip on every prompt.
  const effectiveAdvisor = advisor === true || existing?.launchAdvisor === true;

  if (existing?.isAlive()) {
    // --advisor is a spawn-time flag with no runtime RPC. When the caller
    // carries an explicit advisor setting that differs from the live child's,
    // replace the child so the toggle takes effect on the next prompt. Busy
    // children are kept (a mid-run swap would drop in-flight work) and pick
    // the new flag up at the next natural respawn; callers that pass no
    // advisor opinion (undefined) simply reuse whatever is running. Only a legacy
    // adopted child's flag is unknown; shared channels report their actual launch mode.
    if (advisor === undefined || (existing.adopted && !existing.hostOwnedLifecycle) || existing.advisorSpawned === effectiveAdvisor
      || existing.isRunning() || existing.isEditingHistory() || (existing.hostOwnedLifecycle && !existing.canReplaceAdvisor())) {
      return { session: existing, realSessionId: existing.sessionId };
    }
    if (existing.hostOwnedLifecycle) {
      replacement = await existing.replaceAdvisorIfIdle(launch, preparingCommand) ?? undefined;
      if (!replacement) return { session: existing, realSessionId: sessionId };
    } else {
      await existing.destroyAndWait("advisor", true);
    }
  }
  // A wrapper whose omp child is still flushing/exiting must fully dispose
  // before a replacement spawns — two children touching the same .jsonl would
  // race on resume/delete/archive.
  if (existing?.destroyPromise) await untilHostDown(existing.host, existing.destroyPromise);

  // omp >= 18.5 lets only one process own a session file; a second `--resume`
  // child would fork into a new nested session on its first write. Reuse the
  // live wrapper that already reports this file (e.g. after it moved files).
  // A dead keyed wrapper must not skip this scan: it owns nothing anymore,
  // and a live wrapper under another key may already own this file.
  if (sessionFile && (!existing || !existing.isAlive())) {
    for (const candidate of new Set(registry.values())) {
      if (!candidate.isAlive() || !candidate.sessionFile || !samePath(candidate.sessionFile, sessionFile)) continue;
      // The scan must not silently reuse a live owner whose spawn-time
      // --advisor flag the caller just toggled: apply the same gate as the
      // keyed path above (unknown legacy flag, no opinion, busy child, or an
      // unreplaceable host-owned child all reuse; an idle mismatch replaces).
      const candidateEffectiveAdvisor = advisor === true || candidate.launchAdvisor === true;
      const reuseCandidate = advisor === undefined
        || (candidate.adopted && !candidate.hostOwnedLifecycle)
        || candidate.advisorSpawned === candidateEffectiveAdvisor
        || candidate.isRunning()
        || candidate.isEditingHistory()
        || (candidate.hostOwnedLifecycle && !candidate.canReplaceAdvisor());
      if (!reuseCandidate) {
        if (candidate.hostOwnedLifecycle) {
          replacement = await candidate.replaceAdvisorIfIdle(launch, preparingCommand) ?? undefined;
          if (replacement) break;
          // The daemon could not replace it: keep the live owner, as the
          // keyed path does when its replacement comes back null.
        } else {
          // Replace the mismatched owner instead of spawning beside it: a
          // second --resume child would fork into a nested session.
          await candidate.destroyAndWait("advisor", true);
          if (candidate.destroyPromise) await untilHostDown(candidate.host, candidate.destroyPromise);
          continue;
        }
      }
      registry.set(sessionId, candidate);
      notifyRunningChange({ refreshSessionList: true });
      return { session: candidate, realSessionId: candidate.sessionId };
    }
  }

  // omp >= 18.5 file ownership: a second live process resuming this file can
  // never take it over — on its first write it sidewrites a sibling file
  // with a new id, which move-following can only honor as a "fork". The
  // spawn-report split check below catches only the child that reports the
  // move at once; a first-write move gets silently followed — the per-prompt
  // fork storm behind a restart that left the old child alive. So clear
  // stale holders before spawning, and refuse to steal the file from a
  // holder OmpWeb must not stop.
  if (sessionFile) await releaseStaleSessionHolders(sessionFile);

  const inflight = locks.get(sessionId);
  if (inflight) return inflight;

  const starting = (async () => {
    // The wrapper needs the process and the process's onExit needs the wrapper;
    // the holder breaks that cycle (onExit only fires once the child dies).
    const holder: { wrapper?: AgentSessionWrapper } = {};
    // omp ≥ 18.6.3 fail-closes (`Could not restore model <p/id>`) when a
    // resumed session's saved model cannot be restored, and a daemon-spawned
    // child's stderr does not reach this server — the reason would be lost
    // after the fact. Check the saved model against the composer's own list
    // first so the UI can offer a rebind instead of a dead child with an
    // opaque exit. Only this machine's files are readable here; a foreign
    // host's session reports the failure through the spawn itself.
    let rebindModel: { provider: string; modelId: string } | undefined;
    if (sessionFile && host.id === LOCAL_HOST_ID && !startup?.modelOverride && !startup?.forceModelCheck) {
      const check = await checkSavedSessionModel(sessionFile);
      if (check.status === "unavailable") {
        throw new WebRpcError(
          `Could not restore model ${check.model}. The model is no longer available (renamed, disabled, or signed out).`,
          "session_model_unavailable",
          { model: check.model },
        );
      }
      // A dead provider whose model id lives under exactly one provider is a
      // rename: spawn bound to the replacement instead of turning every old
      // session into a dialog. Ambiguous cases keep the explicit rebind.
      if (check.status === "rebind") rebindModel = check.replacement;
    }
    const modelOverride = startup?.modelOverride ?? rebindModel;
    const spawnModel = modelOverride ? `${modelOverride.provider}/${modelOverride.modelId}` : undefined;
    // The spawn request carries the checked binding: the caller's override
    // widened by a rename replacement the pre-flight found.
    launch.spawnModel = spawnModel;
    let resumeFile = sessionFile;
    let proc: RpcProcess;
    let created: AgentSessionWrapper;
    for (let attempt = 0; ; attempt++) {
      let spawned: SpawnResult;
      try {
        // A retry resumes the re-resolved path; an advisor swap above may
        // already have spawned this child, and a consumed spawn is never
        // reused for a second attempt.
        launch.sessionFile = resumeFile;
        spawned = replacement ?? await host.spawnRpc(launch, sessionFile ? sessionId : null, { replaceAdvisor: advisor !== undefined, preparing: preparingCommand });
        replacement = undefined;
      } catch (error) {
        // A failed spawn on this machine means its local daemon link is down;
        // record it so the diagnostics banner can point at the host state.
        if (host.id === LOCAL_HOST_ID) {
          recordBackendError("host_unavailable", `session start failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        throw error;
      }
      const spawnedProc = new RpcProcess({
        cwd: spawned.cwd,
        transport: spawned.transport,
        ...(spawned.transport.hostOwnedLifecycle ? { adopted: true as const } : {}),
        onExit: (info) => holder.wrapper?.handleProcessExit(info, spawnedProc),
      });
      proc = spawnedProc;
      created = new AgentSessionWrapper(
        proc,
        spawned.cwd,
        recordedCwd,
        spawned.transport.hostOwnedLifecycle ? spawned.advisorSpawned! : advisor === true || spawned.launchAdvisor,
        resumeFile ? sessionId : "",
        DISCONNECT_DESTROY_MS,
        host,
        spawned.launchAdvisor,
        spawned.fellBack,
        modelOverride,
      );
      holder.wrapper = created;
      created.start();
      try {
        // A shared daemon owns the child's lifecycle: it reports the launch
        // metadata and the buffered frames, so this server joins the running
        // child instead of shaking hands with it.
        if (spawned.transport.hostOwnedLifecycle) {
          await created.adopt([...(spawned.pending ?? []), ...(spawned.streaming ? [spawned.streaming] : [])], spawned.joined !== false);
        } else {
          await created.waitUntilReady();
        }
        // A fresh spawn (no --resume) must never land in an existing conversation:
        // omp's startup resume handling can be config- or version-driven into
        // continuing the cwd's most recent session, which would silently send the
        // first prompt into an old .jsonl. The child's reported session file
        // existing on disk is the resume signal — a genuinely fresh child reports
        // a path it has not created yet (session files are written lazily on the
        // first message), so this never fires for a real new session.
        if (!sessionFile && created.sessionFile && await host.sessionFileExists(created.sessionFile)) {
          await created.send({ type: "new_session" });
        }
        break;
      } catch (error) {
        if (creationId !== undefined) {
          // Its daemon may still own the child: reconciliation reuses this native wrapper, never a replacement spawn.
          registry.set(`__new__${creationId}`, created);
          throw error;
        }
        // Await the child's full exit before a retry or the `finally` lock
        // release: a fire-and-forget destroy() would let the next spawn race
        // the failed child that is still flushing/exiting. Behind a dropped
        // link the wait ends early but the resume stays registered until the
        // child really exits, so a retry awaits its destroyPromise instead of
        // starting a second child beside it.
        const disposing = created.destroyAndWait();
        if (sessionFile) {
          registry.set(sessionId, created);
          void created.destroyPromise?.then(() => {
            if (registry.get(sessionId) === created) registry.delete(sessionId);
          });
        }
        await disposing;
        const failure = classifyStartupFailure(error instanceof Error ? error.message : String(error));
        if (failure?.kind === "model") {
          throw new WebRpcError(
            `Could not restore model ${failure.model}. The model is no longer available (renamed, disabled, or signed out).`,
            "session_model_unavailable",
            { model: failure.model },
          );
        }
        if (failure?.kind === "missing" && sessionFile) {
          // omp ≥ 18.7.0 fails closed on a missing --resume path instead of
          // silently creating a session. The file can move between the
          // route's resolve and the spawn (ownership move, archive, delete):
          // re-resolve the id once and retry against the current path. Only
          // for THIS machine — main-side paths mean nothing to a remote host,
          // whose files only its own daemon may resolve.
          if (attempt === 0 && host.id === LOCAL_HOST_ID) {
            const fresh = await resolveSessionPath(sessionId);
            if (fresh && !samePath(fresh, resumeFile)) {
              resumeFile = fresh;
              continue;
            }
          }
          throw new WebRpcError(
            "The session file disappeared while starting (deleted, archived, or moved). Open the session again and retry.",
            "session_file_missing",
          );
        }
        throw error;
      }
    }

    if (rebindModel) {
      // Make the automatic rebind permanent, exactly like the manual rebind
      // dialog: `--model` alone binds only this live run, and without the
      // recorded entry every later cold start hits the dead saved model
      // again. The wrapper already holds the binding (startupModelOverride),
      // so a failed persist still leaves this run on the replacement.
      try {
        await created.send({ type: "set_model", provider: rebindModel.provider, modelId: rebindModel.modelId });
      } catch {
        // Recorded on the next successful switch; never fail the start here.
      }
    }

    // Register server agent tools (#275) at startup when the gate is on,
    // so a session works for agent-to-agent calls even when no browser
    // tab ever registers host tools for it. send() merges these with any
    // later UI registration, so this never drops the UI tools. Older omp
    // builds without host tools simply reject the registration; ignore
    // that the way the UI registration does. A shared child already has the
    // registration from the server that owns its lifecycle.
    if (!created.hostOwnedLifecycle && loadWebServerSettings().agentToolsEnabled) {
      await created.send({ type: "set_host_tools", tools: AGENT_TOOL_DEFINITIONS }).catch(() => {});
    }

    const realSessionId = created.sessionId;
    // 会话分裂检测（refined by upstream #341）：--resume <file> 后 omp 返回了
    // 不同的会话 id，多数情况就是 omp 自己的所有权移动（会话此前已被移动过，
    // 旧 id 仍在侧栏里）——按 #341 在下方把请求 id 登记为别名，保持可路由。
    // 只有当请求的文件仍被另一个实例的活进程持有时才是真正的分裂：继续发消息
    // 会落到新副本里，UI 看不到任何响应。此时明确报错，并计入 RPC 健康信号，
    // 让顶栏横幅提示用户清理旧实例。holder gate 已在 spawn 前拦截大多数此类
    // 持有者；这里是 spawn 与首写之间竞态的兜底（/proc 扫描仅 Linux 有效）。
    // 仅对真正的 resume（sessionFile 非空）检测。新建会话（sessionFile === "")
    // 时 sessionId 是 __new__<uuid> 临时键、omp 必然生成全新 id，二者不同是
    // 正常现象。
    if (sessionFile && sessionId && realSessionId && realSessionId !== sessionId) {
      const blocked = partitionSessionHolders(findSessionFileHolders(sessionFile)).blocked;
      if (blocked) {
        const detail = `session split: requested ${sessionId}, omp resumed as ${realSessionId} (holder pid ${blocked.pid})`;
        recordRpcFailure(detail);
        await created.destroyAndWait();
        throw new WebRpcError(
          "This session is already in use by another omp instance and cannot be resumed. Close other ompweb/omp instances first (the banner at the top can clean them up in one click), then retry.",
          "session_split",
        );
      }
    }
    registerSession(created);
    if (creationId !== undefined) registry.set(`__new__${creationId}`, created);
    // omp can move a resumed session during startup, before identity is known; keep the requested id routable.
    if (sessionFile && realSessionId !== sessionId) {
      registry.set(sessionId, created);
      created.keepMovedFromId(sessionId);
      for (const listener of globalThis.__ompSessionMoveListeners ?? []) listener(sessionId, realSessionId);
    }
    // A successful respawn supersedes the crash record.
    clearExitedRpcSession(sessionId);
    if (realSessionId !== sessionId) clearExitedRpcSession(realSessionId);
    return { session: created, realSessionId };
  })().finally(() => locks.delete(sessionId));

  locks.set(sessionId, starting);
  return starting;
}

/**
 * Pre-spawn holder gate (see the holder-gate section in session-watcher.ts):
 * terminate leaked children of a previous server instance TOGETHER WITH
 * their orphaned host daemons (a daemon never idle-teardowns while a child
 * lives, which is what kept stale file ownership alive across restarts),
 * then wait until the session file actually falls free. A holder OmpWeb
 * must not stop — a live terminal run or another running instance's child —
 * rejects the spawn instead of silently forking the session away.
 */
export async function releaseStaleSessionHolders(sessionFile: string): Promise<void> {
  const holders = findSessionFileHolders(sessionFile);
  if (holders.length === 0) return;
  const { reappable, blocked } = partitionSessionHolders(holders);
  if (blocked) {
    throw new WebRpcError(
      `This session is held by a live omp process (pid ${blocked.pid}) that OmpWeb must not stop — a terminal run or another running instance. Stop it at its source, then retry.`,
      "session_held_external",
    );
  }
  const daemons = [...new Set(reappable.map((holder) => holder.parentPid).filter((pid) => pid > 1))];
  const stuck = await terminateHoldersAndWait([...reappable.map((holder) => holder.pid), ...daemons]);
  if (stuck.length > 0) {
    throw new WebRpcError(
      `A stale session holder did not exit after SIGTERM (pid ${stuck.join(", ")}). Retry in a moment or terminate it manually.`,
      "session_held_stuck",
    );
  }
}

/** Key a ready wrapper under its real id and keep its keys current as omp moves or switches it. */
function registerSession(created: AgentSessionWrapper): void {
  const registry = getRegistry();
  created.onDestroy(() => {
    // Drop every key (current id, original id, moved-from aliases).
    for (const [key, wrapper] of registry) if (wrapper === created) registry.delete(key);
    notifyRunningChange({ refreshSessionList: true });
  });
  created.onIdentityChange((oldId, newId, options) => {
    // A move keeps the old ids routable; a branch/new/switch serves another conversation, so every old key goes.
    if (!options?.keepOldId) for (const [key, wrapper] of registry) if (wrapper === created) registry.delete(key);
    registry.set(newId, created);
    if (options?.keepOldId) for (const listener of globalThis.__ompSessionMoveListeners ?? []) listener(oldId, newId);
    notifyRunningChange({ refreshSessionList: true });
  });
  registry.set(created.sessionId, created);
  notifyRunningChange({ refreshSessionList: true });
}

/**
 * Take over an omp child that outlived the server that spawned it (its host
 * listed it in `hello`): no spawn and no ready wait. `replay` holds the host's
 * raw stdout lines of the child's still-open blocking requests. Legacy failed
 * adoptions kill their child; a durable creation is retained for owner-only
 * reconciliation, including a sessionless child with an interrupted handshake.
 */
export async function adoptRpcSession({ host, transport, sessionId, cwd, replay, creationId, advisorSpawned, launchAdvisor }: {
  host: Host;
  transport: RpcTransport;
  sessionId: string;
  cwd: string;
  replay: string[];
  creationId?: string;
  advisorSpawned?: boolean;
  launchAdvisor?: boolean;
}): Promise<AgentSessionWrapper> {
  if (transport.hostOwnedLifecycle && typeof advisorSpawned !== "boolean") {
    transport.close!();
    throw new Error("The shared host did not report the child's actual advisor mode");
  }
  const registry = getRegistry();
  const locks = getLocks();
  const creationKey = creationId === undefined ? undefined : `__new__${creationId}`;
  const keys = creationKey === undefined ? [sessionId] : sessionId ? [creationKey, sessionId] : [creationKey];
  if (keys.some((key) => locks.has(key) || registry.has(key))) {
    if (transport.hostOwnedLifecycle) transport.close?.();
    // No wrapper exists yet to own the kill: escalate like any orphan, so a
    // child that ignores SIGTERM cannot leave orphanExit waiters hanging. A
    // pooled creation is different: its retry must re-sync the same child.
    else if (creationId === undefined) killOrphan(transport);
    throw new Error(`Session ${sessionId || creationId} is already started on this server`);
  }
  const holder: { wrapper?: AgentSessionWrapper } = {};
  const proc = new RpcProcess({ cwd, transport, adopted: true, onExit: (info) => holder.wrapper?.handleProcessExit(info, proc) });
  // Legacy adoption cannot recover spawn-time flags; a shared daemon returns the actual launch metadata.
  const created = new AgentSessionWrapper(proc, cwd, cwd, advisorSpawned ?? false, sessionId, DISCONNECT_DESTROY_MS, host, launchAdvisor ?? false);
  holder.wrapper = created;
  created.start();
  const adopting = (async () => {
    try {
      await created.adopt(replay);
      // The host names a child by the session it last reported; one that has since moved
      // to a session this server already runs would be its second writer.
      if (created.sessionId !== sessionId && (locks.has(created.sessionId) || registry.has(created.sessionId))) {
        throw new Error(`Session ${created.sessionId} is already started on this server`);
      }
    } catch (error) {
      if (creationKey !== undefined) {
        // An uncertain creation is never an orphan to destroy; a later owner retry can re-sync this same child.
        registry.set(creationKey, created);
        throw error;
      }
      const disposing = created.destroyAndWait("adoption-failed");
      // As for a failed resume: until the child really exits, a start for this
      // session waits for it (destroyAndWait returns early behind a dropped link).
      registry.set(sessionId, created);
      void created.destroyPromise?.then(() => {
        if (registry.get(sessionId) === created) registry.delete(sessionId);
      });
      await disposing;
      throw error;
    }
    registerSession(created);
    if (creationKey !== undefined) registry.set(creationKey, created);
    // The run goes on: any crash record for the session is stale.
    clearExitedRpcSession(sessionId);
    if (created.sessionId !== sessionId) clearExitedRpcSession(created.sessionId);
    notifyRunningChange();
    return { session: created, realSessionId: created.sessionId };
  })().finally(() => {
    for (const key of keys) if (locks.get(key) === adopting) locks.delete(key);
  });
  // A start for this session meanwhile joins the adoption instead of spawning a second child beside it.
  for (const key of keys) locks.set(key, adopting);
  return (await adopting).session;
}
