"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useReducer } from "react";
import type {
  AgentMessage,
  AssistantMessage,
  BashExecutionMessage,
  CustomMessage,
  ExitedRpcSession,
  ExtensionStatusItem,
  ExtensionWidgetItem,
  OutboxEntry,
  OutboxMode,
  SessionContext,
  SessionInfo,
  SessionTreeNode,
  ToolResultMessage,
  UiCustomFrame,
  UiDialogRequest,
  UiDialogValue,
  UiPresentationFrame,
} from "@/lib/types";
import { normalizeToolCalls } from "@/lib/normalize";
import { hasHoldableAssistantContent } from "@/lib/assistant-response";
import type { ThinkingModelMeta } from "@/lib/thinking-levels";
import { isLocalUri } from "@/lib/local-uri";
import { HostOfflineError, TransportLostError, getOutboxScope, rememberOutboxScope, sendAgentCommand, setSessionAdvisorSpawn } from "@/lib/agent-client";
import { addToOutbox, dropFromOutbox, newOutboxId, subscribeOutbox, type EventStream, type LocalOutboxEntry } from "@/lib/event-stream";
import { EMPTY_SERVER_OUTBOX, applyOutboxSnapshot, markOutboxUncertain, mergeHeldMessages, rememberLocalOutbox, rememberOutboxEntries, representOutboxIds, type ServerOutbox } from "./useAgentSession-queue";
import { readQueueSnapshot } from "@/lib/client-message-ids";
import type { HostStatus } from "@/lib/hosts/host";
import type { SessionReadValue } from "@/lib/hosts/session-ops";
import type { WorkspaceFileSource } from "@/lib/workspace-types";
import { newChatDraftKey, remoteHostId } from "@/lib/project-ordering";
import { clearDraft, getDraft, mergeRecoveredText, recoverDraft, setDraft, toDraftImages, type ChatDraft, type ChatDraftImage } from "@/lib/draft-store";
import { createHttpSseClient, type OmpwebClient, type EventSubscription } from "@/lib/client";
import { formatExitedSessionNotice, translate } from "@/lib/i18n";
import { toast } from "@/components/ui/toast";
import { formatApiError } from "@/lib/i18n/api-error";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { toastBtwError, useBtw } from "@/hooks/useBtw";
import { isUnknownSlashCommand, slashCommandName } from "@/hooks/useAgentSession-commands";
import { looksLikeRunningTurn } from "@/lib/chat-segments";
import { createMessageUpdateCoalescer, type MessageUpdateCoalescer } from "@/lib/message-update-coalescer";
import type { BashResultInfo, ClientMessageStatus } from "@/lib/pi-types";
import { getPresetForToolNames, getToolNamesForPreset, type ToolPreset } from "@/lib/tool-presets";
import { getPreferredToolPreset, getSessionToolPreset, setPreferredToolPreset, setSessionToolPreset } from "@/lib/tool-preset-preference";
import { expandWebSlashCommand } from "@/lib/web-slash-commands";
import { validateOutgoingPrompt } from "@/lib/image-attachments";
import { createActiveGoal, parseActiveGoal, type ActiveGoal, type ActivePlan } from "@/lib/web-mode-state";
import type { HostToolDefinition, HostUriSchemeDefinition, QueuedMessages, RpcAvailableSlashCommand, SessionStatsInfo, SlowModeScope, TodoPhase, UsageLimitState } from "@/lib/pi-types";
import { isRecord } from "@/lib/type-guards";
import { hasVisibleAssistantContent } from "@/lib/assistant-response";
import {
  createNoticeId,
  noticeReducer,
  NOTICE_ERROR_VISIBLE_MS,
  NOTICE_EXIT_ANIMATION_MS,
  NOTICE_VISIBLE_MS,
} from "./useAgentSession-notices";
import type { NoticeType } from "./useAgentSession-notices";
import { reconcileOutbox } from "@/lib/event-stream";
import { parseSkillDiagnosticsSnapshot, type SkillDiagnosticsSnapshot } from "@/lib/skill-diagnostics";

// Stable across renders and HMR: the default transport for every hook instance.
const defaultHttpClient: OmpwebClient = createHttpSseClient();
import {
  parseSubagentActivityEvent,
  parseSubagentLifecycle,
  parseSubagentProgress,
  parseSubagentSnapshot,
  type SubagentActivityEvent,
  type SubagentHistoryEntry,
  type SubagentInfo,
  type SubagentProgress,
  type SubagentSnapshotLike,
} from "@/lib/subagent-types";
import {
  parseGoalResult,
  type GoalInfo,
  type GoalOp,
} from "@/lib/goal";

// SubagentInfo lives in lib/subagent-types (shared with the server-side
// history module); keep the export path stable for components.
export type { SubagentInfo } from "@/lib/subagent-types";
// The held-outbox bubble shape (docs/specs/2026-11-04-message-outbox-design.md
// O1) lives with its merge helpers; ChatWindow/MessageView import it from here.
export type { HeldMessage } from "./useAgentSession-queue";

export interface SessionData {
  sessionId: string;
  filePath: string;
  tree: SessionTreeNode[];
  leafId: string | null;
  context: {
    messages: AgentMessage[];
    entryIds: string[];
    thinkingLevel: string;
    model: { provider: string; modelId: string } | null;
    todoPhases: TodoPhase[];
    persistedClientMessageIds?: string[];
    resolvedClientMessageIds?: string[];
  };
}

interface StreamingState {
  isStreaming: boolean;
  streamingMessage: Partial<AgentMessage> | null;
}

type StreamAction =
  | { type: "start" }
  | { type: "update"; message: Partial<AgentMessage> }
  /** A finished reply stays on screen until the saved transcript shows it:
   * dropping it first empties that space for a moment, so the chat jumps up
   * and back down. `release`, a new stream (`start`, `update`) or `reset`
   * takes it away; `end` and `idle` leave it. */
  | { type: "hold"; message: Partial<AgentMessage> }
  | { type: "release"; committed: readonly AgentMessage[] }
  /** No message is streaming now (a message ended, a live snapshot has none). */
  | { type: "idle"; streaming: boolean }
  | { type: "end" }
  | { type: "reset" };

function streamReducer(state: StreamingState, action: StreamAction): StreamingState {
  switch (action.type) {
    case "start":
      return { isStreaming: true, streamingMessage: null };
    case "update":
      return { isStreaming: true, streamingMessage: action.message };
    case "hold":
      return { isStreaming: false, streamingMessage: action.message };
    case "release": {
      const held = state.isStreaming ? null : state.streamingMessage;
      if (!held) return state;
      // No timestamp to match: drop it now, as before holding existed.
      const saved = held.timestamp === undefined
        || action.committed.some((message) => message.role === "assistant" && message.timestamp === held.timestamp);
      return saved ? { isStreaming: false, streamingMessage: null } : state;
    }
    case "idle":
    case "end": {
      const held = !state.isStreaming && state.streamingMessage;
      if (held) return state;
      return { isStreaming: action.type === "idle" && action.streaming, streamingMessage: null };
    }
    case "reset":
      return { isStreaming: false, streamingMessage: null };
    default:
      return state;
  }
}

interface AgentEvent {
  type: string;
  [key: string]: unknown;
}

const SUBAGENT_ACTIVITY_BUFFER_MAX = 50;
// Distinct subagent ids retained in the activity/version maps. Each per-id
// array is already capped, but a long turn can spawn unbounded ids (repeated
// or recursive task calls) — the OUTER maps must be bounded too.
const SUBAGENT_ACTIVITY_MAX_IDS = 64;

/** Keep only the most recently inserted entries of an id-keyed map. */
function pruneSubagentIdMap<T>(map: Record<string, T>): Record<string, T> {
  const keys = Object.keys(map);
  if (keys.length <= SUBAGENT_ACTIVITY_MAX_IDS) return map;
  const next = { ...map };
  let over = keys.length - SUBAGENT_ACTIVITY_MAX_IDS;
  // JS orders integer-like keys (e.g. a digits-only subagent id "12345")
  // numerically before string keys, so insertion order only holds for the
  // non-integer keys. Evict those oldest-first; integer-like keys — whose
  // relative age is unknowable from a plain object — are evicted last so an
  // actively-updated digits-only id is never wrongly pruned.
  const ordered = keys.filter((key) => !/^(?:0|[1-9]\d*)$/.test(key));
  for (const key of ordered) {
    if (over <= 0) break;
    delete next[key];
    over -= 1;
  }
  if (over > 0) {
    for (const key of keys) {
      if (over <= 0) break;
      if (next[key] === undefined) continue;
      delete next[key];
      over -= 1;
    }
  }
  return next;
}

/** Convert a recovered on-disk history entry into roster form. */
function historyEntryToSubagentInfo(entry: SubagentHistoryEntry): SubagentInfo {
  const info: SubagentInfo = {
    id: entry.id,
    agent: entry.agent,
    agentSource: entry.agentSource,
    description: entry.description,
    status: entry.status,
    task: entry.task,
    assignment: entry.assignment,
    index: entry.index,
    sessionFile: entry.sessionFile,
    source: "history",
    detached: entry.detached,
    result: entry.result,
  };
  const progress: SubagentProgress = {
    status: entry.status === "started" ? "running" : entry.status,
    task: entry.task,
    assignment: entry.assignment,
    description: entry.description,
    lastIntent: entry.lastIntent,
    toolCount: entry.toolCount,
    requests: entry.requests,
    tokens: entry.tokens,
    contextTokens: entry.contextTokens,
    contextWindow: entry.contextWindow,
    cost: entry.cost,
    durationMs: entry.durationMs,
    modelOverride: entry.modelOverride,
    modelRole: entry.modelRole,
    resolvedModel: entry.resolvedModel,
    resolvedModelIsFallback: entry.resolvedModelIsFallback,
    retryFailure: entry.retryFailure,
  };
  info.progress = progress;
  return info;
}

interface CompactCommandResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
}

interface LastAssistantTextResponse {
  text?: string;
}

// Shape of lib/rpc-manager's WebSessionState as seen over HTTP.
type AgentStateResponse = {
  // Raw get_state passthrough: the resolved model omp is actually running.
  model?: { provider: string; id: string; name?: string; reasoning?: boolean; thinking?: { efforts?: string[] } };
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  systemPrompt?: string;
  thinkingLevel?: string;
  observedThinkingLevel?: string;
  configuredThinkingLevel?: string;
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  slowModeSupported?: boolean;
  slowModeEnabled?: boolean;
  slowModeScope?: SlowModeScope;
  usageLimit?: UsageLimitState;
  autoRetryEnabled?: boolean;
  interruptMode?: "immediate" | "wait";
  autoCompactionEnabled?: boolean;
  steeringMode?: "all" | "one-at-a-time";
  followUpMode?: "all" | "one-at-a-time";
  isStreaming?: boolean;
  isPromptRunning?: boolean;
  isBashRunning?: boolean;
  isCompacting?: boolean;
  responseObserved?: boolean;
  tokensPerSecond?: number | null;
  extensionStatuses?: ExtensionStatusItem[];
  extensionWidgets?: ExtensionWidgetItem[];
  queuedMessages?: QueuedMessages;
  /** Untrusted until parsed by parseSkillDiagnosticsSnapshot. */
  skillDiagnostics?: unknown;
  todoPhases?: TodoPhase[];
};

export type { QueuedMessages };

export type PromptSubmissionResult =
  | { status: "accepted" }
  | { status: "rejected"; recoveryKey?: string }
  | { status: "superseded" };

/** What the composer knows about a prompt that its text no longer shows. */
export interface PromptSendOptions {
  /** Explicit model input (inline files or a recovered queue entry), even when its text starts with `!`. */
  promptOnly?: boolean;
}

const MAX_HANDLED_EDIT_HISTORY_MARKERS = 64;
// A running-channel lookup that failed is retried after 1 s, 2 s and 4 s, then waits for the next frame.
const RUNNING_LOOKUP_RETRIES = 3;

const EMPTY_QUEUE: QueuedMessages = { steering: [], followUp: [] };

/**
 * `lib/rpc-manager.ts` answers a prompt/steer with this when a web shell
 * command owned the session: it forwarded the message into omp's follow-up
 * queue instead of rejecting the frame. It reports what happened — it is not
 * queue state, so the chip still comes from omp's own snapshot.
 */
function isQueuedWhileShellRunning(reply: unknown): boolean {
  if (!reply || typeof reply !== "object") return false;
  const value = reply as { queued?: unknown; queue?: unknown; reason?: unknown };
  return value.queued === true && value.queue === "followUp" && value.reason === "shellRunning";
}

function normalizeThinkingLevel(level: string | undefined): ThinkingLevelOption {
  // omp's "inherit" sentinel means "no explicit selection" — show as auto.
  if (!level || level === "inherit") return "auto";
  return level as ThinkingLevelOption;
}

/** OMP handles many slash commands entirely inside its RPC runtime. Their
 * output is not written to the conversation JSONL, so retain a proper visible
 * transcript row rather than downgrading it to an ephemeral toast. */
function createAssistantCommandMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    provider: "omp",
    model: "OMP command",
    stopReason: "command",
    timestamp: Date.now(),
  };
}

/** Narrow the live state's model (OmpModel: id-based) to the composer's shape. */
function toThinkingModelMeta(model: { provider?: string; id?: string; name?: string; reasoning?: boolean; thinking?: { efforts?: string[] } } | null | undefined): ThinkingModelMeta | null {
  if (!model?.provider || !model.id) return null;
  return { provider: model.provider, modelId: model.id, name: model.name, reasoning: model.reasoning, thinking: model.thinking };
}

export type { NoticeItem, NoticeType } from "./useAgentSession-notices";

export type AgentPhase =
  | { kind: "waiting_model" }
  | { kind: "running_command" }
  | { kind: "running_tools"; tools: { id: string; name: string }[] }
  | null;

export interface CompactResultInfo {
  reason: "manual" | "threshold" | "overflow" | "auto" | string;
  tokensBefore: number;
  estimatedTokensAfter: number;
}

export interface SlashCommandInfo {
  name: string;
  description?: string;
  /** Native OMP's own input hint, e.g. "tool" for `/force`. */
  argumentHint?: string;
  /** ompBuiltin = full OMP registry surfaced (5.0 doc 08 Slice 1). */
  source: "extension" | "prompt" | "skill" | "ompBuiltin";
  sourceInfo?: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
  };
}

export type BuiltinSlashCommandResult =
  | { handled: false }
  | { handled: true; message?: string; error?: string; action?: "openSessionStats"; retainInput?: boolean };

export interface UseAgentSessionOptions {
  session: SessionInfo | null;
  newSessionCwd: string | null;
  /** Host a fresh chat is created on; a started session carries its own `hostId`. This machine when absent. */
  newSessionHostId?: string;
  newSessionCreationId?: string;
  newSessionPoolId?: string;
  newSessionProjectId?: string;
  /** Frozen ensure_session configuration retained by the existing navigation view. */
  newSessionInitialization?: string;
  onNewSessionInitialization?: (body: string) => void;
  /** Global omp default (`advisor.enabled` in settings): brand-new chats start
   *  with this until the user toggles the per-chat Advisor switch. Existing
   *  sessions keep their own stored choice. */
  advisorDefault?: boolean;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  /** The server confirmed this conversation moved files, not a fork or navigation. */
  onSessionMoved?: (oldId: string, newId: string, sourceDraft?: ChatDraft) => void;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  modelsRefreshKey?: number;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  /** Registers an action that lazily starts the session and loads its system prompt. */
  onSystemPromptLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  onSessionStatsPanelOpen?: () => void;
  setToolPreset?: (preset: "none" | "default" | "full") => void;
  /** Opens a file in the web UI's file viewer (used by the open_file host tool). */
  onOpenFile?: (filePath: string, name: string, source: WorkspaceFileSource) => void;
  /** Handles the open_url host tool (may ask the user first); returns the result text. */
  onOpenUrl?: (url: string) => string;
  /** Transport override (tests / future LocalHost adapter). Defaults to HTTP+SSE. */
  client?: OmpwebClient;
}

export type ThinkingLevelOption = string;

// A user is treated as "still at the bottom" while the end marker is within
// this distance of the viewport's bottom edge.
const FOLLOW_BOTTOM_TOLERANCE_PX = 24;
const PROMPT_SETTLE_INITIAL_DELAY_MS = 800;
const PROMPT_SETTLE_POLL_MS = 600;
const PROMPT_SETTLE_MAX_MS = 20_000;
const AGENT_STATE_RECONCILE_MS = 15_000;
// Stop waits at most this long to take queued messages back before aborting.
const WITHDRAW_BEFORE_ABORT_MS = 1_500;
const BASH_STATE_RECONCILE_MS = 1_000;
// A cold ompweb-omp start (extension + skill + LSP discovery) can take
// far longer than a few seconds, and the SSE route may only answer once the
// child is ready. Give up only after the child would have timed out anyway
// (rpc-process waitReady, server-side) rather than dropping the prompt.
const EVENT_STREAM_CONNECT_TIMEOUT_MS = 60_000;
// Tell the user something is happening if the stream is still connecting.
const EVENT_STREAM_SLOW_CONNECT_MS = 4_000;
// Server-side file-activity window for externally-written sessions (mirrors
// EXTERNAL_ACTIVITY_WINDOW_MS in lib/session-watcher.ts; that module is
// Node-only, so it cannot be imported into the client bundle). A state route
// reporting external:false therefore means the file has been silent for at
// least this long.
const EXTERNAL_ACTIVITY_LAPSE_MS = 90_000;
// How long a session file may stay silent before a quiet external run is
// presumed dead (crash / killed). A live run can go silent for minutes while
// the model thinks or a long tool (build, test suite) runs without writing
// to the file — reclaiming on the 90s lapse alone flickered the running
// state off mid-run.
const EXTERNAL_RUN_END_SILENCE_MS = 5 * 60_000;

type EventStreamConnectionStatus = "connected" | "timeout" | "closed";

type EventStreamConnectionResult = {
  status: EventStreamConnectionStatus;
  source: EventSubscription;
};

class EventStreamConnectionError extends Error {
  constructor(public readonly status: Exclude<EventStreamConnectionStatus, "connected">) {
    super(status === "timeout"
      ? translate("agentSession.eventStreamTimeout")
      : translate("agentSession.eventStreamFailed"));
    this.name = "EventStreamConnectionError";
  }
}

function isQuotaLikeError(text: string): boolean {
  return /429|quota|RESOURCE_EXHAUSTED|Cloud Code Assist/i.test(text);
}

/** Read the error carried by OMP's assistant/error frames without rendering
 * arbitrary payloads as [object Object]. OMP normally puts provider failures
 * on the assistant message (`stopReason: "error"`, `errorMessage`) and then
 * emits a plain `agent_end`, so this must be collected before that terminal
 * frame arrives. */
function readAgentError(value: unknown): string | null {
  if (typeof value === "string") {
    const text = value.trim();
    return text || null;
  }
  if (!isRecord(value)) return null;
  for (const key of ["errorMessage", "error", "message", "detail"]) {
    const text = readAgentError(value[key]);
    if (text) return text;
  }
  return value.stopReason === "error" ? translate("agentSession.responseFailed") : null;
}

function readTerminalAgentError(event: AgentEvent): string | null {
  for (const value of [event.errorMessage, event.error, event.message]) {
    const text = readAgentError(value);
    if (text) return text;
  }
  if (Array.isArray(event.messages)) {
    for (let i = event.messages.length - 1; i >= 0; i -= 1) {
      const text = readAgentError(event.messages[i]);
      if (text) return text;
    }
  }
  return null;
}

// The failed run's error is represented in the transcript once an assistant
// entry saved after the newest user message carries the same text — the shelf
// notice would only repeat what the transcript already shows.
function transcriptRepresentsRunError(messages: readonly AgentMessage[], error: string): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === "user") return false;
    if (message.role === "assistant"
      && typeof (message as AssistantMessage).errorMessage === "string"
      && (message as AssistantMessage).errorMessage?.trim() === error) return true;
  }
  return false;
}

// A row of the newest turn that proves the run produced an answer: visible
// text/image, a tool call, or a saved error message.
function isRunTailRow(message: AgentMessage): boolean {
  if (message.role !== "assistant") return false;
  if (hasVisibleAssistantContent(message)) return true;
  const assistant = message as AssistantMessage;
  if (typeof assistant.errorMessage === "string" && assistant.errorMessage.trim()) return true;
  return Array.isArray(assistant.content)
    && assistant.content.some((block) => (block as { type?: string } | null)?.type === "toolCall");
}

/**
 * Shared guard for URLs opened from agent/extension open_url requests. Allows
 * only http, https and mailto; rejects javascript:, data:, vbscript:, file:,
 * protocol-relative (//...) and any other scheme so a hostile or malformed URL
 * cannot escape the browser. Preserves existing behavior for safe URLs.
 */
function isSafeOpenUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const url = raw.trim();
  if (!url) return false;
  // Protocol-relative (//host/...) — ambiguous scheme, reject.
  if (url.startsWith("//")) return false;
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url);
  if (!match) return false;
  const scheme = match[1].toLowerCase();
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}
export interface HostToolHandlers {
  /** Open a validated URL; returns the result text reported to the agent. */
  openUrl: (url: string) => string;
  /** Open a file tab; may return the result text reported to the agent. `ownerSessionId` is set when the server
   * resolved a `local://` file for a session under another id (an alias): the tab belongs to that owner. */
  openFile?: (path: string, name: string, ownerSessionId?: string) => string | void;
}

/** How long a `local://` lookup may take before the agent is told the server did not answer: the host ops behind it give
 * up after 30 s themselves. */
export const LOCAL_FILE_LOOKUP_TIMEOUT_MS = 30_000;

/** A session's `local://` file as the absolute path the file viewer opens, found by the server that holds the session. */
async function resolveLocalFile(sessionId: string | undefined, uri: string, signal?: AbortSignal): Promise<{ ok: true; path: string; sessionId?: string } | { ok: false; error: string }> {
  if (!sessionId) return { ok: false, error: "A local:// file belongs to a session, and no session asked for it" };
  const unanswered = { ok: false as const, error: `Could not open ${uri}: the server did not answer` };
  // An AbortController plus a timer, not the platform's one-call timeout helper
  // (missing in older mobile browsers, which the gate in scripts/audit-client-api.mjs watches for): a stalled
  // request must not leave the agent's tool call pending until the tab goes away.
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), LOCAL_FILE_LOOKUP_TIMEOUT_MS);
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/local-file?uri=${encodeURIComponent(uri)}`, { signal: controller.signal });
    const body = (await response.json().catch(() => ({}))) as { path?: unknown; sessionId?: unknown; error?: unknown };
    if (controller.signal.aborted) return unanswered;
    if (response.ok && typeof body.path === "string") return { ok: true, path: body.path, ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}) };
    return { ok: false, error: typeof body.error === "string" ? body.error : `Could not open ${uri} (HTTP ${response.status})` };
  } catch {
    return unanswered;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/**
 * Execute an omp-web host tool (open_url / notify / open_file) and return the
 * toolResult text. Shared by the session's own stream and by tabs answering
 * calls for a session they are not viewing. `sessionId` is the session the
 * call came from, which owns a `local://` file; required (undefined only when
 * there is none), so a caller that forgets it fails the typecheck.
 */
export async function runHostTool(
  toolName: string,
  args: Record<string, unknown>,
  handlers: HostToolHandlers,
  sessionId: string | undefined,
  signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  const canceled = { text: "Host tool request canceled", isError: true };
  if (signal?.aborted) return canceled;
  switch (toolName) {
    case "open_url": {
      const raw = str(args.url) ?? "";
      if (!isSafeOpenUrl(raw)) return { text: "Unsafe or invalid URL not opened", isError: !!raw };
      return { text: handlers.openUrl(raw), isError: false };
    }
    case "notify": {
      const title = str(args.title) ?? "OMP";
      const message = str(args.message) ?? "";
      if (typeof Notification !== "undefined") {
        try {
          const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
          if (signal?.aborted) return canceled;
          if (permission === "granted") {
            const options = { body: message, icon: "/favicon-192x192.png", badge: "/badge-96.png" };
            // Chrome on Android only allows notifications through a service worker.
            const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
            if (signal?.aborted) return canceled;
            if (registration) await registration.showNotification(title, options);
            else new Notification(title, options);
          }
        } catch {
          // Notification API blocked — the result still succeeds.
        }
      }
      return { text: "Notification shown", isError: false };
    }
    case "open_file": {
      const requested = str(args.path) ?? "";
      if (!requested) return { text: "No path provided", isError: true };
      let path = requested;
      let owner: string | undefined;
      if (isLocalUri(requested)) {
        const resolved = await resolveLocalFile(sessionId, requested, signal);
        if (signal?.aborted) return canceled;
        if (!resolved.ok) return { text: resolved.error, isError: true };
        path = resolved.path;
        owner = resolved.sessionId;
      }
      let text: string | void = undefined;
      if (handlers.openFile) {
        try {
          text = handlers.openFile(path, path.split(/[\\/]/).pop() || path, owner);
        } catch (error) {
          return { text: error instanceof Error ? error.message : `Could not open ${requested}`, isError: true };
        }
      }
      return { text: text || `Opened ${requested}`, isError: false };
    }
    default:
      return { text: `Host tool "${toolName}" is not available in omp-web`, isError: true };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractMessageText(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object"
        && (block as { type?: string }).type === "text"
        && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "")
    .filter(Boolean)
    .join("\n");
}

function describeMcpMountNotice(message: CustomMessage): string {
  return extractMessageText(message).trim() || "The MCP tool inventory changed.";
}

function imageSignature(block: unknown): string {
  if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image") return "";
  const source = (block as { source?: unknown }).source;
  if (source && typeof source === "object") {
    const src = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
    return [
      src.type === "url" ? "url" : "base64",
      typeof src.media_type === "string" ? src.media_type : "",
      typeof src.data === "string" ? src.data : "",
      typeof src.url === "string" ? src.url : "",
    ].join(":");
  }
  const flat = block as { data?: unknown; mimeType?: unknown };
  return [
    "base64",
    typeof flat.mimeType === "string" ? flat.mimeType : "",
    typeof flat.data === "string" ? flat.data : "",
    "",
  ].join(":");
}

function userMessageKey(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return JSON.stringify({ text: content, images: [] });
  if (!Array.isArray(content)) return JSON.stringify({ text: "", images: [] });
  return JSON.stringify({
    text: extractMessageText(message),
    images: content.map(imageSignature).filter(Boolean),
  });
}

function readCompactResult(result: unknown, reason: string): CompactResultInfo | null {
  if (!result || typeof result !== "object") return null;
  const r = result as CompactCommandResult;
  if (typeof r.tokensBefore !== "number") return null;
  // The server estimates estimatedTokensAfter from the summary when omp's
  // CompactionResult omits it; default to 0 as a last resort.
  return {
    reason,
    tokensBefore: r.tokensBefore,
    estimatedTokensAfter: typeof r.estimatedTokensAfter === "number" ? r.estimatedTokensAfter : 0,
  };
}

/** Shared construction for an outgoing prompt: the optimistic user bubble
 * (display shape with nested image blocks) and omp's RPC payload shape
 * (flat image objects). Used by both handleSend and handleInterruptAndReply
 * so the two paths cannot drift apart. */
function buildOutgoingPrompt(
  message: string,
  images?: AttachedImage[],
): { userMsg: AgentMessage; piImages: { type: "image"; data: string; mimeType: string }[] | undefined } {
  const imageBlocks = images?.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.mimeType, data: img.data } }));
  const userMsg: AgentMessage = {
    role: "user",
    content: imageBlocks?.length
      ? [...(message.trim() ? [{ type: "text" as const, text: message }] : []), ...imageBlocks]
      : message,
    timestamp: Date.now(),
  };
  const piImages = images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType }));
  return { userMsg, piImages };
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (content: string, options?: PromptSendOptions) => void;
  prependText: (text: string) => void;
  addFiles: (files: File[]) => void;
  openSessionInfo: () => void;
}

export interface AttachedImage {
  data: string;
  mimeType: string;
  previewUrl: string;
}

type SelectedModel = { provider: string; modelId: string };
export type ModelEntry = { id: string; name: string; provider: string; supportsFastMode?: boolean; contextWindow?: number; maxTokens?: number };
type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  modelError?: string;
};

type SlashCommandsResponse = {
  commands?: RpcAvailableSlashCommand[];
};

// Map omp's slash-command sources onto the palette's grouping. 5.0 doc 08
// Slice 1: the full OMP registry is surfaced — builtins land in the
// ompBuiltin group (ChatInput remaps + dedups names the client intercepts),
// so newly installed OMP commands appear without an ompweb release.
function toSlashCommandInfo(command: RpcAvailableSlashCommand): SlashCommandInfo | null {
  const source: SlashCommandInfo["source"] = command.source === "extension"
    ? "extension"
    : command.source === "skill"
      ? "skill"
      : command.source === "builtin"
        ? "ompBuiltin"
        : "prompt";
  return { name: command.name, description: command.description, source, ...(command.input?.hint ? { argumentHint: command.input.hint } : {}) };
}

/** Toast a send its connection stopped: the host's link (HostOfflineError) or
 *  this browser's session socket (TransportLostError). True when it may have
 *  left and still run, so the composer must not offer it again; null for any
 *  other error, which the caller reports itself. `promptIssued` false: the error
 *  came from a command before the prompt (get_state, set_model), so nothing was
 *  sent that could still run and the text goes back. */
function toastStoppedSend(error: unknown, promptIssued = true): boolean | null {
  if (error instanceof TransportLostError) {
    if (!promptIssued) return null;
    toast.info(translate("agentSession.transportLostMaybeSent"));
    return true;
  }
  if (!(error instanceof HostOfflineError)) return null;
  if (error.mayHaveRun && promptIssued) toast.info(translate("agentSession.hostOfflineMaybeSent", { detail: error.message }));
  else toast.error(translate("agentSession.hostOfflineSend", { detail: error.message }));
  return error.mayHaveRun && promptIssued;
}

// Older history and web-state payloads use "off" when omp never reported a level.
function observedLevel(source?: Pick<AgentStateResponse, "thinkingLevel" | "observedThinkingLevel">): string | undefined {
  return source?.observedThinkingLevel ?? (source?.thinkingLevel !== "off" ? source?.thinkingLevel : undefined);
}

/** How long the confirmation reads after a thinking command may take. The native acknowledgement is already bounded
 * at 30 s, so a stalled state or metadata read must not keep the picker disabled past it. */
export const THINKING_CONFIRM_TIMEOUT_MS = 30_000;

/** Aborts after `ms` unless cancelled: an AbortController and a timer, not AbortSignal.timeout, because older
 * browsers lack it. */
export function thinkingConfirmDeadline(ms = THINKING_CONFIRM_TIMEOUT_MS): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

async function readSessionMetadata(sid: string, signal?: AbortSignal): Promise<Pick<SessionReadValue, "info" | "leafId"> | undefined> {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?meta=1`, signal ? { signal } : undefined);
    return res.ok ? await res.json() : undefined;
  } catch {
    return undefined;
  }
}

function thinkingDeliveryUnknown(error: unknown): boolean {
  if (error instanceof HostOfflineError) return error.mayHaveRun;
  if (error instanceof TransportLostError || error instanceof TypeError) return true;
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"
    || ("code" in error && (error.code === "thinking_level_timeout" || error.code === "session_unresponsive")));
}

/** The held `!` runs omp has not recorded yet. A recorded run is a run of the
 * command stamped after `after`, the newest omp stamp this tab had seen when it
 * was sent (both omp's clock, so older runs never match in any view); each
 * recorded run settles one held entry, oldest first, and `settled` holds the
 * runs (`stamp:command`) that already settled one. Adds the runs it matches. */
function unrecordedHeldBash<T extends { command: string; after: number }>(messages: AgentMessage[], held: T[], settled: Set<string>): T[] {
  return held.filter((entry) => {
    const run = messages.find((message) => message.role === "bashExecution" && message.command === entry.command
      && (message.timestamp ?? 0) > entry.after && !settled.has(`${message.timestamp}:${message.command}`));
    if (run) settled.add(`${run.timestamp}:${entry.command}`);
    return !run;
  });
}
function reconcileConfirmedLocalOutbox(sessionId: string, localEntries: LocalOutboxEntry[], confirmedIds: ReadonlySet<string>): Promise<void> {
  const ids = localEntries.filter((entry) => entry.sessionId === sessionId && entry.replaces !== undefined && confirmedIds.has(entry.id)).map((entry) => entry.id);
  return ids.length ? reconcileOutbox(sessionId, ids) : Promise.resolve();
}

// Durable record of the last failed run, keyed by session. The shelf notice
// is a 30 s ephemera, and a failed run is what the user asks about after a
// reload ("the session just stopped") — while the error text never reaches the
// JSONL (omp's notice/error frames are transient). Persisted client-side only
// (omp owns the session file) and re-shown as a dismissible card until the
// next clean run for that session.
const LAST_RUN_ERROR_STORAGE_KEY = "omp-web:last-run-error";

export type LastRunErrorRecord = { sessionId: string; message: string; at: number };

export function readLastRunErrorRecord(): LastRunErrorRecord | null {
  try {
    const raw = localStorage.getItem(LAST_RUN_ERROR_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastRunErrorRecord>;
    if (
      typeof parsed?.sessionId !== "string" ||
      typeof parsed?.message !== "string" ||
      typeof parsed?.at !== "number"
    ) return null;
    return { sessionId: parsed.sessionId, message: parsed.message, at: parsed.at };
  } catch {
    return null;
  }
}

export function writeLastRunErrorRecord(record: LastRunErrorRecord): void {
  try {
    localStorage.setItem(LAST_RUN_ERROR_STORAGE_KEY, JSON.stringify(record));
  } catch { /* storage unavailable: the shelf notice already carries the failure */ }
}

export function clearLastRunErrorRecord(sid: string): void {
  try {
    const record = readLastRunErrorRecord();
    if (record?.sessionId === sid) localStorage.removeItem(LAST_RUN_ERROR_STORAGE_KEY);
  } catch { /* nothing readable to clear */ }
}

export function useAgentSession(opts: UseAgentSessionOptions) {
  const {
    session, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, advisorDefault, onAgentEnd, onSessionCreated, onSessionForked, onSessionMoved,
    modelsRefreshKey, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onSessionStatsPanelOpen,
    onOpenFile, onOpenUrl,
  } = opts;
  // 5.0 doc 01 Slice 2: the hook consumes the transport-agnostic client
  // interface; HttpSseAdapter is the default so behavior is unchanged.
  const client = useMemo(() => opts.client ?? defaultHttpClient, [opts.client]);
  const reducedMotion = usePrefersReducedMotion();
  const pooled = Boolean(newSessionPoolId && newSessionProjectId && newSessionCreationId);
  const isNew = session === null && (newSessionCwd !== null || Boolean(newSessionCreationId || newSessionPoolId || newSessionProjectId));

  const [data, setData] = useState<SessionData | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string | null>(null);
  const [activeLeafId, setActiveLeafId] = useState<string | null>(null);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [entryIds, setEntryIds] = useState<string[]>([]);
  const [showPreCompactionHistory, setShowPreCompactionHistory] = useState(false);
  const [historyToggling, setHistoryToggling] = useState(false);
  const [streamState, dispatch] = useReducer(streamReducer, { isStreaming: false, streamingMessage: null });
  // Read the live bubble from event handlers without re-subscribing: a quota
  // error stamps itself onto the streaming assistant message (upstream e02a935a).
  const streamStateRef = useRef(streamState);
  streamStateRef.current = streamState;
  const [agentRunning, setAgentRunning] = useState(false);
  /** True from prompt dispatch until the turn visibly starts (agent_start / first stream frame). */
  const [turnStarting, setTurnStarting] = useState(false);
  // The latest link-status change the session's host reported; tagged with the
  // session so a frame never outlives the chat it described.
  const [hostFrame, setHostFrame] = useState<{ sessionId: string | null; status: HostStatus } | null>(null);
  // Set while the tab's own optimistic user bubble is in `messages`. It is not
  // an omp-committed row, and its Date.now() stamp would poison the omp-stamp
  // cutoff the held `!` results are matched against (upstream #376, where
  // `after` counts only omp stamps).
  const optimisticUserMessageKeyRef = useRef<string | null>(null);
  const [bashRunning, setBashRunning] = useState(false);
  const [pendingBash, setPendingBash] = useState<{ command: string; excludeFromContext: boolean } | null>(null);
  // `!` results from a running turn: omp holds them back until a later prompt
  // starts, so until the transcript has them they show from here, like the
  // terminal's pending block. `after` is the newest omp stamp this tab had
  // seen when it was sent; it only grows, so a history view cannot lower it.
  const [heldBash, setHeldBash] = useState<{ message: BashExecutionMessage; command: string; after: number }[]>([]);
  // File-tail `bashExecution` rows read while a web run was in flight (a held
  // result omp recorded at the next prompt start, #376). They settle held
  // entries without joining the live transcript; the next idle reload folds
  // the real rows in and the key-based dedupe keeps them counted once.
  const [recordedBashRuns, setRecordedBashRuns] = useState<AgentMessage[]>([]);
  const heldBashRef = useRef(heldBash);
  heldBashRef.current = heldBash;
  const newestStampRef = useRef(0);
  // The tab's own optimistic bubble is skipped: its Date.now() is not an omp
  // stamp, and a held `!` recorded later would never beat it (upstream #376).
  const newestStamp = useMemo(() => messages.reduce((newest, message) => (
    optimisticUserMessageKeyRef.current !== null && userMessageKey(message) === optimisticUserMessageKeyRef.current
      ? newest
      : Math.max(newest, message.timestamp ?? 0)
  ), 0), [messages]);
  newestStampRef.current = Math.max(newestStampRef.current, newestStamp);
  // Recorded runs that already settled a held entry, so one run settles one.
  const settledRunsRef = useRef(new Set<string>());
  // Runs the matcher looks at: the transcript's `bashExecution` rows plus the
  // file-tail rows read mid-run (deduped by stamp+command, so the idle reload
  // that later folds them into `messages` does not double-count).
  const recordedBashUniverse = useMemo<AgentMessage[]>(() => {
    const rows = messages.filter((message): message is Extract<AgentMessage, { role: "bashExecution" }> => message.role === "bashExecution");
    if (recordedBashRuns.length === 0) return rows;
    const seen = new Set(rows.map((row) => `${row.timestamp}:${row.command}`));
    return [...rows, ...recordedBashRuns.filter((row) => row.role === "bashExecution" && !seen.has(`${row.timestamp}:${row.command}`))];
  }, [messages, recordedBashRuns]);
  const deferredBash = useMemo(
    () => unrecordedHeldBash(recordedBashUniverse, heldBash, new Set(settledRunsRef.current)).map((held) => held.message),
    [heldBash, recordedBashUniverse],
  );
  // Once the transcript has one, it is done for good: compaction or a branch
  // view without it must not bring the local copy back.
  useEffect(() => {
    const left = unrecordedHeldBash(recordedBashUniverse, heldBash, settledRunsRef.current);
    if (left.length === heldBash.length) return;
    // Keep entries added since this render.
    setHeldBash((prev) => prev.filter((held) => left.includes(held) || !heldBash.includes(held)));
  }, [recordedBashUniverse, heldBash]);
  // False once this hook instance unmounts: background loops (prompt/bash
  // settlement polling) must not keep firing on a dead instance.
  const hookAliveRef = useRef(true);
  const pendingHostToolControllersRef = useRef(new Map<string, AbortController>());
  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [liveModelMeta, setLiveModelMeta] = useState<ThinkingModelMeta | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  // Start at the default for SSR; hydrate from localStorage in an effect
  // to avoid a server/client mismatch when the user stored a different preset.
  const [toolPreset, setToolPreset] = useState<ToolPreset>("full");
  useEffect(() => { setToolPreset(getPreferredToolPreset()); }, []);
  // The preset the current session was spawned with (#356 item 2): null while
  // the chat is new (nothing spawned yet) or the session's spawn was never
  // recorded in this browser. A running session keeps its tools when the
  // preference changes, so this never follows toolPreset.
  const [sessionToolPreset, setSessionToolPresetState] = useState<ToolPreset | null>(null);
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevelOption>("auto");
  const [{ configuredThinkingLevel, observedThinkingLevel }, setSessionThinking] = useState<{
    configuredThinkingLevel?: string; observedThinkingLevel?: string;
  }>({});
  const [thinkingLevelPending, setThinkingLevelPending] = useState(false);
  // Separate from thinkingLevelPending: the branch-to-live confirmation must not be released early by the
  // finally in ensureNewSession or changeThinking.
  const [branchConfirmPending, setBranchConfirmPending] = useState(false);
  const branchConfirmationRef = useRef<symbol | null>(null);
  const thinkingPendingRef = useRef(false);
  // A thinking command is in flight; upstream's metadata sync must not
  // overwrite the composer's mode with a stale persisted read meanwhile.
  const modelCommandPendingRef = useRef(0);
  // A model update need not report a mode or an observation. Only a new
  // value for the same field, or a real branch change, supersedes its read.
  const thinkingModeSeqRef = useRef(0);
  const thinkingObservationSeqRef = useRef(0);
  const branchRevisionRef = useRef(0);
  const [fastModeEnabled, setFastModeEnabled] = useState(false);
  const [fastModeActive, setFastModeActive] = useState<boolean | undefined>(undefined);
  // `/slow` for the active model, as omp reports it: false whenever the model
  // cannot use it, so it is re-read from every state, never carried over.
  const [slowModeSupported, setSlowModeSupported] = useState(false);
  const [slowModeEnabled, setSlowModeEnabled] = useState(false);
  const [slowModeScope, setSlowModeScope] = useState<SlowModeScope | undefined>(undefined);
  // omp's provider usage-limit stage (wrap-up allowance / /slow low priority).
  const [usageLimit, setUsageLimit] = useState<UsageLimitState | undefined>(undefined);
  // Runtime session modes returned by get_state and changed via RPC
  // (set_interrupt_mode / set_auto_compaction).
  const [interruptMode, setInterruptMode] = useState<"immediate" | "wait">("immediate");
  const [autoCompactionEnabled, setAutoCompactionEnabled] = useState(true);
  const [autoRetryEnabled, setAutoRetryEnabled] = useState(false);
  // Queue delivery modes (set_steering_mode / set_follow_up_mode).
  const [steeringMode, setSteeringMode] = useState<"all" | "one-at-a-time">("all");
  const [followUpMode, setFollowUpMode] = useState<"all" | "one-at-a-time">("all");
  const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxAttempts: number; delayMs?: number; startedAt?: number; errorMessage?: string } | null>(null);
  const retryInfoRef = useRef(retryInfo);
  retryInfoRef.current = retryInfo;
  const [contextUsage, setContextUsage] = useState<{ percent: number | null; contextWindow: number; tokens: number | null } | null>(null);
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [forkingEntryId, setForkingEntryId] = useState<string | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<{ provider: string; modelId: string } | null>(null);
  // A model pick shows in the composer at once (below), and `set_model` may wait
  // for omp to start before it is answered. `modelPickSeqRef` names the newest
  // pick so an older failure cannot roll a newer one back, and
  // `modelSwitchesPending` counts the unanswered ones: it keeps the previous
  // model's Slow-mode controls hidden for the wait and keeps the picker marked
  // busy even when a second pick overtakes the first.
  const modelPickSeqRef = useRef(0);
  const [modelSwitchesPending, setModelSwitchesPending] = useState(0);
  const modelSwitching = modelSwitchesPending > 0;
  // omp ≥ 18.6.3 fail-closes on resume when a session's saved model cannot
  // be restored (renamed, disabled, signed out). Holds the failed model id
  // until the user rebinds the session to a different model.
  const [modelRestoreFailure, setModelRestoreFailure] = useState<{ model: string | null } | null>(null);
  const [pendingModel, setPendingModel] = useState<{ provider: string; modelId: string } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  // omp's own output throughput from get_state. omp reports a number only
  // when it has throughput data (typically around generation); null otherwise.
  const [tokensPerSecond, setTokensPerSecond] = useState<number | null>(null);
  const [compactError, setCompactError] = useState<string | null>(null);
  const [compactResult, setCompactResult] = useState<CompactResultInfo | null>(null);
  const [agentPhase, setAgentPhase] = useState<AgentPhase>(null);
  // In-flight tool executions, keyed by toolCallId: omp reports a tool's output
  // as it runs (`tool_execution_start` / `tool_execution_update` / `_end`), but
  // the matching `toolResult` message only lands when the tool finishes. Until
  // then these entries keep the tool call row live (running indicator + streamed
  // output). The committed toolResult always wins over the live entry, and the
  // entry is dropped as soon as it arrives.
  const [liveToolResults, setLiveToolResults] = useState<Map<string, ToolResultMessage>>(() => new Map());
  /** Upsert (or with `null`, drop) the live entry for one in-flight tool. */
  const setLiveToolResult = useCallback((toolCallId: string, result: ToolResultMessage | null) => {
    setLiveToolResults((prev) => {
      if (result === null) {
        if (!prev.has(toolCallId)) return prev;
        const next = new Map(prev);
        next.delete(toolCallId);
        return next;
      }
      const next = new Map(prev);
      next.set(toolCallId, result);
      return next;
    });
  }, []);
  const clearLiveToolResults = useCallback(() => {
    setLiveToolResults((prev) => (prev.size === 0 ? prev : new Map()));
  }, []);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  // Every command omp reported, builtins included — the palette hides those,
  // but the unknown-command warning must not flag them (#167). Ref-only: it is
  // consulted at send time and must never re-render the composer.
  const knownSlashCommandNamesRef = useRef<string[]>([]);
  const warnedSlashCommandsRef = useRef(new Set<string>());
  const [noticeState, dispatchNotice] = useReducer(noticeReducer, { visible: [], pending: [] });
  const addNotice = useCallback((notice: { id?: string; message: string; type?: NoticeType }) => {
    const message = notice.message.trim();
    if (!message) return;
    dispatchNotice({
      type: "add",
      notice: {
        id: notice.id ?? createNoticeId(),
        message,
        type: notice.type ?? "info",
      },
    });
  }, []);
  const dismissNotice = useCallback((id: string) => {
    dispatchNotice({ type: "remove", id });
  }, []);
  // Quota errors are actionable (wait / upgrade): stamp the live assistant
  // bubble so the message reads as failed where the reader is looking.
  const surfaceQuotaOnStream = useCallback((errorMessage: string) => {
    const { isStreaming, streamingMessage: current } = streamStateRef.current;
    // A held (finished) reply is no live bubble: stamping it would start a
    // stream again and keep it on screen beside its saved copy.
    if (!isStreaming || !current || current.role !== "assistant") return;
    if (typeof current.errorMessage === "string" && current.errorMessage.trim()) return;
    dispatch({
      type: "update",
      message: { ...current, errorMessage, stopReason: "error" },
    });
  }, []);
  const [sessionStatsOverride, setSessionStatsOverride] = useState<SessionStatsInfo | null>(null);
  const [extensionDialog, setExtensionDialog] = useState<UiDialogRequest | null>(null);
  const extensionDialogClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locallyAnsweredDialogRef = useRef<UiDialogRequest["id"] | null>(null);
  useEffect(() => () => {
    if (extensionDialogClearTimerRef.current) clearTimeout(extensionDialogClearTimerRef.current);
  }, []);
  const [extensionCustomUi, setExtensionCustomUi] = useState<UiCustomFrame | null>(null);
  const [extensionStatuses, setExtensionStatuses] = useState<ExtensionStatusItem[]>([]);
  const [extensionWidgets, setExtensionWidgets] = useState<ExtensionWidgetItem[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessages>(EMPTY_QUEUE);
  const queuedMessagesRef = useRef<QueuedMessages>(EMPTY_QUEUE);
  // One sequence for every queue source. Each get_state request takes a
  // number when it is sent and each queue_update takes one on arrival; a
  // snapshot applies only if nothing newer has been applied (HTTP responses
  // and SSE frames can arrive in any order).
  const queueSeqRef = useRef(0);
  const queueAppliedSeqRef = useRef(0);
  // Bridge reconciliation (#430): a server-confirmed (`nativeSettled`) row is
  // retired only once this browser has seen the exact message. The revision
  // counts snapshot replacements; the token fences one concurrent status read
  // against a newer stream, view or snapshot. Declared before the queue path:
  // queue chips are representations too, and only reference the outbox refs
  // when they actually run.
  const outboxRevisionRef = useRef(0);
  const handoffReadRef = useRef<{ source: EventSubscription | null; view: number; revision: number; startedAt: number } | null>(null);
  const reconcileHandoffRef = useRef<() => Promise<void>>(async () => {});
  const markOutboxRepresented = useCallback((ids: Iterable<string>) => {
    const next = representOutboxIds(serverOutboxRef.current, ids);
    if (next === serverOutboxRef.current) return;
    serverOutboxRef.current = next;
    setServerOutbox(next);
  }, []);
  const updateQueuedMessages = useCallback((next: QueuedMessages) => {
    markOutboxRepresented([...(next.clientMessageIds?.steering ?? []), ...(next.clientMessageIds?.followUp ?? [])].filter((id): id is string => id !== null));
    // Unchanged snapshots keep their identity (the Delete confirmation is
    // bound to the queue object it was opened against).
    if (JSON.stringify(next) === JSON.stringify(queuedMessagesRef.current)) return;
    queuedMessagesRef.current = next;
    setQueuedMessages(next);
  }, [markOutboxRepresented]);
  /** Apply a get_state queue snapshot unless a newer snapshot or queue_update was applied. */
  const applyQueueStateSnapshot = useCallback((seq: number, value: unknown) => {
    if (seq <= queueAppliedSeqRef.current) return;
    queueAppliedSeqRef.current = seq;
    updateQueuedMessages(readQueueSnapshot(value) ?? EMPTY_QUEUE);
  }, [updateQueuedMessages]);
  // The message outbox (docs/specs/2026-11-04-message-outbox-design.md): this
  // browser's entries (the event-stream worker's IndexedDB), the server's view
  // of this session (`outbox_update` frames / the state route's snapshot until
  // the first frame lands), and the adds this browser got acknowledged but no
  // snapshot has covered yet. Existing-session sends hold here as dimmed
  // bubbles until omp's own frames show the message committed.
  const [localOutbox, setLocalOutbox] = useState<LocalOutboxEntry[]>([]);
  const localOutboxRef = useRef(localOutbox);
  const [storedOutbox, setStoredOutbox] = useState<OutboxEntry[]>([]);
  const [serverOutbox, setServerOutbox] = useState<ServerOutbox>(EMPTY_SERVER_OUTBOX);
  const serverOutboxRef = useRef<ServerOutbox>(EMPTY_SERVER_OUTBOX);
  // True from the first `outbox_update` frame on: an older state-route
  // snapshot must never resurrect entries the dispatcher already settled.
  const outboxFrameSeenRef = useRef(false);
  const heldMessages = useMemo(
    () => mergeHeldMessages(session?.id ?? null, localOutbox, storedOutbox, serverOutbox),
    // Keyed on the viewed session: a switch must not bleed held bubbles over.
    [session?.id, localOutbox, storedOutbox, serverOutbox],
  );
  const [skillDiagnostics, setSkillDiagnostics] = useState<SkillDiagnosticsSnapshot | null>(null);
  // Orders get_state responses, the setter reply, and SSE updates so a response
  // started before a newer frame cannot overwrite it.
  const skillDiagnosticsSeqRef = useRef(0);
  const skillDiagnosticsAppliedSeqRef = useRef(0);
  // What the view shows now, for a setter reply that a newer frame overtook.
  const skillDiagnosticsRef = useRef<SkillDiagnosticsSnapshot | null>(null);
  const publishSkillDiagnostics = useCallback((seq: number, snapshot: SkillDiagnosticsSnapshot | null) => {
    skillDiagnosticsAppliedSeqRef.current = seq;
    skillDiagnosticsRef.current = snapshot;
    setSkillDiagnostics(snapshot);
  }, []);
  const applySkillDiagnosticsSnapshot = useCallback((seq: number, value: unknown) => {
    if (seq <= skillDiagnosticsAppliedSeqRef.current) return;
    publishSkillDiagnostics(seq, parseSkillDiagnosticsSnapshot(value) ?? null);
  }, [publishSkillDiagnostics]);
  const [subagents, setSubagents] = useState<SubagentInfo[]>([]);
  const subagentsRef = useRef(subagents);
  subagentsRef.current = subagents;
  const [subagentEvents, setSubagentEvents] = useState<Record<string, SubagentActivityEvent[]>>({});
  const [subagentTranscriptVersions, setSubagentTranscriptVersions] = useState<Record<string, number>>({});
  // Goal mode (omp >= 18.4.11): the live goal from `goal_updated` frames and
  // `goal` RPC responses; `mode` is "exiting" while a completed goal unwinds.
  const [goal, setGoal] = useState<GoalInfo | null>(null);
  const [goalMode, setGoalMode] = useState<"active" | "exiting" | undefined>(undefined);
  // Bumped on every direct write (frame or RPC response). Background refresh
  // snapshots apply only while it is unchanged — a frame that arrived
  // mid-request is newer and must not be clobbered by the snapshot.
  const goalGenerationRef = useRef(0);
  // A background goal read can hit the no-spawn path while the child is
  // still cold-booting and answer "no goal". Retry a null read a bounded
  // number of times per session so a live goal surfaces after boot.
  const goalRetryTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);
  const goalRetryCountRef = useRef(0);
  const goalRetrySidRef = useRef<string | null>(null);
  useEffect(() => () => clearTimeout(goalRetryTimerRef.current), []);
  const [todoPhases, setTodoPhases] = useState<TodoPhase[]>([]);
  const [activeGoal, setActiveGoal] = useState<ActiveGoal | null>(null);
  const [activePlan, setActivePlan] = useState<ActivePlan | null>(null);
  const [planInfo, setPlanInfo] = useState<{ planModeActive: boolean; plan: string | null; planFile: string | null; truncated: boolean } | null>(null);
  const [advisorActiveAt, setAdvisorActiveAt] = useState(0);
  // Advisor is a per-chat toggle (composer Sparkles + /advisor command): each
  // session remembers its own choice in localStorage. Brand-new chats start
  // from the global `advisor.enabled` default until the user toggles it.
  const [advisorEnabled, setAdvisorEnabled] = useState(advisorDefault ?? false);
  // A toggle flipped on a brand-new chat (no id yet, so nothing persisted)
  // must survive the global default arriving late; the load effect below
  // only applies the default while this is false.
  const advisorTouchedForNewRef = useRef(false);
  const activeSubagentCount = subagents.filter((subagent) => subagent.source !== "history" && subagent.status === "started").length;

  const eventSourceRef = useRef<EventSubscription | null>(null);
  // Which session the current stream belongs to — lets a hot send reuse it.
  const eventSourceSessionIdRef = useRef<string | null>(null);
  // In-flight connect promise so a second caller can await the same stream.
  const eventSourceConnectRef = useRef<Promise<EventStreamConnectionResult> | null>(null);
  // Replacing or closing the transport does not settle its pending readiness
  // wait. The owner that replaces/unmounts the subscription settles it.
  const cancelPendingConnectRef = useRef<(() => void) | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportedCreationErrorsRef = useRef(new WeakSet<Error>());
  const sessionIdRef = useRef<string | null>(session?.id ?? null);
  const creationBodyRef = useRef<{ json: string; advisor: boolean } | null>(null);
  const createdOwnerRef = useRef<{ cwd: string; hostId?: string } | null>(null);
  const btw = useBtw(sessionIdRef);
  const { applyEvent: applyBtwFrame, refreshHistory: refreshBtwHistory, reconcile: reconcileBtw, openHistory: openBtwHistory, ask: sendBtw } = btw;
  // A btw ask can wait seconds on spawn + SSE attach: a second Enter must not send it twice.
  const btwAskPendingRef = useRef(false);
  // Guards stale branch/leaf context responses: two rapid navigate clicks must
  // not let the older response overwrite the newer branch's messages.
  const contextRequestSeqRef = useRef(0);
  // Mirror of the isCompacting state that survives render batching, so two
  // clicks in the same tick cannot double-send a compact command.
  const isCompactingRef = useRef(false);
  // Bumped by every compaction start and end this tab sees (its own, or omp's
  // auto-compaction): a native snapshot requested before the latest one is stale.
  const compactionGenRef = useRef(0);
  // This tab's manual compactions still in flight: omp may not have the command
  // yet, so an idle snapshot cannot release them; the command's settlement does.
  const localCompactionsRef = useRef(0);
  // omp's auto-compaction between its start and end events: a manual compaction
  // settling meanwhile leaves the control to it.
  const autoCompactingRef = useRef(false);
  // Bumped when an Edit starts: a running lookup from before it is stale.
  const editGenRef = useRef(0);
  // The session whose mount load is in flight; running-channel attaches wait for it.
  const mountLoadingRef = useRef<string | null>(null);
  // The running-channel recheck, run when a local operation releases the session.
  const runningRecheckRef = useRef<(() => void) | null>(null);
  const setCompacting = useCallback((value: boolean) => {
    isCompactingRef.current = value;
    setIsCompacting(value);
  }, []);
  // Apply omp's isCompacting from a snapshot requested at compaction generation `gen`.
  const applyNativeCompacting = useCallback((value: boolean, gen: number) => {
    if (compactionGenRef.current !== gen || (!value && localCompactionsRef.current > 0)) return;
    // An idle snapshot also settles an auto-compaction whose end event was missed.
    if (!value) autoCompactingRef.current = false;
    setCompacting(value);
  }, [setCompacting]);
  // A manual compaction this tab sends owns the compacting state until its command settles.
  const beginLocalCompaction = useCallback(() => {
    localCompactionsRef.current += 1;
    compactionGenRef.current += 1;
    setCompacting(true);
  }, [setCompacting]);
  const endLocalCompaction = useCallback(() => {
    localCompactionsRef.current -= 1;
    compactionGenRef.current += 1;
    setCompacting(localCompactionsRef.current > 0 || autoCompactingRef.current);
  }, [setCompacting]);
  // Set while an interrupt-and-reply (abort_and_prompt) is in flight: the
  // aborted turn's terminal agent_end must not tear down the new run that is
  // starting. Cleared on the new run's agent_start (or the intercept itself).
  const interruptReplyPendingRef = useRef(false);
  // Session id with a remove/promote command in flight: one at a time, so a
  // double click cannot act on a second same-text queue entry.
  const queuedRemovalRef = useRef<{ sessionId: string } | null>(null);
  const agentRunningRef = useRef(false);
  const bashRunningRef = useRef(false);
  const forkInFlightRef = useRef(false);
  const editInFlightRef = useRef<{ sessionId: string; pendingHistoryChange: AgentEvent | null } | null>(null);
  // HTTP and SSE can finish in either order, including after another Send or
  // branch selection. Keep completed edit markers beyond the request lifetime.
  const handledEditHistoryRef = useRef<{ sessionId: string; leafIds: Set<string> } | null>(null);
  // True while this session is being written by a terminal `omp` / harness:
  // sends are rejected with a notice (attaching an RPC process would fight
  // the external writer) and the transcript updates come from the watcher.
  const externalRunningRef = useRef(false);
  // Blocks prompt submission while the initial hydration's live-state fetch
  // is still pending. Without this, showLoading=false after disk messages
  // lets a prompt increment runId before the stale pre-prompt state arrives
  // and clobbers the new run's derived state (model/fast-mode).
  const initialHydrationPendingRef = useRef(false);
  const externalPollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  // Unmount: never leak the external-reclaim poller.
  useEffect(() => () => {
    clearInterval(externalPollRef.current);
    externalPollRef.current = undefined;
  }, []);
  const bashRecoveryIdRef = useRef(0);
  const handleAgentEventRef = useRef<((event: AgentEvent) => void) | null>(null);
  const initialScrollDoneRef = useRef(false);
  const pendingScrollToUserRef = useRef(false);
  const completionScrollAllowedRef = useRef(true);
  const executeBashRef = useRef<(command: string, excludeFromContext: boolean) => Promise<void> | undefined>(undefined);
  // End marker's document position at the last follow recheck: lets the
  // recheck tell "content grew below the viewport" apart from "the user
  // scrolled up" (see computeFollowAllowed). 0 = not measured yet.
  const followEndDocBottomRef = useRef(0);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  // A jump to a search hit: skip the initial scroll and stop following new output,
  // exactly as if the reader had scrolled up.
  const holdScrollPosition = useCallback(() => {
    initialScrollDoneRef.current = true;
    completionScrollAllowedRef.current = false;
  }, []);
  const ensuringNewSessionRef = useRef<Promise<string | null> | null>(null);
  const newSessionPromotedRef = useRef(false);
  // Raw child-session events stream at token rate; coalesce the per-subagent
  // revision bumps to one per animation frame so an open dialog only re-pages
  // once per frame instead of per event.
  const subagentVersionFlushRef = useRef<Set<string> | null>(null);
  const subagentVersionFlushFrameRef = useRef<number | null>(null);
  // Delayed live-roster hydration after mount/reconnect; cancelled on unmount
  // so a stale get_subagents cannot target a session that was switched away.
  const rosterRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Ref to the latest enterExternalMode so the sessions-changed handler
  // (defined earlier in the file) can re-arm external mode without a TDZ
  // dependency on a later-defined callback.
  const enterExternalModeRef = useRef<((sid: string) => void) | null>(null);
  // Mirrors of view state the sessions-changed handler needs; assigned during
  // render so the async handler always sees the latest value.
  const showPreCompactionHistoryRef = useRef(false);
  showPreCompactionHistoryRef.current = showPreCompactionHistory;
  const activeLeafIdRef = useRef<string | null>(null);
  // Whether the displayed view is the live tail rather than a selected
  // historical leaf. The upstream-ported thinking/live-state syncs read
  // "at the live tail" as a null leaf, while the fork stores the tail's
  // entry id in `activeLeafId`; this flag is the position truth (entry ids
  // collide across copied files, so id equality cannot decide it).
  const atLivePositionRef = useRef(true);
  activeLeafIdRef.current = activeLeafId;
  // Timestamp of the last session-file write this client observed (external
  // mode only). The reclaim poller uses it as the silence baseline: a run is
  // presumed dead only after the file has been quiet this long.
  const lastFileChangeAtRef = useRef(0);
  // Mirror of `messages` for the reclaim poller, which is declared after the
  // state: it inspects the committed tail to tell "run finished" (final
  // assistant message, no pending tool call) from "long tool still running"
  // (tail is a tool call or tool result).
  const messagesRef = useRef<AgentMessage[]>([]);
  messagesRef.current = messages;
  const rosterRefreshInFlightRef = useRef<{ sid: string; runId: number; generation: number } | null>(null);
  const promptRunIdRef = useRef(0);
  // Last quota-like error seen during the current run, and whether the run
  // produced any assistant content. Used to surface a persistent error when the
  // agent stops without a visible failure (upstream e02a935a).
  const lastQuotaErrorRef = useRef<string | null>(null);
  const runHadContentRef = useRef(false);
  // Last error carried by OMP's message/error frames before the terminal
  // agent_end; agent_end itself is often payload-free (upstream #335).
  const lastRunErrorRef = useRef<string | null>(null);
  // A surfaced terminal error whose saved assistant row may still be waiting
  // for the terminal reload: the notice is removed once the transcript shows
  // the row, so one failed run's error is displayed exactly once (#335).
  const unconfirmedRunErrorRef = useRef<{ id: string; error: string; sessionId: string | null; runId: number } | null>(null);
  // Terminal of a run that ended with no visible content and no error at all:
  // re-checked against the reloaded transcript before declaring a failed stop.
  const silentStopCheckRef = useRef<{ sessionId: string | null; runId: number } | null>(null);
  // Silence clock: the last frame this tab received for the live run. A run
  // whose stream goes quiet (a long silent tool, a stalled model call) looks
  // dead in the UI; the elapsed silence is the honest aliveness signal.
  const lastFrameAtRef = useRef(Date.now());
  const [silentSeconds, setSilentSeconds] = useState(0);
  // Persistent last-run-error card state (see LAST_RUN_ERROR_STORAGE_KEY).
  const [lastRunError, setLastRunError] = useState<LastRunErrorRecord | null>(null);
  const viewedSessionIdRef = useRef<string | null>(opts.session?.id ?? null);
  viewedSessionIdRef.current = opts.session?.id ?? null;

  const recordRunError = useCallback((sid: string | null, message: string) => {
    if (!sid) return;
    const record: LastRunErrorRecord = { sessionId: sid, message, at: Date.now() };
    writeLastRunErrorRecord(record);
    if (viewedSessionIdRef.current === sid) setLastRunError(record);
  }, []);
  const clearRunError = useCallback((sid: string | null) => {
    if (!sid) return;
    clearLastRunErrorRecord(sid);
    setLastRunError((current) => (current && current.sessionId === sid ? null : current));
  }, []);
  const dismissLastRunError = useCallback(() => {
    try {
      localStorage.removeItem(LAST_RUN_ERROR_STORAGE_KEY);
    } catch { /* already gone */ }
    setLastRunError(null);
  }, []);
  // The card belongs to the session the tab is on; the single stored record
  // may belong to another session's newer failure — then nothing shows here.
  useEffect(() => {
    const sid = opts.session?.id ?? null;
    const record = readLastRunErrorRecord();
    setLastRunError(record && sid && record.sessionId === sid ? record : null);
  }, [opts.session?.id]);
  useEffect(() => {
    if (!agentRunning) {
      setSilentSeconds(0);
      return;
    }
    const tick = () => {
      // An externally-held run streams no frames to this tab at all: silence
      // would grow forever and say nothing. The external notice covers it.
      if (externalRunningRef.current) {
        setSilentSeconds(0);
        return;
      }
      setSilentSeconds(Math.floor((Date.now() - lastFrameAtRef.current) / 1000));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [agentRunning]);
  // Bumped on every roster clear (run end): in-flight get_subagents/history
  // responses from the finished run must not merge into the cleared (or next
  // run's) roster. The prompt runId alone is not enough — it is not
  // invalidated on terminal.
  const subagentRosterGenerationRef = useRef(0);
  // True between "user pressed Enter" (optimistic bubble minted) and the
  // prompt POST settling. The server cannot know about a run this tab has
  // not dispatched yet — while this is set, a not-running get_state is the
  // expected cold-start state, NOT proof that the run was lost (finishing
  // on it erased the bubble and the running state until the spawn landed).
  const promptDispatchPendingRef = useRef(false);
  const lastShownExitRef = useRef<string | null>(null);
  const streamCursorRef = useRef<{ streamId: string; sequence: number } | null>(null);
  const eventCoalescerRef = useRef<MessageUpdateCoalescer | null>(null);
  if (eventCoalescerRef.current === null) {
    // The wrapper forwards omp's raw delta frames (lib/rpc-manager.ts emit);
    // this coalescer folds them at display rate. A delta without its base
    // (a backpressure merge that swallowed the base, a replay lost on
    // reconnect) is held, and onMissingBase fetches the live stream snapshot
    // (GET /api/agent/[id] `stream`) whose cursor says exactly what the
    // snapshot holds; `seed` re-bases the held deltas onto it.
    let catchUpInFlight = false;
    const requestCatchUp = async (): Promise<void> => {
      const sid = sessionIdRef.current;
      if (!sid || !hookAliveRef.current || catchUpInFlight) return;
      catchUpInFlight = true;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) return;
        const payload = (await res.json()) as {
          state?: { stream?: { cursor: { streamId: string; sequence: number }; streamingMessage: Partial<AgentMessage> | null; streamingMessageId: string | null } };
        };
        if (!hookAliveRef.current || sessionIdRef.current !== sid) return;
        const stream = payload.state?.stream;
        if (!stream) return;
        // A respawned wrapper numbers its stream from zero: a snapshot of a
        // different generation must not re-base held foreign sequences — the
        // next delta re-triggers the catch-up against the live wrapper instead.
        const seen = streamCursorRef.current;
        if (seen && seen.streamId !== stream.cursor.streamId) return;
        eventCoalescerRef.current?.seed(
          stream.streamingMessageId,
          stream.streamingMessage,
          stream.cursor.sequence,
          false,
        );
      } catch {
        // Offline or a transient failure: the next held delta asks again.
      } finally {
        catchUpInFlight = false;
      }
    };
    eventCoalescerRef.current = createMessageUpdateCoalescer(
      (event) => {
        handleAgentEventRef.current?.(event as AgentEvent);
      },
      undefined,
      () => {
        void requestCatchUp();
      },
    );
  }
  const eventCoalescer = eventCoalescerRef.current;


  const setToolPresetState = opts.setToolPreset ?? setToolPreset;

  const currentModel = currentModelOverride ?? data?.context.model ?? pendingModel ?? null;
  // For existing sessions, the live state's resolved model wins over the
  // session file's entry: omp may have fallen back to the default model when
  // the recorded one is gone (disabled provider, renamed id), and the file
  // entry then describes a model that is not actually running. pendingModel
  // stays at the bottom (below the file entry) — it only fills the gap while
  // a brand-new session has no file data yet, and a failed new-session
  // set_model must not mask omp's actual resolved model.
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : (currentModelOverride ?? (liveModelMeta
        ? { provider: liveModelMeta.provider, modelId: liveModelMeta.modelId }
        : data?.context.model ?? pendingModel));

  const sessionStats = useMemo(() => {
    if (sessionStatsOverride) return sessionStatsOverride;
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    let userMessages = 0;
    let assistantMessages = 0;
    let toolResults = 0;
    let toolCalls = 0;
    for (const msg of messages) {
      if (msg.role === "user") userMessages += 1;
      if (msg.role === "toolResult") toolResults += 1;
      if (msg.role !== "assistant") continue;
      assistantMessages += 1;
      const u = (msg as import("@/lib/types").AssistantMessage).usage;
      toolCalls += (msg as import("@/lib/types").AssistantMessage).content.filter((c) => c.type === "toolCall").length;
      if (!u) continue;
      tokens.input += u.input ?? 0;
      tokens.output += u.output ?? 0;
      tokens.cacheRead += u.cacheRead ?? 0;
      tokens.cacheWrite += u.cacheWrite ?? 0;
      cost += u.cost?.total ?? 0;
    }
    tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    if (tokens.total === 0 && messages.length === 0) return null;
    return {
      sessionFile: data?.filePath || undefined,
      sessionId: sessionIdRef.current ?? session?.id ?? "",
      sessionName: session?.name,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
      totalMessages: messages.length,
      tokens,
      cost,
      ...(contextUsage ? { contextUsage } : {}),
    } satisfies SessionStatsInfo;
  }, [messages, sessionStatsOverride, contextUsage, data?.filePath, session?.id, session?.name]);

  // Goal mode is web-hosted because omp's native /goal is TUI-only. Keep it
  // scoped to its session so switching conversations never leaks objectives.
  useEffect(() => {
    const sid = session?.id;
    setActivePlan(null);
    if (!sid) {
      setActiveGoal(null);
      return;
    }
    setActiveGoal(parseActiveGoal(sessionStorage.getItem(`omp-web:goal:${sid}`)));
  }, [session?.id]);

  // A plan request is in progress only for its current agent turn.
  useEffect(() => {
    if (!agentRunning) setActivePlan(null);
  }, [agentRunning]);

  // First phase that still has unfinished work; null once everything is done
  // (or no todo list exists), which hides the status-line suffix.
  const currentTodoPhase = useMemo(() => {
    for (let index = 0; index < todoPhases.length; index++) {
      const phase = todoPhases[index];
      const tasks = Array.isArray(phase?.tasks) ? phase.tasks : [];
      const done = tasks.filter((task) => task.status === "completed").length;
      if (tasks.some((task) => task.status === "pending" || task.status === "in_progress")) {
        return { name: phase.name, index: index + 1, phaseCount: todoPhases.length, done, total: tasks.length };
      }
    }
    return null;
  }, [todoPhases]);
  // Load the durable per-session advisor choice so web and external surfaces
  // stay in sync; brand-new chats start from the global default until the
  // user toggles the composer icon.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) {
      setAdvisorEnabled((prev) => (advisorTouchedForNewRef.current ? prev : (advisorDefault ?? false)));
      setSessionToolPresetState(null);
      return;
    }
    advisorTouchedForNewRef.current = false;
    const controller = new AbortController();
    fetch(`/api/agent/${encodeURIComponent(sid)}/advisor`, { signal: controller.signal })
      .then((response) => (response.ok ? response.json() : { enabled: false }))
      .then((data: { enabled?: boolean }) => {
        const enabled = data.enabled === true;
        setAdvisorEnabled(enabled);
        // The spawn registry must match before any command POST can lazily start
        // the omp process; a missing read would leave resumed sessions dark.
        setSessionAdvisorSpawn(sid, enabled);
      })
      .catch(() => {});
    // The preset this session was spawned with, if this browser recorded it.
    setSessionToolPresetState(getSessionToolPreset(sid));
    return () => controller.abort();
  }, [session?.id, advisorDefault]);

  const handleAdvisorChange = useCallback((enabled: boolean) => {
    setAdvisorEnabled(enabled);
    const sid = sessionIdRef.current;
    if (!sid) {
      advisorTouchedForNewRef.current = true;
      return;
    }
    setSessionAdvisorSpawn(sid, enabled);
    void fetch(`/api/agent/${encodeURIComponent(sid)}/advisor`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
  }, []);

  // Merge a batch of roster entries, keeping live frames over history.
  // `skipNewerThan` lets callers refuse to overwrite entries updated by live
  // frames after a point-in-time snapshot was requested (a snapshot taken
  // while a child ran must not regress its later terminal lifecycle status).
  const mergeSubagents = useCallback((incoming: SubagentInfo[], options?: { skipNewerThan?: number }) => {
    if (!incoming.length) return;
    const skipNewerThan = options?.skipNewerThan;
    setSubagents((prev) => {
      const byId = new Map(prev.map((subagent) => [subagent.id, subagent]));
      for (const entry of incoming) {
        const existing = byId.get(entry.id);
        if (existing && skipNewerThan !== undefined && (existing.lastUpdate ?? 0) >= skipNewerThan) continue;
        if (!existing) {
          byId.set(entry.id, entry);
          continue;
        }
        if (entry.source === "history" && existing.source !== "history") continue;
        if (entry.source !== "history" && existing.source === "history") {
          byId.set(entry.id, entry);
          continue;
        }
        byId.set(entry.id, { ...existing, ...entry });
      }
      // omp 18.8.4 Agent-Hub parity: newest agents first, existing entries
      // keep their relative order (stable sort on descending launch index).
      return [...byId.values()].sort((a, b) => b.index - a.index || a.id.localeCompare(b.id));
    });
  }, []);

  // Recover the ON-DISK roster from the parent session's task toolResults.
  // Survives page reloads and shows finished runs from previous sessions.
  // Load the session's omp plan artifact (plan-mode flag + plan markdown)
  // alongside the transcript; best effort — a failed fetch just leaves the
  // plan panel without content.
  const refreshPlanInfo = useCallback(async (sid: string) => {
    const generation = subagentRosterGenerationRef.current;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/plan`);
      if (!res.ok) return;
      const data = await res.json() as { planModeActive?: boolean; plan?: string | null; planFile?: string | null; truncated?: boolean };
      if (sessionIdRef.current !== sid || subagentRosterGenerationRef.current !== generation) return;
      setPlanInfo({
        planModeActive: Boolean(data.planModeActive),
        plan: typeof data.plan === "string" ? data.plan : null,
        planFile: typeof data.planFile === "string" ? data.planFile : null,
        truncated: Boolean(data.truncated),
      });
    } catch {
      // Best effort.
    }
  }, []);

  const refreshSubagentHistory = useCallback(async (sid: string) => {
    const generation = subagentRosterGenerationRef.current;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/subagents`);
      if (!res.ok) return;
      const data = await res.json() as { subagents?: SubagentHistoryEntry[] };
      // Fence AFTER the awaited json: the session or roster generation may
      // have changed while the response was in flight.
      if (sessionIdRef.current !== sid || subagentRosterGenerationRef.current !== generation) return;
      const entries = (data.subagents ?? []).map(historyEntryToSubagentInfo);
      mergeSubagents(entries);
    } catch {
      // Best effort; live frames take precedence while a run is active.
    }
  }, [mergeSubagents]);

  // Hydrate the LIVE roster from get_subagents. The registry only holds
  // currently-running subagents, so this fills gaps after an SSE reconnect or
  // a missed lifecycle frame; it never reports finished runs.
  const applyGoal = useCallback((parsed: { goal: GoalInfo | null; mode?: "active" | "exiting" }) => {
    goalGenerationRef.current += 1;
    setGoal(parsed.goal);
    setGoalMode(parsed.mode);
  }, []);
  const refreshGoal = useCallback(async (sid: string) => {
    // Externally-held sessions have no web RPC channel; skip (the route's
    // no-spawn reply would only echo "no goal" anyway).
    if (externalRunningRef.current) return;
    const generation = goalGenerationRef.current;
    const sidAt = sessionIdRef.current;
    if (goalRetrySidRef.current !== sid) {
      goalRetrySidRef.current = sid;
      goalRetryCountRef.current = 0;
    }
    try {
      const result = await sendAgentCommand<unknown>(sid, { type: "goal", op: "get" });
      if (sessionIdRef.current !== sidAt || goalGenerationRef.current !== generation) return;
      const parsed = parseGoalResult(result);
      applyGoal(parsed);
      if (parsed.goal) {
        goalRetryCountRef.current = 0;
      } else if (goalRetryCountRef.current < 2) {
        // The child may have been cold (the route answers goal/get without
        // spawning); bounded re-reads until the goal surfaces, never a loop.
        goalRetryCountRef.current += 1;
        clearTimeout(goalRetryTimerRef.current);
        goalRetryTimerRef.current = setTimeout(() => {
          goalRetryTimerRef.current = undefined;
          if (sidAt && sessionIdRef.current === sidAt) void refreshGoal(sidAt);
        }, 4000);
      }
    } catch {
      // An older omp without the goal command: the bar simply stays hidden.
    }
  }, [applyGoal]);
  const sendGoalCommand = useCallback(async (op: GoalOp, objective?: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const command: Record<string, unknown> = { type: "goal", op };
    if (objective) command.objective = objective;
    // Errors bubble to the caller (the goal bar toasts them).
    const result = await sendAgentCommand<unknown>(sid, command);
    applyGoal(parseGoalResult(result));
    if (op === "drop") {
      // The web /goal marker mirrors the same objective in sessionStorage;
      // dropping the native goal must drop the marker too, or the bar keeps
      // showing the plain "Goal active" line after the drop.
      sessionStorage.removeItem(`omp-web:goal:${sid}`);
      setActiveGoal(null);
    }
  }, [applyGoal]);
  // Opt-in native tracking for the web /goal marker: promotes the passive
  // marker objective to a native tracked goal (continuation loop + budget).
  // The marker row offers this explicitly; /goal itself never arms the
  // tracker implicitly (that silently consumed ~10k tokens for a passive
  // "wait for a trigger word" rule before it was split out).
  const trackGoal = useCallback(async () => {
    const objective = activeGoal?.objective;
    if (!objective) return;
    await sendGoalCommand("create", objective);
  }, [activeGoal, sendGoalCommand]);

  // Goal-mode background refresh: the per-session SSE stream is only open
  // while a run is in flight, so a goal created/changed by the server side
  // (curl, TUI, the agent itself between turns) never reaches an idle page
  // as a goal_updated frame. Poll the (no-spawn, silent) goal read while the
  // tab is visible so the bar converges within one tick. Externally-running
  // sessions are skipped inside refreshGoal itself.
  useEffect(() => {
    if (!session) return;
    const sid = session.id;
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (sessionIdRef.current === sid) void refreshGoal(sid);
    };
    const timer = setInterval(tick, 15_000);
    return () => clearInterval(timer);
  }, [session, refreshGoal]);
  const refreshSubagentRoster = useCallback(async (sid: string) => {
    // Externally-running sessions have no web-owned process to query: the
    // get_subagents POST would spawn a stray idle omp (or fail with "already
    // in use" and leave a crash record in the sidebar). The on-disk history
    // already covers finished runs, so skip the live roster here.
    if (externalRunningRef.current) return;
    // Goal rides the same background refresh points as the roster (SSE
    // open, mount, send, reconcile, restart): one cheap silent read.
    void refreshGoal(sid);
    const requestedAt = Date.now();
    const runId = promptRunIdRef.current;
    const generation = subagentRosterGenerationRef.current;
    const pending = rosterRefreshInFlightRef.current;
    if (pending?.sid === sid && pending.runId === runId && pending.generation === generation) return;
    const request = { sid, runId, generation };
    rosterRefreshInFlightRef.current = request;
    try {
      const result = await sendAgentCommand<{ subagents?: SubagentSnapshotLike[] }>(sid, { type: "get_subagents" });
      // Fence: the request may resolve after the user switched sessions, the
      // run ended and a new prompt started, or the roster was cleared — its
      // snapshot belongs to a different roster generation and must not merge
      // or prune the new one.
      if (sessionIdRef.current !== sid || promptRunIdRef.current !== runId || subagentRosterGenerationRef.current !== generation) return;
      const snapshots = (result.subagents ?? [])
        .map(parseSubagentSnapshot)
        .filter((subagent): subagent is SubagentInfo => subagent !== undefined);
      // The snapshot is a point-in-time view: never overwrite entries that
      // live frames updated after the request was made (their state is newer).
      mergeSubagents(snapshots, { skipNewerThan: requestedAt });
      // The registry deletes a subagent before get_subagents returns once its
      // lifecycle is terminal, so a live entry missing from the snapshot means
      // a terminal frame was missed over SSE. Drop it; history recovery and
      // fresh lifecycle frames remain authoritative for other entries. Entries
      // updated AFTER the snapshot was requested are newer than the registry
      // state we got and must survive the prune.
      const liveIds = new Set(snapshots.map((s) => s.id));
      setSubagents((prev) => {
        if (!hookAliveRef.current || sessionIdRef.current !== sid || promptRunIdRef.current !== runId || subagentRosterGenerationRef.current !== generation) return prev;
        const next = prev.filter((s) => s.source !== "live" || liveIds.has(s.id) || (s.lastUpdate ?? 0) >= requestedAt);
        return next.length === prev.length ? prev : next;
      });
      // Mid-run disk history can gain completed task calls that live frames
      // missed (a child finishing before the subscription attached is deleted
      // from the registry) — re-check so such children appear before agent_end.
      void refreshSubagentHistory(sid);
    } catch {
      // Best effort: subagent_lifecycle/progress frames are the primary source.
    } finally {
      if (rosterRefreshInFlightRef.current === request) rosterRefreshInFlightRef.current = null;
    }
  }, [applyGoal, mergeSubagents, refreshGoal, refreshSubagentHistory]);

  // Clear per-run activity and cancel its pending rAF. Keep the bounded
  // transcript versions: an open dialog must still observe a child's final
  // revision when its lifecycle and the main agent_end arrive in one batch.
  const resetSubagentActivityState = useCallback(() => {
    if (subagentVersionFlushFrameRef.current !== null) {
      cancelAnimationFrame(subagentVersionFlushFrameRef.current);
      subagentVersionFlushFrameRef.current = null;
    }
    subagentVersionFlushRef.current = null;
    setSubagentEvents({});
    // Versions are capped by pruneSubagentIdMap, including across prompt runs.
  }, []);

  // Monotonic sequence for authoritative model syncs. Every async sync
  // (state fetch, model_changed GET) captures a token at START and only
  // applies its snapshot if it is still the newest — a slow stale response
  // can never clobber a newer one (e.g. an old model_changed GET landing
  // after the user picked another model).
  const authoritativeModelSeqRef = useRef(0);
  const beginAuthoritativeModelSync = useCallback((): number => {
    authoritativeModelSeqRef.current += 1;
    return authoritativeModelSeqRef.current;
  }, []);

  // Authoritative resolved-model sync (model_changed / config_update events,
  // post-command refreshes). A runtime model switch (retry-fallback, prewalk
  // hand-off, /model) supersedes the user's last explicit pick — the composer
  // must reflect the model actually running. `token` guards stale async
  // snapshots; synchronous event payloads apply unconditionally. Returns
  // whether the snapshot was applied — callers must drop ALL state derived
  // from a stale response (including its thinking level), not just the model.
  const applyAuthoritativeModel = useCallback((model: ThinkingModelMeta | null, token?: number): boolean => {
    if (token !== undefined && token !== authoritativeModelSeqRef.current) return false;
    authoritativeModelSeqRef.current += 1;
    setLiveModelMeta(model);
    if (!model) return true;
    setCurrentModelOverride((prev) =>
      prev && (prev.provider !== model.provider || prev.modelId !== model.modelId) ? null : prev
    );
    return true;
  }, []);

  // Branch-view adapter for the upstream thinking fence (fa9f597e/2b8f0c46):
  // the fork has no catch-up state machine — the view refs below are its
  // single source of truth. The object is ref-stable, so it never invalidates
  // the dependency arrays of the functions it flows into.
  const loadContextRef = useRef<(sid: string, leafId: string | null, includePreCompaction: boolean) => Promise<boolean>>(
    async () => false);
  const catchUpRef = useRef<{
    view: () => { leafId: string | null; includePreCompaction: boolean };
    position: () => { leafId: string | null; includePreCompaction: boolean };
    request: () => Promise<void>;
    select: (view: { leafId: string | null; includePreCompaction: boolean }) => void;
  } | null>(null);
  if (!catchUpRef.current) {
    // Upstream reads `leafId === null` as "at the live tail"; the fork keeps
    // the tail's entry id in `activeLeafId` (BranchNavigator state), so the
    // adapter presents the live position as null and only a real historical
    // view as a leaf id.
    const liveLeafId = () => (atLivePositionRef.current ? null : activeLeafIdRef.current);
    catchUpRef.current = {
      view: () => ({ leafId: liveLeafId(), includePreCompaction: showPreCompactionHistoryRef.current }),
      position: () => ({ leafId: liveLeafId(), includePreCompaction: showPreCompactionHistoryRef.current }),
      request: async () => {
        const sid = sessionIdRef.current;
        // At the live position load the tip view (null), not the stale tail
        // id: the route only re-resolves missing/stale leaves, so an anchor
        // that is still a valid ancestor would pin the view to the old tip.
        if (sid) await loadContextRef.current(sid, liveLeafId(), showPreCompactionHistoryRef.current);
      },
      select: (view) => {
        atLivePositionRef.current = view.leafId === null;
        activeLeafIdRef.current = view.leafId;
        showPreCompactionHistoryRef.current = view.includePreCompaction;
        setActiveLeafId(view.leafId);
        setShowPreCompactionHistory(view.includePreCompaction);
      },
    };
  }
  const catchUp = catchUpRef.current;

  const restoreThinking = useCallback((context: SessionContext) => {
    thinkingModeSeqRef.current += 1;
    thinkingObservationSeqRef.current += 1;
    setSessionThinking({ configuredThinkingLevel: context.configuredThinkingLevel, observedThinkingLevel: observedLevel(context) });
    setThinkingLevel(normalizeThinkingLevel(context.thinkingLevel));
  }, []);

  const applyThinking = useCallback((mode: unknown, observed: unknown) => {
    if (catchUp.view().leafId !== null || (typeof mode !== "string" && typeof observed !== "string")) return;
    if (typeof mode === "string") thinkingModeSeqRef.current += 1;
    if (typeof observed === "string") thinkingObservationSeqRef.current += 1;
    setSessionThinking((prev) => ({
      configuredThinkingLevel: typeof mode === "string" ? mode : prev.configuredThinkingLevel,
      observedThinkingLevel: typeof observed === "string" ? observed
        : typeof mode === "string" && mode !== prev.configuredThinkingLevel ? undefined : prev.observedThinkingLevel,
    }));
    if (typeof observed === "string") setThinkingLevel(observed);
  }, [catchUp]);

  const applyLiveThinking = useCallback((state: AgentStateResponse) => {
    applyThinking(state.configuredThinkingLevel, observedLevel(state));
  }, [applyThinking]);

  // Lightweight live-state sync after composer commands. A command against an
  // idle-disposed session restarts omp, which re-resolves the model from the
  // session file — the freshly resolved model (and clamped thinking level)
  // must reach the composer so the ladder/active level match reality.
  const refreshLiveModelState = useCallback(async (
    sid: string, confirmThinking = false, confirmedInitialThinking?: string,
    confirmation?: { signal: AbortSignal; isCurrent: () => boolean },
  ) => {
    if (confirmation && !confirmation.isCurrent()) return;
    const token = beginAuthoritativeModelSync();
    const branch = branchRevisionRef.current;
    const observationToken = thinkingObservationSeqRef.current;
    const modeToken = confirmThinking ? ++thinkingModeSeqRef.current : undefined;
    const skillDiagnosticsRevision = ++skillDiagnosticsSeqRef.current;
    const deadline = confirmation ? undefined : thinkingConfirmDeadline();
    const signal = confirmation?.signal ?? deadline?.signal;
    try {
      const [agentState, metadata] = await Promise.all([
        fetch(`/api/sessions/${encodeURIComponent(sid)}/state`, { signal }).then((res) => res.ok ? res.json() as Promise<{ running: boolean; state?: AgentStateResponse }> : null).catch(() => null),
        confirmThinking ? readSessionMetadata(sid, signal) : undefined,
      ]);
      if (!hookAliveRef.current || sessionIdRef.current !== sid || branchRevisionRef.current !== branch || (confirmation && !confirmation.isCurrent())) return;
      if (agentState) applySkillDiagnosticsSnapshot(skillDiagnosticsRevision, agentState.state?.skillDiagnostics);
      const modelCurrent = token === authoritativeModelSeqRef.current;
      if (catchUp.view().leafId === null && modeToken === thinkingModeSeqRef.current) {
        const info = metadata?.info;
        const configured = agentState?.state?.configuredThinkingLevel ?? info?.configuredThinkingLevel ?? (!metadata ? confirmedInitialThinking : undefined);
        const observationCurrent = observationToken === thinkingObservationSeqRef.current;
        const observed = observedLevel(agentState?.state) ?? observedLevel(info);
        setSessionThinking((prev) => ({ configuredThinkingLevel: configured,
          observedThinkingLevel: observationCurrent ? observed : prev.observedThinkingLevel }));
        if (observationCurrent && observed !== undefined) setThinkingLevel(observed);
      } else if (!confirmThinking && modelCurrent && agentState?.state) applyLiveThinking(agentState.state);
      if (!modelCurrent) return;
      if (agentState) applyAuthoritativeModel(toThinkingModelMeta(agentState.state?.model), token);
      if (!agentState) return;
      // Fast mode is family-scoped in omp: switching to a fast-supported
      // model flips the child's state without any event, so the composer
      // toggle must re-sync from the refreshed state.
      if (agentState.state?.fastModeEnabled !== undefined) {
        setFastModeEnabled(agentState.state.fastModeEnabled);
      }
      setFastModeActive(agentState.state?.fastModeActive);
      setSlowModeSupported(agentState.state?.slowModeSupported ?? false);
      setSlowModeEnabled(agentState.state?.slowModeEnabled ?? false);
      setSlowModeScope(agentState.state?.slowModeScope);
      setUsageLimit(agentState.state?.usageLimit);
      if (agentState.state?.autoRetryEnabled !== undefined) setAutoRetryEnabled(agentState.state.autoRetryEnabled);
      if (agentState.state?.interruptMode !== undefined) setInterruptMode(agentState.state.interruptMode);
      if (agentState.state?.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(agentState.state.autoCompactionEnabled);
      if (agentState.state?.steeringMode !== undefined) setSteeringMode(agentState.state.steeringMode);
      if (agentState.state?.followUpMode !== undefined) setFollowUpMode(agentState.state.followUpMode);
    } catch {
      // Best effort; the next loadSession/reconcile re-syncs.
    } finally {
      deadline?.cancel();
    }
  }, [applyAuthoritativeModel, applySkillDiagnosticsSnapshot, applyLiveThinking, beginAuthoritativeModelSync, catchUp]);

  // Upstream fa9f597e/b543981d: switching into or out of a read-only branch
  // view must confirm the live thinking state before the composer offers it.
  // The fork has no catch-up state machine; `catchUp.request()` re-reads the
  // current view's context through the fork's own loader.
  const confirmBranchLiveThinking = useCallback(async (sid: string, refreshFirst = false) => {
    const branch = branchRevisionRef.current;
    const confirmation = Symbol();
    branchConfirmationRef.current = confirmation;
    setBranchConfirmPending(true);
    setSessionThinking({});
    const deadline = thinkingConfirmDeadline();
    const isCurrent = () => !deadline.signal.aborted && branchConfirmationRef.current === confirmation
      && hookAliveRef.current && sessionIdRef.current === sid && branchRevisionRef.current === branch;
    try {
      await Promise.race([
        (async () => {
          if (refreshFirst) await catchUp.request();
          await refreshLiveModelState(sid, true, undefined, { signal: deadline.signal, isCurrent });
        })(),
        new Promise<void>((resolve) => deadline.signal.addEventListener("abort", () => resolve(), { once: true })),
      ]);
    } finally {
      deadline.cancel();
      if (branchConfirmationRef.current === confirmation) {
        branchConfirmationRef.current = null;
        if (hookAliveRef.current) setBranchConfirmPending(false);
      }
    }
  }, [catchUp, refreshLiveModelState]);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, fenceRunId?: number) => {
    const requestSeq = ++contextRequestSeqRef.current;
    let messagesLoaded = false;
    try {
      if (showLoading) setLoading(true);
      if (sessionIdRef.current !== sid) {
        // Switching sessions: drop any external-running state and its poller.
        clearInterval(externalPollRef.current);
        externalPollRef.current = undefined;
        externalRunningRef.current = false;
        // The goal belongs to the previous session; the new session's goal
        // is re-read below (silent `goal get`, no spawn).
        goalGenerationRef.current += 1;
        setGoal(null);
        setGoalMode(undefined);
      }
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}?${params}`);
      let d: SessionData | null = null;
      if (res.status === 404) {
        // Port of upstream 2152c67e (#183), adapted to this hook: the local
        // send path never pre-reads the session file, so the read that 404s
        // for a session with no transcript yet is this hydration. A session
        // whose prompts so far were all local slash commands (skill
        // activation, …) never started an agent run, so omp wrote no session
        // file — and an existing but unreadable file 404s the same way —
        // while the live RPC wrapper answers /api/agent/<id> normally.
        // Let the live world vouch for the session before treating it as
        // gone: hydrate an empty-transcript baseline and continue into the
        // live-state read below, so mount restores a live run and send
        // dispatches instead of a frozen, empty idle view. A genuine 404 —
        // nothing answers — keeps the existing bail.
        const live = await fetch(`/api/agent/${encodeURIComponent(sid)}`)
          .then((r) => (r.ok ? (r.json() as Promise<{ running?: boolean }>) : null))
          .catch(() => null);
        if (!live) {
          if (showLoading) {
            setData(null);
            setActiveLeafId(null);
            setMessages([]);
            setError(null);
          }
          return null;
        }
        d = {
          sessionId: sid, filePath: "", tree: [], leafId: null,
          context: { messages: [], entryIds: [], thinkingLevel: "off", model: null, todoPhases: [] },
        };
      } else if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      } else {
        d = await res.json() as SessionData;
      }
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return null;
      // A terminal reload for a finished run must not overwrite the messages
      // of a run that started while this fetch was in flight (it would delete
      // the new run's optimistic user bubble).
      if (fenceRunId !== undefined && promptRunIdRef.current !== fenceRunId) return null;
      setData(d);
      setActiveLeafId(d.leafId);
      atLivePositionRef.current = true;
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      // Hand a held reply over to its saved copy, exactly like `loadContext`.
      dispatch({ type: "release", committed: d.context.messages });
      setShowPreCompactionHistory(false);
      setTodoPhases(d.context.todoPhases ?? []);
      // A readable transcript represents its own rows (#430): every saved or
      // child-resolved client message id is now visibly delivered in this view.
      markOutboxRepresented([
        ...d.context.messages.flatMap((message) => (message.role === "user" || message.role === "custom") && message.clientMessageId ? [message.clientMessageId] : []),
        ...(d.context.persistedClientMessageIds ?? []),
        ...(d.context.resolvedClientMessageIds ?? []),
      ]);
      // Reset per-session state before loading the next one so a failed plan
      // fetch can never leak the previous session's plan into this view.
      setPlanInfo(null);
      // Recover on-disk subagent history (task toolResults) for this session —
      // populates the composer roster for finished/past runs.
      void refreshSubagentHistory(sid);
      // Load the session's omp plan artifact (plan-mode flag + plan markdown).
      void refreshPlanInfo(sid);
      setCurrentModelOverride(null);
      setError(null);
      if (d.context.thinkingLevel && d.context.thinkingLevel !== "off") {
        setThinkingLevel(d.context.thinkingLevel as ThinkingLevelOption);
      }

      messagesLoaded = true;
      if (showLoading) setLoading(false);
      if (!includeState) {
        return null;
      }

      // Track initial hydration so prompt submission waits for the live state.
      const isInitialHydration = showLoading && includeState;
      if (isInitialHydration) initialHydrationPendingRef.current = true;

      try {
        // Capture the sequence token BEFORE the fetch: a response snapshotted
        // earlier must not mint a fresh token on arrival and clobber a newer
        // sync that started while this request was in flight.
        const token = beginAuthoritativeModelSync();
        const queueRevision = ++queueSeqRef.current;
        const skillDiagnosticsRevision = ++skillDiagnosticsSeqRef.current;
        const stateRes = await fetch(`/api/sessions/${encodeURIComponent(sid)}/state`);
        if (!stateRes.ok) {
          // #403: a host outage answers 503 with the session's held messages
          // in the body — the held bubbles must survive the outage (O2).
          if (stateRes.status === 503) {
            const body = await stateRes.json().catch(() => ({})) as { outbox?: OutboxEntry[]; outboxScope?: string; outboxSettledIds?: string[]; nativeSettledIds?: string[] };
            if (typeof body.outboxScope === "string") rememberOutboxScope(body.outboxScope);
            if (Array.isArray(body.outbox)) applyStateOutboxRef.current(sid, body.outbox, body.outboxSettledIds ?? [], body.nativeSettledIds ?? []);
          }
          throw new Error(`HTTP ${stateRes.status}`);
        }
        const agentState = await stateRes.json() as { running: boolean; state?: AgentStateResponse; external?: boolean; exited?: ExitedRpcSession; outbox?: OutboxEntry[]; outboxScope?: string; outboxSettledIds?: string[]; nativeSettledIds?: string[] };
        if (!hookAliveRef.current) return null;
        if (sessionIdRef.current !== sid) {
          if (showLoading) setLoading(false);
          return null;
        }
        if (fenceRunId !== undefined && promptRunIdRef.current !== fenceRunId) {
          if (showLoading) setLoading(false);
          return null;
        }
        // #403: the outbox answer arrives even when the host is offline (the
        // route's 503 body carries it), so the held bubbles survive an outage.
        if (typeof agentState.outboxScope === "string") rememberOutboxScope(agentState.outboxScope);
        if (Array.isArray(agentState.outbox)) applyStateOutboxRef.current(sid, agentState.outbox, agentState.outboxSettledIds ?? [], agentState.nativeSettledIds ?? []);

        const liveState = agentState.state;
        applySkillDiagnosticsSnapshot(skillDiagnosticsRevision, liveState?.skillDiagnostics);
        const modelApplied = applyAuthoritativeModel(toThinkingModelMeta(liveState?.model), token);
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt || null);
          if (modelApplied) applyLiveThinking(liveState);
          if (liveState.fastModeEnabled !== undefined) setFastModeEnabled(liveState.fastModeEnabled);
          setFastModeActive(liveState.fastModeActive);
          setSlowModeSupported(liveState.slowModeSupported ?? false);
          setSlowModeEnabled(liveState.slowModeEnabled ?? false);
          setSlowModeScope(liveState.slowModeScope);
          setUsageLimit(liveState.usageLimit);
          if (liveState.autoRetryEnabled !== undefined) setAutoRetryEnabled(liveState.autoRetryEnabled);
          if (liveState.interruptMode !== undefined) setInterruptMode(liveState.interruptMode);
          if (liveState.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(liveState.autoCompactionEnabled);
          if (liveState.steeringMode !== undefined) setSteeringMode(liveState.steeringMode);
          if (liveState.followUpMode !== undefined) setFollowUpMode(liveState.followUpMode);
          if (liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.todoPhases !== undefined) setTodoPhases(liveState.todoPhases ?? []);
          applyQueueStateSnapshot(queueRevision, liveState.queuedMessages);
        } else if (!agentState.running) {
          applyQueueStateSnapshot(queueRevision, null);
        }
        if (showLoading) setLoading(false);
        return agentState;
      } catch (e) {
        console.error("Failed to load agent state:", e);
        if (showLoading) setLoading(false);
        return null;
      } finally {
        if (isInitialHydration) initialHydrationPendingRef.current = false;
      }
    } catch (e) {
      // loadSession runs fire-and-forget as a background reconciler (file
      // watcher, agent_end, bash, compaction) with showLoading=false. A
      // transient failure there must not replace the chat with an error
      // screen — only surface it when the user is actively waiting.
      if (showLoading) setError(String(e));
      else console.warn("Background loadSession failed:", e);
      if (showLoading && includeState) initialHydrationPendingRef.current = false;
      return null;
    } finally {
      if (showLoading && !messagesLoaded) setLoading(false);
      // Ensure the flag is cleared even if the pre-state early-return path was taken
      if (showLoading && includeState && !messagesLoaded) initialHydrationPendingRef.current = false;
    }
  }, [refreshSubagentHistory, refreshPlanInfo, applyAuthoritativeModel, beginAuthoritativeModelSync, applyQueueStateSnapshot, applySkillDiagnosticsSnapshot]);

  const loadContext = useCallback(async (sid: string, leafId: string | null, includePreCompaction = false, verifyTip = false): Promise<boolean> => {
    const seq = ++contextRequestSeqRef.current;
    // Upstream fa9f597e: entering or leaving a read-only branch invalidates
    // any in-flight thinking confirmation; `confirmBranchLiveThinking` re-reads
    // the live level once the new view settles.
    const changingBranch = activeLeafIdRef.current !== leafId;
    if (changingBranch) branchRevisionRef.current += 1;
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set("leafId", leafId);
      if (includePreCompaction) params.set("includePreCompaction", "1");
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as { context: { messages: AgentMessage[]; entryIds: string[]; todoPhases: TodoPhase[]; persistedClientMessageIds?: string[]; resolvedClientMessageIds?: string[] }; leafId?: string | null };
      // Fence like loadSession: drop the response if the session changed or a
      // newer navigate started while this request was in flight.
      if (!hookAliveRef.current || sessionIdRef.current !== sid || contextRequestSeqRef.current !== seq) return false;
      // Keep the active leaf in sync with what is actually displayed: the
      // route resolves a missing/stale requested leaf to the file's live
      // tail, so an external write extending the transcript re-attaches us
      // to it instead of hiding the new messages.
      if (d.leafId) {
        // A tip load (null anchor) or a response the route re-resolved away
        // from the requested leaf (stale leaf → the file's live tail) puts
        // the view at the live position.
        if (leafId === null || d.leafId !== leafId) atLivePositionRef.current = true;
        setActiveLeafId(d.leafId);
      }
      setMessages(d.context.messages);
      setEntryIds(d.context.entryIds ?? []);
      setShowPreCompactionHistory(includePreCompaction);
      setTodoPhases(d.context.todoPhases ?? []);
      // A readable transcript represents its own rows (#430), exactly like the
      // mount load — a peer's persisted read can retire a held bubble.
      markOutboxRepresented([
        ...d.context.messages.flatMap((message) => (message.role === "user" || message.role === "custom") && message.clientMessageId ? [message.clientMessageId] : []),
        ...(d.context.persistedClientMessageIds ?? []),
        ...(d.context.resolvedClientMessageIds ?? []),
      ]);
      // Hand a held reply over to its saved copy in the same render.
      dispatch({ type: "release", committed: d.context.messages });
      if (verifyTip && leafId) {
        // Upstream 2b8f0c46: a selected leaf that is in fact the file's tip
        // behaves like the live tail — the branch fence must not stay armed.
        const metadata = await readSessionMetadata(sid).catch(() => undefined);
        if (hookAliveRef.current && sessionIdRef.current === sid && contextRequestSeqRef.current === seq
          && metadata?.leafId === leafId) {
          branchRevisionRef.current += 1;
          atLivePositionRef.current = true;
          setActiveLeafId(leafId);
        }
      }
      if (changingBranch && leafId === null) void confirmBranchLiveThinking(sid);
      return true;
    } catch (e) {
      console.error("Failed to load context:", e);
      return false;
    }
  }, [confirmBranchLiveThinking]);
  loadContextRef.current = loadContext;

  // Bridge reconciliation (#430): rows the server confirmed as natively
  // delivered (`nativeSettled`) but this browser has not shown yet are asked
  // about through any server sharing the session — a peer's child holds the
  // native truth. Persisted ids are confirmed only by the reloaded transcript
  // (it represents them); ids the child never saw become uncertain — a
  // dismissible "Not sent" — instead of holding the bubble forever. While a
  // branch or pre-compaction view is open the reload would replace that view,
  // so the read waits for the next live snapshot.
  const reconcileHandoff = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || !hookAliveRef.current || activeLeafIdRef.current || showPreCompactionHistoryRef.current) return;
    const current = serverOutboxRef.current;
    const ids = [...current.nativeSettled].filter((id) =>
      !current.represented.has(id) && !current.uncertain.has(id) && current.known.get(id)?.sessionId === sid);
    if (ids.length === 0) return;
    const token = {
      source: eventSourceRef.current, view: contextRequestSeqRef.current,
      revision: outboxRevisionRef.current, startedAt: Date.now(),
    };
    const pending = handoffReadRef.current;
    if (pending && pending.source === token.source && pending.view === token.view && pending.revision === token.revision
      && token.startedAt - pending.startedAt < 30_000) return;
    handoffReadRef.current = token;
    const owned = () => hookAliveRef.current && sessionIdRef.current === sid && handoffReadRef.current === token
      && eventSourceRef.current === token.source && contextRequestSeqRef.current === token.view
      && outboxRevisionRef.current === token.revision;
    // Native has no trace of these (or no child is left to ask, after the
    // history reload): stop waiting, let the user dismiss.
    const giveUp = (list: string[]) => {
      serverOutboxRef.current = markOutboxUncertain(serverOutboxRef.current, list.filter((id) => !serverOutboxRef.current.represented.has(id)));
      setServerOutbox(serverOutboxRef.current);
    };
    try {
      for (let index = 0; index < ids.length && owned(); index += 32) {
        const clientMessageIds = ids.slice(index, index + 32).filter((id) => !serverOutboxRef.current.represented.has(id));
        if (clientMessageIds.length === 0) continue;
        const requested = new Set(clientMessageIds);
        const queueRevision = ++queueSeqRef.current;
        let status: ClientMessageStatus | null;
        try {
          status = await sendAgentCommand<ClientMessageStatus>(sid, { type: "get_client_message_status", clientMessageIds });
        } catch (error) {
          if ((error as { code?: unknown })?.code !== "handoff_child_unavailable" || !owned()) throw error;
          // The child ended: only its saved history can still show these messages.
          await loadContext(sid, null);
          if (owned()) giveUp(clientMessageIds);
          return;
        }
        if (!owned() || !status) return;
        // A selective read shares the queue's ordering fence; a rejected
        // snapshot never represents bridge ids.
        if (readQueueSnapshot(status.queuedMessages)) applyQueueStateSnapshot(queueRevision, status.queuedMessages);
        const persisted = (status.persistedClientMessageIds ?? []).filter((id) => requested.has(id));
        // Only the reloaded transcript can confirm the peer actually read those persisted ids.
        if (persisted.length > 0) await loadContext(sid, null);
        if (owned()) giveUp((status.unresolvedClientMessageIds ?? []).filter((id) => requested.has(id)));
      }
    } catch {
      // Missing/failed/older native reads leave the original intent visible
      // until a later reconciliation.
    } finally {
      if (handoffReadRef.current === token) handoffReadRef.current = null;
    }
  }, [applyQueueStateSnapshot, loadContext]);
  reconcileHandoffRef.current = reconcileHandoff;
  useEffect(() => {
    if (!session?.id) return;
    void reconcileHandoff();
    const timer = setInterval(() => { void reconcileHandoff(); }, 2000);
    return () => clearInterval(timer);
  }, [reconcileHandoff, serverOutbox, session?.id]);

  const reloadActiveSessionHistory = useCallback((sid: string) => {
    atLivePositionRef.current = true;
    setActiveLeafId(null);
    setShowPreCompactionHistory(false);

    eventCoalescer.reset();
    dispatch({ type: "reset" });
    clearLiveToolResults();
    // Keep the composer mounted while reloading the confirmed conversation's
    // active context and tree, including a native ownership relocation.
    return loadSession(sid, false, true);
  }, [clearLiveToolResults, eventCoalescer, loadSession]);

  const togglePreCompactionHistory = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || historyToggling || editInFlightRef.current) return;
    setHistoryToggling(true);
    try {
      await loadContext(sid, activeLeafId, !showPreCompactionHistory, true);
    } finally {
      setHistoryToggling(false);
    }
  }, [activeLeafId, loadContext, showPreCompactionHistory, historyToggling]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage?: string) => {
    firstMessage ??= translate("agentSession.noMessages");
    const sid = sessionIdRef.current;
    if (!isNew || !sid || newSessionPromotedRef.current) return;
    if (pooled && (!createdOwnerRef.current?.hostId || !createdOwnerRef.current.cwd)) return;
    newSessionPromotedRef.current = true;
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd: createdOwnerRef.current?.cwd ?? newSessionCwd ?? "",
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      ...(createdOwnerRef.current?.hostId ? { hostId: createdOwnerRef.current.hostId } : newSessionHostId ? { hostId: newSessionHostId } : {}),
      ...(pooled ? { poolId: newSessionPoolId, projectId: newSessionProjectId, projectKey: `pool:${newSessionPoolId}:${newSessionProjectId}` } : {}),
    });
  }, [isNew, newSessionCwd, newSessionHostId, newSessionPoolId, newSessionProjectId, pooled, onSessionCreated]);

  // Assigned after connectEvents is defined. A runtime created for an empty
  // chat emits its startup frames before any stream exists, so it must be
  // observed (and its state snapshot recovered on stream open) right away.
  const observeCreatedSessionRef = useRef<((sid: string, confirmedInitialThinking?: string) => void) | null>(null);

  const ensureNewSession = useCallback(async () => {
    if (sessionIdRef.current) return sessionIdRef.current;
    if (!isNew) return sessionIdRef.current;
    if ((newSessionCreationId || newSessionPoolId || newSessionProjectId) && !pooled) throw new Error(translate("agentSession.invalidPoolTarget"));
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;
    setThinkingLevelPending(true);

    const promise = (async () => {
      const selectedModel = newSessionModel ?? newSessionDefaultModel;
      if (selectedModel) setPendingModel(selectedModel);
      const toolNames = getToolNamesForPreset(toolPreset);
      const request = {
        ...(pooled
          ? { creationId: newSessionCreationId, poolId: newSessionPoolId, projectId: newSessionProjectId }
          : { cwd: newSessionCwd, ...(newSessionHostId ? { hostId: newSessionHostId } : {}) }),
        type: "ensure_session",
        toolNames,
        ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
        ...(thinkingLevel !== "auto" ? { thinkingLevel } : {}),
        ...(advisorEnabled ? { advisor: true } : {}),
      };
      // A journal ID describes one immutable initialization, even after a lost answer.
      if (pooled && creationBodyRef.current === null) {
        const initialization: unknown = newSessionInitialization ? JSON.parse(newSessionInitialization) : request;
        if (!isRecord(initialization) || initialization.type !== "ensure_session" || initialization.creationId !== newSessionCreationId || initialization.poolId !== newSessionPoolId || initialization.projectId !== newSessionProjectId || "cwd" in initialization || "hostId" in initialization || "message" in initialization) {
          throw new Error(translate("agentSession.invalidPoolTarget"));
        }
        creationBodyRef.current = { json: newSessionInitialization ?? JSON.stringify(request), advisor: initialization.advisor === true };
        onNewSessionInitialization?.(creationBodyRef.current.json);
      }
      const res = await fetch("/api/agent/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: pooled ? creationBodyRef.current!.json : JSON.stringify(request),
      });
      const body = await res.json().catch(() => ({})) as { sessionId?: unknown; hostId?: string; cwd?: string; error?: string; code?: string; hostOffline?: boolean; delivery?: string };
      const offline = res.status === 503 && (body.hostOffline === true || typeof body.sessionId === "string");
      if (!res.ok && !offline) throw new Error(formatApiError({ ...body, error: body.error ?? `HTTP ${res.status}` }));
      // A host that dropped after the spawn keeps the session (503 with its id):
      // adopt it, so a retry sends there instead of starting a second session.
      const realId = typeof body.sessionId === "string" && body.sessionId ? body.sessionId : null;
      if (!realId) {
        if (offline) throw new HostOfflineError(formatApiError(body), body.delivery === "unknown");
        return null;
      }
      sessionIdRef.current = realId;
      createdOwnerRef.current = { cwd: body.cwd ?? (pooled ? "" : newSessionCwd ?? ""), hostId: body.hostId ?? (pooled ? undefined : newSessionHostId) };
      if (pooled && (!createdOwnerRef.current.hostId || !createdOwnerRef.current.cwd)) throw new Error(translate("agentSession.uploadOwnerUnavailable"));
      // The toggle handler could not persist while the chat had no id; carry
      // the pre-prompt choice over so it survives a reload after this point.
      if (pooled ? creationBodyRef.current!.advisor : advisorEnabled) {
        setSessionAdvisorSpawn(realId, true);
        try {
          localStorage.setItem(`omp-advisor-enabled:${realId}`, "true");
        } catch {
          // Best-effort: the spawned process already has --advisor.
        }
      }
      // Record the preset this spawn used, so the badge and banner can show
      // the session's actual toolset (#356 item 2). A pooled creation reuses
      // its original body's toolNames, which may differ from the current
      // preference, so read the effective body.
      const spawnedToolNames = pooled
        ? (JSON.parse(creationBodyRef.current!.json) as { toolNames?: string[] }).toolNames
        : request.toolNames;
      const spawnedPreset = getPresetForToolNames(spawnedToolNames);
      if (spawnedPreset !== null) {
        setSessionToolPreset(realId, spawnedPreset);
        setSessionToolPresetState(spawnedPreset);
      }
      // A prompt or side question that created this runtime attaches its own
      // stream, which would only replace an observer attached here; connectEvents
      // is idempotent, but skip when a send or a side question owns the attach.
      if (hookAliveRef.current && !promptDispatchPendingRef.current && !btwAskPendingRef.current) {
        const submitted = pooled ? JSON.parse(creationBodyRef.current!.json) as { thinkingLevel?: string } : request;
        observeCreatedSessionRef.current?.(realId, res.ok ? submitted.thinkingLevel : undefined);
      }
      if (offline) {
        if (hookAliveRef.current && !pooled) promoteNewSession();
        if (pooled && body.delivery === "unknown" && body.hostOffline !== true) throw new Error(formatApiError(body));
        throw new HostOfflineError(formatApiError(body), body.delivery === "unknown");
      }
      return realId;
    })().catch((error: unknown) => {
      if (!pooled) throw error;
      const failure = error instanceof Error ? error : new Error(String(error));
      reportedCreationErrorsRef.current.add(failure);
      if (hookAliveRef.current) addNotice({ type: "error", message: failure.message });
      throw failure;
    });

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      ensuringNewSessionRef.current = null;
      if (hookAliveRef.current) setThinkingLevelPending(false);
    }
  }, [advisorEnabled, isNew, pooled, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, newSessionModel, newSessionDefaultModel, toolPreset, thinkingLevel, promoteNewSession, addNotice]);

  const resolveUploadHost = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) throw new Error(translate("agentSession.uploadOwnerUnavailable"));
    const hostId = createdOwnerRef.current?.hostId ?? session?.hostId;
    if (pooled && !hostId) throw new Error(translate("agentSession.uploadOwnerUnavailable"));
    return hostId ?? "local";
  }, [ensureNewSession, pooled, session?.hostId]);

  // The system panel may initialize a dormant session, but must not create a
  // prompt or model run just to inspect the resolved system prompt.
  const loadSystemPrompt = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) return;
    try {
      const state = await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" });
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return;
      setSystemPrompt(state.systemPrompt ?? "");
    } catch (e) {
      // 会话被其他实例占用等 RPC 失败不能静默：系统提示读取失败要告知用户。
      console.error("Failed to load system prompt:", e);
      toast.error(translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }));
    }
  }, [ensureNewSession]);

  const loadSlashCommands = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (!sid) {
      setSlashCommands([]);
      knownSlashCommandNamesRef.current = [];
      return [] as SlashCommandInfo[];
    }
    setSlashCommandsLoading(true);
    try {
      const data = await sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" });
      const available = Array.isArray(data?.commands) ? data.commands : [];
      // Keep the builtins too: they are hidden from the palette but omp still
      // runs them when typed, so they must not be reported as unknown (#167).
      // A reply carrying no list is not evidence that nothing is known, so it
      // must not erase a roster an earlier reply did supply.
      if (available.length > 0) knownSlashCommandNamesRef.current = available.map((command) => command.name);
      const commands = available
        .map(toSlashCommandInfo)
        .filter((c): c is SlashCommandInfo => c !== null);
      setSlashCommands(commands);
      return commands;
    } catch (e) {
      console.error("Failed to load slash commands:", e);
      toast.error(translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }));
      setSlashCommands([]);
      knownSlashCommandNamesRef.current = [];
      return [] as SlashCommandInfo[];
    } finally {
      setSlashCommandsLoading(false);
    }
  }, [ensureNewSession]);

  // A session omp is writing outside the web UI has no RPC stream to deliver
  // its turns, so reload the transcript when the watcher reports that this
  // session's file grew. Skipped while a run is in flight: the live stream is
  // then the authority and a reload would fight it. Once idle, the file
  // notification still confirms entries the stream never carried — notably a
  // held `!` result omp records only when the next prompt starts (#376).
  // 5.0 W1: the channel is reached through the client interface so adapters
  // own the transport (the HTTP adapter delegates to the local bus).
  useEffect(() => {
    // While this tab is hidden its transcript view is nobody's audience:
    // a deferred reload runs once when the tab becomes visible again. Without
    // this gate, every burst of an external run's file writes re-read and
    // re-parsed the whole transcript in the daemon for a view no one sees —
    // with a 50 MB session that starved every other request (2026-12-06 perf
    // forensics: a long external run made ANY session slow to open).
    const pendingHiddenReloadRef = { current: null as string | null };
    // A web-owned run in flight owns the transcript: a file write right
    // now comes from this run's own wrapper (its stream is attached, or
    // is attaching on the cold path), and reloading from disk would erase
    // the not-yet-persisted optimistic user bubble / live tail. External
    // runs (no RPC channel here) are the watcher's actual audience. The
    // one entry a web run's stream never carries is a held `!` result omp
    // records once the next prompt starts (#376): settle those from the
    // file's tail without touching the live transcript — and only while a
    // held entry is actually waiting, so ordinary writes stay cheap.
    const reloadForExternal = (reloadSid: string) => {
      if (agentRunningRef.current && !externalRunningRef.current) {
          if (heldBashRef.current.length === 0) return;
          void fetch(`/api/sessions/${encodeURIComponent(reloadSid)}`)
            .then((res) => (res.ok ? res.json() as Promise<{ context?: { messages?: AgentMessage[] } }> : null))
            .then((ctx) => {
              if (sessionIdRef.current !== reloadSid || !ctx?.context?.messages) return;
              const recorded = ctx.context.messages.filter((message) => message.role === "bashExecution");
              if (recorded.length) setRecordedBashRuns(recorded);
            })
            .catch(() => {
              // transient — the next file event (or an idle reload) retries
            });
          return;
        }
        // A file write without an RPC stream means an external omp (a terminal
        // run, or a session that outlived a server restart) is driving the
        // transcript. If the reclaim poller cleared the running state during a
        // quiet stretch, re-check the state route and re-enter external mode
        // instead of letting the live turn render as a collapsed, idle
        // transcript.
        if (!agentRunningRef.current) {
          void fetch(`/api/sessions/${encodeURIComponent(reloadSid)}/state`)
            .then((res) => (res.ok ? res.json() as Promise<{ external?: boolean }> : null))
            .then((st) => {
              if (sessionIdRef.current === reloadSid && !eventSourceRef.current && !agentRunningRef.current && st?.external) {
                enterExternalModeRef.current?.(reloadSid);
              }
            })
            .catch(() => {
              // transient — the next file event or mount recheck retries
            });
        }
        // Preserve an open pre-compaction view: loadSession always fetches the
        // compact context and resets the flag, which would close "View earlier
        // history" on every external write. Pass null (no pinned leaf) so the
        // context resolves to the file's live tail — a stale pinned leaf would
        // hide the very messages the external write just appended.
        // The full-transcript reload is the one heavy call: skip it for a
        // hidden tab (checked strictly — a harness without visibilityState is
        // treated as visible) and run it once when the tab returns.
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          pendingHiddenReloadRef.current = reloadSid;
          return;
        }
        if (showPreCompactionHistoryRef.current) {
          void loadContext(reloadSid, null, true);
        } else {
          void loadSession(reloadSid);
        }
    };
    const unsubscribe = client.system.subscribeSessionsChanged((sessionIds) => {
      const sid = sessionIdRef.current;
      if (!sid || !sessionIds.includes(sid) || editInFlightRef.current?.sessionId === sid) return;
      lastFileChangeAtRef.current = Date.now();
      reloadForExternal(sid);
    });
    const onVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const sid = pendingHiddenReloadRef.current;
      pendingHiddenReloadRef.current = null;
      if (sid && sessionIdRef.current === sid) reloadForExternal(sid);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [client, loadSession, loadContext]);

  // Reconnect actions captured after their definitions (host-tool and URI
  // registrations are per-wrapper and are not persisted by omp, and the
  // roster needs a fresh get_subagents snapshot) so the fatal-error reconnect
  // below can restore everything the mount flow sets up — not just the stream.
  const reconnectActionsRef = useRef<((sid: string) => void) | null>(null);

  const refreshAgentSnapshots = useCallback(async (sid: string) => {
    const queueRevision = ++queueSeqRef.current;
    const skillDiagnosticsRevision = ++skillDiagnosticsSeqRef.current;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
      if (!res.ok || !hookAliveRef.current || sessionIdRef.current !== sid) return;
      const data = await res.json() as { state?: AgentStateResponse };
      applyQueueStateSnapshot(queueRevision, data.state?.queuedMessages);
      applySkillDiagnosticsSnapshot(skillDiagnosticsRevision, data.state?.skillDiagnostics);
    } catch {
      // The next live update or state snapshot heals these views.
    }
  }, [applyQueueStateSnapshot, applySkillDiagnosticsSnapshot]);

  // A held-message stream ("connected" mode) was opened without asking omp whether a run is going; the running
  // channel treats an open stream as carrying the run, so the chat asks once that stream attaches (below).
  const adoptObservedRunRef = useRef<(sid: string, source: EventStream) => void>(() => {});
  /** `restoreWrapper`: re-register what a wrapper loses (host tools, URI schemes, roster) once attached. "connected":
   * the session may have no wrapper yet (the server opens the channel for its held messages alone, docs/specs/
   * 2026-11-04-message-outbox-design.md): do everything that talks to omp only on `connected`, which comes once one
   * is attached, since any command would start one. */
  const connectEvents = useCallback((sid: string, restoreWrapper: boolean | "connected" = false, readInitialThinking: boolean | string = false): Promise<EventStreamConnectionResult | null> => {
    // An awaited RPC can finish after its chat unmounted. No continuation may
    // acquire an observer once this instance's lifetime cleanup has run.
    if (!hookAliveRef.current || sessionIdRef.current !== sid) return Promise.resolve(null);
    const existing = eventSourceRef.current;
    if (existing && eventSourceSessionIdRef.current === sid) {
      if (existing.isOpen) {
        return Promise.resolve({ status: "connected", source: existing });
      }
      if (existing.state === "connecting" && eventSourceConnectRef.current) {
        return eventSourceConnectRef.current;
      }
    }
    cancelPendingConnectRef.current?.();
    existing?.close();
    eventSourceRef.current = null;
    eventSourceSessionIdRef.current = null;
    eventSourceConnectRef.current = null;
    // A pending coalesced update belongs to the stream being replaced.
    eventCoalescer.reset();
    // A fresh stream re-confirms the live model/thinking state when the caller
    // asked for the wrapper restore or an initial thinking read.
    let resuming = restoreWrapper !== false || readInitialThinking !== false;
    const attached = () => {
      if (!resuming || thinkingPendingRef.current || activeLeafIdRef.current !== null) return;
      resuming = false;
      void refreshLiveModelState(sid, true, typeof readInitialThinking === "string" ? readInitialThinking : undefined);
    };
    // Classic resolver, not the ES2024 static "with" constructor: older
    // mobile browsers (Safari <18.2, Chrome <119, Firefox <121) lack it and
    // crashed this send path with a "not a function" TypeError.
    let resolveStream: (value: EventStreamConnectionResult) => void;
    const promise = new Promise<EventStreamConnectionResult>((res) => {
      resolveStream = res;
    });
    let settled = false;
    const timeout: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () => settle("timeout"),
      EVENT_STREAM_CONNECT_TIMEOUT_MS,
    );
    const settle = (status: EventStreamConnectionStatus) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (eventSourceConnectRef.current === promise) eventSourceConnectRef.current = null;
      if (cancelPendingConnectRef.current === cancel) cancelPendingConnectRef.current = null;
      // The running-frame lookup held a reported run back while this stream
      // was connecting (#403: a held message's send opens it); its settle
      // releases the block, so recheck at once — the hub never replays an
      // older run's `agent_start` to a late stream.
      runningRecheckRef.current?.();
      resolveStream({ status, source: subscription });
    };
    const cancel = () => settle("closed");
    cancelPendingConnectRef.current = cancel;
    const subscription = client.agent.subscribeSessionEvents(sid, {
      onOpen: () => {
        if (!hookAliveRef.current || eventSourceRef.current !== subscription || sessionIdRef.current !== sid) return;
        settle("connected");
        attached();
        // Side questions: omp re-reads the persisted history on stream open, so
        // a snapshot here catches topics asked in the terminal or another tab.
        void refreshBtwHistory(sid);
        // Subscribe, then snapshot: OMP does not replay queue or diagnostics
        // updates emitted before this stream opened.
        void refreshAgentSnapshots(sid);
      },
      onConnected: (frame) => {
        if (!hookAliveRef.current || eventSourceRef.current !== subscription || sessionIdRef.current !== sid) return;
        settle("connected");
        // The hub emits a fresh `connected` every time the worker re-subscribes
        // this channel — including a transparent re-attach to a wrapper that
        // respawned after an idle destroy (the hub ends a session subscription
        // when its wrapper dies, and the worker retries it). Host tools, URI
        // schemes and the subagent roster are per-wrapper and never persist in
        // omp, so re-register them for every connection, not just the
        // fatal-reconnect path below.
        reconnectActionsRef.current?.(sid);
        attached();
        // A fresh stream means a fresh chance to ask about held rows: another
        // server may have delivered them since the last connection (#430).
        void reconcileHandoffRef.current();
        eventCoalescer.push(frame as unknown as AgentEvent);
      },
      onEvent: (frame) => {
        if (!hookAliveRef.current || eventSourceRef.current !== subscription || sessionIdRef.current !== sid) return;
        // The `web` cursor identifies the wrapper's stream generation: a
        // catch-up seed may only re-base held deltas of the same one (a
        // respawned wrapper renumbers its sequence from zero).
        const web = frame.web as { streamId?: unknown; sequence?: unknown } | undefined;
        if (web && typeof web.streamId === "string") {
          streamCursorRef.current = { streamId: web.streamId, sequence: typeof web.sequence === "number" ? web.sequence : 0 };
        }
        // Side-question frames never touch the transcript and useBtw batches
        // them itself; through the coalescer each would flush the pending
        // message_update and defeat display-rate coalescing of the main run.
        if (frame.type === "btw_delta" || frame.type === "btw_record") {
          applyBtwFrame(frame);
          return;
        }
        // message_update frames arrive at network rate (often 30-100+/s);
        // the coalescer buffers the latest one and dispatches at display
        // rate, flushing synchronously before any other event type.
        eventCoalescer.push(frame as unknown as AgentEvent);
      },
      onDestroyed: (frame) => {
        if (!hookAliveRef.current || eventSourceRef.current !== subscription || sessionIdRef.current !== sid) return;
        eventCoalescer.push(frame as unknown as AgentEvent);
      },
      onDown: ({ fatal }) => {
        if (!fatal) return;
        // The server rejected this chat's pending host tools when its subscription left
        // (rejectPendingHostTools), and the cancel it emitted may have had no listener:
        // withdraw the calls here so nothing answers or opens a settled one. A
        // recoverable down keeps them -- the worker reconnects and the server still
        // holds the calls, and an explicit host_tool_cancel frame aborts a single one.
        for (const controller of pendingHostToolControllersRef.current.values()) controller.abort();
        // Fatal error (404/500/content-type mismatch): browser won't
        // auto-reconnect. Settle the Promise and manually reconnect for
        // already-running sessions. Keep the timer in a ref so unmount or a
        // session switch cancels it — otherwise an orphaned stream respawns
        // (and can 404-loop) after the hook is torn down.
        settle("closed");
        if (hookAliveRef.current && sessionIdRef.current === sid && eventSourceRef.current === subscription) {
          eventSourceRef.current = null;
          eventSourceSessionIdRef.current = null;
          if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
          }
          reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            // Never re-attach a per-session stream for an externally-running
            // session: the new server has no wrapper for it (the route 409s),
            // and the external run is observed through the session-file watcher.
            if (agentRunningRef.current && !externalRunningRef.current && sessionIdRef.current === sid) {
              void connectEvents(sid);
              // The reconnect restores the event stream, but host tools, URI
              // schemes, and the subagent roster were registered on the old
              // connection — re-register them so the agent keeps working.
              reconnectActionsRef.current?.(sid);
            }
          }, 1000);
        }
        // Recoverable errors (CONNECTING): let the adapter auto-reconnect.
        // The timeout above resolves only to let callers decide whether this
        // connection must be ready before they continue.
      },
    });
    eventSourceRef.current = subscription;
    eventSourceSessionIdRef.current = sid;
    eventSourceConnectRef.current = promise;
    return promise;
  }, [client, eventCoalescer, refreshBtwHistory, refreshAgentSnapshots, refreshLiveModelState]);
  observeCreatedSessionRef.current = (sid: string, confirmedInitialThinking?: string) => {
    if (!hookAliveRef.current || sessionIdRef.current !== sid || eventSourceRef.current) return;
    void connectEvents(sid, false, confirmedInitialThinking ?? true);
  };

  // The state route's held messages (its answer can arrive before any frame
  // exists, e.g. a cold visit to a session with an undispatched outbox).
  const applyStateOutboxRef = useRef<(sid: string, entries: OutboxEntry[], settledIds: string[], nativeSettledIds: string[]) => void>(() => {});
  applyStateOutboxRef.current = (sid, entries, settledIds, nativeSettledIds) => {
    if (!hookAliveRef.current || sessionIdRef.current !== sid) return;
    if (!outboxFrameSeenRef.current) {
      outboxRevisionRef.current += 1;
      serverOutboxRef.current = applyOutboxSnapshot(serverOutboxRef.current, entries, settledIds, nativeSettledIds);
      setServerOutbox(serverOutboxRef.current);
    }
    void reconcileConfirmedLocalOutbox(sid, localOutbox, serverOutboxRef.current.seen)
      .catch((error) => console.warn(`[omp-web] browser outbox reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
    // Held messages open the session channel even without a wrapper: follow
    // their delivery instead of showing a bubble that never resolves.
    if (entries.length > 0 && !eventSourceRef.current) void connectEvents(sid);
  };

  // The worker's outbox mirrored into React: `{entries}` is the full snapshot
  // of this browser's entries (every add/drop), `{stored}` an add the server
  // has accepted into its own outbox (still rendered until a snapshot lists
  // or settles it).
  useEffect(() => subscribeOutbox((event) => {
    if ("entries" in event) {
      // Read by a Retry before React renders: a copy waiting in IndexedDB must block another at once.
      localOutboxRef.current = event.entries;
      setLocalOutbox(event.entries);
      serverOutboxRef.current = rememberLocalOutbox(serverOutboxRef.current, event.entries, sessionIdRef.current);
      setServerOutbox(serverOutboxRef.current);
      const sid = sessionIdRef.current;
      if (sid) void reconcileConfirmedLocalOutbox(sid, event.entries, serverOutboxRef.current.seen)
        .catch((error) => console.warn(`[omp-web] browser outbox reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const { stored } = event;
    // Server confirmation or a locally proven browser-only root retires the original before outbox_update arrives.
    if (stored.replaces) markOutboxRepresented([stored.replaces]);
    const sid = sessionIdRef.current;
    if (stored.sessionId !== sid) return;
    serverOutboxRef.current = rememberOutboxEntries(serverOutboxRef.current, [stored]);
    setServerOutbox(serverOutboxRef.current);
    // An add reply may arrive after the frame that removed its already-
    // delivered entry: never resurrect it.
    if (!serverOutboxRef.current.seen.has(stored.id)) {
      setStoredOutbox((current) => [...current.filter((entry) => entry.id !== stored.id), stored]);
    }
    // The server holds it now, so the channel opens even without a wrapper.
    if (hookAliveRef.current && sid && !eventSourceRef.current) void connectEvents(sid);
  }), [connectEvents, markOutboxRepresented]);

  // ---------------------------------------------------------------------
  // Host-tool bridge: omp-web registers tools the AGENT can call. The server
  // emits host_tool_call frames; this UI executes them and answers with
  // host_tool_result (lib/rpc-manager routes registered tools to listeners).
  // The built-in `ask` tool already covers user questions via the extension
  // UI protocol, so we only register web-UI-specific capabilities.
  // ---------------------------------------------------------------------
  const HOST_TOOL_DEFINITIONS = useMemo<HostToolDefinition[]>(() => [
    {
      name: "open_url",
      description: "Open a URL in the user's browser.",
      parameters: {
        type: "object",
        properties: { url: { type: "string" } },
        required: ["url"],
      },
    },
    {
      name: "notify",
      description: "Show a browser notification to the user.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string", description: "Optional notification body." },
        },
        required: ["title"],
      },
    },
    {
      name: "open_file",
      description: "Open a file in the workspace file viewer.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Absolute or workspace-relative file path, or a local:// URL for a file in this session's local:// directory." } },
        required: ["path"],
      },
    },
  ], []);

  /** Re-register host tools on run start / SSE reconnect so the agent always
   * has them available (set_host_tools is per-wrapper, not persisted). */
  const registerHostTools = useCallback(async (sid: string) => {
    try {
      await sendAgentCommand(sid, { type: "set_host_tools", tools: HOST_TOOL_DEFINITIONS });
    } catch {
      // Older omp builds without host tools: the UI simply stays passive.
    }
  }, [HOST_TOOL_DEFINITIONS]);

  /** URI schemes the agent's read/write tools can resolve through the web UI.
   * `pi-web://clipboard` lets the agent read the user's clipboard (best-effort:
   * the browser may gate clipboard reads behind a permission prompt) and copy
   * text back. */
  const HOST_URI_SCHEMES = useMemo<HostUriSchemeDefinition[]>(() => [
    {
      scheme: "pi-web",
      description: "Browser-integrated resources: pi-web://clipboard reads/writes the user's clipboard via the web UI.",
      writable: true,
    },
  ], []);

  const registerHostUriSchemes = useCallback(async (sid: string) => {
    try {
      await sendAgentCommand(sid, { type: "set_host_uri_schemes", schemes: HOST_URI_SCHEMES });
    } catch {
      // Older omp builds: no URI bridge, nothing to do.
    }
  }, [HOST_URI_SCHEMES]);

  reconnectActionsRef.current = (sid: string) => {
    void registerHostTools(sid);
    void registerHostUriSchemes(sid);
    void refreshSubagentRoster(sid);
  };

  /** Answer a host_tool_call with a toolResult payload. */
  const respondHostTool = useCallback(async (sid: string, id: string, text: string, isError = false) => {
    try {
      await sendAgentCommand(sid, {
        type: "host_tool_result",
        id,
        isError,
        result: { content: [{ type: "text", text }] },
      });
    } catch (e) {
      console.error("Failed to send host tool result:", e);
      toast.error(translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }));
    }
  }, []);

  const handleHostToolCall = useCallback(async (id: string, toolName: string, args: Record<string, unknown>) => {
    const sid = sessionIdRef.current;
    if (!sid || pendingHostToolControllersRef.current.has(id)) return;
    const controller = new AbortController();
    pendingHostToolControllersRef.current.set(id, controller);
    try {
      const { text, isError } = await runHostTool(toolName, args, {
        openUrl: onOpenUrl ?? ((url) => {
          window.open(url, "_blank", "noopener,noreferrer")?.focus?.();
          return `Opened ${url}`;
        }),
        openFile: onOpenFile ? (path, name, owner) => {
          if (!hookAliveRef.current) throw new Error("File not opened: the requesting chat is no longer active");
          onOpenFile(path, name, {
            sessionId: owner ?? sid, hostId: createdOwnerRef.current?.hostId ?? session?.hostId ?? newSessionHostId ?? "local", cwd: createdOwnerRef.current?.cwd ?? session?.cwd ?? newSessionCwd,
          });
        } : undefined,
      }, sid, controller.signal);
      if (!controller.signal.aborted) await respondHostTool(sid, id, text, isError);
    } finally {
      pendingHostToolControllersRef.current.delete(id);
    }
  }, [onOpenFile, onOpenUrl, respondHostTool, session?.hostId, session?.cwd, newSessionHostId, newSessionCwd]);

  /** Answer a host_uri_request (agent read/write of a registered scheme). */
  const respondHostUri = useCallback(async (sid: string, id: string, frame: { content?: string; contentType?: "text/markdown" | "application/json" | "text/plain"; isError?: boolean; error?: string }) => {
    try {
      await sendAgentCommand(sid, { type: "host_uri_result", id, ...frame });
    } catch (e) {
      console.error("Failed to send host URI result:", e);
      toast.error(translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }));
    }
  }, []);

  const handleHostUriRequest = useCallback(async (id: string, operation: "read" | "write", url: string, content?: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    const resource = url.replace(/^pi-web:\/\//i, "") || "";
    if (resource === "clipboard") {
      if (operation === "read") {
        if (typeof navigator === "undefined" || !navigator.clipboard?.readText) {
          await respondHostUri(sid, id, { isError: true, error: "Clipboard read is not available in this browser" });
          return;
        }
        try {
          const text = await navigator.clipboard.readText();
          await respondHostUri(sid, id, { content: text || "(clipboard is empty)", contentType: "text/plain" });
        } catch {
          // Permission denied / document not focused: surface a readable error.
          await respondHostUri(sid, id, { isError: true, error: "Clipboard read was denied. Click into the omp-web window and try again." });
        }
        return;
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(content ?? "");
          await respondHostUri(sid, id, {});
          return;
        } catch {
          await respondHostUri(sid, id, { isError: true, error: "Clipboard write failed in this browser" });
          return;
        }
      }
      await respondHostUri(sid, id, { isError: true, error: "Clipboard write is not available in this browser" });
      return;
    }
    await respondHostUri(sid, id, { isError: true, error: `Unknown pi-web resource: ${resource}` });
  }, [respondHostUri]);

  const sendExtensionCustomInput = useCallback(async (request: UiCustomFrame, data: string) => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, {
        type: "ui_input",
        id: request.id,
        data,
      });
    } catch (e) {
      console.error("Failed to send extension custom UI input:", e);
      toast.error(translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }));
    }
  }, []);


  const respondToExtensionUi = useCallback(async (
    request: UiDialogRequest,
    value: UiDialogValue | undefined,
  ): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) {
      setExtensionDialog((current) => current?.id === request.id ? null : current);
      return true;
    }
    // Claim the dialog before awaiting: another tab answering broadcasts a
    // synchronized "cancel" for the same request id, which must not tear down
    // THIS tab's hand-off window. Cleared when the hand-off timer fires, or
    // when a genuinely new request arrives.
    locallyAnsweredDialogRef.current = request.id;
    try {
      await sendAgentCommand(sid, { type: "ui_response", id: request.id, value });
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return true;
      // Keep the answered panel mounted briefly while the next question arrives.
      clearTimeout(extensionDialogClearTimerRef.current ?? undefined);
      extensionDialogClearTimerRef.current = setTimeout(() => {
        setExtensionDialog((current) => current?.id === request.id ? null : current);
        if (locallyAnsweredDialogRef.current === request.id) locallyAnsweredDialogRef.current = null;
        extensionDialogClearTimerRef.current = null;
      }, 250);
      return true;
    } catch (e) {
      console.error("Failed to send extension UI response:", e);
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
      // Let the panel take another answer: omp never got this one.
      if (locallyAnsweredDialogRef.current === request.id) locallyAnsweredDialogRef.current = null;
      return false;
    }
  }, [addNotice]);

  /** Holds a message in the outbox (docs/specs/2026-11-04-message-outbox-design.md):
   * true once this browser has durably stored it, after which omp-web delivers it
   * whatever this tab does next. It shows as a held bubble until omp has it. */
  const holdMessage = useCallback(async (
    sid: string,
    mode: OutboxMode,
    message: string,
    images?: readonly { data: string; mimeType: string }[],
    uploads?: string[],
    uploadProofs?: Record<string, string>,
    replaces?: string,
  ): Promise<boolean> => {
    try {
      await addToOutbox({
        id: newOutboxId(),
        sessionId: sid,
        scope: await getOutboxScope(sid),
        advisor: advisorEnabled,
        mode,
        message,
        ...(images?.length ? { images: images.map(({ data, mimeType }) => ({ type: "image" as const, data, mimeType })) } : {}),
        ...(uploads?.length ? { uploads } : {}),
        ...(uploadProofs ? { uploadProofs } : {}),
        ...(replaces ? { replaces } : {}),
        createdAt: Date.now(),
      });
    } catch (e) {
      addNotice({ type: "error", message: translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }) });
      return false;
    }
    if (hookAliveRef.current && sessionIdRef.current === sid) {
      // Follow the held bubble to the end of the transcript, and open the
      // channel so the delivery frames reach this view.
      pendingScrollToUserRef.current = true;
      completionScrollAllowedRef.current = true;
      if (!eventSourceRef.current) void connectEvents(sid);
    }
    return true;
  }, [addNotice, advisorEnabled, connectEvents]);


  // True when this session is being written by an external omp/harness:
  // RPC write commands (compact, steer, model/thinking changes, ...) must be
  // rejected — they would run against a stale process and fight the external
  // writer. Returns true when the action was rejected.
  const rejectIfExternallyRunning = useCallback((): boolean => {
    if (!externalRunningRef.current) return false;
    addNotice({ type: "info", message: translate("agentSession.externallyRunning") });
    return true;
  }, [addNotice]);

  // Declared after addNotice: the dependency array below is evaluated during
  // render, so addNotice must already be initialized.
  const ensureEventsConnected = useCallback(async (sid: string) => {
    if (!hookAliveRef.current || sessionIdRef.current !== sid) throw new EventStreamConnectionError("closed");
    // Only this (send-blocking) path announces a slow connect; the mount and
    // auto-reconnect paths call connectEvents directly and stay silent.
    const slowNotice = setTimeout(() => {
      addNotice({ type: "info", message: translate("agentSession.startingAgent") });
    }, EVENT_STREAM_SLOW_CONNECT_MS);
    let result: EventStreamConnectionResult | null;
    try {
      result = await connectEvents(sid);
    } finally {
      clearTimeout(slowNotice);
    }
    if (!result) throw new EventStreamConnectionError("closed");
    const current = hookAliveRef.current && sessionIdRef.current === sid && eventSourceRef.current === result.source;
    if (current && (result.status === "connected" || result.source.isOpen)) return;
    if (eventSourceRef.current === result.source) {
      eventSourceRef.current = null;
      eventSourceSessionIdRef.current = null;
      eventSourceConnectRef.current = null;
    }
    result.source.close();
    // A running frame held back while this observer connected is the chat's again.
    runningRecheckRef.current?.();
    throw new EventStreamConnectionError(current && result.status === "timeout" ? "timeout" : "closed");
  }, [addNotice, connectEvents]);

  // The diagnostics panel can restart all RPC wrappers. Reconnect the active
  // chat immediately and reload authoritative disk state after recovery.
  useEffect(() => {
    const onRestarted = () => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      void (async () => {
        try {
          await sendAgentCommand(sid, { type: "get_state" });
          await ensureEventsConnected(sid);
          await loadSession(sid, false, true);
          addNotice({ type: "success", message: translate("agentSession.reconnected") });
        } catch (error) {
          addNotice({ type: "error", message: translate("agentSession.reconnectFailed", { detail: error instanceof Error ? error.message : String(error) }) });
        }
      })();
    };
    window.addEventListener("omp-rpc-restarted", onRestarted);
    return () => window.removeEventListener("omp-rpc-restarted", onRestarted);
  }, [addNotice, ensureEventsConnected, loadSession]);

  const openExtensionDialog = useCallback((request: UiDialogRequest) => {
    if (extensionDialogClearTimerRef.current) {
      clearTimeout(extensionDialogClearTimerRef.current);
      extensionDialogClearTimerRef.current = null;
    }
    locallyAnsweredDialogRef.current = null;
    setExtensionDialog(request);
  }, []);

  const endExtensionDialog = useCallback((id: UiDialogRequest["id"]) => {
    // Another tab's answer or omp's own close; this tab's answer keeps its hand-off window.
    if (id !== locallyAnsweredDialogRef.current) {
      setExtensionDialog((current) => current?.id === id ? null : current);
    }
  }, []);

  const handleExtensionUiFrame = useCallback((frame: UiPresentationFrame) => {
    switch (frame.method) {
      case "notify":
        addNotice({ message: frame.message, type: frame.notifyType ?? "info" });
        break;
      case "setStatus":
        setExtensionStatuses((prev) => {
          const rest = prev.filter((item) => item.key !== frame.statusKey);
          return frame.statusText ? [...rest, { key: frame.statusKey, text: frame.statusText }] : rest;
        });
        break;
      case "setWidget":
        setExtensionWidgets((prev) => {
          const rest = prev.filter((item) => item.key !== frame.widgetKey);
          return frame.widgetLines
            ? [...rest, {
                key: frame.widgetKey,
                lines: frame.widgetLines,
                placement: frame.widgetPlacement ?? "aboveEditor",
              }]
            : rest;
        });
        break;
      case "setTitle":
        if (frame.title) document.title = frame.title;
        break;
      case "set_editor_text":
        opts.chatInputRef?.current?.insertText(frame.text);
        break;
      case "custom":
        setExtensionCustomUi((current) => {
          if (frame.closed) return current?.id === frame.id ? null : current;
          return frame;
        });
        break;
    }
  }, [addNotice, opts.chatInputRef]);

  const finishPromptWithoutStream = useCallback(async (sid: string | null = sessionIdRef.current, runId?: number, reloadSession = true, allowEmptyResponse = false) => {
    // Bail out before loadSession too: a stale finish for a previous run
    // must not overwrite the messages of the run currently streaming.
    if (runId !== undefined && promptRunIdRef.current !== runId) return;
    // Read the run's error bookkeeping BEFORE the reload; the surfacing below
    // compares it against the reloaded transcript (upstream e02a935a / #335).
    const hadContent = runHadContentRef.current;
    const quotaMessage = lastQuotaErrorRef.current;
    const runError = lastRunErrorRef.current;
    try {
      // An apparently empty completion may be a resume whose answer frames
      // died with the stream: arm the check BEFORE the reload so the
      // confirmation effect declares it against the reloaded rows.
      if (sid && reloadSession && !hadContent && !runError && !quotaMessage && !allowEmptyResponse) {
        silentStopCheckRef.current = { sessionId: sid, runId: runId ?? promptRunIdRef.current };
      }
      // Pass the fence into loadSession: the pre-check above only guards the
      // start — a next prompt that begins while the reload is in flight must
      // not be overwritten by the finished run's snapshot.
      // OMP-local slash commands emit command_output but do not persist an
      // assistant response to the JSONL. Reloading here would erase the
      // visible command result that just arrived over SSE.
      if (sid && reloadSession) await loadSession(sid, false, true, runId);
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      if (runError) {
        if (!transcriptRepresentsRunError(messagesRef.current, runError)) {
          if (isQuotaLikeError(runError)) {
            addNotice({ type: "error", message: runError });
            surfaceQuotaOnStream(runError);
          } else {
            // Provisional shelf entry: the confirmation effect removes it
            // once the reloaded transcript shows the saved error row.
            const id = createNoticeId();
            unconfirmedRunErrorRef.current = { id, error: runError, sessionId: sid, runId: runId ?? promptRunIdRef.current };
            addNotice({ id, type: "error", message: runError });
          }
        }
      } else if (!hadContent && quotaMessage && isQuotaLikeError(quotaMessage)) {
        // Silent stop after a mid-run quota error: the shelf entry is the
        // in-chat message.
        if (!transcriptRepresentsRunError(messagesRef.current, quotaMessage)) addNotice({ type: "error", message: quotaMessage });
      }
      // Durable last-run-error card, same rules as the agent_end terminal.
      if (runError) recordRunError(sid, runError);
      else if (quotaMessage && isQuotaLikeError(quotaMessage)) recordRunError(sid, quotaMessage);
      else if (hadContent) clearRunError(sid);
      // The empty-stop case (no content, no error, no quota) was armed before
      // the reload; the confirmation effect judges it against fresh rows.
      runHadContentRef.current = false;
      lastQuotaErrorRef.current = null;
      lastRunErrorRef.current = null;
    } finally {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      optimisticUserMessageKeyRef.current = null;
      if (!agentRunningRef.current) return;
      agentRunningRef.current = false;
      setAgentRunning(false);
      setTurnStarting(false);
      setAgentPhase(null);
      setRetryInfo(null);
      setSubagents([]);
      setAdvisorActiveAt(0);
      subagentRosterGenerationRef.current += 1;
      // Drop per-run activity; retain bounded transcript versions for open dialogs.
      resetSubagentActivityState();
      // loadSession above already hydrated on-disk history, but it may have
      // resolved BEFORE this clear — re-issue so finished runs repopulate the
      // roster (merge is idempotent).
      if (sid) void refreshSubagentHistory(sid);
      eventCoalescerRef.current?.reset();
      dispatch({ type: "end" });
      onAgentEnd?.();
    }
  }, [addNotice, clearLiveToolResults, clearRunError, loadSession, onAgentEnd, recordRunError, refreshSubagentHistory, resetSubagentActivityState, surfaceQuotaOnStream]);

  const waitForPromptSettlement = useCallback(async (sid: string, runId?: number) => {
    await delay(PROMPT_SETTLE_INITIAL_DELAY_MS);
    const startedAt = Date.now();

    while (
      hookAliveRef.current
      && sessionIdRef.current === sid
      && agentRunningRef.current
      && Date.now() - startedAt < PROMPT_SETTLE_MAX_MS
    ) {
      if (runId !== undefined && promptRunIdRef.current !== runId) return;
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (res.ok) {
          const data = await res.json() as { running?: boolean; state?: AgentStateResponse };
          const state = data.state;
          if (!data.running || !state || (!state.isStreaming && !state.isPromptRunning)) {
            await finishPromptWithoutStream(sid, runId);
            return;
          }
        }
      } catch {
        // SSE remains the primary completion path.
      }
      await delay(PROMPT_SETTLE_POLL_MS);
    }
  }, [finishPromptWithoutStream]);

  const waitForBashSettlement = useCallback(async (sid: string) => {
    const recoveryId = bashRecoveryIdRef.current + 1;
    bashRecoveryIdRef.current = recoveryId;

    while (
      bashRunningRef.current
      && bashRecoveryIdRef.current === recoveryId
      && sessionIdRef.current === sid
    ) {
      await delay(BASH_STATE_RECONCILE_MS);
      try {
        const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
        if (!res.ok) continue;
        const data = await res.json() as { state?: AgentStateResponse };
        if (data.state?.isBashRunning) continue;

        await loadSession(sid);
        if (bashRecoveryIdRef.current !== recoveryId || sessionIdRef.current !== sid) return;
        bashRunningRef.current = false;
        setBashRunning(false);
        setPendingBash(null);
        return;
      } catch {
        // Keep polling while the page is mounted; network recovery is transparent.
      }
    }
  }, [loadSession]);

  // Reconcile client streaming state with the server. When SSE events are
  // missed (network drop, mobile tab backgrounded, half-open connection),
  // agent_end never arrives and the UI stays in streaming state forever.
  // If the server reports idle while we still think it's running, finish
  // through the same path as prompt_done.
  const reconcileAgentState = useCallback(async (sid: string) => {
    if (!agentRunningRef.current && !isCompactingRef.current) return;
    // A prompt this tab minted but has not dispatched yet is legitimately
    // absent from the server (cold wrapper spawn); a not-running state
    // right now must not finish the just-started run.
    if (promptDispatchPendingRef.current) return;
    // Externally-running sessions have no RPC session in this server's
    // registry; the session-file poller (externalRunningRef) is the authority
    // for their lifecycle, so skip the registry reconcile for them.
    if (externalRunningRef.current) return;
    const runId = promptRunIdRef.current;
    const compactionGen = compactionGenRef.current;
    const queueRevision = ++queueSeqRef.current;
    const skillDiagnosticsRevision = ++skillDiagnosticsSeqRef.current;
    try {
      const res = await fetch(`/api/agent/${encodeURIComponent(sid)}`);
      if (!res.ok) return;
      const data = await res.json() as { running?: boolean; external?: boolean; state?: AgentStateResponse };
      // A slow response can straddle a run boundary (previous run finished
      // and the user already started the next one while this request was in
      // flight) — everything in it is stale, drop it.
      if (promptRunIdRef.current !== runId) return;
      // The server restarted (or the registry lost the session) while an
      // external omp kept driving this run: the route now reports it as
      // external instead of idle. Keep the run alive under external mode —
      // the session-file poller owns the lifecycle from here — instead of
      // ending it, which would flip the UI to an idle "Send" state.
      if (data.external) {
        enterExternalModeRef.current?.(sid);
        return;
      }
      const state = data.state;
      applySkillDiagnosticsSnapshot(skillDiagnosticsRevision, state?.skillDiagnostics);
      // Manual compaction emits no completion event; native state releases
      // its controls independently of live transcript hydration. No state
      // (wrapper destroyed) means nothing is compacting. A compaction that
      // started or ended meanwhile, or one this tab is still sending, wins.
      applyNativeCompacting(state?.isCompacting ?? false, compactionGen);
      // Also mid-run: this poll is the only todo-phase refresh while streaming.
      if (state?.todoPhases !== undefined) setTodoPhases(state.todoPhases ?? []);
      // And the only reliable re-sync for a missed subagent lifecycle frame.
      void refreshSubagentRoster(sid);
      applyQueueStateSnapshot(queueRevision, state?.queuedMessages);
      const busy = data.running && state
        && (state.isStreaming || state.isPromptRunning || state.isCompacting);
      // Mid-run, not after it: context usage grows with every token and the
      // ring has no other live source. A run that continues an old
      // conversation starts with none at all, so waiting for the idle branch
      // below left the ring blank for the whole generation and let it fill
      // in only when the run ended (#187).
      if (state?.contextUsage !== undefined) setContextUsage(state.contextUsage ?? null);
      if (busy || !agentRunningRef.current) return;
      if (state) {
        if (state.systemPrompt !== undefined) setSystemPrompt(state.systemPrompt ?? null);
        if (state.extensionStatuses !== undefined) setExtensionStatuses(state.extensionStatuses ?? []);
        if (state.extensionWidgets !== undefined) setExtensionWidgets(state.extensionWidgets ?? []);
      }
      await finishPromptWithoutStream(sid, runId);
    } catch {
      // Network still down — the next poll / visibility / online tick retries.

    }
  }, [applyNativeCompacting, applyQueueStateSnapshot, applySkillDiagnosticsSnapshot, finishPromptWithoutStream, refreshSubagentRoster]);

  // Recovery net for missed SSE events: while a prompt or compaction runs, verify
  // against the server periodically and whenever the tab returns to the
  // foreground or the network comes back.
  useEffect(() => {
    if (!agentRunning && !isCompacting) return;
    const reconcile = () => {
      // Read the ref on every tick: for brand-new sessions the id is
      // assigned only after ensure_session returns.
      const sid = sessionIdRef.current;
      if (sid) {
        void reconcileAgentState(sid);
        // A running side question has the same half-open-SSE exposure.
        reconcileBtw(sid);
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") reconcile();
    };
    const interval = setInterval(reconcile, AGENT_STATE_RECONCILE_MS);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", reconcile);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", reconcile);
    };
  }, [agentRunning, isCompacting, reconcileAgentState, reconcileBtw]);

  // Sample omp's get_state (tokensPerSecond + contextUsage) at an adaptive
  // cadence while a run is active. This is the live source for the composer
  // context ring: the 15s reconcile poll skips the ring while busy, and a
  // new session's first turn never gets a loadSession refresh — without this
  // the ring stays frozen for the whole run (including after mid-run
  // compaction). Start at 2s; back off to 4s after 3 consecutive null
  // samples (tool execution / thinking, not generating tokens) to reduce
  // server-side round-trips; snap back to 2s on the first non-null sample.
  // On run end take one trailing sample: omp publishes its final throughput
  // right around agent_end, possibly after the last in-run poll.
  useEffect(() => {
    // Field-level comparison: contextUsage is a fresh object per fetch, so a
    // plain set would re-render the ring on every identical 2s snapshot.
    const applyContextUsage = (data: { state?: AgentStateResponse } | null) => {
      const cu = data?.state?.contextUsage;
      if (cu === undefined) return;
      const next = cu ?? null;
      setContextUsage((prev) =>
        prev?.percent === next?.percent && prev?.contextWindow === next?.contextWindow && prev?.tokens === next?.tokens
          ? prev
          : next,
      );
    };
    if (!agentRunning) {
      const sid = sessionIdRef.current;
      if (!sid) return;
      let cancelled = false;
      void fetch(`/api/agent/${encodeURIComponent(sid)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { state?: AgentStateResponse } | null) => {
          if (cancelled) return;
          const tps = data?.state?.tokensPerSecond;
          setTokensPerSecond(typeof tps === "number" && Number.isFinite(tps) && tps > 0 ? tps : null);
          if (data?.state) setUsageLimit(data.state.usageLimit);
          applyContextUsage(data);
        })
        .catch(() => {});
      return () => { cancelled = true; };
    }
    let consecutiveNulls = 0;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const BASE_MS = 2000;
    const BACKOFF_MS = 4000;
    const NULL_THRESHOLD = 3;
    let pollCancelled = false;
    const poll = () => {
      if (pollCancelled) return;
      const sid = sessionIdRef.current;
      if (!sid) return;
      void fetch(`/api/agent/${encodeURIComponent(sid)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { state?: AgentStateResponse } | null) => {
          if (pollCancelled) return;
          const tps = data?.state?.tokensPerSecond;
          const hasValue = typeof tps === "number" && Number.isFinite(tps) && tps > 0;
          setTokensPerSecond(hasValue ? tps : null);
          // The usage-limit badge changes per provider response (lane entry, % left).
          if (data?.state) setUsageLimit(data.state.usageLimit);
          applyContextUsage(data);
          if (hasValue) {
            consecutiveNulls = 0;
          } else {
            consecutiveNulls = Math.min(consecutiveNulls + 1, NULL_THRESHOLD + 1);
          }
          const next = consecutiveNulls >= NULL_THRESHOLD ? BACKOFF_MS : BASE_MS;
          timeoutId = setTimeout(poll, next);
        })
        .catch(() => {
          if (!pollCancelled) timeoutId = setTimeout(poll, BASE_MS);
        });
    };
    timeoutId = setTimeout(poll, BASE_MS);
    return () => {
      pollCancelled = true;
      if (timeoutId !== null) clearTimeout(timeoutId);
    };
  }, [agentRunning]);

  // A different session starts from a clean slate — no stale gauge carry-over.
  useEffect(() => {
    setTokensPerSecond(null);
  }, [data?.sessionId]);

  // Counts runs that ended (any client's), so a delayed Stop can tell that
  // the run it targeted is over and whatever runs now is not its to abort.
  // Bumped on each accepted terminal agent_end (before any recovery reload)
  // and on every idle render as the reconciliation fallback.
  const runsEndedRef = useRef(0);
  useEffect(() => {
    agentRunningRef.current = agentRunning;
    if (!agentRunning) runsEndedRef.current += 1;
  }, [agentRunning]);

  /** Cancel one pending message in omp. The chip itself leaves through omp's
   *  queue snapshot; resolves to the removed message's images (empty when it
   *  had none or omp does not return them) only when omp confirms the
   *  removal, else false. */
  const removeQueuedMessage = useCallback(async (text: string, queue: "steering" | "followUp"): Promise<ChatDraftImage[] | false> => {
    const sid = sessionIdRef.current;
    if (!hookAliveRef.current || !sid || !text) return false;
    if (queuedRemovalRef.current?.sessionId === sid) return false;
    const removal = { sessionId: sid };
    queuedRemovalRef.current = removal;
    try {
      const result = await sendAgentCommand<{ removed: boolean; images?: unknown }>(sid, {
        type: "remove_queued_message", message: text, queue,
      });
      if (result?.removed === true) return toDraftImages(result.images);
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "warning", message: translate("agentSession.queuedRemovalUnavailable") });
      }
      return false;
    } catch (error) {
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
      return false;
    } finally {
      if (queuedRemovalRef.current === removal) queuedRemovalRef.current = null;
    }
  }, [addNotice]);

  /** Move the first matching follow-up into omp's steering queue; the chip
   *  relabels through omp's queue snapshot. Never enqueue a copy via steer. */
  const promoteQueuedToSteer = useCallback(async (text: string) => {
    const sid = sessionIdRef.current;
    if (!hookAliveRef.current || !sid || !text || !queuedMessagesRef.current.followUp.includes(text)) return;
    if (queuedRemovalRef.current?.sessionId === sid) return;
    const promotion = { sessionId: sid };
    queuedRemovalRef.current = promotion;
    try {
      const result = await sendAgentCommand<{ promoted: boolean }>(sid, {
        type: "promote_queued_message",
        message: text,
      });
      if (result?.promoted !== true && hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "warning", message: translate("agentSession.queuedPromotionUnavailable") });
      }
    } catch (error) {
      if (!hookAliveRef.current || sessionIdRef.current !== sid) return;
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      if (queuedRemovalRef.current === promotion) queuedRemovalRef.current = null;
    }
  }, [addNotice]);

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    // Every arriving frame is progress: it re-arms the silence clock.
    lastFrameAtRef.current = Date.now();
    // Correlation (#430): a user/custom shell opened with a client id is the
    // exact message of a held row — the row already IS that message, so the
    // stream must not open a bubble for it too. The committed copy arrives on
    // message_end, where the user branch appends it and represents the row.
    // (Upstream bridges such echoes through a correlated-messages view; this
    // port keeps the held row itself as the bridge until the copy lands.)
    if ((event.type === "message_start" || event.type === "message_end") && typeof event.clientMessageId === "string" && event.message) {
      const message = event.message as AgentMessage;
      if (event.type === "message_start" && (message.role === "user" || message.role === "custom")) return;
    }
    switch (event.type) {
      case "session_history_changed": {
        const sid = sessionIdRef.current;
        if (!sid || !hookAliveRef.current) break;
        const handled = handledEditHistoryRef.current;
        if (handled?.sessionId === sid && typeof event.leafId === "string" && handled.leafIds.has(event.leafId)) break;
        const edit = editInFlightRef.current;
        if (edit?.sessionId === sid) {
          // Until HTTP identifies our marker this may be an external edit.
          // One deferred event suffices: its reload reads the latest history.
          edit.pendingHistoryChange = event;
          break;
        }
        // Other observers leave any old read-only leaf and follow the newly
        // selected runtime history in this same session.
        void reloadActiveSessionHistory(sid);
        break;
      }
      case "skill_diagnostics_update": {
        const revision = ++skillDiagnosticsSeqRef.current;
        applySkillDiagnosticsSnapshot(revision, event.data);
        break;
      }
      case "host_status":
        setHostFrame({ sessionId: sessionIdRef.current, status: event.status as HostStatus });
        break;
      case "outbox_update": {
        // The server's whole held list for this session (or a settle-only
        // delta): replace the snapshot view, accumulate the settled ids, and
        // retire this browser's stored copies the server has confirmed.
        if (!Array.isArray(event.entries)) break;
        outboxFrameSeenRef.current = true;
        outboxRevisionRef.current += 1;
        const next = applyOutboxSnapshot(
          serverOutboxRef.current,
          event.entries as OutboxEntry[],
          Array.isArray(event.settledIds) ? (event.settledIds as string[]) : [],
          Array.isArray(event.nativeSettledIds) ? (event.nativeSettledIds as string[]) : [],
        );
        serverOutboxRef.current = next;
        setServerOutbox(next);
        const sid = sessionIdRef.current;
        if (sid) void reconcileConfirmedLocalOutbox(sid, localOutboxRef.current, serverOutboxRef.current.seen)
          .catch((error) => console.warn(`[omp-web] browser outbox reconciliation failed: ${error instanceof Error ? error.message : String(error)}`));
        setStoredOutbox((current) => {
          const kept = current.filter((entry) => !next.seen.has(entry.id));
          return kept.length === current.length ? current : kept;
        });
        break;
      }
      case "queue_update": {
        const snapshot = readQueueSnapshot(event);
        if (snapshot) {
          queueAppliedSeqRef.current = ++queueSeqRef.current;
          updateQueuedMessages(snapshot);
        }
        break;
      }
      case "goal_updated":
        // Goal mode changed (host `goal` command or the agent's goal tool);
        // the payload carries the same goal/state pair as the RPC response.
        applyGoal(parseGoalResult(event));
        break;
      case "agent_start":

        interruptReplyPendingRef.current = false;
        // Per-run error bookkeeping (upstream e02a935a / #335): the terminal
        // path below reads these, so every fresh run starts clean.
        runHadContentRef.current = false;
        lastQuotaErrorRef.current = null;
        lastRunErrorRef.current = null;
        agentRunningRef.current = true;
        setAgentRunning(true);
        setTurnStarting(false);
        setAgentPhase({ kind: "waiting_model" });
        clearLiveToolResults();
        // A goal restored from disk by --resume surfaces here: the wrapper is
        // alive at run start, so the first read after attach succeeds even
        // when no goal_updated frame has fired yet.
        if (sessionIdRef.current) void refreshGoal(sessionIdRef.current);
        dispatch({ type: "start" });
        break;
      case "agent_end":
        // isTerminal === false means an async delivery resumes this run soon.
        if (event.isTerminal === false) break;
        // An interrupt-and-reply aborts the current turn: its terminal
        // agent_end arrives while abort_and_prompt is already starting the new
        // run — keep the running state alive for it.
        if (interruptReplyPendingRef.current) {
          interruptReplyPendingRef.current = false;
          break;
        }
        runsEndedRef.current += 1;
        // A late agent_end can arrive over SSE after reconcileAgentState
        // already finished this run — don't re-trigger completion.
        if (!agentRunningRef.current) break;
        // Capture sid + runId BEFORE clearing: the terminal reload below is
        // async, and a next prompt (or session switch) that starts while it is
        // in flight must not be overwritten by this finished run's snapshot.
        const endedSid = sessionIdRef.current;
        const endedRunId = promptRunIdRef.current;
        // Run-error surfacing (upstream #335 + e02a935a): a failed run must
        // end with exactly one visible explanation — the saved assistant row,
        // one shelf notice, or the stamped live bubble for a quota error.
        const hadContent = runHadContentRef.current;
        const quotaMessage = lastQuotaErrorRef.current;
        const terminalError = readTerminalAgentError(event) ?? lastRunErrorRef.current;
        if (terminalError && isQuotaLikeError(terminalError)) lastQuotaErrorRef.current = terminalError;
        if (terminalError) {
          if (!transcriptRepresentsRunError(messagesRef.current, terminalError)) {
            if (isQuotaLikeError(terminalError)) {
              addNotice({ type: "error", message: terminalError });
            } else {
              // Provisional shelf entry: the confirmation effect below removes
              // it once the reloaded transcript shows the row carrying the
              // same error, so the reload cannot double-display it.
              const id = createNoticeId();
              unconfirmedRunErrorRef.current = { id, error: terminalError, sessionId: endedSid, runId: endedRunId };
              addNotice({ id, type: "error", message: terminalError });
            }
          }
          if (isQuotaLikeError(terminalError)) surfaceQuotaOnStream(terminalError);
        } else if (!hadContent && quotaMessage) {
          // Silent stop after a mid-run quota error: the shelf entry is the
          // in-chat message (mid-run notices already stamped the bubble).
          if (!transcriptRepresentsRunError(messagesRef.current, quotaMessage)) addNotice({ type: "error", message: quotaMessage });
        } else if (!hadContent) {
          // An apparently empty completion can be a resume whose answer
          // frames died with the stream: the terminal reload re-checks the
          // transcript before anything is declared (effect below).
          silentStopCheckRef.current = { sessionId: endedSid, runId: endedRunId };
        }
        // Durable last-run-error card (the shelf entry above is a 30 s
        // ephemera): the failure must still be here after a reload.
        if (terminalError) recordRunError(endedSid, terminalError);
        else if (quotaMessage && isQuotaLikeError(quotaMessage)) recordRunError(endedSid, quotaMessage);
        else if (hadContent) clearRunError(endedSid);
        // The run's error bookkeeping is consumed; agent_start re-arms it.
        runHadContentRef.current = false;
        lastQuotaErrorRef.current = null;
        lastRunErrorRef.current = null;
        agentRunningRef.current = false;
        setAgentRunning(false);
        setTurnStarting(false);
        setAgentPhase(null);
        clearLiveToolResults();
        // A server-side-initiated continuation run (the wrapper's auto-title
        // after the FIRST settled run; deferred continuations) starts right
        // after this run ends, and the per-session stream closes with the
        // client's run — the page would sit idle with the title wand clickable
        // while the session actually runs. One delayed state read lets the
        // server re-assert it; mirror the hydration running branch.
        setTimeout(() => {
          if (!endedSid || sessionIdRef.current !== endedSid || agentRunningRef.current || externalRunningRef.current) return;
          void fetch(`/api/sessions/${encodeURIComponent(endedSid)}/state`)
            .then((r) => (r.ok ? r.json() : null))
            .then((s: { running?: boolean; external?: boolean; state?: { isStreaming?: boolean; isPromptRunning?: boolean } } | null) => {
              if (!s?.running || sessionIdRef.current !== endedSid || agentRunningRef.current || externalRunningRef.current) return;
              if (s.external) {
                enterExternalModeRef.current?.(endedSid);
                return;
              }
              if (!s.state?.isStreaming && !s.state?.isPromptRunning) return;
              agentRunningRef.current = true;
              setAgentRunning(true);
              setAgentPhase(s.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
              dispatch({ type: "start" });
              void connectEvents(endedSid);
            })
            .catch(() => { /* the next reconcile or SSE frame still converges */ });
        }, 2500);
        // 运行在自动重试进行中结束（重试耗尽或中止）——正常完成路径会先收
        // 到 auto_retry_end 清空 retryInfo；这里仍非空说明回合失败，明确提示
        // 用户，避免"输出一半就停了但没有报错"的困惑。
        const endedWhileRetrying = retryInfoRef.current;
        setRetryInfo(null);
        if (endedWhileRetrying) {
          addNotice({
            type: "error",
            message: translate("agentSession.runEndedAfterRetries", { attempts: endedWhileRetrying.attempt })
              + (endedWhileRetrying.errorMessage ? ` — ${endedWhileRetrying.errorMessage}` : ""),
          });
        }
        setSubagents([]);
        setAdvisorActiveAt(0);
        subagentRosterGenerationRef.current += 1;
        resetSubagentActivityState();
        eventCoalescerRef.current?.reset();
        dispatch({ type: "end" });
        if (endedSid) {
          void loadSession(endedSid, false, false, endedRunId);
          const endToken = beginAuthoritativeModelSync();
          const queueRevision = ++queueSeqRef.current;
          const skillDiagnosticsRevision = ++skillDiagnosticsSeqRef.current;
          fetch(`/api/agent/${encodeURIComponent(endedSid)}`)
            .then((r) => (r.ok ? r.json() as Promise<{ state?: AgentStateResponse }> : null))
            .then((d) => {
              // Stale terminal snapshot: the user switched sessions or started
              // the next run while this request is in flight — drop it.
              if (!d || !hookAliveRef.current || sessionIdRef.current !== endedSid || promptRunIdRef.current !== endedRunId) return;
              // The queue does not depend on a model: an exited wrapper still
              // means nothing is queued.
              applyQueueStateSnapshot(queueRevision, d.state?.queuedMessages);
              applySkillDiagnosticsSnapshot(skillDiagnosticsRevision, d.state?.skillDiagnostics);
              if (!d.state?.model) return;
              const applied = applyAuthoritativeModel(toThinkingModelMeta(d.state.model), endToken);
              if (!applied) return; // stale snapshot — drop everything derived from it
              if (d.state?.contextUsage !== undefined) setContextUsage(d.state.contextUsage ?? null);
              if (d.state?.systemPrompt !== undefined) setSystemPrompt(d.state.systemPrompt || null);
              // Fast mode is family-scoped in omp: re-sync from the terminal
              // state so a run that switched models/families never leaves the
              // composer toggle stuck on a stale value.
              if (d.state?.fastModeEnabled !== undefined) setFastModeEnabled(d.state.fastModeEnabled);
              setFastModeActive(d.state?.fastModeActive);
              setSlowModeSupported(d.state?.slowModeSupported ?? false);
              setSlowModeEnabled(d.state?.slowModeEnabled ?? false);
              setSlowModeScope(d.state?.slowModeScope);
              setUsageLimit(d.state?.usageLimit);
              if (d.state?.extensionStatuses !== undefined) setExtensionStatuses(d.state.extensionStatuses ?? []);
              if (d.state?.extensionWidgets !== undefined) setExtensionWidgets(d.state.extensionWidgets ?? []);
              if (d.state?.todoPhases !== undefined) setTodoPhases(d.state.todoPhases ?? []);
            })
            .catch(() => {});
        }
        onAgentEnd?.();
        break;
      case "prompt_result":
        // A prompt handled entirely by a builtin/extension slash command:
        // no agent_start/agent_end pair will follow.
        if (event.agentInvoked !== false) break;
        if (!agentRunningRef.current) {
          // Slash commands such as /slow change session state without a run;
          // the running path below re-reads it via loadSession instead.
          if (sessionIdRef.current) void refreshLiveModelState(sessionIdRef.current);
          break;
        }
        setTurnStarting(false);
        // Fence with the current run id like agent_end does: the reload below
        // is async, and a prompt that starts while it is in flight must not be
        // overwritten by this finished run's snapshot.
        void finishPromptWithoutStream(sessionIdRef.current, promptRunIdRef.current, false, true);
        break;
      case "prompt_error": {
        const promptMsg = readAgentError(event.errorMessage)
          ?? readAgentError(event.error)
          ?? readAgentError(event.message)
          ?? translate("agentSession.commandFailed");
        lastRunErrorRef.current = promptMsg;
        // A failed prompt is terminal: no agent_end follows it. Without this the
        // spinner and the locked input wait for the 15s reconcile poll. Fenced
        // with the run id for the same reason as prompt_result above.
        if (agentRunningRef.current) void finishPromptWithoutStream(sessionIdRef.current, promptRunIdRef.current);
        else {
          addNotice({ type: "error", message: promptMsg });
          if (isQuotaLikeError(promptMsg)) surfaceQuotaOnStream(promptMsg);
        }
        break;
      }
      case "notice": {
        const level = event.level as string | undefined;
        // Error payloads arrive structured, like the other terminal frames.
        const message = readAgentError(event.message)
          ?? readAgentError(event.errorMessage)
          ?? readAgentError(event.error)
          ?? "";
        if (/^xd:\/\/:\s*mounted\s+mcp__/i.test(message)) {
          toast.info("MCP tools updated", message, { clamp: true });
        } else if (message) {
          const noticeType: NoticeType = level === "error" ? "error" : level === "warning" ? "warning" : "info";
          addNotice({
            type: noticeType,
            message,
          });
          if (isQuotaLikeError(message)) {
            lastQuotaErrorRef.current = message;
            // Quota errors are actionable (wait 4h / upgrade) — show them as
            // an inline chat error on the live assistant bubble, plus a shelf
            // entry. Toast is omitted: the in-chat banner is the message.
            if (noticeType !== "error") addNotice({ type: "error", message });
            surfaceQuotaOnStream(message);
          }
        }
        break;
      }
      case "error":
      case "agent_error":
      case "turn_error":
      case "model_error":
      case "server_error":
      case "internal_error":
      case "rpc_frame_error": {
        // Error frames that are not `prompt_error`: record them so a following
        // payload-free terminal frame can still surface the failure; show them
        // right away when no run is live to attach them to.
        const message = readTerminalAgentError(event) ?? translate("agentSession.responseFailed");
        lastRunErrorRef.current = message;
        if (!agentRunningRef.current) addNotice({ type: "error", message });
        break;
      }
      case "turn_end": {
        // OMP carries the run's failure on the turn_end frame while agent_end
        // itself stays payload-free (#335).
        const terminalError = readTerminalAgentError(event);
        if (terminalError) lastRunErrorRef.current = terminalError;
        break;
      }
      case "command_output": {
        const text = (event.text as string | undefined)?.trim() ?? "";
        if (/^xd:\/\/:\s*mounted\s+mcp__/i.test(text)) toast.info("MCP tools updated", text, { clamp: true });
        else if (text) {
          // Command output was previously rendered only as a short toast;
          // users consequently saw no durable result for OMP `/model`,
          // `/force`, `/jobs`, etc. Keep it in the active transcript.
          setMessages((prev) => [...prev, createAssistantCommandMessage(text)]);
          if (isQuotaLikeError(text)) {
            lastQuotaErrorRef.current = text;
            surfaceQuotaOnStream(text);
          }
        }
        break;
      }
      case "thinking_level_changed": {
        const mode = event.configuredThinkingLevel ?? event.configured;
        const observed = event.thinkingLevel;
        if (catchUp.view().leafId !== null) break;
        authoritativeModelSeqRef.current += 1;
        applyThinking(mode, observed);
        // Native fixed picks omit configured; a clear may omit both fields.
        // Only the persisted summary distinguishes a pin from an observation.
        const sid = sessionIdRef.current;
        if (typeof mode !== "string" && sid) {
          const modeToken = ++thinkingModeSeqRef.current;
          const branch = branchRevisionRef.current;
          const observationToken = thinkingObservationSeqRef.current;
          void readSessionMetadata(sid).then((metadata) => {
            if (!hookAliveRef.current || sessionIdRef.current !== sid || branchRevisionRef.current !== branch || thinkingModeSeqRef.current !== modeToken) return;
            const restoreObservation = typeof observed !== "string" && thinkingObservationSeqRef.current === observationToken;
            const recorded = observedLevel(metadata?.info);
            setSessionThinking((prev) => ({ configuredThinkingLevel: metadata?.info?.configuredThinkingLevel,
              observedThinkingLevel: restoreObservation ? recorded : prev.observedThinkingLevel }));
            if (restoreObservation) setThinkingLevel(normalizeThinkingLevel(recorded));
          });
        }
        break;
      }
      case "model_changed": {
        // Bare event: omp switched the resolved model (explicit /model,
        // retry-fallback, prewalk hand-off). No payload — sync from state.
        const sid = sessionIdRef.current;
        if (!sid) break;
        const token = beginAuthoritativeModelSync();
        void fetch(`/api/agent/${encodeURIComponent(sid)}`)
          .then((r) => (r.ok ? r.json() as Promise<{ state?: AgentStateResponse }> : null))
          .then((d) => {
            if (!d?.state?.model) return;
            if (sessionIdRef.current !== sid) return;
            const applied = applyAuthoritativeModel(toThinkingModelMeta(d.state.model), token);
            if (!applied) return; // stale snapshot — drop its thinking level too
            applyLiveThinking(d.state);
            if (d.state.fastModeEnabled !== undefined) setFastModeEnabled(d.state.fastModeEnabled);
            setFastModeActive(d.state.fastModeActive);
            setSlowModeSupported(d.state.slowModeSupported ?? false);
            setSlowModeEnabled(d.state.slowModeEnabled ?? false);
            setSlowModeScope(d.state.slowModeScope);
            setUsageLimit(d.state.usageLimit);
            if (d.state.autoRetryEnabled !== undefined) setAutoRetryEnabled(d.state.autoRetryEnabled);
            if (d.state.interruptMode !== undefined) setInterruptMode(d.state.interruptMode);
            if (d.state.autoCompactionEnabled !== undefined) setAutoCompactionEnabled(d.state.autoCompactionEnabled);
            if (d.state.steeringMode !== undefined) setSteeringMode(d.state.steeringMode);
            if (d.state.followUpMode !== undefined) setFollowUpMode(d.state.followUpMode);
          })
          .catch(() => {});
        break;
      }
      case "config_update": {
        // Payload event: model + thinkingLevel snapshot after a
        // config-affecting slash command (e.g. /model).
        const model = event.model as { provider?: string; id?: string; name?: string; reasoning?: boolean; thinking?: { efforts?: string[] } } | undefined;
        if (model) applyAuthoritativeModel(toThinkingModelMeta(model));
        else if (event.thinkingLevel !== undefined || event.configuredThinkingLevel !== undefined || event.configured !== undefined) authoritativeModelSeqRef.current += 1;
        applyThinking(event.configuredThinkingLevel ?? event.configured, event.thinkingLevel);
        break;
      }
      case "available_commands_update": {
        const commands = (event.commands as RpcAvailableSlashCommand[] | undefined) ?? [];
        knownSlashCommandNamesRef.current = commands.map((command) => command.name);
        setSlashCommands(commands.map(toSlashCommandInfo).filter((c): c is SlashCommandInfo => c !== null));
        break;
      }
      case "message_start":
      case "message_update": {
        // Ignore streaming events arriving after this run already finished
        // (e.g. SSE data buffered while the tab was frozen, flushed after
        // reconcile) — they would resurrect a ghost streaming bubble.
        if (!agentRunningRef.current) break;
        setTurnStarting(false);
        const msg = event.message as Partial<AgentMessage> | undefined;
        if (msg?.role === "user") {
          break;
        }
        if (msg?.role === "custom" && (msg as CustomMessage).customType === "advisor") {
          // The advisor review streams in mid-run: light the composer thunder
          // while it works, not only once its message completes. Functional
          // update keeps per-frame updates from re-rendering needlessly.
          setAdvisorActiveAt((prev) => (prev === 0 ? Date.now() : prev));
        }
        if (msg) {
          if (hasVisibleAssistantContent(msg)) runHadContentRef.current = true;
          const text = extractMessageText(msg);
          if (text && isQuotaLikeError(text)) lastQuotaErrorRef.current = text.slice(0, 800);
          dispatch({ type: "update", message: normalizeToolCalls(msg as AgentMessage) });
        }
        setAgentPhase(null);
        break;
      }
      case "message_end": {
        // Same late-event guard: after reconcile finished this run,
        // loadSession already loaded this message from the session file —
        // appending it again would duplicate it.
        if (!agentRunningRef.current) break;
        const completed = event.message as AgentMessage | undefined;
        // Provider failures ride the assistant message (`stopReason: "error"`,
        // `errorMessage`) before a payload-free agent_end follows (#335).
        const messageError = readAgentError(completed);
        if (messageError) lastRunErrorRef.current = messageError;
        if (completed) {
          if (hasVisibleAssistantContent(completed)) runHadContentRef.current = true;
          const completedText = extractMessageText(completed as Partial<AgentMessage>);
          if (completedText && isQuotaLikeError(completedText)) lastQuotaErrorRef.current = completedText.slice(0, 800);
        }
        if (completed && completed.role === "user") {
          // Delivered steering/follow-up messages surface here as user
          // messages. The run's initial prompt also emits one, but handleSend
          // already appended it optimistically. Consume only the still-adjacent
          // optimistic bubble; later same-text queue deliveries must render.
          // Correlated (#430): omp echoes the exact message its dispatcher
          // admitted, so this browser's held row for that id is delivered —
          // the appended copy is its visible form from here on.
          if (typeof completed.clientMessageId === "string" && completed.clientMessageId) markOutboxRepresented([completed.clientMessageId]);
          const delivered = normalizeToolCalls(completed);
          const deliveredKey = userMessageKey(delivered);
          const optimisticKey = optimisticUserMessageKeyRef.current;
          optimisticUserMessageKeyRef.current = null;
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (optimisticKey && last?.role === "user" && userMessageKey(last) === optimisticKey) {
              return optimisticKey === deliveredKey
                ? prev
                : [...prev.slice(0, -1), delivered];
            }
            return [...prev, delivered];
          });
        } else if (completed?.role === "custom" && (completed as CustomMessage).customType === "xdev-mount-notice") {
          toast.info("MCP tools updated", describeMcpMountNotice(completed as CustomMessage), { clamp: true });
        } else if (completed) {
          // The advisor model injects its review as a custom message mid-run;
          // surface it as live advisor activity for the composer thunder icon.
          if ((completed as CustomMessage).customType === "advisor") setAdvisorActiveAt(Date.now());
          // The committed result supersedes the live snapshot for this call.
          if (completed.role === "toolResult" && typeof completed.toolCallId === "string") {
            setLiveToolResult(completed.toolCallId, null);
          }
          setMessages((prev) => [...prev, normalizeToolCalls(completed)]);
        }
        // A finished reply stays until the catch-up above commits its saved
        // copy (history callback). Tool-call turns still clear at once: their
        // rows and status line come from the live tool state instead. A
        // past-branch view never receives the saved copy, so it never holds.
        // Thinking-only replies hold too: their thinking row was on screen
        // while streaming, so dropping it flickers just like a text reply.
        const finishedReply = completed?.role === "assistant"
          && !catchUp.view().leafId
          && hasHoldableAssistantContent(completed)
          && !(Array.isArray(completed.content) && completed.content.some((block) => block?.type === "toolCall"));
        dispatch(finishedReply ? { type: "hold", message: normalizeToolCalls(completed) } : { type: "idle", streaming: false });
        setAgentPhase({ kind: "waiting_model" });
        break;
      }
      case "tool_execution_start": {
        setTurnStarting(false);
        const id = event.toolCallId as string;
        const name = event.toolName as string;
        // Seed the live entry immediately: the row must show a running tool
        // from the first frame, before any output exists.
        setLiveToolResult(id, { role: "toolResult", toolCallId: id, toolName: name, content: [], partial: true });
        setAgentPhase((prev) => {
          const tools = prev?.kind === "running_tools" ? [...prev.tools] : [];
          if (!tools.some((t) => t.id === id)) tools.push({ id, name });
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "tool_execution_update": {
        // omp streams the FULL accumulated partial result per output chunk, so
        // the newest frame replaces the previous snapshot (the SSE coalescer
        // already drops superseded frames within a display frame).
        const id = event.toolCallId as string;
        const partial = isRecord(event.partialResult) ? event.partialResult : null;
        const content = Array.isArray(partial?.content) ? (partial.content as ToolResultMessage["content"]) : [];
        const toolName = typeof event.toolName === "string" ? event.toolName : undefined;
        setLiveToolResults((prev) => {
          const existing = prev.get(id);
          const next = new Map(prev);
          next.set(id, {
            role: "toolResult",
            toolCallId: id,
            ...(toolName ?? existing?.toolName ? { toolName: toolName ?? existing?.toolName } : {}),
            content,
            ...(partial?.details !== undefined ? { details: partial.details } : {}),
            partial: true,
          });
          return next;
        });
        break;
      }
      case "tool_execution_end": {
        const id = event.toolCallId as string;
        const finalResult = isRecord(event.result) ? event.result : null;
        // Hold the final snapshot (no longer `partial`) until the committed
        // toolResult message lands a frame later, so the row never blanks out.
        setLiveToolResult(id, {
          role: "toolResult",
          toolCallId: id,
          toolName: typeof event.toolName === "string" ? event.toolName : undefined,
          content: Array.isArray(finalResult?.content) ? (finalResult.content as ToolResultMessage["content"]) : [],
          isError: finalResult?.isError === true || event.isError === true,
          ...(finalResult?.details !== undefined ? { details: finalResult.details } : {}),
        });
        if (event.toolName === "todo" && sessionIdRef.current) {
          void reconcileAgentState(sessionIdRef.current);
        }
        setAgentPhase((prev) => {
          if (prev?.kind !== "running_tools") return prev;
          const tools = prev.tools.filter((t) => t.id !== id);
          if (tools.length === 0) return { kind: "waiting_model" };
          return { kind: "running_tools", tools };
        });
        break;
      }
      case "todo_reminder":
      case "todo_auto_clear":
        if (sessionIdRef.current) void reconcileAgentState(sessionIdRef.current);
        break;
      case "auto_retry_start": {
        const msg = event.errorMessage as string | undefined;
        const delayMs = typeof event.delayMs === "number" && Number.isFinite(event.delayMs) && event.delayMs > 0 ? event.delayMs : undefined;
        setRetryInfo({
          attempt: event.attempt as number,
          maxAttempts: event.maxAttempts as number,
          delayMs,
          startedAt: delayMs !== undefined ? Date.now() : undefined,
          errorMessage: msg,
        });
        if (msg && isQuotaLikeError(msg)) lastQuotaErrorRef.current = msg;
        break;
      }
      case "auto_retry_end":
        setRetryInfo(null);
        break;
      case "manual_compaction_start":
      case "auto_compaction_start":
        compactionGenRef.current += 1;
        autoCompactingRef.current = true;
        setCompacting(true);
        setCompactError(null);
        setCompactResult(null);
        break;
      case "manual_compaction_end":
      case "auto_compaction_end":
        compactionGenRef.current += 1;
        autoCompactingRef.current = false;
        if (localCompactionsRef.current === 0) setCompacting(false);
        if (event.errorMessage) {
          setCompactError(event.errorMessage as string);
          setCompactResult(null);
        } else if (!event.aborted && !event.skipped) {
          // omp >= 18.13.3 announces RPC-compact / ctx.compact() with the
          // manual_* twins; same payload, so one handler with the origin tag
          // picked from the frame type (the button/slash path still sets its
          // own "manual" banner when the command resolves — same values).
          setCompactResult(readCompactResult(event.result, event.type === "manual_compaction_end" ? "manual" : "auto"));
          if (sessionIdRef.current) loadSession(sessionIdRef.current, false, true);
        }
        break;
      case "subagent_lifecycle": {
        // Roster fed by omp's subagent_lifecycle frames. Payload mirrors
        // SubagentLifecyclePayload (oh-my-pi task/types.ts); defensive
        // parsing degrades to ignoring the frame, never breaking the run.
        const info = parseSubagentLifecycle(event.payload);
        if (!info) break;
        mergeSubagents([info]);
        if (info.status !== "started") {
          // The final child event may have been throttled. Consume any queued
          // bump for this child and invalidate its disk transcript immediately.
          subagentVersionFlushRef.current?.delete(info.id);
          setSubagentTranscriptVersions((prev) => pruneSubagentIdMap({ ...prev, [info.id]: (prev[info.id] ?? 0) + 1 }));
        }
        break;
      }
      case "host_tool_call": {
        // The wrapper only forwards REGISTERED host tools (see rpc-manager),
        // so a frame here is always one this UI can answer.
        const id = typeof event.id === "string" ? event.id : "";
        const toolName = typeof event.toolName === "string" ? event.toolName : "";
        const args = isRecord(event.arguments) ? event.arguments : {};
        if (id && toolName) void handleHostToolCall(id, toolName, args);
        break;
      }
      case "host_tool_cancel": {
        if (typeof event.targetId === "string") pendingHostToolControllersRef.current.get(event.targetId)?.abort();
        break;
      }
      case "host_uri_request": {
        // The wrapper only forwards REGISTERED schemes (see rpc-manager).
        const id = typeof event.id === "string" ? event.id : "";
        const url = typeof event.url === "string" ? event.url : "";
        const operation = event.operation === "write" ? "write" as const : "read" as const;
        const content = typeof event.content === "string" ? event.content : undefined;
        if (id && url) void handleHostUriRequest(id, operation, url, content);
        break;
      }
      case "subagent_progress": {
        // Progress frames carry the full AgentProgress snapshot (throttled to
        // one per 150ms and flushed at terminal). The reliable key is
        // progress.id; parentToolCallId/index are fallbacks.
        const payload = event.payload as { index?: unknown; agent?: unknown; agentSource?: unknown; task?: unknown; parentToolCallId?: unknown; sessionFile?: unknown; assignment?: unknown; detached?: unknown; progress?: unknown } | undefined;
        const progress = parseSubagentProgress(payload?.progress);
        const progressId = progress?.id;
        const index = typeof payload?.index === "number" ? payload.index : (progress?.index ?? -1);
        const parentToolCallId = typeof payload?.parentToolCallId === "string" ? payload.parentToolCallId : null;
        const task = typeof payload?.task === "string" && payload.task.trim() ? payload.task : (progress?.task ?? null);
        const assignment = typeof payload?.assignment === "string" ? payload.assignment : progress?.assignment;
        if (!progressId && !task && !parentToolCallId && index < 0) break;
        // Progress keeps arriving if the start frame was missed or the roster
        // was cleared while detached children kept running. Recover from omp's
        // registry, not from this possibly late frame (which may be stale).
        if (progressId && (progress?.status === "running" || progress?.status === "pending")
          && !subagentsRef.current.some((subagent) => subagent.id === progressId)) {
          const sid = sessionIdRef.current;
          if (sid) void refreshSubagentRoster(sid);
        }
        // Fence progress frames against roster clear / new run (same as mergeSubagents).
        const progressGeneration = subagentRosterGenerationRef.current;
        const progressRunId = promptRunIdRef.current;
        const progressSid = sessionIdRef.current;
        setSubagents((prev) => {
          if (prev.length === 0) return prev;
          let target = -1;
          if (progressId) {
            // A valid progress frame names its subagent; if that id is gone the
            // frame is stale (terminal frame was missed, then cleared) — falling
            // back to parentToolCallId/index could overwrite a DIFFERENT child.
            target = prev.findIndex((subagent) => subagent.id === progressId);
          } else {
            // ID-less fallback frames: prefer the exact (parent, index) pair
            // (batch children share parentToolCallId), then each key alone.
            if (parentToolCallId && index >= 0) {
              target = prev.findIndex((subagent) => subagent.parentToolCallId === parentToolCallId && subagent.index === index);
            }
            if (target === -1 && parentToolCallId) target = prev.findIndex((subagent) => subagent.parentToolCallId === parentToolCallId);
            if (target === -1 && index >= 0) target = prev.findIndex((subagent) => subagent.index === index);
          }
          if (target === -1) return prev;
          const current = prev[target];
          const nextEntry: SubagentInfo = {
            ...current,
            agent: typeof payload?.agent === "string" ? payload.agent : current.agent,
            // The snapshot's agent-source literal lives in payload.agentSource,
            // not payload.agent (which holds the agent name).
            agentSource:
              typeof payload?.agentSource === "string"
                && (payload.agentSource === "bundled" || payload.agentSource === "user" || payload.agentSource === "project")
                ? payload.agentSource
                : current.agentSource,
            ...(typeof payload?.sessionFile === "string" ? { sessionFile: payload.sessionFile } : {}),
            ...(typeof payload?.detached === "boolean" ? { detached: payload.detached } : {}),
            ...(task ? { task } : {}),
            ...(assignment !== undefined ? { assignment } : {}),
            ...(progress ? { progress } : {}),
            lastUpdate: Date.now(),
            source: "live",
          };
          // Progress frames arrive every ~150ms; skip rerender when no displayed field changed.
          // Avoid double JSON.stringify on hot path — field compare is cheaper than serializing whole entries.
          if (
            current.agent === nextEntry.agent &&
            current.agentSource === nextEntry.agentSource &&
            current.sessionFile === nextEntry.sessionFile &&
            current.detached === nextEntry.detached &&
            current.task === nextEntry.task &&
            current.assignment === nextEntry.assignment &&
            JSON.stringify(current.progress) === JSON.stringify(nextEntry.progress)
          ) return prev;
          const next = [...prev];
          next[target] = nextEntry;
          return next;
        });
        break;
      }
      case "subagent_event": {
        // An events-level subscription embeds raw child-session events here.
        // The transcript remains paged on the server; a per-child revision
        // tells an open subagent view to fetch only the appended byte range. Also
        // keep a bounded live-activity buffer for that view.
        const payload = event.payload as { id?: unknown; event?: unknown } | undefined;
        const subagentId = typeof payload?.id === "string" ? payload.id : null;
        if (subagentId) {
          const pending = subagentVersionFlushRef.current ?? (subagentVersionFlushRef.current = new Set());
          pending.add(subagentId);
          if (subagentVersionFlushFrameRef.current === null) {
            subagentVersionFlushFrameRef.current = requestAnimationFrame(() => {
              subagentVersionFlushFrameRef.current = null;
              const queued = subagentVersionFlushRef.current;
              subagentVersionFlushRef.current = null;
              if (!queued || queued.size === 0) return;
              setSubagentTranscriptVersions((prev) => {
                let next = prev;
                for (const id of queued) next = { ...next, [id]: (next[id] ?? 0) + 1 };
                return pruneSubagentIdMap(next);
              });
            });
          }
          const activity = parseSubagentActivityEvent(payload);
          if (activity) {
            setSubagentEvents((prev) => {
              const existing = prev[subagentId] ?? [];
              const nextEvents = existing.length >= SUBAGENT_ACTIVITY_BUFFER_MAX
                ? [...existing.slice(existing.length - SUBAGENT_ACTIVITY_BUFFER_MAX + 1), activity]
                : [...existing, activity];
              // Re-key first so pruning evicts the LEAST recently UPDATED ids
              // (a plain spread keeps an existing key at its original position
              // and can evict an actively-updated early id).
              const next = { ...prev };
              delete next[subagentId];
              next[subagentId] = nextEvents;
              return pruneSubagentIdMap(next);
            });
          }
        }
        break;
      }
      case "ui_request":
        openExtensionDialog(event as unknown as UiDialogRequest);
        break;
      case "ui_end":
        if (typeof event.id === "number" || typeof event.id === "string") endExtensionDialog(event.id);
        break;
      case "ui":
        handleExtensionUiFrame(event as unknown as UiPresentationFrame);
        break;
    }
  }, [addNotice, applyGoal, applySkillDiagnosticsSnapshot, applyThinking, applyLiveThinking, beginAuthoritativeModelSync, catchUp, clearLiveToolResults , clearRunError, connectEvents, endExtensionDialog, eventCoalescer, finishPromptWithoutStream, handleExtensionUiFrame, handleHostToolCall, handleHostUriRequest, loadSession, recordRunError, reloadActiveSessionHistory, mergeSubagents, onAgentEnd, openExtensionDialog, reconcileAgentState, refreshGoal, refreshLiveModelState, refreshSubagentRoster, resetSubagentActivityState, applyAuthoritativeModel, setLiveToolResult, setCompacting, surfaceQuotaOnStream, updateQueuedMessages, applyQueueStateSnapshot]);
  handleAgentEventRef.current = handleAgentEvent;


  const handleSend = useCallback(async (message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>, options?: PromptSendOptions): Promise<PromptSubmissionResult> => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length && !uploads?.length) return { status: "rejected" };
    if (bashRunningRef.current || editInFlightRef.current) {
      if (externalRunningRef.current) {
        addNotice({ type: "info", message: translate("agentSession.externallyRunning") });
      }
      return { status: "rejected" };
    }
    if (initialHydrationPendingRef.current) return { status: "rejected" };
    // Shell commands run during a turn too, as in omp's terminal: omp holds the
    // result back until a later prompt starts.
    const isBashCommand = !options?.promptOnly && !images?.length && !uploads?.length && trimmedMessage.startsWith("!");
    if (isBashCommand) {
      const isExcluded = trimmedMessage.startsWith("!!");
      const bashCmd = (isExcluded ? trimmedMessage.slice(2) : trimmedMessage.slice(1)).trim();
      if (!bashCmd) return { status: "rejected" };
      await executeBashRef.current?.(bashCmd, isExcluded);
      return { status: "accepted" };
    }
    if (agentRunningRef.current) return { status: "rejected" };
    const isSlashCommandPrompt = !images?.length && !uploads?.length && trimmedMessage.startsWith("/");
    // omp runs TUI-only commands such as `/guided-goal` nowhere but its own
    // terminal, so over RPC the text is sent as an ordinary prompt and the turn
    // looks like it obeyed. Say so once per name instead of staying silent
    // (#167). The prompt itself is still sent: the roster is not proof that the
    // command is unavailable, and the user may mean the literal text.
    if (isSlashCommandPrompt && isUnknownSlashCommand(trimmedMessage, knownSlashCommandNamesRef.current)) {
      const name = slashCommandName(trimmedMessage);
      if (name && !warnedSlashCommandsRef.current.has(name)) {
        warnedSlashCommandsRef.current.add(name);
        addNotice({ type: "warning", message: translate("agentSession.unknownSlashCommand", { name }) });
      }
    }

    // Programmatic callers bypass ChatInput's preflight. Validate before
    // optimistic state is created so a rejected route body cannot leave the
    // composer locked behind a phantom turn.
    const promptError = validateOutgoingPrompt(message, images ?? []);
    if (promptError) {
      addNotice({ type: "error", message: promptError });
      return { status: "rejected" };
    }

    // #403 message outbox: an existing session's send belongs to the outbox.
    // This browser stores it durably (the event-stream worker's IndexedDB, so
    // closing the tab or dying offline keeps it), and the web server delivers
    // it per-session FIFO when the session's host can take it — the run state
    // then starts from omp's own frames, not from this click. Two deliberate
    // bypasses stay on the direct path: a new chat (its first POST is what
    // mints the session id the entry would have to name) and a session whose
    // saved model needs an explicit rebind (the dialog flow below reacts to
    // the RPC error the direct send raises; an outbox entry cannot carry the
    // startup binding and would only surface a flat "Not sent" bubble).
    if (!isNew && session && !modelRestoreFailure) {
      const sid = sessionIdRef.current ?? session.id;
      // Sending addresses the live conversation: leaving a read-only branch
      // view first invalidates its fence and confirms the live thinking state.
      if (catchUp.view().leafId) {
        contextRequestSeqRef.current += 1;
        catchUp.select({ leafId: null, includePreCompaction: catchUp.view().includePreCompaction });
        branchRevisionRef.current += 1;
        void confirmBranchLiveThinking(sid, true);
      }
      const held = await holdMessage(sid, "prompt", message, images, uploads, uploadProofs);
      return held ? { status: "accepted" } : { status: "rejected" };
    }

    eventCoalescerRef.current?.reset();
    const promptRunId = promptRunIdRef.current + 1;

    const { userMsg, piImages } = buildOutgoingPrompt(message, images);
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    promptDispatchPendingRef.current = true;
    promptRunIdRef.current = promptRunId;
    agentRunningRef.current = true;
    lastFrameAtRef.current = Date.now();
    clearLiveToolResults();
    setAgentRunning(true);
    setTurnStarting(true);
    setAgentPhase(isSlashCommandPrompt ? { kind: "running_command" } : { kind: "waiting_model" });
    dispatch({ type: "start" });
    pendingScrollToUserRef.current = true;
    completionScrollAllowedRef.current = true;

    let sentSessionId: string | null = null;
    // The agent route degrades a prompt into omp's follow-up queue when a
    // web shell command (`!`) owns the session (another tab or device started
    // it, so this composer never saw a run). No turn starts then, and the
    // optimistic one must not sit there spinning.
    let queuedBehindShell = false;
    const finishQueuedBehindShell = (): void => {
      // omp accepted the text into its follow-up queue, so this turn never
      // started: drop the optimistic bubble (the queue chip omp publishes is
      // the message's home) without putting the text back into the composer,
      // and say where it went instead of failing.
      const optimisticKey = optimisticUserMessageKeyRef.current;
      if (optimisticKey) {
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          return last?.role === "user" && userMessageKey(last) === optimisticKey
            ? prev.slice(0, -1)
            : prev;
        });
      }
      optimisticUserMessageKeyRef.current = null;
      eventCoalescerRef.current?.reset();
      agentRunningRef.current = false;
      setAgentRunning(false);
      setTurnStarting(false);
      setAgentPhase(null);
      clearLiveToolResults();
      dispatch({ type: "end" });
      addNotice({ type: "info", message: translate("agentSession.queuedWhileShellRunning") });
    };
    setModelRestoreFailure(null);
    let recoveryKey = sessionIdRef.current ?? (pooled ? `new:pool:${newSessionPoolId}:${newSessionProjectId}` : newSessionCwd ? newChatDraftKey(newSessionCwd, newSessionHostId) : undefined);
    // Set just before the prompt goes out: a lost reply from any earlier command (get_state, set_model) ran no prompt.
    let promptIssued = false;
    try {
      if (isNew) {
        const selectedModel = newSessionModel;
        const existingSid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        const sid = existingSid ?? await ensureNewSession();

        if (sid) {
          sentSessionId = sid;
          // omp assigns the real id before the first prompt finishes. Promote
          // now so the sidebar can show this active session during streaming.
          promoteNewSession(1, message);
          if (onSessionCreated) recoveryKey = sid;
          if (selectedModel) {
            setPendingModel(selectedModel);
            if (existingSid) {
              await sendAgentCommand(sid, { type: "set_model", provider: selectedModel.provider, modelId: selectedModel.modelId });
            }
          }
          await ensureEventsConnected(sid);
          void refreshSubagentRoster(sid);
          promptIssued = true;
          queuedBehindShell = isQueuedWhileShellRunning(await sendAgentCommand(sid, {
            type: "prompt",
            message,
            ...(piImages?.length ? { images: piImages } : {}),
            ...(uploads?.length ? { uploads } : {}),
            ...(uploadProofs ? { uploadProofs } : {}),
          }));
        }
      } else if (session) {
        const sid = sessionIdRef.current ?? session.id;
        sentSessionId = sid;
        // A live event stream proves the web-owned wrapper is already running.
        // Reuse it and send immediately: a redundant get_state round-trip plus
        // tearing down/reopening SSE added avoidable latency to every hot turn.
        const streamIsLive =
          eventSourceSessionIdRef.current === sid &&
          eventSourceRef.current?.isOpen === true;
        if (!streamIsLive) {
          // Cold path: start/resume the wrapper before attaching the observer.
          await sendAgentCommand(sid, { type: "get_state" });
        }
        // As for a new chat above: the user may have switched chats during startup
        // (this instance unmounted, its stream wait settled "closed"). Their prompt
        // still goes out, with no stream or UI state left to set up.
        try {
          await ensureEventsConnected(sid);
        } catch (e) {
          if (hookAliveRef.current || !(e instanceof EventStreamConnectionError)) throw e;
        }
        if (hookAliveRef.current) {
          void refreshSubagentRoster(sid);
          void registerHostTools(sid);
          void registerHostUriSchemes(sid);
        }
        promptIssued = true;
        queuedBehindShell = isQueuedWhileShellRunning(await sendAgentCommand(sid, {
          type: "prompt",
          message,
          ...(piImages?.length ? { images: piImages } : {}),
          ...(uploads?.length ? { uploads } : {}),
          ...(uploadProofs ? { uploadProofs } : {}),
        }));
      }
      if (queuedBehindShell) { finishQueuedBehindShell(); return { status: "accepted" }; }
      if (isSlashCommandPrompt && sentSessionId) {
        void waitForPromptSettlement(sentSessionId, promptRunId);
      }
      return { status: "accepted" };
    } catch (e) {
      if (promptRunIdRef.current !== promptRunId) return { status: "superseded" };
      console.error("Failed to send message:", e);
      const errorCode = (e as Error & { code?: string })?.code;
      if (errorCode === "session_model_unavailable") {
        const failedModel = typeof (e as { failedModel?: unknown }).failedModel === "string"
          ? (e as { failedModel: string }).failedModel : null;
        setModelRestoreFailure(failedModel ? { model: failedModel } : { model: null });
        // The prompt was refused before the run; settle the UI like a stopped send.
        agentRunningRef.current = false;
        setAgentRunning(false);
        setTurnStarting(false);
        setAgentPhase(null);
        dispatch({ type: "end" });
        // The composer owns refused-send recovery; the model-restore dialog
        // keeps the draft, so nothing may be re-inserted here.
        return { status: "rejected", recoveryKey };
      }
      // A split resume is recoverable when the competing holder is another
      // (stale) OmpWeb instance rather than a live terminal run — the restart
      // action stops other local instances and re-wraps sessions, never a
      // terminal omp process. Recreate the wrapper and retry this prompt once.
      if (errorCode === "session_split" && sentSessionId) {
        try {
          const repair = await fetch("/api/omp-update", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "restart" }),
          });
          if (!repair.ok) throw new Error(`repair HTTP ${repair.status}`);
          await sendAgentCommand(sentSessionId, { type: "get_state" });
          await ensureEventsConnected(sentSessionId);
          void refreshSubagentRoster(sentSessionId);
          void registerHostTools(sentSessionId);
          void registerHostUriSchemes(sentSessionId);
          const repairPrompt = await sendAgentCommand(sentSessionId, {
            type: "prompt",
            message,
            ...(piImages?.length ? { images: piImages } : {}),
          });
          if (isQueuedWhileShellRunning(repairPrompt)) {
            finishQueuedBehindShell();
            return { status: "accepted" };
          }
          if (isSlashCommandPrompt) void waitForPromptSettlement(sentSessionId, promptRunId);
          return { status: "accepted" };
        } catch (repairError) {
          console.error("Automatic OMP repair failed:", repairError);
        }
      }
      // A send whose connection stopped (the host's link or this browser's
      // session socket) is toasted, not written into the chat: the failure
      // says nothing about the model, and the composer still holds the text
      // unless the send may have left before the connection stopped. A pooled
      // creation failure was already noticed by ensureNewSession — one toast,
      // not two.
      const alreadyReported = e instanceof Error && reportedCreationErrorsRef.current.has(e);
      const mayHaveRun = alreadyReported ? false : toastStoppedSend(e, promptIssued);
      if (!alreadyReported && mayHaveRun === null) {
        addNotice({
          type: "error",
          message: e instanceof EventStreamConnectionError
            ? e.message
            : translate("agentSession.sendFailed", { detail: e instanceof Error ? e.message : String(e) }),
        });
      }
      runHadContentRef.current = false;
      lastQuotaErrorRef.current = null;
      lastRunErrorRef.current = null;
      // The composer owns refused-send recovery (text, file contents and images)
      // using the draft key captured at submission, including after navigation.
      optimisticUserMessageKeyRef.current = null;
      agentRunningRef.current = false;
      setAgentRunning(false);
      setTurnStarting(false);
      setAgentPhase(null);
      dispatch({ type: "end" });
      return mayHaveRun ? { status: "accepted" } : { status: "rejected", recoveryKey: sessionIdRef.current ?? recoveryKey };
    } finally {
      // From here on the server knows about the run (or the send failed and
      // the catch settled the UI); reconcile may treat idle as authoritative.
      promptDispatchPendingRef.current = false;
    }
  }, [catchUp, confirmBranchLiveThinking, eventCoalescer, isNew, pooled, newSessionPoolId, newSessionProjectId, newSessionCwd, newSessionHostId, newSessionModel, session, ensureNewSession, ensureEventsConnected, promoteNewSession, onSessionCreated, waitForPromptSettlement, addNotice, modelRestoreFailure, refreshSubagentRoster, registerHostTools, registerHostUriSchemes, clearLiveToolResults, holdMessage]);

  /** Abort the running agent and send the message as a fresh prompt
   * (abort_and_prompt). Only valid mid-run; the old turn's agent_end is
   * consumed by the pending-interrupt guard so the new run keeps streaming. */
  const handleInterruptAndReply = useCallback(async (message: string, images?: AttachedImage[]): Promise<boolean> => {
    const trimmedMessage = message.trim();
    if (!trimmedMessage && !images?.length) return false;
    const sid = sessionIdRef.current;
    if (!sid || !agentRunningRef.current || editInFlightRef.current) return false;

    const promptError = validateOutgoingPrompt(message, images ?? []);
    if (promptError) {
      addNotice({ type: "error", message: promptError });
      return false;
    }

    const { userMsg, piImages: interruptPiImages } = buildOutgoingPrompt(message, images);
    setMessages((prev) => [...prev, userMsg]);
    optimisticUserMessageKeyRef.current = userMessageKey(userMsg);
    promptDispatchPendingRef.current = true;
    interruptReplyPendingRef.current = true;
    pendingScrollToUserRef.current = true;
    completionScrollAllowedRef.current = true;
    try {
      await ensureEventsConnected(sid);
      void refreshSubagentRoster(sid);
      await sendAgentCommand(sid, {
        type: "abort_and_prompt",
        message: trimmedMessage,
        ...(interruptPiImages?.length ? { images: interruptPiImages } : {}),
      });
      return true;
    } catch (e) {
      console.error("Failed to interrupt and reply:", e);
      interruptReplyPendingRef.current = false;
      const optimisticKey = optimisticUserMessageKeyRef.current;
      if (optimisticKey) {
        setMessages((prev) => {
          const last = prev[prev.length - 1];
          return last?.role === "user" && userMessageKey(last) === optimisticKey
            ? prev.slice(0, -1)
            : prev;
        });
      }
      optimisticUserMessageKeyRef.current = null;
      // The reply may be lost after the interrupt ran: the composer must not offer the text again (a resend would
      // interrupt the replacement turn), as in handleSend. Otherwise the interrupt never started: hand the text back.
      const mayHaveRun = toastStoppedSend(e);
      if (mayHaveRun === null) addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      if (mayHaveRun) return true;
      if (trimmedMessage) opts.chatInputRef?.current?.insertIfEmpty(trimmedMessage, { promptOnly: true });
      return false;
    } finally {
      promptDispatchPendingRef.current = false;
    }
  }, [addNotice, ensureEventsConnected, refreshSubagentRoster, opts.chatInputRef]);

  const executeBash = useCallback(async (command: string, excludeFromContext: boolean) => {
    if (bashRunningRef.current || editInFlightRef.current) return;
    // An externally held session has no RPC channel here (upstream #376 dropped
    // the agentRunning reject so `!` runs beside a live turn — but an external
    // run is not ours to run beside; spawning would fork the held file).
    if (externalRunningRef.current) {
      addNotice({ type: "info", message: translate("agentSession.externallyRunning") });
      return;
    }
    // Invalidate snapshots and recovery waiters from before this local command.
    bashRecoveryIdRef.current += 1;
    const inputText = `${excludeFromContext ? "!!" : "!"}${command}`;
    bashRunningRef.current = true;
    setPendingBash({ command, excludeFromContext });
    setBashRunning(true);
    const after = newestStampRef.current;
    try {
      const sid = sessionIdRef.current ?? session?.id ?? await ensureNewSession();
      if (!sid) throw new Error(translate("agentSession.shellSessionFailed"));
      const result = await sendAgentCommand<BashResultInfo>(sid, {
        type: "bash",
        command,
        excludeFromContext,
      });
      if (result?.deferred) {
        setHeldBash((prev) => [...prev, {
          command,
          after,
          message: {
            role: "bashExecution",
            command,
            output: result.output,
            exitCode: result.exitCode,
            cancelled: result.cancelled,
            truncated: result.truncated,
            timestamp: Date.now(),
          },
        }]);
      } else if (hookAliveRef.current && !agentRunningRef.current) {
        // Same abandonment rule as handleSend: navigating away mid-spawn must
        // not pull the fresh chat into this session's history. A run this tab
        // still shows as live reloads at its agent_end instead.
        await loadSession(sid);
        promoteNewSession(1, inputText);
      }
    } catch (e) {
      console.error("Failed to execute shell command:", e);
      // A stopped connection may have delivered the command: it toasts and the composer does not offer it again.
      const alreadyReported = e instanceof Error && reportedCreationErrorsRef.current.has(e);
      const mayHaveRun = alreadyReported ? false : toastStoppedSend(e);
      if (!alreadyReported && mayHaveRun === null) addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      if (!mayHaveRun) opts.chatInputRef?.current?.insertIfEmpty(inputText);
    } finally {
      bashRunningRef.current = false;
      setPendingBash(null);
      setBashRunning(false);
    }
  }, [addNotice, ensureNewSession, loadSession, opts.chatInputRef, promoteNewSession, session]);
  executeBashRef.current = executeBash;

  const withdrawAndAbort = useCallback(async (sid: string, onAbortSent: () => void) => {
    // Captured at the click: no abort below may reach a run that started
    // since (this client's next prompt or another device's).
    const runId = promptRunIdRef.current;
    const runsEnded = runsEndedRef.current;
    // A run the user stopped has no answer by design: the terminal path must
    // not report it as a failed stop.
    runHadContentRef.current = true;
    const sameRun = () => promptRunIdRef.current === runId && runsEndedRef.current === runsEnded;
    // Like the TUI's Esc, omp takes every pending user message back and then
    // aborts, in one step: it also catches a steer this client's queue
    // snapshot does not list yet, or one the run already claimed but never
    // recorded, which a removal by text cannot reach and which omp would
    // otherwise run as a new turn right after the abort. The texts and images
    // return to this session's draft (omp drops the images from a response
    // over its transport limit). Known window: they exist only in the
    // response until the abort finishes, so a reload during a slow abort
    // loses them.
    type RestoredQueue = { steering?: Array<{ text?: unknown; images?: unknown[] }>; followUp?: Array<{ text?: unknown; images?: unknown[] }> };
    let restoredQueue: RestoredQueue | null | undefined;
    let unsupported = false;
    let failures = 0;
    // A failure after omp already withdrew would lose the texts on the
    // per-entry path (the queue is empty by then). Retrying the same command
    // is safe instead: omp returns whatever is still queued.
    for (let attempt = 0; attempt < 2 && restoredQueue === undefined && !unsupported && (attempt === 0 || sameRun()); attempt++) {
      try {
        restoredQueue = (await sendAgentCommand<RestoredQueue>(sid, { type: "abort_and_restore_queue" })) ?? null;
      } catch (error) {
        // Fragile gate: omp's raw text reaches us only because the route's
        // `rpc_command_failed` code has no `errors.rpc_command_failed` key in
        // the dictionaries, so formatApiError (lib/i18n/api-error.ts) passes
        // it through untranslated. Localizing that code would silently stop
        // this fallback from firing on omp without the command.
        unsupported = error instanceof Error && error.message.includes("Unknown command");
        if (!unsupported) failures += 1;
      }
    }
    if (!unsupported) {
      const steering = Array.isArray(restoredQueue?.steering) ? restoredQueue.steering : [];
      const followUp = Array.isArray(restoredQueue?.followUp) ? restoredQueue.followUp : [];
      const entries = [...steering, ...followUp];
      const texts = entries
        // An image-only message comes back as omp's "[Image]" chip label,
        // which is not text to put back; a literal "[Image]" without images is.
        .filter((entry) => !(entry.text === "[Image]" && Array.isArray(entry.images) && entry.images.length > 0))
        .map((entry) => entry.text)
        .filter((text): text is string => typeof text === "string" && text.length > 0);
      const images = entries.flatMap((entry) => toDraftImages(entry.images));
      if (texts.length > 0 || images.length > 0) recoverDraft(sid, { text: texts.join("\n\n"), images, promptOnly: true });
      // A failed attempt may have withdrawn messages whose texts were in the
      // lost response; say so unless the retry brought texts back.
      if (failures > 0 && texts.length === 0 && hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "warning", message: translate("agentSession.queueRestoreUncertain") });
      }
      return;
    }
    // omp before abort_and_restore_queue: take pending messages back out of
    // omp BEFORE the abort: omp runs a queued steer as soon as an abort lands
    // (and keeps a follow-up for after the next reply, #130). A message the
    // model already took (removed: false) lands in the transcript instead. A
    // steer whose send has not reached omp's queue snapshot yet is not withdrawn.
    const pending = queuedMessagesRef.current;
    const entries = [
      ...pending.steering.map((text) => ({ text, queue: "steering" as const })),
      ...pending.followUp.map((text) => ({ text, queue: "followUp" as const })),
    ];
    const removed: boolean[] = [];
    const restored: boolean[] = [];
    let recoveredBlock = "";
    let failed = false;
    // Recover confirmed withdrawals in queue order. A later batch rewrites the
    // earlier block in order while the draft still starts with it.
    const recoverWithdrawn = () => {
      const fresh = entries.filter((_, i) => removed[i] && !restored[i]).map((entry) => entry.text);
      if (fresh.length === 0) return;
      entries.forEach((_, i) => { if (removed[i]) restored[i] = true; });
      const block = entries.filter((_, i) => restored[i]).map((entry) => entry.text).join("\n\n");
      recoverDraft(sid, { text: block, replace: recoveredBlock ? { lead: recoveredBlock, fallback: fresh.join("\n\n") } : undefined, promptOnly: true });
      recoveredBlock = block;
    };
    const removals = Promise.all(entries.map(async (entry, i) => {
      // A promotion that landed after this snapshot moved the message into
      // steering (removal from steering never moves it back): try both.
      const queues = entry.queue === "followUp" ? ["followUp", "steering"] as const : ["steering"] as const;
      try {
        for (const queue of queues) {
          // A late refusal must not reach into a newer run's steering queue.
          if (queue === "steering" && entry.queue === "followUp"
            && (promptRunIdRef.current !== runId || runsEndedRef.current !== runsEnded)) return;
          const result = await sendAgentCommand<{ removed: boolean }>(sid, { type: "remove_queued_message", message: entry.text, queue });
          if (result?.removed === true) {
            removed[i] = true;
            return;
          }
        }
      } catch (error) {
        console.error("Failed to withdraw queued message:", error);
        failed = true;
      }
    }));
    // A slow removal must not hold Stop hostage; late answers still recover
    // text. (Executor form: the ES2024 resolver helper is missing in Safari < 17.4.)
    let clearDeadline = () => {};
    await Promise.race([removals, new Promise((resolve) => {
      const timer = setTimeout(resolve, WITHDRAW_BEFORE_ABORT_MS);
      clearDeadline = () => clearTimeout(timer);
    })]);
    clearDeadline();
    // Text omp already gave back must survive a reload while a slower
    // removal is still pending.
    recoverWithdrawn();
    // The targeted run may have ended during the wait and another prompt
    // (this client's or another device's) started: this Stop is not for it.
    if (sameRun()) {
      try {
        await sendAgentCommand(sid, { type: "abort" });
      } catch (e) {
        console.error("Failed to abort:", e);
      }
    }
    // From here only late recovery remains: a new run's Stop must not wait on it.
    onAbortSent();
    await removals;
    recoverWithdrawn();
    if (failed && hookAliveRef.current && sessionIdRef.current === sid) {
      addNotice({ type: "warning", message: translate("agentSession.queueDiscardFailed") });
    }
  }, [addNotice]);

  // Button, Esc, and the global shortcut can all fire while a withdrawal is
  // in flight: one Stop at a time, or two recoveries interleave their text.
  // The guard covers withdrawal and abort only; late recovery of a stalled
  // removal must not swallow the Stop of a run that starts afterwards.
  const stopInFlightRef = useRef<Promise<void> | null>(null);
  const handleAbort = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    // Externally-running sessions have no RPC channel in this server's
    // registry: an abort would either fail or spawn a fresh child against a
    // file the external process owns. Surface the notice instead (same as
    // sending a prompt while externally running).
    if (rejectIfExternallyRunning()) return;
    // As omp's Esc: a running turn is stopped first; a `!` command beside it keeps running.
    if (bashRunningRef.current && !agentRunningRef.current) {
      try {
        await sendAgentCommand(sid, { type: "abort_bash" });
      } catch (e) {
        console.error("Failed to abort bash:", e);
        toast.error(translate("chatInput.abortFailed"));
      }
      return;
    }
    eventCoalescerRef.current?.reset();
    if (stopInFlightRef.current) return stopInFlightRef.current;
    // An older Stop never clears a newer one's guard.
    const release = () => { if (stopInFlightRef.current === stop) stopInFlightRef.current = null; };
    const stop: Promise<void> = withdrawAndAbort(sid, release).finally(release);
    stopInFlightRef.current = stop;
    return stop;
  }, [rejectIfExternallyRunning, withdrawAndAbort]);

  const handleEdit = useCallback(async (entryId: string, content: string): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!hookAliveRef.current || !sid || isNew || !entryId || initialHydrationPendingRef.current
      || bashRunningRef.current || agentRunningRef.current || isCompactingRef.current
      || forkInFlightRef.current || editInFlightRef.current) return false;
    const edit = { sessionId: sid, pendingHistoryChange: null as AgentEvent | null };
    editInFlightRef.current = edit;
    editGenRef.current += 1;
    setEditingEntryId(entryId);
    contextRequestSeqRef.current += 1;
    const isCurrent = () => hookAliveRef.current && sessionIdRef.current === edit.sessionId && editInFlightRef.current === edit;
    try {
      const result = await sendAgentCommand<{ cancelled: boolean; leafId: string | null; sessionId: string }>(sid, {
        type: "edit_message",
        entryId,
      });
      if (!isCurrent()) return false;
      if (!result || typeof result.sessionId !== "string" || !result.sessionId
        || typeof result.cancelled !== "boolean" || (result.leafId !== null && typeof result.leafId !== "string")) {
        throw new Error(translate("agentSession.commandFailed"));
      }
      if (result.cancelled) return false;
      // The backend accepts a changed id only through its native ownership-move
      // registry; a genuine session switch fails there. Never infer movement
      // from a history echo or a change of the user's selected session.
      const moved = result.sessionId !== sid;
      edit.sessionId = result.sessionId;
      sessionIdRef.current = result.sessionId;
      if (typeof result.leafId === "string") {
        let handled = handledEditHistoryRef.current;
        if (moved && handled?.sessionId === sid) handled.sessionId = edit.sessionId;
        if (!handled || handled.sessionId !== edit.sessionId) {
          handled = { sessionId: edit.sessionId, leafIds: new Set<string>() };
          handledEditHistoryRef.current = handled;
        }
        // Record before reloading: an echo during or after that reload must
        // not reset a later branch selection, optimistic prompt, or live turn.
        handled.leafIds.add(result.leafId);
        if (handled.leafIds.size > MAX_HANDLED_EDIT_HISTORY_MARKERS) {
          const oldest = handled.leafIds.values().next().value;
          if (oldest !== undefined) handled.leafIds.delete(oldest);
        }
        if (edit.pendingHistoryChange?.leafId === result.leafId) edit.pendingHistoryChange = null;
      }
      if (moved) void connectEvents(edit.sessionId);
      const loaded = await reloadActiveSessionHistory(edit.sessionId);
      if (!isCurrent()) return false;
      if (moved) {
        // Snapshot after the reload: typing and attachments added while it
        // awaited still belong to this edit's composer. Its identity changes
        // without remounting; only a confirmed history load may seed edit text.
        const draft = getDraft(sid) ?? { value: "", images: [], files: [] };
        const destination = getDraft(edit.sessionId);
        const value = destination ? mergeRecoveredText(destination.value, { text: draft.value }) : draft.value;
        // Free the source slot before inserting an absent target: moving a
        // draft at capacity must not evict an unrelated conversation's draft.
        clearDraft(sid);
        // Model text prefilled into an empty merged draft is model input even when it starts with `!` (its images are not restored).
        const prefilled = loaded && !value.trim() && content.trim() !== "";
        setDraft(edit.sessionId, {
          value: loaded && !value.trim() ? content : value,
          images: destination ? [...draft.images, ...destination.images] : draft.images,
          files: destination ? [...draft.files, ...destination.files] : draft.files,
          ...((prefilled || draft.promptOnly || destination?.promptOnly) ? { promptOnly: true } : {}),
          // The same upload may sit in both drafts (an id is one file): keep its first occurrence.
          uploads: destination
            ? [...(draft.uploads ?? []), ...(destination.uploads ?? [])].filter((upload, at, all) => all.findIndex((other) => other.id === upload.id) === at)
            : draft.uploads,
        });
        onSessionMoved?.(sid, edit.sessionId, draft);
      }
      if (!loaded) throw new Error(translate("agentSession.commandFailed"));
      // A moved composer adopts the merged target snapshot during its identity
      // transition; writing through the old ref could overwrite target text.
      if (!moved) opts.chatInputRef?.current?.insertIfEmpty(content, { promptOnly: true });
      return true;
    } catch (error) {
      if (isCurrent()) {
        addNotice({ type: "error", message: error instanceof Error ? error.message : translate("agentSession.commandFailed") });
      }
      return false;
    } finally {
      if (editInFlightRef.current === edit) {
        editInFlightRef.current = null;
        if (hookAliveRef.current) {
          setEditingEntryId(null);
          if (sessionIdRef.current === edit.sessionId) {
            // A cancelled/failed edit has no own marker; a distinct event must
            // still refresh the active history once this owner releases it.
            if (edit.pendingHistoryChange) handleAgentEventRef.current?.(edit.pendingHistoryChange);
          }
        }
      }
    }
  }, [addNotice, connectEvents, isNew, onSessionMoved, opts.chatInputRef, reloadActiveSessionHistory]);

  // editPrompt: omp's `branch` drops the chosen user prompt from the fork and
  // returns its text — put it in the fork's composer (edit-and-resend).
  const handleFork = useCallback(async (entryId: string, editPrompt: boolean) => {
    if (bashRunningRef.current || forkInFlightRef.current || editInFlightRef.current) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    forkInFlightRef.current = true;
    setForkingEntryId(entryId);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string; text?: string }>(sid, {
        type: "fork",
        entryId,
      });
      const { cancelled, newSessionId, text } = result ?? {};
      if (!cancelled && newSessionId) {
        if (editPrompt && text) setDraft(newSessionId, { value: text, images: [], files: [], promptOnly: true });
        // The forked child keeps its spawn flags: carry the advisor choice to
        // the new id, or the toggle flips off on switch and the next prompt
        // respawns the fork without --advisor.
        if (advisorEnabled) {
          setSessionAdvisorSpawn(newSessionId, true);
          try {
            localStorage.setItem(`omp-advisor-enabled:${newSessionId}`, "true");
          } catch {
            // In-memory registry still applies for this page load.
          }
        }
        // Same for the spawn toolset: the fork keeps the parent's tools.
        if (sessionToolPreset) setSessionToolPreset(newSessionId, sessionToolPreset);
        onSessionForked?.(newSessionId);
      }
    } catch (e) {
      console.error("Fork failed:", e);
    } finally {
      forkInFlightRef.current = false;
      setForkingEntryId(null);
    }
  }, [advisorEnabled, sessionToolPreset, onSessionForked]);

  const handleLeafChange = useCallback(async (leafId: string | null) => {
    if (bashRunningRef.current || agentRunningRef.current || editInFlightRef.current) return;
    atLivePositionRef.current = leafId === null;
    setActiveLeafId(leafId);
    const sid = sessionIdRef.current;
    if (!sid) return;
    await loadContext(sid, leafId, false, true);
  }, [loadContext]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (rejectIfExternallyRunning()) return;
    // No re-entry guard: a newer pick simply supersedes the one in flight, and
    // only the newest one's outcome is shown (see modelPickSeqRef).
    const selected = { provider, modelId };
    if (isNew) {
      setNewSessionModel(selected);
      setPendingModel(selected);
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      // Any newer switch supersedes an in-flight pick's rollback/refresh.
      modelPickSeqRef.current += 1;
      setModelSwitchesPending((count) => count + 1);
      try {
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
        // A spawned new session reports /slow support per model.
        await refreshLiveModelState(sid);
      } catch (e) {
        // The pick never reached omp: the composer keeps the chosen model as the
        // new session's intended model (it applies when the session starts) and
        // the notice explains why the running model may differ.
        console.error("Failed to set model:", e);
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      } finally {
        setModelSwitchesPending((count) => count - 1);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid) return;
    const pick = ++modelPickSeqRef.current;
    setModelSwitchesPending((count) => count + 1);
    try {
      // Show the pick at once: set_model may wait for omp to start.
      setCurrentModelOverride(selected);
      await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      await refreshLiveModelState(sid);
    } catch (e) {
      // A cold-start failure (e.g. an unrestorable saved model, #277) must not
      // keep claiming the new model: drop the optimistic pick unless a newer
      // one replaced it, and explain why in a notice. The override is only ever
      // dropped for this exact pick, so a newer successful switch survives.
      setCurrentModelOverride((cur) => (cur === selected ? null : cur));
      console.error("Failed to set model:", e);
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      // The cached live model can predate an earlier successful pick whose
      // refresh this pick superseded: re-read what omp runs. Only for the
      // latest pick; a newer one's optimistic display would be cleared.
      if (pick === modelPickSeqRef.current) await refreshLiveModelState(sid);
    } finally {
      setModelSwitchesPending((count) => count - 1);
    }
  }, [addNotice, isNew, refreshLiveModelState, rejectIfExternallyRunning, setNewSessionModel]);

  const handleFastModeChange = useCallback(async (enabled: boolean) => {
    if (rejectIfExternallyRunning()) return;
    // A brand-new session has no runtime yet: the model picker updates local
    // state (so the Fast button appears), but set_fast_mode is a live-process
    // command — without spawning the session the click silently no-ops.
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current ?? await ensureNewSession();
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ enabled?: boolean; active?: boolean }>(sid, { type: "set_fast_mode", enabled });
      setFastModeEnabled(result?.enabled ?? enabled);
      setFastModeActive(result?.active);
      void refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to change Fast mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, ensureNewSession, refreshLiveModelState, rejectIfExternallyRunning]);

  const handleSlowModeChange = useCallback(async (enabled: boolean) => {
    if (rejectIfExternallyRunning()) return;
    // The toggle only renders from live get_state, so a session always exists.
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      const result = await sendAgentCommand<{ enabled?: boolean }>(sid, { type: "set_slow_mode", enabled });
      setSlowModeEnabled(result?.enabled ?? enabled);
      void refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to change Slow mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, rejectIfExternallyRunning, refreshLiveModelState]);

  /** Restart a session whose saved model could not be restored: bind the
   * spawn to the chosen model (omp's `--model` semantics), or force past
   * the pre-flight and let omp itself decide. */
  const handleModelRestore = useCallback(async (override?: { provider: string; modelId: string }, force = false): Promise<boolean> => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    setModelRestoreFailure(null);
    try {
      await sendAgentCommand(sid, {
        type: "get_state",
        ...(override ? { startup: { modelOverride: override } } : force ? { startup: { forceModelCheck: true } } : {}),
      });
      if (override) {
        // Persist the replacement as the session's saved model (omp records a
        // `model_change` entry on a real switch): `--model` only binds the
        // live run, so without this every later cold start fails closed and
        // re-asks. A failed persist still leaves this run correctly bound.
        await sendAgentCommand(sid, { type: "set_model", provider: override.provider, modelId: override.modelId }).catch(() => {});
      }
      await ensureEventsConnected(sid);
      void refreshSubagentRoster(sid);
      return true;
    } catch (error) {
      console.error("Failed to restart the session with another model:", error);
      const errorCode = (error as Error & { code?: string })?.code;
      if (errorCode === "session_model_unavailable") {
        const data = (error as Error & { data?: { model?: unknown } }).data;
        setModelRestoreFailure({ model: typeof data?.model === "string" ? data.model : null });
      } else {
        addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
      return false;
    }
  }, [addNotice, ensureEventsConnected, refreshSubagentRoster]);

  /** Toggle automatic retry for transient model failures. */
  const handleAutoRetryChange = useCallback(async (enabled: boolean) => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setAutoRetryEnabled(enabled);
    try {
      await sendAgentCommand(sid, { type: "set_auto_retry", enabled });
    } catch (error) {
      setAutoRetryEnabled((current) => (current === enabled ? !enabled : current));
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  const setSkillStartupDiagnostics = useCallback(async (enabled: boolean): Promise<SkillDiagnosticsSnapshot> => {
    if (typeof enabled !== "boolean") throw new Error("Skill startup diagnostics enabled must be a boolean");
    const sid = sessionIdRef.current;
    if (!sid) throw new Error("Skill diagnostics require an active session");
    const revision = ++skillDiagnosticsSeqRef.current;
    const result = await sendAgentCommand<unknown>(sid, { type: "set_skill_startup_diagnostics", enabled });
    if (!hookAliveRef.current || sessionIdRef.current !== sid) throw new Error("Skill diagnostics request became stale");
    const snapshot = parseSkillDiagnosticsSnapshot(result);
    if (!snapshot) throw new Error("Skill diagnostics are unavailable for this session");
    // OMP emits its update frame before answering, so a newer frame or snapshot can
    // already own the view. The setting was still saved: report what is current
    // instead of failing, and never roll the view back to this older reply.
    if (revision <= skillDiagnosticsAppliedSeqRef.current) {
      const current = skillDiagnosticsRef.current;
      if (!current) throw new Error("Skill diagnostics are unavailable for this session");
      return current;
    }
    publishSkillDiagnostics(revision, snapshot);
    return snapshot;
  }, [publishSkillDiagnostics]);

  /** Change how steering interrupts the running agent (immediate vs wait). */
  const handleInterruptModeChange = useCallback(async (mode: "immediate" | "wait") => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setInterruptMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_interrupt_mode", mode });
    } catch (error) {
      console.error("Failed to change interrupt mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Toggle automatic context compaction on the live session. */
  const handleAutoCompactionChange = useCallback(async (enabled: boolean) => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setAutoCompactionEnabled(enabled);
    try {
      await sendAgentCommand(sid, { type: "set_auto_compaction", enabled });
    } catch (error) {
      console.error("Failed to change auto-compaction:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Change how queued steering messages are delivered (all at once / one at a time). */
  const handleSteeringModeChange = useCallback(async (mode: "all" | "one-at-a-time") => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setSteeringMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_steering_mode", mode });
    } catch (error) {
      console.error("Failed to change steering mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Change how queued follow-up messages are delivered. */
  const handleFollowUpModeChange = useCallback(async (mode: "all" | "one-at-a-time") => {
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    setFollowUpMode(mode);
    try {
      await sendAgentCommand(sid, { type: "set_follow_up_mode", mode });
    } catch (error) {
      console.error("Failed to change follow-up mode:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  /** Cycle to the next available model (⌘/Ctrl+Alt+M). */
  const handleCycleModel = useCallback(async () => {
    if (rejectIfExternallyRunning()) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    // The cycle changes the runtime model behind a pick's back: an in-flight
    // pick must not refresh or roll back on top of the cycled result.
    modelPickSeqRef.current += 1;
    try {
      await sendAgentCommand(sid, { type: "cycle_model" });
      void refreshLiveModelState(sid);
    } catch (error) {
      console.error("Failed to cycle model:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, refreshLiveModelState, rejectIfExternallyRunning]);

  // Hotkeys and picker commits share delivery, ownership and read-back rules.
  const changeThinking = useCallback(async (level?: ThinkingLevelOption) => {
    if (rejectIfExternallyRunning()) return;
    if (catchUp.view().leafId !== null || ensuringNewSessionRef.current || thinkingPendingRef.current || branchConfirmationRef.current !== null) return;
    const sid = sessionIdRef.current;
    if (!sid) {
      if (level !== undefined) setThinkingLevel(level);
      return;
    }
    if (level !== undefined && configuredThinkingLevel === level) return;
    const branch = branchRevisionRef.current;
    const current = () => hookAliveRef.current && sessionIdRef.current === sid && branchRevisionRef.current === branch;
    thinkingPendingRef.current = true;
    setThinkingLevelPending(true);
    thinkingModeSeqRef.current += 1;
    authoritativeModelSeqRef.current += 1;
    modelCommandPendingRef.current += 1;
    try {
      try {
        await sendAgentCommand(sid, level === undefined ? { type: "cycle_thinking_level" } : { type: "set_thinking_level", level });
      } catch (error) {
        if (!current()) return;
        if (!thinkingDeliveryUnknown(error)) {
          addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
          return;
        }
        addNotice({ type: "warning", message: translate("agentSession.thinkingChangeUnconfirmed") });
      }
      if (current()) await refreshLiveModelState(sid, true);
    } finally {
      modelCommandPendingRef.current -= 1;
      thinkingPendingRef.current = false;
      if (hookAliveRef.current) setThinkingLevelPending(false);
    }
  }, [addNotice, catchUp, configuredThinkingLevel, refreshLiveModelState, rejectIfExternallyRunning]);
  const handleCycleThinkingLevel = useCallback(() => changeThinking(), [changeThinking]);

  /** Stop an in-progress automatic retry from the retry banner. */
  const handleAbortRetry = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    setRetryInfo(null);
    try {
      await sendAgentCommand(sid, { type: "abort_retry" });
    } catch (error) {
      console.error("Failed to abort retry:", error);
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice]);

  const handleHandoff = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompactingRef.current || agentRunningRef.current || bashRunningRef.current || editInFlightRef.current) return;
    try {
      await sendAgentCommand(sid, { type: "handoff" });
      await loadSession(sid, true);
      void refreshLiveModelState(sid);
    } catch (error) {
      addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [addNotice, loadSession, refreshLiveModelState]);

  const handleCompact = useCallback(async () => {
    if (rejectIfExternallyRunning()) return;
    const sid = sessionIdRef.current;
    if (!sid || isCompactingRef.current || isCompacting || editInFlightRef.current) return;
    beginLocalCompaction();
    setCompactError(null);
    setCompactResult(null);
    try {
      const result = await sendAgentCommand<CompactCommandResult>(sid, { type: "compact" });
      setCompactResult(readCompactResult(result, "manual"));
      await loadSession(sid, true, true);
      void refreshLiveModelState(sid);
    } catch (e) {
      setCompactError(e instanceof Error ? e.message : String(e));
      setCompactResult(null);
    } finally {
      endLocalCompaction();
    }
  }, [beginLocalCompaction, endLocalCompaction, isCompacting, loadSession, refreshLiveModelState, rejectIfExternallyRunning]);

  // A remote workspace's path means nothing on this machine: its models come from the global list.
  const remoteWorkspace = session ? remoteHostId(session.hostId) !== undefined : newSessionHostId !== undefined;
  const loadModels = useCallback(async (signal?: AbortSignal) => {
    setModelsLoading(true);
    try {
      const modelCwd = remoteWorkspace ? "" : newSessionCwd ?? session?.cwd ?? "";
      const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
      const res = await fetch(modelsUrl, { cache: "no-store", ...(signal ? { signal } : {}) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as ModelsResponse;
      // Keep the object identity while the mapping is unchanged: every new
      // modelNames object fails every MessageView memo comparator and
      // re-renders the whole committed transcript (loadModels re-runs during
      // runs via refreshLiveModelState / modelsRefreshKey).
      setModelNames((prev) => {
        const next = d.models ?? {};
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(next);
        if (prevKeys.length !== nextKeys.length) return next;
        for (const key of nextKeys) if (prev[key] !== next[key]) return next;
        return prev;
      });
      setModelError(d.modelError ?? null);
      setModelThinkingLevels(d.thinkingLevels ?? {});
      setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
      const nextModelList = d.modelList ?? [];
      setModelList(nextModelList);
      if (isNew) {
        const match = d.defaultModel
          ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
          : undefined;
        const displayModel = match ?? nextModelList[0];
        setNewSessionDefaultModel(displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null);
      }
    } catch (e) {
      // Surface fetch/parse failures instead of silently rendering an empty
      // model list with no error state.
      if (!signal?.aborted) setModelError(e instanceof Error ? e.message : String(e));
    } finally {
      setModelsLoading(false);
    }
  }, [isNew, newSessionCwd, remoteWorkspace, session?.cwd]);

  /** Ask a side question, or a follow-up in `recordId`'s topic. It runs beside
   * any main turn and never enters the transcript. False = refused (toasted),
   * or the chat was left meanwhile: its composer must not clear a draft that
   * now belongs to wherever the user went (e.g. the shared new-chat key). */
  const askBtw = useCallback(async (question: string, recordId?: string): Promise<boolean> => {
    if (btwAskPendingRef.current) return false;
    btwAskPendingRef.current = true;
    try {
      const sid = sessionIdRef.current ?? await ensureNewSession();
      if (!sid) {
        toast.error(translate("agentSession.noActiveSession"));
        return false;
      }
      // Spawning a fresh chat takes seconds: the user may have left it. The
      // question is still asked (omp keeps the answer in the session's BTW
      // history), but an unmounted chat must not attach a stream (its cleanup
      // already ran, so it would leak) nor promote itself — as in handleSend.
      const ownerGone = !hookAliveRef.current;
      // The event route is observer-only: start the wrapper and attach before
      // asking, so the first deltas are not missed.
      if (!ownerGone && eventSourceRef.current?.isOpen !== true) {
        await sendAgentCommand(sid, { type: "get_state" });
        await ensureEventsConnected(sid);
      }
      const accepted = await sendBtw(sid, question, recordId);
      const ownerCurrent = hookAliveRef.current && sessionIdRef.current === sid;
      // omp wrote the session to disk to ask: leave the unsaved new-chat view
      // (URL, sidebar) like a first prompt does. No-op for existing sessions.
      if (accepted && ownerCurrent) promoteNewSession();
      return ownerCurrent;
    } catch (error) {
      if (!(error instanceof Error && reportedCreationErrorsRef.current.has(error))) toastBtwError(error);
      return false;
    } finally {
      btwAskPendingRef.current = false;
    }
  }, [ensureEventsConnected, ensureNewSession, promoteNewSession, sendBtw]);

  const handleBuiltinSlashCommand = useCallback(async (text: string, images?: AttachedImage[]): Promise<BuiltinSlashCommandResult> => {
    if (editInFlightRef.current) return { handled: true, retainInput: true };
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats") {
        addNotice({ type: "success", message: result.message ?? translate("agentSession.commandCompleted") });
      }
      return result;
    };

    let ownsCompaction = false;
    try {
      const sid = sessionIdRef.current ?? await ensureNewSession();
      switch (commandName) {
        case "compact": {
          if (!sid || isCompactingRef.current || isCompacting) return complete({ handled: true, error: translate("agentSession.noSessionToCompact") });
          ownsCompaction = true;
          beginLocalCompaction();
          setCompactError(null);
          setCompactResult(null);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          await loadSession(sid, true, true);
          // loadSession resolves to null unless state was requested, so promote
          // unconditionally — promoteNewSession no-ops for existing sessions and
          // is idempotent via newSessionPromotedRef.
          promoteNewSession();
          return complete({ handled: true, message: translate("agentSession.compactedContext") });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noSessionToReload") });
          // Queued prompts live only inside the live worker: reload restarts it
          // and the queue is gone with it. Hand the texts back to the composer
          // (the wedged-run watchdog points users at /reload to recover).
          const queued = queuedMessagesRef.current;
          const queuedTexts = [...queued.steering, ...queued.followUp].filter((text) => typeof text === "string" && text.trim().length > 0);
          await sendAgentCommand(sid, { type: "reload" });
          if (queuedTexts.length > 0) recoverDraft(sid, { text: queuedTexts.join("\n\n"), images: [] });
          await Promise.all([
            loadSession(sid, false, true),
            loadSlashCommands(),
            loadModels(),
          ]);
          return complete({ handled: true, message: translate("agentSession.reloadedResources") });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noSessionToName") });
          if (!args) return complete({ handled: true, error: translate("agentSession.nameUsage") });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          await loadSession(sid);
          promoteNewSession();
          return complete({ handled: true, message: translate("agentSession.sessionRenamed", { name: args }) });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          opts.chatInputRef?.current?.openSessionInfo();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "btw": {
          // `/btw` alone opens the history; with a question it asks one.
          if (!args) {
            if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
            void openBtwHistory(sid);
            return { handled: true };
          }
          return await askBtw(args) ? { handled: true } : { handled: true, retainInput: true };
        }

        case "copy": {
          if (!sid) return complete({ handled: true, error: translate("agentSession.noActiveSession") });
          const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
          const textToCopy = data?.text ?? "";
          if (!textToCopy) return complete({ handled: true, error: translate("agentSession.noMessageToCopy") });
          await navigator.clipboard.writeText(textToCopy);
          return complete({ handled: true, message: translate("agentSession.copiedLastMessage") });
        }

        default: {
          // Web-native prompt commands (/goal, /plan, ...). omp's same-named
          // builtins are TUI-only and never execute over RPC, so the palette
          // shows these instead (CLIENT_BUILTIN_COMMAND_NAMES drops omp's
          // copies). handleSend runs the full prompt pipeline — optimistic
          // bubble, running state, settlement — with the expanded text.
          // /advisor is gated on the per-chat composer toggle: refuse with a
          // pointer to that toggle while the advisor is disabled.
          if (commandName === "advisor" && !advisorEnabled) {
            return complete({ handled: true, error: translate("agentSession.advisorDisabled") });
          }
          const expansion = expandWebSlashCommand(text);
          if (expansion.kind === "not-web") return { handled: false };
          if (expansion.kind === "usage-error") {
            // error keeps the user's text in the input so they can append args.
            return complete({
              handled: true,
              error: translate("agentSession.commandRequiresArgs", {
                command: expansion.command,
                usage: translate(expansion.argumentHintKey),
              }),
            });
          }
          if (commandName === "plan") setActivePlan({ objective: args });
          // Prompt-composing commands send through the normal pipeline with
          // the composer's attachments: `/goal …` with an attached file must
          // both carry the images and set its marker below.
          const sent = await handleSend(expansion.prompt, images);
          if (sent.status !== "accepted") {
            if (commandName === "plan") setActivePlan(null);
            return { handled: true, retainInput: true };
          }
          if (commandName === "goal") {
            const goal = createActiveGoal(args);
            setActiveGoal(goal);
            const activeSessionId = sessionIdRef.current;
            if (activeSessionId) sessionStorage.setItem(`omp-web:goal:${activeSessionId}`, JSON.stringify(goal));
            // Web /goal stays PASSIVE (a marker + the prefixed instruction in
            // the first prompt): it costs no tokens and the model follows it
            // on its own. The native tracked goal (continuation loop, budget,
            // tracker) is opt-in via the row's "Track natively" control —
            // never armed implicitly behind the user's back.
          }
          return { handled: true };
        }
      }
    } catch (e) {
      if (e instanceof Error && reportedCreationErrorsRef.current.has(e)) return { handled: true, error: e.message };
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (ownsCompaction) {
        endLocalCompaction();
      }
    }
  }, [addNotice, advisorEnabled, applyGoal, askBtw, beginLocalCompaction, endLocalCompaction, ensureNewSession, handleSend, isCompacting, loadModels, loadSession, loadSlashCommands, openBtwHistory, promoteNewSession, opts.chatInputRef]);

  // Queued (undelivered) messages live in the queue panel only; the chat gets
  // the real user message when pi delivers it (user message_end event). An
  // optimistic chat bubble here would duplicate the queue panel and turn into
  // a ghost message if the queue is recalled.
  const handleSteer = useCallback(async (message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => {
    if (rejectIfExternallyRunning()) return false;
    const sid = sessionIdRef.current;
    if (!sid || editInFlightRef.current) return false;
    // #403: through the outbox like every existing-session send. While the
    // session is mid-turn the server's dispatcher holds it as a follow-up
    // (omp cannot be steered between a tool result and the next call), so the
    // old "queued while a web shell runs" reply the route used to answer is
    // simply how every busy-session delivery looks now.
    return holdMessage(sid, "steer", message, images, uploads, uploadProofs);
  }, [holdMessage, rejectIfExternallyRunning]);

  const handlePromptWithStreamingBehavior = useCallback(async (
    message: string,
    behavior: "steer" | "followUp",
    images?: AttachedImage[],
    uploads?: string[],
    uploadProofs?: Record<string, string>,
  ) => {
    if (rejectIfExternallyRunning()) return false;
    const sid = sessionIdRef.current;
    if (!sid || editInFlightRef.current) return false;
    return holdMessage(sid, behavior, message, images, uploads, uploadProofs);
  }, [holdMessage, rejectIfExternallyRunning]);

  const handleFollowUp = useCallback(async (message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => {
    if (rejectIfExternallyRunning()) return false;
    const sid = sessionIdRef.current;
    if (!sid || editInFlightRef.current) return false;
    return holdMessage(sid, "followUp", message, images, uploads, uploadProofs);
  }, [holdMessage, rejectIfExternallyRunning]);

  const heldMessagesRef = useRef(heldMessages);
  heldMessagesRef.current = heldMessages;
  localOutboxRef.current = localOutbox;
  const heldDeletionsRef = useRef(new Set<string>());
  /** Delete of a held bubble: one this browser still holds leaves IndexedDB; the server's only until dispatched (omp
   * may have it from then on, answered 409 outbox_dispatched). An uncertain bridge is a view of an id the server
   * settled, so only the browser's own copy of it (the worker still holds it if the server settled the id before the
   * worker saw its add receipt) leaves IndexedDB, and the row hides once that commits: a reload cannot bring it back. */
  const deleteHeldMessage = useCallback(async (id: string) => {
    const sid = sessionIdRef.current;
    const held = heldMessagesRef.current.find((entry) => entry.id === id);
    if (!sid || !held || held.state === "sending" || held.state === "delivering" || heldDeletionsRef.current.has(id)) return;
    heldDeletionsRef.current.add(id);
    try {
      if (serverOutboxRef.current.uncertain.has(id)) {
        if (localOutboxRef.current.some((entry) => entry.id === id)) await dropFromOutbox(id);
        markOutboxRepresented([id]);
        setStoredOutbox((entries) => entries.filter((entry) => entry.id !== id));
        setLocalOutbox((entries) => entries.filter((entry) => entry.id !== id));
      } else if (held.local) await dropFromOutbox(id);
      else await sendAgentCommand(sid, { type: "outbox_remove", id });
    } catch (e) {
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      heldDeletionsRef.current.delete(id);
    }
  }, [addNotice, markOutboxRepresented]);

  const heldRetriesRef = useRef(new Set<string>());
  /** Retry keeps the failed bubble's exact mode and payload, and records its lineage in IndexedDB. The server
   * atomically retires a known root; for a browser-only root, acceptance retires only same-session exact-intent
   * local lineage. A refused copy leaves the root intact, and the IDB transaction makes concurrent retries reuse one copy. */
  const retryHeldMessage = useCallback(async (id: string) => {
    const sid = sessionIdRef.current;
    const held = heldMessagesRef.current.find((entry) => entry.id === id);
    if (!sid || !held || held.state !== "failed" || editInFlightRef.current || heldRetriesRef.current.has(id) || heldDeletionsRef.current.has(id)) return;
    if (serverOutboxRef.current.represented.has(id)) return;
    if (localOutboxRef.current.some((entry) => entry.replaces === id && entry.state === "sending")) return;
    heldRetriesRef.current.add(id);
    try {
      const serverIds = serverOutboxRef.current.seen;
      const confirmedIds = new Set(localOutboxRef.current
        .filter((entry) => entry.sessionId === sid && entry.replaces !== undefined && serverIds.has(entry.id))
        .map((entry) => entry.id));
      if (serverIds.has(id)) confirmedIds.add(id);
      if (confirmedIds.size > 0) await reconcileOutbox(sid, [...confirmedIds]);

      if (!hookAliveRef.current || sessionIdRef.current !== sid || editInFlightRef.current || serverOutboxRef.current.represented.has(id)) return;
      const current = heldMessagesRef.current.find((entry) => entry.id === id);
      if (!current || current.state !== "failed") return;
      if (held.local && !localOutboxRef.current.some((entry) => entry.id === id)) return;
      if (localOutboxRef.current.some((entry) => entry.replaces === id && entry.state === "sending")) return;
      await holdMessage(sid, current.mode, current.message, current.images, current.uploads, current.uploadProofs, id);
    } catch (error) {
      if (hookAliveRef.current && sessionIdRef.current === sid) {
        addNotice({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      heldRetriesRef.current.delete(id);
    }
  }, [addNotice, holdMessage]);

  const handleAbortCompaction = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "abort_compaction" });
    } catch (e) {
      console.error("Failed to abort compaction:", e);
      toast.error(translate("chatInput.abortFailed"));
    }
  }, []);


  const handleToolPresetChange = useCallback(async (preset: ToolPreset) => {
    setToolPresetState(preset);
    setPreferredToolPreset(preset);
    // The preset is applied at spawn time (--tools/--no-tools flags); omp's
    // RPC protocol cannot change the toolset of an already-running session.
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (sid) {
      addNotice({ type: "info", message: translate("agentSession.toolPresetNotice") });
    }
  }, [setToolPresetState, addNotice]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "smooth") => {
    const container = scrollContainerRef.current;
    const end = messagesEndRef.current;
    if (!container || !end) return;
    // `behavior: "auto"` falls back to the container's computed
    // `scroll-behavior` (which inherits `html { scroll-behavior: smooth }`),
    // so a per-frame live follow would restart an eased scroll animation
    // every frame — an endless chase that lags the growing content. Callers
    // pass "instant" for live follow; "smooth" stays for idle scrolls.
    // `block: "end"` (not "nearest") always pins the end marker to the
    // container's bottom edge: with "nearest" a marker that is visible but
    // slightly above the bottom (e.g. after a thinking block collapsed or a
    // frame of lag) needs no scroll, so the follow — and the jump-to-bottom
    // button — silently stop working until content grows past the viewport.
    end.scrollIntoView({ block: "end", behavior: reducedMotion ? "instant" : behavior });
  }, [reducedMotion]);


  const computeFollowAllowed = useCallback(() => {
    const container = scrollContainerRef.current;
    const end = messagesEndRef.current;
    if (!container || !end) return completionScrollAllowedRef.current;
    const endRect = end.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const endDocBottom = endRect.bottom + container.scrollTop;
    // First measurement: record the baseline, keep the current flag.
    if (followEndDocBottomRef.current === 0) {
      followEndDocBottomRef.current = endDocBottom;
      return completionScrollAllowedRef.current;
    }
    // The end marker's document position only moves when content changes, so
    // growth since the last recheck is content the user has not seen yet. The
    // user "scrolled up" only for the remainder of the distance growth that
    // content growth does not explain: a tool call filling its window must not
    // flip follow off, but a real scroll-up must.
    const contentGrew = Math.max(0, endDocBottom - followEndDocBottomRef.current);
    const userScrolledUpBy = endRect.bottom - containerRect.bottom - contentGrew;
    followEndDocBottomRef.current = endDocBottom;
    completionScrollAllowedRef.current = userScrolledUpBy <= FOLLOW_BOTTOM_TOLERANCE_PX;
    return completionScrollAllowedRef.current;
  }, []);

  const handleScrollPositionChange = useCallback(() => {
    // Follow is purely position-based: every scroll event — wheel, keys,
    // touch, or a scrollbar-thumb drag — recomputes from the live viewport
    // position. At the bottom (within tolerance) follow is allowed; above it,
    // it is not. No intent timer and no programmatic suppression, so follow
    // can never get stuck off after a manual scroll (a programmatic scroll
    // lands at the bottom, where the recompute yields the same answer).
    computeFollowAllowed();
  }, [computeFollowAllowed]);

  // Enter external-running mode: the session is being written by something
  // outside this server's RPC registry (a terminal `omp` run, or a session
  // that outlived a server restart). There is no RPC stream to attach — it
  // would silently miss the external writes — so show the session as running
  // and let the session-file watcher reload the transcript as the file grows.
  const enterExternalMode = useCallback((sid: string) => {
    if (externalRunningRef.current) return;
    externalRunningRef.current = true;
    agentRunningRef.current = true;
    setAgentRunning(true);
    setAgentPhase({ kind: "running_command" });
    dispatch({ type: "start" });
    addNotice({ type: "info", message: translate("agentSession.externallyRunning") });
    // When the external CLI finishes, the file stops changing and the state
    // route reports external:false again — reclaim the session for web sending
    // and clear the running state. Silence alone is not proof of completion,
    // though: an external omp goes quiet while the model thinks or a long
    // tool (build, test suite) runs without writing to the file. Reclaim as
    // soon as the committed tail no longer looks mid-run (#136: a toolResult
    // or an assistant awaiting its tool call is in flight; a stopped, aborted
    // or errored tail is finished); otherwise hold until the file has been
    // silent long enough to presume the run died.
    lastFileChangeAtRef.current = Date.now();
    clearInterval(externalPollRef.current);
    externalPollRef.current = setInterval(() => {
      void fetch(`/api/sessions/${encodeURIComponent(sid)}/state`)
        .then((res) => (res.ok ? res.json() as Promise<{ external?: boolean; state?: unknown }> : null))
        .then((st) => {
          if (!st) return;
          const tailRunning = looksLikeRunningTurn(messagesRef.current);
          const silentMs = lastFileChangeAtRef.current > 0
            ? Date.now() - lastFileChangeAtRef.current
            : EXTERNAL_ACTIVITY_LAPSE_MS;
          if (st.external) {
            // The server still reports the external run as active (a live
            // holder with a turn in flight). Silence for the full run-end
            // window means the holder's turn is stalled (crashed API call,
            // hung tool) — reclaim so the session is usable again instead of
            // stuck "running" forever. Live external writes keep resetting
            // the clock (sessions-changed) and re-enter external mode when
            // they land, so a genuinely long tool only flickers idle for a
            // moment before the next write resumes the running UI.
            if (silentMs < EXTERNAL_RUN_END_SILENCE_MS) return;
          } else if (tailRunning && silentMs < EXTERNAL_RUN_END_SILENCE_MS) {
            return;
          }
          clearInterval(externalPollRef.current);
          externalPollRef.current = undefined;
          if (sessionIdRef.current !== sid) return;
          externalRunningRef.current = false;
          agentRunningRef.current = false;
          setAgentRunning(false);
          dispatch({ type: "end" });
          addNotice({ type: "info", message: translate("agentSession.externalFinished") });
          // If this server also holds its own (idle) RPC process for the
          // session, it never saw the entries the external run appended —
          // restart it against the file so the next prompt continues from
          // the committed tail instead of a stale in-memory state.
          if (st.state) {
            void sendAgentCommand(sid, { type: "reload" }).catch(() => {
              // best effort — the wrapper restarts on the next command too
            });
          }
        })
        .catch(() => {
          // transient failure — keep polling
        });
    }, 10_000);
    // Rehydrate the live roster (missed lifecycle/progress frames). Tracked +
    // session-guarded: a session switch during the delay must not issue a
    // stale get_subagents against the old session.
    if (rosterRefreshTimerRef.current) {
      clearTimeout(rosterRefreshTimerRef.current);
      rosterRefreshTimerRef.current = null;
    }
    const rosterTimerSid = sid;
    rosterRefreshTimerRef.current = setTimeout(() => {
      rosterRefreshTimerRef.current = null;
      if (sessionIdRef.current !== rosterTimerSid) return;
      void refreshSubagentRoster(rosterTimerSid);
    }, 600);
  }, [addNotice, refreshSubagentRoster, translate]);
  enterExternalModeRef.current = enterExternalMode;

  // Attach to a run omp has going for `sid` when this chat has no stream yet: on
  // load, and when the running channel reports a run that started after the load
  // (another tab or device, or a send from a chat instance the user left).
  const attachLiveRun = useCallback((sid: string, agentState: { running?: boolean; external?: boolean; state?: AgentStateResponse }, compactionGen: number, lateStream = false) => {
    if (!agentState.running) return;
    // The attach owns the session only while no stream carries it. The owed
    // #403 read is the one exception: its stream is open but subscribed after
    // the run started (the hub never replays the run's start frame), so the
    // state is applied on that stream — connectEvents no-ops for an open source.
    if (eventSourceRef.current && !(lateStream && eventSourceRef.current.isOpen)) return;
    // A terminal/adopted external omp owns the session file: an RPC attach
    // would fork it. Hand it to the external-mode watcher instead.
    if (agentState.external) {
      enterExternalModeRef.current?.(sid);
      return;
    }
    if (agentState.state?.isCompacting !== undefined) applyNativeCompacting(agentState.state.isCompacting, compactionGen);
    void connectEvents(sid);
    if (agentState.state?.isStreaming || agentState.state?.isPromptRunning) {
      agentRunningRef.current = true;
      lastFrameAtRef.current = Date.now();
      setAgentRunning(true);
      setAgentPhase(agentState.state.isStreaming ? { kind: "waiting_model" } : { kind: "running_command" });
      dispatch({ type: "start" });
      // Register the host-tool + URI bridges so the agent can call
      // open_url/notify/open_file and resolve pi-web://clipboard.
      void registerHostTools(sid);
      void registerHostUriSchemes(sid);
      // Rehydrate the live roster (missed lifecycle/progress frames).
      // Tracked + session-guarded: a session switch during the delay must
      // not issue a stale get_subagents against the old session.
      if (rosterRefreshTimerRef.current) {
        clearTimeout(rosterRefreshTimerRef.current);
        rosterRefreshTimerRef.current = null;
      }
      rosterRefreshTimerRef.current = setTimeout(() => {
        rosterRefreshTimerRef.current = null;
        if (sessionIdRef.current !== sid) return;
        void refreshSubagentRoster(sid);
      }, 600);
      if (!agentState.state.isStreaming && agentState.state.isPromptRunning) {
        void waitForPromptSettlement(sid);
      }
    }
    if (agentState.state?.isBashRunning) {
      bashRunningRef.current = true;
      setBashRunning(true);
      void waitForBashSettlement(sid);
    }
  }, [applyNativeCompacting, connectEvents, refreshSubagentRoster, registerHostTools, registerHostUriSchemes, waitForBashSettlement, waitForPromptSettlement]);
  // The running-frame attach has no loadSession behind it: the run (maybe from another
  // device) can use another model or thinking level, so sync them as a command does.
  const attachStartedRunRef = useRef<(sid: string, agentState: { running?: boolean; external?: boolean; state?: AgentStateResponse }, compactionGen: number, lateStream?: boolean) => void>(() => {});
  attachStartedRunRef.current = (sid, agentState, compactionGen, lateStream) => {
    attachLiveRun(sid, agentState, compactionGen, lateStream);
    if (agentState.running && !agentState.external) void refreshLiveModelState(sid);
  };

  // The sidebar's running badge comes from this channel; a chat showing that
  // session without a stream rechecks omp and attaches, so it never needs a reload.
  useEffect(() => {
    const sid = session?.id;
    if (!sid) return;
    let active = true;
    // The latest running frame named this session and no lookup has settled it yet.
    let wanted = false;
    // Whether the frame that set `wanted` arrived while no open stream could
    // have carried the run's start (connecting, mount load, or no stream at
    // all). Such a frame stays owed even after a stream opens: the hub never
    // replays an older run's `agent_start` to a late subscriber (#403).
    let seenWhileUncovered = false;
    let checking = false;
    let frames = 0;
    let failures = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const current = () => active && hookAliveRef.current && sessionIdRef.current === sid;
    // The chat's own open stream, or the reconnect that restores it, carries the run. A stream still
    // connecting does not: its readiness wait can still fail and close it.
    const covered = () => Boolean(eventSourceRef.current?.isOpen) || Boolean(reconnectTimerRef.current);
    // The mount's first load, a stream still connecting, and a local send, shell, Edit or compaction own
    // the session until they settle; the frame stays wanted and their release rechecks it (runningRecheckRef).
    // An externally-held session is never attached over RPC (the file watcher owns it).
    // An owed frame (below) is the one lookup an already-open stream does not
    // own: it starts the read that attaches the run the late stream missed.
    const owedToOpenStream = () => Boolean(eventSourceRef.current?.isOpen) && seenWhileUncovered;
    const blocked = () => mountLoadingRef.current === sid || (Boolean(eventSourceRef.current) && !owedToOpenStream()) || agentRunningRef.current
      || bashRunningRef.current || Boolean(editInFlightRef.current) || localCompactionsRef.current > 0 || externalRunningRef.current;
    // Any local operation that started meanwhile makes a lookup stale.
    const localGeneration = () => `${promptRunIdRef.current}:${bashRecoveryIdRef.current}:${editGenRef.current}:${compactionGenRef.current}`;
    const checkRunning = () => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      if (!wanted || !current()) return;
      // An open stream carries the run only when it could have seen its
      // start. A frame that landed while no stream was open (a held
      // message's send was still connecting its observer) stays owed: the
      // lookup runs once the stream is open, and the attach re-registers
      // what the late subscriber missed (#403).
      if (covered() && !seenWhileUncovered) {
        wanted = false;
        return;
      }
      // A lookup in flight rechecks when it settles.
      if (blocked() || checking) return;
      // Remember that this read is the owed attach an open stream cannot skip.
      const owedAttach = covered();
      checking = true;
      const generation = localGeneration();
      const compactionGen = compactionGenRef.current;
      const framesBefore = frames;
      let failed = false;
      void fetch(`/api/agent/${encodeURIComponent(sid)}`)
        .then((res) => (res.ok ? res.json() as Promise<{ running?: boolean; external?: boolean; state?: AgentStateResponse }> : null))
        .then((data) => {
          if (!data) {
            failed = true;
            return;
          }
          // A newer frame without this session means the run this snapshot saw has ended.
          // The owed read answers past the open stream's own coverage; any
          // other read yields to a stream or a local operation that owns it.
          if (!wanted || !current() || localGeneration() !== generation) return;
          if (!owedAttach && (covered() || blocked())) return;
          failures = 0;
          // A frame that arrived meanwhile may report a run this snapshot predates.
          if (frames === framesBefore) wanted = false;
          seenWhileUncovered = false;
          attachStartedRunRef.current(sid, data, compactionGen, owedAttach);
        })
        .catch(() => {
          failed = true;
        })
        .finally(() => {
          checking = false;
          if (failed) {
            if (wanted && current() && failures < RUNNING_LOOKUP_RETRIES) retryTimer = setTimeout(checkRunning, 1000 * 2 ** failures++);
            return;
          }
          checkRunning();
        });
    };
    runningRecheckRef.current = checkRunning;
    // The client adapter parses running frames into the current id list; every
    // notification counts as a frame for the staleness check above.
    const subscription = client.agent.subscribeRunningSessions({
      onIds: (ids) => {
        wanted = ids.includes(sid);
        // A frame the chat's open stream could not have missed proves
        // nothing; one that landed while nothing was open owes an attach.
        seenWhileUncovered = wanted && !covered();
        frames += 1;
        failures = 0;
        checkRunning();
      },
    });
    return () => {
      active = false;
      clearTimeout(retryTimer);
      if (runningRecheckRef.current === checkRunning) runningRecheckRef.current = null;
      subscription.close();
    };
  }, [client, session?.id]);
  // A local operation releasing the session, or the send's stream finishing
  // its connect, rechecks a running frame it held back: a run another tab
  // started while the held message's stream was still connecting is adopted
  // once that stream is open (#403).
  useEffect(() => {
    runningRecheckRef.current?.();
  }, [agentRunning, bashRunning, isCompacting, editingEntryId, eventSourceRef.current?.isOpen]);
  // Load session on mount
  // React StrictMode re-invokes this effect for the freshly mounted keyed
  // <ChatWindow> (setup → cleanup → setup), which made every session switch
  // fetch and commit the whole transcript twice — in dev, the doubled
  // transcript commit is the dominant cost of switching sessions. Latch on the
  // session id so one mounted instance loads its session exactly once; the
  // surviving first invocation still owns the async continuation (SSE attach,
  // roster hydration), which its cleanup does not tear down.
  const mountedSessionLoadRef = useRef<string | null>(null);
  useEffect(() => {
    if (session) {
      if (mountedSessionLoadRef.current === session.id) return;
      mountedSessionLoadRef.current = session.id;
      sessionIdRef.current = session.id;
      // Silent goal read: a live wrapper answers with the restored goal
      // (omp re-hydrates it on --resume); with no child the route replies
      // {goal:null} without spawning, so opening an idle session never
      // pays a child for the bar.
      void refreshGoal(session.id);
      const compactionGen = compactionGenRef.current;
      mountLoadingRef.current = session.id;
      loadSession(session.id, true, true).then((agentState) => {
        if (mountLoadingRef.current === session.id) mountLoadingRef.current = null;
        if (!hookAliveRef.current || sessionIdRef.current !== session.id) return;
        if (agentState?.exited) {
          const exitKey = `${agentState.exited.id}:${agentState.exited.at}`;
          if (lastShownExitRef.current !== exitKey) {
            lastShownExitRef.current = exitKey;
            addNotice({
              id: `process-exit-${exitKey}`,
              type: "error",
              message: formatExitedSessionNotice(agentState.exited),
            });
          }
        }
        if (agentState?.running) {
          if (agentState.external) enterExternalMode(session.id);
          else attachLiveRun(session.id, agentState, compactionGen);
        } else if (agentState?.external) {
          enterExternalMode(session.id);
        }
        if (agentState?.state) {
          // Model + thinking level are owned by loadSession (token-guarded);
          // re-applying this same snapshot here would mint a fresh token and
          // bypass the stale-response guard.
          if (agentState.state.isCompacting !== undefined) applyNativeCompacting(agentState.state.isCompacting, compactionGen);
          if (agentState.state.contextUsage !== undefined) setContextUsage(agentState.state.contextUsage ?? null);
          if (agentState.state.systemPrompt !== undefined) setSystemPrompt(agentState.state.systemPrompt || null);
          if (agentState.state.extensionStatuses !== undefined) setExtensionStatuses(agentState.state.extensionStatuses ?? []);
          if (agentState.state.extensionWidgets !== undefined) setExtensionWidgets(agentState.state.extensionWidgets ?? []);
        }
        runningRecheckRef.current?.();
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshGoal, attachLiveRun, enterExternalMode]);

  useEffect(() => {
    onSystemPromptChange?.(systemPrompt);
  }, [systemPrompt, onSystemPromptChange]);

  useEffect(() => {
    onSystemPromptLoaderChange?.(loadSystemPrompt);
    return () => onSystemPromptLoaderChange?.(null);
  }, [loadSystemPrompt, onSystemPromptLoaderChange]);

  useEffect(() => {
    if (!onBranchDataChange) return;
    onBranchDataChange(data?.tree ?? [], activeLeafId, handleLeafChange);
  }, [data?.tree, activeLeafId, handleLeafChange, onBranchDataChange]);


  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    container.addEventListener("scroll", handleScrollPositionChange, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScrollPositionChange);
    };
  }, [messages.length, loading, handleScrollPositionChange]);

  // Follow the conversation: scroll to the user's latest message when they
  // send one, then keep the newest content in view while the agent streams.
  // useLayoutEffect (not useEffect + rAF): the scroll must land in the same
  // frame the content is painted. A post-paint rAF let the viewport lag one
  // or more frames behind the growing transcript, so on fast streams — and
  // on the height jump when a thinking block collapses — the user watched
  // content grow below the fold until a stray scroll event re-pinned them.
  // Position-based follow: every scroll event (wheel, keys, touch, thumb
  // drag, or a programmatic scroll) re-checks the live viewport position via
  // the container's "scroll" listener (handleScrollPositionChange). A manual
  // scroll-up sets completionScrollAllowedRef = false so we never yank them
  // down mid-stream; back at the bottom -> keep following.
  // Reset scroll anchors when the active session changes. Not every navigation
  // bumps ChatWindow's sessionKey (promoted new sessions, hydration), so a
  // revisited compacted session would otherwise stay pinned at the top
  // (compaction summary) instead of the latest turn.
  const prevSessionIdForScrollRef = useRef<string | null>(null);
  useEffect(() => {
    const sid = session?.id ?? null;
    if (prevSessionIdForScrollRef.current !== sid) {
      prevSessionIdForScrollRef.current = sid;
      initialScrollDoneRef.current = false;
      completionScrollAllowedRef.current = true;
      pendingScrollToUserRef.current = false;
      followEndDocBottomRef.current = 0;
    }
  }, [session?.id]);
  useLayoutEffect(() => {
    const hasContent = messages.length > 0 || streamState.isStreaming || heldMessages.length > 0;
    if (!hasContent) return;
    if (pendingScrollToUserRef.current) {
      pendingScrollToUserRef.current = false;
      initialScrollDoneRef.current = true;
      scrollToBottom(streamState.isStreaming || agentRunningRef.current ? "instant" : "smooth");
    } else if (!initialScrollDoneRef.current) {
      // Wait for the message list to actually be mounted: while `loading` is
      // true the scroll container does not exist, so scrolling now would
      // no-op yet mark the initial scroll as done - leaving the viewport at
      // the top (which then auto-loads the full history) after load ends.
      // The `loading` dep re-runs this effect once the list is rendered.
      if (loading) return;
      initialScrollDoneRef.current = true;
      scrollToBottom("instant");
    } else if (completionScrollAllowedRef.current && computeFollowAllowed()) {
      scrollToBottom(agentRunningRef.current || streamState.isStreaming ? "instant" : "smooth");
    }
  }, [messages, streamState, liveToolResults, pendingBash, agentRunning, agentPhase, extensionWidgets, isCompacting, retryInfo, activeSubagentCount, todoPhases, scrollToBottom, loading, computeFollowAllowed, heldMessages]);
  useEffect(() => {
    // This lifetime cleanup must survive the mount-load latch's early return
    // on StrictMode replay. The observer may attach after that first cleanup.
    hookAliveRef.current = true;
    const pendingHostTools = pendingHostToolControllersRef.current;
    return () => {
      hookAliveRef.current = false;
      for (const controller of pendingHostTools.values()) controller.abort();
      bashRecoveryIdRef.current += 1;
      eventCoalescerRef.current?.reset();
      cancelPendingConnectRef.current?.();
      eventSourceRef.current?.close();
      eventSourceRef.current = null;
      eventSourceSessionIdRef.current = null;
      eventSourceConnectRef.current = null;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (rosterRefreshTimerRef.current) {
        clearTimeout(rosterRefreshTimerRef.current);
        rosterRefreshTimerRef.current = null;
      }
      if (subagentVersionFlushFrameRef.current !== null) {
        cancelAnimationFrame(subagentVersionFlushFrameRef.current);
        subagentVersionFlushFrameRef.current = null;
      }
      subagentVersionFlushRef.current = null;
    };
  }, []);
  // Load model list
  useEffect(() => {
    const controller = new AbortController();
    loadModels(controller.signal).catch((e) => {
      if (e instanceof DOMException && e.name === "AbortError") return;
    });
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  // Compact error auto-dismiss
  useEffect(() => {
    if (!compactError) return;
    const t = setTimeout(() => setCompactError(null), 3000);
    return () => clearTimeout(t);
  }, [compactError]);

  useEffect(() => {
    if (!compactResult) return;
    const t = setTimeout(() => setCompactResult(null), 6000);
    return () => clearTimeout(t);
  }, [compactResult]);

  useEffect(() => {
    if (noticeState.visible.length === 0) return;
    const exiting = noticeState.visible.find((notice) => notice.exiting);
    if (exiting) {
      const t = setTimeout(() => {
        dispatchNotice({ type: "remove", id: exiting.id });
      }, NOTICE_EXIT_ANIMATION_MS);
      return () => clearTimeout(t);
    }
    const oldest = noticeState.visible[0];
    if (!oldest) return;
    const timeout = oldest.type === "error" ? NOTICE_ERROR_VISIBLE_MS : NOTICE_VISIBLE_MS;
    const t = setTimeout(() => {
      dispatchNotice({ type: "mark_oldest_exiting" });
    }, timeout);
    return () => clearTimeout(t);
  }, [noticeState.visible]);

  // Run-error confirmation (upstream #335, adapted to the fork's monolithic
  // hook): the provisional terminal-error notice retires itself once the
  // reloaded transcript carries the saved error row, and an apparently empty
  // completion only announces itself after the reload confirms the empty tail.
  useEffect(() => {
    const pending = unconfirmedRunErrorRef.current;
    if (pending) {
      if (sessionIdRef.current !== pending.sessionId || promptRunIdRef.current !== pending.runId) unconfirmedRunErrorRef.current = null;
      else if (transcriptRepresentsRunError(messages, pending.error)) {
        unconfirmedRunErrorRef.current = null;
        dismissNotice(pending.id);
      }
    }
    const silent = silentStopCheckRef.current;
    if (silent) {
      if (sessionIdRef.current !== silent.sessionId || promptRunIdRef.current !== silent.runId) silentStopCheckRef.current = null;
      else {
        let idx = messages.length;
        let settled = false;
        while (idx-- > 0) {
          const message = messages[idx];
          if (message.role === "user") break;
          if (isRunTailRow(message)) { settled = true; break; }
        }
        silentStopCheckRef.current = null;
        // No user prompt in the transcript proves nothing; a settled tail
        // means the answer arrived after the terminal frame.
        if (idx >= 0 && !settled) {
          const message = translate("agentSession.responseFailed");
          addNotice({ type: "error", message });
          recordRunError(silent.sessionId, message);
        }
      }
    }
  }, [messages, dismissNotice, addNotice, recordRunError]);

  useEffect(() => {
    setSessionStatsOverride(null);
  }, [messages.length, contextUsage?.tokens, contextUsage?.percent, contextUsage?.contextWindow]);

  const hostStatus = hostFrame && hostFrame.sessionId === sessionIdRef.current ? hostFrame.status : null;

  return {
    // State
    data, loading, error, activeLeafId, messages, entryIds, showPreCompactionHistory, streamState,
    agentRunning, turnStarting, historyToggling, modelNames, modelList, modelsLoading, modelError, modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, toolPreset, sessionToolPreset, thinkingLevel, fastModeEnabled, fastModeActive,
    // While a pick waits for its set_model reply, the reported support belongs
    // to the model the session is leaving: the Slow control would otherwise
    // offer /slow for a model that has none.
    slowModeSupported: modelSwitchesPending === 0 && slowModeSupported,
    slowModeEnabled, slowModeScope, usageLimit, autoRetryEnabled, interruptMode, autoCompactionEnabled, steeringMode, followUpMode,
    configuredThinkingLevel: isNew && !sessionIdRef.current ? thinkingLevel : configuredThinkingLevel,
    observedThinkingLevel, thinkingLevelPending, thinkingLevelDisabled: thinkingLevelPending || branchConfirmPending || catchUp.view().leafId !== null,
    liveModelMeta,
    retryInfo, contextUsage, systemPrompt, skillDiagnostics, forkingEntryId, editingEntryId, modelSwitching, modelRestoreFailure,
    isCompacting, compactError, compactResult, tokensPerSecond, currentModel, displayModel, isAutoModelSelection: !displayModel, sessionStats, agentPhase,
    slashCommands, slashCommandsLoading, queuedMessages, hostStatus,
    heldMessages, deleteHeldMessage, retryHeldMessage,
    notices: noticeState.visible, dismissNotice, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    advisorActive: advisorActiveAt > 0, advisorEnabled, handleAdvisorChange,
    subagents, subagentEvents, subagentTranscriptVersions, activeSubagentCount, currentTodoPhase, todoPhases,
    goal, goalMode, sendGoalCommand, trackGoal,
    activeGoal, activePlan, planInfo,
    isNew,
    // Refs
    sessionIdRef, messagesEndRef, scrollContainerRef,
    pendingScrollToUserRef, initialScrollDoneRef, holdScrollPosition,
    // Actions
    handleSend, handleAbort, handleFork, handleEdit, handleModelChange, handleFastModeChange, handleSlowModeChange, handleModelRestore, handleAutoRetryChange, handleInterruptModeChange, handleAutoCompactionChange, handleSteeringModeChange, handleFollowUpModeChange, handleCycleModel, handleCycleThinkingLevel, handleAbortRetry, handleInterruptAndReply, setSkillStartupDiagnostics,
    retrySession: () => { const sid = sessionIdRef.current; if (sid) void loadSession(sid, true, true); },
    handleCompact, handleHandoff, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    removeQueuedMessage, promoteQueuedToSteer,
    handleBuiltinSlashCommand, togglePreCompactionHistory,
    handleToolPresetChange, handleThinkingLevelChange: changeThinking, loadSlashCommands, setActiveLeafId, setData, setMessages,
    dispatch, setAgentRunning, setForkingEntryId,
    resolveUploadHost,
    btw, askBtw,
    scrollToBottom,
    bashRunning, pendingBash, deferredBash,
    liveToolResults,
    // Subscriptions
    handleAgentEventRef,
    // Silence clock + the persistent last-run-error card (ChatWindow).
    silentSeconds,
    lastRunError,
    dismissLastRunError,
  };
}

export const __probeToast = toast;
