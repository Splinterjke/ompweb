"use client";
import { Tooltip } from "./ui/primitives";

import React, { useRef, useState, useCallback, useEffect, useLayoutEffect, useImperativeHandle, forwardRef, memo, KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Ban, Brain, ChevronDown, ClipboardPaste, Clock3, CornerDownRight, ListChecks, Loader2, Maximize2, Mic, Paperclip, Pause, Play, Plus, Radar, RotateCw, Search, Shrink, Snail, Sparkles, Target, Terminal, Wrench, X, Zap } from "lucide-react";
import { ContextDetailPanel } from "./ComposerPanels";
import { SessionInfoButton } from "./SessionInfoPopover";
import type { ToolPreset } from "@/lib/tool-presets";
import type { ComposerAccentBg, ContextRingMobilePlacement } from "./AppShell";
import type { GenerationSpeedInfo, SessionStatsInfo, SlowModeScope, UsageLimitState } from "@/lib/pi-types";
import type { SttAfter } from "@/lib/stt";
import { formatCompactNumber, formatPercent } from "@/lib/format";
import { getSubmitDuringRunBehavior, isWordCompletionEnabled } from "@/lib/composer-prefs";
import type { BuiltinSlashCommandResult, CompactResultInfo, PromptSendOptions, PromptSubmissionResult, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import { useWordPrediction, type PredictWord, type PredictWordFeedback } from "@/hooks/useWordPrediction";
import { acceptGhost } from "@/lib/word-prediction";
import { GhostMirror } from "./GhostMirror";
import type { ActiveGoal, ActivePlan } from "@/lib/web-mode-state";
import { formatGoalElapsed } from "@/lib/web-mode-state";
import type { GoalInfo } from "@/lib/goal";
import { formatDuration, formatTokens } from "@/lib/subagent-format";
import { toast } from "@/components/ui/toast";
import { useDictation } from "@/hooks/useDictation";
import { toastBtwError } from "@/hooks/useBtw";
import { RecordingDeck } from "./RecordingDeck";
import { ConfirmDialog } from "@/components/ui/field";
import { clearDraft, getDraft, mergeRecoveredText, recoverDraft, requiresPromptMode, setDraft, subscribeDraftRecovery, type ChatDraft, type ChatDraftImage } from "@/lib/draft-store";
import { WEB_SLASH_COMMANDS, expandWebSlashCommand, extractSlashQuery, buildSlashInsertText, type SlashQueryMatch } from "@/lib/web-slash-commands";
import { WorkspaceFileContext } from "@/lib/workspace-file-context";
import { CHAT_COLUMN_GUTTER, CHAT_COLUMN_MAX_WIDTH } from "@/lib/chat-layout";
import type { AttachedImage, AttachedTextFile } from "./ChatInput-draft-attachments";
import {
  draftFilesToAttachedFiles,
  draftImagesToAttachedImages,
  imageToDraftImage,
  revokeImagePreview,
  textFileToDraftFile,
} from "./ChatInput-draft-attachments";
import {
  attachedUploadsToDraftUploads,
  draftUploadsToAttachedUploads,
  ImageChip,
  UploadChip,
  uploadArgs,
  uploadErrorMessage,
  uploadRecovery,
  type AttachedUpload,
} from "./ChatInput-uploads";
import { discardUpload, uploadFile, UploadFailedError, type UploadHandle } from "@/lib/event-stream";
import { randomUUID } from "@/lib/random-uuid";
import { MAX_UPLOAD_BYTES, MAX_UPLOADS_PER_MESSAGE } from "@/lib/upload-limits";
import { hostProjectKey, LOCAL_HOST_ID } from "@/lib/project-ordering";
import {
  composeMessageWithTextAttachments,
  MAX_ATTACHED_TEXT_FILES,
  selectTextAttachments,
} from "@/lib/chat-attachments";
import {
  attachedImageBytes,
  MAX_ATTACHED_IMAGES,
  MAX_TOTAL_ATTACHED_IMAGE_BYTES,
  validateOutgoingPrompt,
} from "@/lib/image-attachments";
import {
  buildEntriesFromFiles, buildAtInsertText, extractAtQuery, filterFileEntries,
  type AtQueryMatch, type FileIndexEntry,
} from "@/lib/file-fuzzy";
import { FolderIcon, getFileIcon } from "./FileIcons";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/lib/i18n";
import { selectableThinkingLevels, DEFAULT_THINKING_LEVELS } from "@/lib/thinking-levels";
import { getToolPresetToolCount } from "@/lib/tool-presets";

const SLOW_MODE_SAME_DAY_MS = 20 * 3_600_000;

/** TUI-style effort icon drawn in CSS (see .composer-thinking-glyph).
 *  Provider-defined levels have no shape and render no icon; the label
 *  carries them. */
function ThinkingGlyph({ level }: { level: string }) {
  if (!DEFAULT_THINKING_LEVELS.includes(level)) return null;
  return (
    <span className="composer-thinking-glyph" data-level={level} aria-hidden="true">
      {level === "auto" ? <RotateCw strokeWidth={2} /> : null}
    </span>
  );
}

function formatSlowModeResetClock(resetsAtSec: number, now: number): string {
  const date = new Date(resetsAtSec * 1000);
  return resetsAtSec * 1000 - now > SLOW_MODE_SAME_DAY_MS
    ? date.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })
    : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** A reset time we can actually put on screen, or null when omp gave us none.
 *  omp may omit the field or send a non-number, and a reset already in the
 *  past would render a plausible but wrong clock — both are worse than saying
 *  no time at all, because the user would plan around them. */
function usableSlowModeResetTime(
  resetsAtSec: number | null | undefined,
  now: number,
): string | null {
  if (typeof resetsAtSec !== "number" || !Number.isFinite(resetsAtSec)) return null;
  if (resetsAtSec * 1000 <= now) return null;
  return formatSlowModeResetClock(resetsAtSec, now);
}

function slowModeAllowancePercent(
  allowanceLeftPercent: number | null | undefined,
): number | null {
  return typeof allowanceLeftPercent === "number" && Number.isFinite(allowanceLeftPercent)
    ? allowanceLeftPercent
    : null;
}

function formatUsageLimitLabel(
  state: UsageLimitState,
  t: (key: string, vars?: Record<string, string | number>) => string,
  now = Date.now(),
): string {
  const time = usableSlowModeResetTime(state.resetsAtSec, now);
  if (state.stage === "low_priority") {
    // Read inside the narrowing: allowanceLeftPercent is not on the wrap_up arm.
    const percent = slowModeAllowancePercent(state.allowanceLeftPercent);
    if (time === null) {
      return percent === null
        ? t("chatInput.slowMode.lowPriorityNoReset")
        : t("chatInput.slowMode.lowPriorityAllowanceOnly", { percent });
    }
    return percent === null
      ? t("chatInput.slowMode.lowPriority", { time })
      : t("chatInput.slowMode.lowPriorityAllowance", { time, percent });
  }
  if (state.extraUsage) return t("chatInput.slowMode.wrapUpExtraUsage");
  if (time === null) return t("chatInput.slowMode.wrapUp");
  return t("chatInput.slowMode.wrapUpReset", { time });
}

/** A file's bytes as base64, without the data URL's prefix. */
function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    // result is "data:<mime>;base64,<data>"
    reader.onload = () => resolve((reader.result as string).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export type { AttachedImage, AttachedTextFile } from "./ChatInput-draft-attachments";
const TOOL_PRESET_OPTIONS: Array<{ value: ToolPreset; descriptionKey: string }> = [
  { value: "none", descriptionKey: "chatInput.toolPresetNone" },
  { value: "default", descriptionKey: "chatInput.toolPresetDefault" },
  { value: "full", descriptionKey: "chatInput.toolPresetFull" },
];

interface ModelOption {
  provider: string;
  modelId: string;
  name: string;
}

interface Props {
  /** Without `outbox`, only a rejected submission is restored; completed/superseded runs must not be replayed.
   *  `uploads`: the ids of files sent As file, passed only when there are some. `options` preserves explicit model-input
   *  intent when attachments or prefills would otherwise leave a shell-looking string. */
  onSend: (message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>, options?: PromptSendOptions) => Promise<PromptSubmissionResult>;
  /** Sends go through the message outbox (an existing session): the composer clears once `onSend` (or a queue
   *  callback) reports the message stored, and keeps it otherwise. */
  outbox?: boolean;
  /** Ghost-text word completion for the draft (omp `predict_word`); absent = no ghost text. */
  onPredictWord?: PredictWord;
  onPredictWordFeedback?: PredictWordFeedback;
  onAbort: () => void;
  /** Steer/follow-up callbacks resolve false when omp refused the message. */
  onSteer?: (message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => Promise<boolean>;
  onFollowUp?: (message: string, images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => Promise<boolean>;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[], uploads?: string[], uploadProofs?: Record<string, string>) => Promise<boolean>;
  isStreaming: boolean;
  /** Refuse submission without treating a pending history edit as a model run. */
  submissionBlocked?: boolean;
  /** True while a prompt is in flight but the turn has not visibly started
   *  yet (session spawn / first stream frame) — shows the loading state
   *  between Send and Stop. */
  sendPending?: boolean;
  modelSwitching?: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: { id: string; name: string; provider: string; supportsFastMode?: boolean }[];
  modelError?: string | null;
  modelsLoading?: boolean;
  onModelChange?: (provider: string, modelId: string) => void;
  fastModeEnabled?: boolean;
  fastModeActive?: boolean;
  /** omp's structured provider usage-limit state, shown as a warning chip. */
  usageLimit?: UsageLimitState;
  fastModeSupported?: boolean;
  onFastModeChange?: (enabled: boolean) => void;
  /** omp reports `/slow` applies to the active model (absent on older omp). */
  slowModeSupported?: boolean;
  slowModeEnabled?: boolean;
  /** `global` = shared persisted omp setting; `session` = this session only. */
  slowModeScope?: SlowModeScope;
  onSlowModeChange?: (enabled: boolean) => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactResult?: CompactResultInfo | null;
  configuredThinkingLevel?: string;
  observedThinkingLevel?: string;
  thinkingLevelDisabled?: boolean;
  useDraftThinkingDefault?: boolean;
  onThinkingLevelChange?: (level: string) => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  /** Tool preset the current session was spawned with (#356 item 2): null
   * when unknown — a session from before this was recorded, or from
   * another browser or process. The badge then shows the preset for new
   * sessions instead, and no banner is shown. */
  sessionToolPreset?: ToolPreset | null;
  /** True for a brand-new chat: the preset shown is the one the next spawn will use. */
  isNewSession?: boolean;
  /** Display name for the current model when the catalog does not know it. */
  modelNameOverride?: string | null;
  retryInfo?: { attempt: number; maxAttempts: number; delayMs?: number; startedAt?: number; errorMessage?: string } | null;
  onAbortRetry?: () => void;
  queuedMessages?: QueuedMessages | null;
  inputHistory?: string[];
  /** True while the advisor model is actively reviewing the running turn. */
  advisorActive?: boolean;
  /** Resolved advisor role (display model + reasoning) for the composer tooltips. */
  advisorModel?: { name: string; reasoning: string | null } | null;
  /** Compact the session context from the composer toolbar. */
  onCompact?: () => void;
  /** Cancel one pending message in omp before removing it from the queue
   *  panel; resolves to its images once omp confirms, else false. */
  onRemoveQueuedMessage?: (text: string, queue: "steering" | "followUp") => Promise<ChatDraftImage[] | false>;
  /** Promote the first matching native follow-up into steering. */
  onPromoteQueuedToSteer?: (text: string) => void | Promise<void>;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  /** Runs a client builtin. `images` rides along only for prompt-composing
   *  web commands: with attachments present, only those enter this path. */
  onBuiltinCommand?: (message: string, images?: AttachedImage[]) => Promise<BuiltinSlashCommandResult>;
  onAudioUnlock?: () => void;
  draftKey?: string;
  /** Owning host for file uploads and the @ file index (this machine when absent). */
  uploadHostId?: string;
  /** Lazily bind a pool's real owner before staging any file bytes. Failure never falls back locally. */
  resolveUploadHost?: () => Promise<string>;
  /** Backend-confirmed ownership relocation, distinct from navigating to a draft. */
  draftIdentityMove?: { from: string; to: string; sourceDraft?: ChatDraft };
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  activeGoal?: ActiveGoal | null;
  /** Live native goal (omp >= 18.4.11); replaces the web-marker row's plain
   *  status with the tracked state, elapsed time, tokens and controls. */
  goalInfo?: GoalInfo | null;
  /** Sends a pause/resume/drop `goal` op; failures toast in the bar. */
  onGoalCommand?: (op: "pause" | "resume" | "drop") => Promise<void>;
  /** Promote the passive web /goal marker to a native tracked goal (opt-in;
   *  arms omp's continuation loop). Absent when no marker is set. */
  onTrackGoal?: () => Promise<void>;
  /** Interface & Behavior pref: show tokensUsed (and budget) in the bar. */
  showGoalTokenBudget?: boolean;
  activePlan?: ActivePlan | null;
  /** Open the session's plan document in the right sidebar panel. */
  onOpenPlan?: () => void;
  advisorEnabled?: boolean;
  /** Toggle the per-chat advisor (composer icon + /advisor command). */
  onAdvisorChange?: (enabled: boolean) => void;
  /** Browser-side tool preset, applied when spawning NEW sessions. */
  toolPreset?: ToolPreset;
  onToolPresetChange?: (preset: ToolPreset) => void;
  /** Live context totals feeding the composer context ring. */
  contextUsage?: { percent: number | null; contextWindow: number; tokens: number | null } | null;
  /** Session stats shown in the context ring popover. */
  sessionStats?: SessionStatsInfo | null;
  /** Model capacity shown in the context ring popover. */
  modelCapacity?: { contextWindow?: number; maxTokens?: number } | null;
  /** Generation speed shown in the context ring popover. */
  generationSpeed?: GenerationSpeedInfo | null;
  /** Render the Session Info button below the composer (Interface & Behavior switch). */
  sessionInfoButtonVisible?: boolean;
  /** Mobile top-bar mount point for the session information control. */
  sessionInfoContainer?: HTMLDivElement | null;
  /** Context ring placement on phone screen sizes (Interface & Behavior
   *  select): top-bar mount, the composer's own anchor, or hidden. Desktop
   *  always keeps the ring in the composer. */
  contextRingMobile?: ContextRingMobilePlacement;
  /** Composer shell background secondary color (Interface & Behavior select):
   *  off = plain page bg, dimmed = panel bg, themed = accent tint. */
  composerAccentBg?: ComposerAccentBg;
  /** Empty new-session state: drop the asymmetric minimap-rail gutters so the
   *  input box spans the full column. Only applied on desktop. */
  narrowColumn?: boolean;
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (text: string, options?: PromptSendOptions) => void;
  prependText: (text: string) => void;
  /** Retarget pending sends and captured queue recoveries before a confirmed move can render. */
  retargetPendingRecovery: (from: string, to: string) => void;
  addFiles: (files: File[]) => void;
  /** Open the Session Info popover (e.g. from the /session command). */
  openSessionInfo: () => void;
  /** Focus the composer textarea (e.g. after selecting a session on mobile). */
  focus: () => void;
}

const COMPOSITION_END_ENTER_GRACE_MS = 100;
// #403: a queued send that the browser store refused goes back to the draft it
// was sent from. Each in-flight send registers its own recovery identity here,
// so `retargetPendingRecovery` follows a confirmed conversation move even when
// the composer remounted in between — a fresh mount owns a fresh identity ref,
// and the late refusal must still land in the conversation the user moved to.
const inflightSendRecoveries = new Set<{ key: string }>();
const COMPOSER_MODELS_STORAGE_KEY = "omp-composer-models";

function readVisibleModelKeys(): Set<string> | null {
  try {
    const value = JSON.parse(localStorage.getItem(COMPOSER_MODELS_STORAGE_KEY) ?? "null");
    return Array.isArray(value) ? new Set(value.filter((item): item is string => typeof item === "string")) : null;
  } catch {
    return null;
  }
}

function compareModelOptions(collator: Intl.Collator, a: ModelOption, b: ModelOption): number {
  return collator.compare(a.name || a.modelId, b.name || b.modelId)
    || collator.compare(a.provider, b.provider)
    || collator.compare(a.modelId, b.modelId);
}

export function filterModelOptions(options: ModelOption[], query: string, locale: string): ModelOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase(locale);
  if (!normalizedQuery) return options;
  return options.filter((option) => (
    option.name.toLocaleLowerCase(locale).includes(normalizedQuery)
    || option.modelId.toLocaleLowerCase(locale).includes(normalizedQuery)
    || option.provider.toLocaleLowerCase(locale).includes(normalizedQuery)
  ));
}


function formatTokenCount(tokens: number, locale: string): string {
  return formatCompactNumber(tokens, locale);
}

type SlashCommandSource = "builtin" | "extension" | "prompt" | "skill" | "ompBuiltin";

type SlashCommandPaletteItem = {
  name: string;
  description?: string;
  /** Bracketed argument hint rendered after the command name, e.g. "[goal]". */
  argumentHint?: string;
  source: SlashCommandSource;
};

function isDormantSkillCommand(command: SlashCommandPaletteItem, dormantNames: Set<string>): boolean {
  return command.source === "skill" && dormantNames.has(command.name);
}

const BUILTIN_SLASH_COMMAND_DEFS: { name: string; descriptionKey: string; argumentHintKey?: string }[] = [
  // Web-native prompt-composing commands (goal/plan/... are TUI-only in omp and
  // never execute over the RPC prompt path — see lib/web-slash-commands.ts).
  ...WEB_SLASH_COMMANDS.map((command) => ({
    name: command.name,
    descriptionKey: command.descriptionKey,
    argumentHintKey: command.argumentHintKey,
  })),
  { name: "btw", descriptionKey: "chatInput.cmdBtw", argumentHintKey: "chatInput.cmdBtwArg" },
  { name: "compact", descriptionKey: "chatInput.cmdCompact" },
  { name: "reload", descriptionKey: "chatInput.cmdReload" },
  { name: "name", descriptionKey: "chatInput.cmdName" },
  { name: "session", descriptionKey: "chatInput.cmdSession" },
  { name: "copy", descriptionKey: "chatInput.cmdCopy" },
];

const CLIENT_BUILTIN_COMMAND_NAMES = new Set(BUILTIN_SLASH_COMMAND_DEFS.map((def) => def.name));

// The user-facing hierarchy is deliberate: built-ins first, then skills and
// custom commands, with the broad native OMP registry last. This keeps the
// most common actions compact while still exposing every OMP command.
const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "skill", "extension", "prompt", "ompBuiltin"];

const SLASH_SOURCE_GROUP_LABEL_KEYS: Record<SlashCommandSource, string> = {
  builtin: "chatInput.groupBuiltin",
  extension: "chatInput.groupExtensions",
  prompt: "chatInput.groupPrompts",
  skill: "chatInput.groupSkills",
  ompBuiltin: "chatInput.groupOmpBuiltin",
};

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  skill: 1,
  extension: 2,
  prompt: 3,
  ompBuiltin: 4,
};

function slashMatchRank(command: SlashCommandPaletteItem, query: string): number {
  const name = command.name.toLowerCase();
  const description = command.description?.toLowerCase() ?? "";
  if (name === query) return 0;
  if (name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  if (description.includes(query)) return 3;
  return 4;
}

/** Compact action button for the queued follow-up bar. */
function QueuedActionButton({
  onClick,
  title,
  accent = false,
  children,
}: {
  onClick: () => void;
  title: string;
  accent?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip content={title}>
      <button
      type="button"
      onClick={onClick}
      style={{
        flexShrink: 0,
        padding: "4px 8px", minHeight: 24,
        border: "none",
        borderRadius: 6,
        background: "transparent",
        color: accent ? "var(--accent)" : "var(--text-dim)",
        cursor: "pointer",
        fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
        fontWeight: accent ? 600 : 400,
        transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--bg-hover)";
        if (!accent) e.currentTarget.style.color = "var(--text-muted)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "transparent";
        if (!accent) e.currentTarget.style.color = "var(--text-dim)";
      }}
    >
      {children}
    </button>
    </Tooltip>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: "1px solid color-mix(in srgb, var(--status-error) 35%, transparent)",
        borderRadius: "var(--radius-control)",
        background: "color-mix(in srgb, var(--status-error) 8%, transparent)",
        color: "var(--status-error)",
        fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
        lineHeight: 1.45,
      }}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600 }}>{t("chatInput.modelError")}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{error}</div>
      </div>
    </div>
  );
}

const GOAL_STATUS_KEYS: Record<GoalInfo["status"], string> = {
  active: "goal.status.active",
  paused: "goal.status.paused",
  "budget-limited": "goal.status.budgetLimited",
  complete: "goal.status.complete",
  dropped: "goal.status.dropped",
};

type GoalControl = "pause" | "resume" | "drop";

/**
 * Composer status rows. The goal row is the single goal surface: the web
 * /goal marker renders its plain line, and a live native goal (omp
 * >= 18.4.11) takes the same themed row over — tracked status, omp's own
 * elapsed time, optional token budget, and pause/resume/drop controls.
 */
function ComposerModeStatus({ goal, goalInfo, onGoalCommand, onTrackGoal, showGoalTokenBudget, plan, onOpenPlan }: { goal?: ActiveGoal | null; goalInfo?: GoalInfo | null; onGoalCommand?: (op: GoalControl) => Promise<void>; onTrackGoal?: () => Promise<void>; showGoalTokenBudget?: boolean; plan?: ActivePlan | null; onOpenPlan?: () => void }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState<GoalControl | "track" | null>(null);
  const native = goalInfo && goalInfo.status !== "dropped" ? goalInfo : null;
  const nativeObjective = native?.objective;

  useEffect(() => {
    if (!goal && !nativeObjective) return;
    setExpanded(false);
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [goal, nativeObjective]);

  const run = async (op: GoalControl) => {
    if (!onGoalCommand || busy) return;
    setBusy(op);
    try {
      await onGoalCommand(op);
    } catch (error) {
      toast.error(t("goal.actionFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };
  const runTrack = async () => {
    if (!onTrackGoal || busy) return;
    setBusy("track");
    try {
      await onTrackGoal();
    } catch (error) {
      toast.error(t("goal.actionFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  if (!goal && !native && !plan) return null;
  const statusLabel = native ? t(GOAL_STATUS_KEYS[native.status]) : t("chatInput.goalActive");
  const elapsed = native ? formatDuration(native.timeUsedSeconds * 1000) : formatGoalElapsed(now - (goal ? goal.startedAt : now));
  const tokens = native && showGoalTokenBudget
    ? native.tokenBudget
      ? `${formatTokens(native.tokensUsed) ?? "0"} / ${formatTokens(native.tokenBudget)}`
      : formatTokens(native.tokensUsed)
    : null;
  const controls: Array<{ op: GoalControl; icon: typeof Play; label: string; visible: boolean }> = native && onGoalCommand
    ? [
      { op: "resume", icon: Play, label: t("goal.resume"), visible: native.status === "paused" || native.status === "budget-limited" },
      { op: "pause", icon: Pause, label: t("goal.pause"), visible: native.status === "active" },
      { op: "drop", icon: Ban, label: t("goal.drop"), visible: true },
    ]
    : [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
      {(goal || native) && (
        <div
          style={{
            display: "flex", alignItems: "center", gap: 8,
            width: "100%", padding: "6px 9px",
            border: "1px solid color-mix(in srgb, var(--accent) 32%, var(--border))",
            borderRadius: "var(--radius-control)",
            background: "color-mix(in srgb, var(--accent) 7%, var(--bg-panel))",
            color: "var(--text)",
          }}
        >
          <Tooltip content={expanded ? t("chatInput.collapseGoal") : t("chatInput.expandGoal")}>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
              style={{
                display: "flex", alignItems: expanded ? "flex-start" : "center", gap: 8,
                minWidth: 0, flex: 1, padding: 0, border: "none", background: "transparent",
                color: "inherit", cursor: "pointer", textAlign: "left",
              }}
            >
              <Target size={14} strokeWidth={2} style={{ flexShrink: 0, marginTop: expanded ? 1 : 0, color: "var(--accent)" }} aria-hidden="true" />
              <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", fontFamily: "var(--font-mono)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
                {statusLabel} · {elapsed}
              </span>
              <span style={{ minWidth: 0, flex: 1, overflow: expanded ? "visible" : "hidden", textOverflow: expanded ? undefined : "ellipsis", whiteSpace: expanded ? "pre-wrap" : "nowrap", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", lineHeight: 1.4 }}>
                {native ? native.objective : goal?.objective}
              </span>
            </button>
          </Tooltip>
          {tokens && (
            <span style={{ flexShrink: 0, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))" }}>
              {tokens}
            </span>
          )}
          {goal && !native && onTrackGoal && (
            <Tooltip content={t("goal.track")}>
              <button
                type="button"
                className="ui-focus-ring"
                aria-label={t("goal.track")}
                disabled={busy !== null}
                onClick={() => void runTrack()}
                style={{
                  display: "inline-flex", alignItems: "center", justifyContent: "center",
                  width: 24, height: 24, flexShrink: 0,
                  border: "thin solid var(--border)",
                  borderRadius: "var(--radius-control)",
                  background: "transparent",
                  color: "var(--text-muted)",
                  cursor: busy === null ? "pointer" : "default",
                  opacity: busy === "track" ? 0.55 : 1,
                }}
              >
                <Radar size={12} strokeWidth={1.8} aria-hidden />
              </button>
            </Tooltip>
          )}
          {controls.length > 0 && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              {controls.filter((control) => control.visible).map(({ op, icon: Icon, label }) => (
                <Tooltip key={op} content={label}>
                  <button
                    type="button"
                    className="ui-focus-ring"
                    aria-label={label}
                    disabled={busy !== null}
                    onClick={() => void run(op)}
                    style={{
                      display: "inline-flex", alignItems: "center", justifyContent: "center",
                      width: 24, height: 24,
                      border: "thin solid var(--border)",
                      borderRadius: "var(--radius-control)",
                      background: "transparent",
                      color: "var(--text-muted)",
                      cursor: busy === null ? "pointer" : "default",
                      opacity: busy !== null && busy === op ? 0.55 : 1,
                    }}
                  >
                    <Icon size={12} strokeWidth={1.8} aria-hidden />
                  </button>
                </Tooltip>
              ))}
            </span>
          )}
        </div>
      )}
      {plan && (
        <Tooltip content={t("chatInput.openPlanSidebar")}>
          <button
          type="button"
          role="status"
          aria-live="polite"
          onClick={onOpenPlan}
          style={{
            display: "flex", alignItems: "center", gap: 7, padding: "5px 9px",
            border: "1px solid color-mix(in srgb, var(--accent) 32%, var(--border))",
            borderRadius: "var(--radius-control)",
            background: "color-mix(in srgb, var(--accent) 7%, var(--bg-panel))",
            color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", cursor: "pointer", textAlign: "left", width: "100%",
            transition: "background var(--dur-fast) var(--ease-out-warm), border-color var(--dur-fast) var(--ease-out-warm)",
          }}
        >
          <ListChecks size={14} strokeWidth={2} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
          <span style={{ fontWeight: 600 }}>{t(plan.historical ? "chatWindow.planDocument" : "chatInput.planningInProgress")}</span>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", flex: 1 }}>{plan.objective}</span>
        </button>
        </Tooltip>
      )}
    </div>
  );
}

export const ChatInput = memo(forwardRef<ChatInputHandle, Props>(function ChatInput({
  onSend, onPredictWord, onPredictWordFeedback, onAbort, onSteer, onFollowUp, isStreaming, sendPending, modelSwitching, model, isAutoModelSelection, modelNames, modelList, modelError, modelsLoading, onModelChange, fastModeEnabled, fastModeActive, usageLimit, fastModeSupported, onFastModeChange, slowModeSupported, slowModeEnabled, slowModeScope, onSlowModeChange,
  onAbortCompaction, isCompacting, compactResult,
  configuredThinkingLevel, observedThinkingLevel, thinkingLevelDisabled, useDraftThinkingDefault, onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap, modelNameOverride,
  toolPreset, onToolPresetChange, sessionToolPreset, isNewSession,
  retryInfo, queuedMessages, inputHistory = [], onAbortRetry,
  slashCommands, slashCommandsLoading, onLoadSlashCommands,
  onBuiltinCommand,
  onAudioUnlock,
  onPromptWithStreamingBehavior,
  submissionBlocked = false,
  advisorActive,
  advisorModel,
  onCompact,
  contextUsage,
  sessionStats,
  modelCapacity,
  generationSpeed,
  sessionInfoButtonVisible = true,
  sessionInfoContainer,
  contextRingMobile = "topbar",
  composerAccentBg = "off",
  onRemoveQueuedMessage,
  onPromoteQueuedToSteer,
  draftKey = "new:unassigned",
  uploadHostId = LOCAL_HOST_ID,
  resolveUploadHost,
  cwd,
  draftIdentityMove,
  activeGoal,
  activePlan,
  onOpenPlan,
  goalInfo,
  onGoalCommand,
  onTrackGoal,
  showGoalTokenBudget,
  advisorEnabled,
  onAdvisorChange,
  /**
   * Empty new-session state: drop the asymmetric minimap-rail gutters so the
   * input box spans the full column, matching the hero cards and workspace
   * picker. Only applied on desktop (mobile padding path is untouched).
   */
  narrowColumn = false,
}: Props, ref) {
  const isMobile = useIsMobile();
  const wordCompletionOn = isWordCompletionEnabled();
  const wordPrediction = useWordPrediction(
    wordCompletionOn ? onPredictWord : undefined,
    wordCompletionOn ? onPredictWordFeedback : undefined,
  );
  const ghostMirrorRef = useRef<HTMLDivElement>(null);
  const composerId = React.useId();
  const historyListboxId = `${composerId}-history`;
  const slashListboxId = `${composerId}-slash`;
  const atListboxId = `${composerId}-at`;
  const thinkingMenuId = `${composerId}-thinking-menu`;
  const sessionInfoWrapRef = useRef<HTMLDivElement | null>(null);
  const [mobileEnterToSend, setMobileEnterToSend] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/pair/devices")
      .then((res) => (res.ok ? res.json() as Promise<{ config?: { mobileEnterToSend?: boolean } }> : null))
      .then((body) => {
        if (!cancelled && body?.config?.mobileEnterToSend !== undefined) {
          setMobileEnterToSend(body.config.mobileEnterToSend);
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const { t, tn, locale } = useI18n();
  const usageLimitLabel = usageLimit
    ? formatUsageLimitLabel(usageLimit, t)
    : undefined;
  const modelCollator = React.useMemo(
    () => new Intl.Collator(locale, { numeric: true, sensitivity: "base" }),
    [locale],
  );
  const [value, setValue] = useState(() => (draftKey ? getDraft(draftKey)?.value ?? "" : ""));
  const [promptOnly, setPromptOnlyState] = useState(() => Boolean(draftKey && getDraft(draftKey)?.promptOnly));
  const promptOnlyRef = useRef(promptOnly);
  const setPromptOnly = useCallback((next: boolean) => {
    promptOnlyRef.current = next;
    setPromptOnlyState(next);
  }, []);
  const [queuedDeleteTarget, setQueuedDeleteTarget] = useState<{
    text: string;
    kind: "follow-up" | "steer";
    draftKey: string | undefined;
    queue: Props["queuedMessages"];
  } | null>(null);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelDropdownRect, setModelDropdownRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const [thinkingDropdownOpen, setThinkingDropdownOpen] = useState(false);
  const [modelSearchQuery, setModelSearchQuery] = useState("");
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(() => (
    draftKey ? draftImagesToAttachedImages(getDraft(draftKey)?.images) : []
  ));
  const [attachedTextFiles, setAttachedTextFiles] = useState<AttachedTextFile[]>(() => (
    draftKey ? draftFilesToAttachedFiles(getDraft(draftKey)?.files) : []
  ));
  const [attachedUploads, setAttachedUploads] = useState<AttachedUpload[]>(() => (
    draftKey ? draftUploadsToAttachedUploads(getDraft(draftKey)?.uploads) : []
  ));
  useLayoutEffect(() => {
    if (promptOnly && !value && !attachedImages.length && !attachedTextFiles.length && !attachedUploads.length) {
      setPromptOnly(false);
    }
  }, [promptOnly, value, attachedImages.length, attachedTextFiles.length, attachedUploads.length, setPromptOnly]);
  const [attachError, setAttachError] = useState<string | null>(null);
  /** An informational note about the last batch (images that went As file). */
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  const trimmedValue = value.trimStart();
  const bashMode = !promptOnly && attachedImages.length === 0 && attachedTextFiles.length === 0 && attachedUploads.length === 0 && trimmedValue.startsWith("!");
  const bashExcluded = bashMode && trimmedValue.startsWith("!!");
  // "!" shares output with the model (riskier, root-style warning); "!!" stays local (plain terminal).
  const shellMode = bashMode ? (bashExcluded ? "local" : "model") : undefined;
  // Side questions stay separate from the main run's queue and Stop action. Without builtin dispatch `/btw` is
  // ordinary text, so the composer keeps its Queue fallback.
  const btwMode = Boolean(onBuiltinCommand) && /^\/btw(\s|$)/.test(trimmedValue);
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  const [atMenuOpen, setAtMenuOpen] = useState(false);
  const [atActiveIndex, setAtActiveIndex] = useState(0);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [historyActiveIndex, setHistoryActiveIndex] = useState(0);
  const [fileIndex, setFileIndex] = useState<{ workspaceKey: string; entries: FileIndexEntry[]; truncated: boolean } | null>(null);
  const [fileIndexLoading, setFileIndexLoading] = useState(false);
  const [atServerResult, setAtServerResult] = useState<{ workspaceKey: string; query: string; matches: FileIndexEntry[] } | null>(null);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [plusExpanded, setPlusExpanded] = useState<"tools" | "advisor" | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  // Full-screen editing surface for long prompts; shares the composer's draft
  // value, so closing it (or sending from it) keeps the same text.
  const [editorFullscreen, setEditorFullscreen] = useState(false);
  // The ring portals to its placement target: the AppShell top-bar mount on
  // phones with the "Context ring (mobile)" setting on "topbar", otherwise
  // the composer's own anchor (desktop always; phones on "composer"). On
  // phones with "hidden" no ring renders at all.
  const [composerContextContainer, setComposerContextContainer] = useState<HTMLDivElement | null>(null);
  const ringInTopbar = isMobile && contextRingMobile === "topbar";
  const ringHidden = isMobile && contextRingMobile === "hidden";
  const ringMobileComposer = isMobile && contextRingMobile === "composer";
  const contextContainer = ringInTopbar ? sessionInfoContainer : composerContextContainer;

  // Desktop context popover height cap: the room above its trigger, so it only
  // scrolls when the window is genuinely too short for it.
  const [contextMaxHeight, setContextMaxHeight] = useState<number>();
  // Ring top (scale-compensated CSS px) measured on open — the mobile
  // composer placement anchors its fixed popover above the ring with it.
  const [contextRingTop, setContextRingTop] = useState<number>();
  const [retryNow, setRetryNow] = useState(() => Date.now());
  useEffect(() => {
    if (!retryInfo?.delayMs || !retryInfo?.startedAt) return;
    setRetryNow(Date.now());
    const interval = setInterval(() => {
      setRetryNow(Date.now());
    }, 1000);
    return () => clearInterval(interval);
  }, [retryInfo?.delayMs, retryInfo?.startedAt]);

  const composerGroupRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const modelDropdownPanelRef = useRef<HTMLDivElement>(null);
  const modelSearchInputRef = useRef<HTMLInputElement>(null);
  const thinkingDropdownRef = useRef<HTMLDivElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const contextWrapRef = useRef<HTMLDivElement>(null);
  const contextReturnFocusRef = useRef<HTMLElement | null>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const slashCommandsRequestedRef = useRef(false);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const atItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const historyItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const fileIndexMetaRef = useRef<{ workspaceKey: string; fetchedAt: number } | null>(null);
  const fileIndexFetchingRef = useRef<{ workspaceKey: string; controller: AbortController } | null>(null);
  const fileSource = React.useContext(WorkspaceFileContext);
  const sourceSessionId = fileSource?.sessionId;
  const fileIndexOwner = `${sourceSessionId ?? ""}:${hostProjectKey(uploadHostId, cwd ?? "")}`;
  const fileIndexOwnerRef = useRef(fileIndexOwner);
  fileIndexOwnerRef.current = fileIndexOwner;
  const draftKeyRef = useRef(draftKey);
  const consumedIdentityMoveRef = useRef<typeof draftIdentityMove>(undefined);
  // Pending queue recoveries retain this identity across confirmed moves only.
  // Navigation starts a new identity, even when a draft key is later reused.
  const draftRecoveryIdentityRef = useRef({ key: draftKey });
  const persistedDraftRef = useRef<ChatDraft | null>(null);
  // Async dictation and slash-command completions must see the latest edit gate.
  const submissionBlockedRef = useRef(submissionBlocked);
  const valueRef = useRef(value);
  const attachedImagesRef = useRef(attachedImages);
  const attachedTextFilesRef = useRef(attachedTextFiles);
  // Bumped whenever the user clears/sends the composer: in-flight FileReader
  // reads must not re-append their results afterwards.
  const attachmentRevisionRef = useRef(0);
  const attachmentIdentityRevisionRef = useRef(0);
  const pendingImageCountRef = useRef(0);
  const pendingTextFileCountRef = useRef(0);
  const pendingTextFileBytesRef = useRef(0);
  const pendingImageBytesRef = useRef(0);
  const attachedUploadsRef = useRef(attachedUploads);
  /** Uploads in flight, by id: a chip's removal aborts its handle. */
  const uploadHandlesRef = useRef(new Map<string, UploadHandle>());
  const uploadHostIdRef = useRef(uploadHostId);
  const lastMeasuredValueRef = useRef(value);
  const resolveUploadHostRef = useRef(resolveUploadHost);
  submissionBlockedRef.current = submissionBlocked;
  valueRef.current = value;
  attachedImagesRef.current = attachedImages;
  attachedTextFilesRef.current = attachedTextFiles;
  attachedUploadsRef.current = attachedUploads;
  uploadHostIdRef.current = uploadHostId;
  resolveUploadHostRef.current = resolveUploadHost;

  const captureDraft = useCallback((): ChatDraft => {
    const uploads = attachedUploadsRef.current;
    const draft: ChatDraft = {
      value: valueRef.current,
      images: attachedImagesRef.current.map(imageToDraftImage),
      files: attachedTextFilesRef.current.map(textFileToDraftFile),
      ...(promptOnlyRef.current ? { promptOnly: true } : {}),
      uploads,
    };
    // Establish intent from every live chip before unfinished upload payloads are omitted.
    if (requiresPromptMode(draft)) draft.promptOnly = true;
    draft.uploads = attachedUploadsToDraftUploads(uploads);
    return draft;
  }, []);
  const insertTextAtCursor = useCallback((text: string) => {
    const ta = textareaRef.current;
    if (!ta) {
      setValue((v) => v + (v ? " " : "") + text);
      return;
    }
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? ta.value.length;
    const before = ta.value.slice(0, start);
    const after = ta.value.slice(end);
    const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
    const newVal = before + sep + text + after;
    setValue(newVal);
    setAtQuery(null);
    setSlashMatch(null);
    requestAnimationFrame(() => {
      if (!ta) return;
      const pos = start + sep.length + text.length;
      ta.setSelectionRange(pos, pos);
      ta.focus();
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
    });
  }, []);
  const {
    isRecording,
    isPaused,
    isReviewing,
    isTranscribing,
    isPlayingPreview,
    previewCurrentTime,
    previewDuration,
    transcribeError,
    captureRef,
    toggle: toggleDictation,
    cancel: cancelDictation,
    stop: stopDictation,
    togglePause: togglePauseDictation,
    retry: retryDictation,
    playPreview: playPreviewDictation,
    pausePreview: pausePreviewDictation,
    seekPreview: seekPreviewDictation,
    confirmTranscribe: confirmTranscribeDictation,
  } = useDictation({
    scope: draftKey,
    identityMove: draftIdentityMove,
    // `after` comes back with the transcript from the server job, so a send or
    // queue chosen before a session switch (which remounts this composer) holds.
    // The run may have started or ended since: queue while the agent runs
    // (Send becomes a follow-up), send when idle (nothing left to queue behind).
    onTranscript: (text, after) => {
      const base = valueRef.current;
      const sep = base.length > 0 && !base.endsWith(" ") ? " " : "";
      const finalText = base + sep + text;
      insertTextAtCursor(text);
      // A send/queue chosen before Edit started now remains an unsent draft.
      if (submissionBlockedRef.current) {
        toast.success(t("chatInput.dictationSuccess"));
        return;
      }
      if (after && sendSideQuestion(finalText.trim(), finalText)) {
        return;
      } else if (after && onFollowUp) {
        sendQueued(after === "send" ? "followup" : after, finalText);
      } else if (after && !isStreaming) {
        void handleSend(finalText);
      } else {
        toast.success(t("chatInput.dictationSuccess"));
      }
    },
    onError: (err) => {
      const msg =
        err === "Microphone not supported in this browser or context"
          ? t("chatInput.dictationNotSupported")
          : err === "Microphone access denied"
          ? t("chatInput.dictationPermissionDenied")
          : err === "No speech detected"
          ? t("chatInput.dictationNoSpeech")
          : err === "Transcription timed out"
          ? t("chatInput.dictationTimedOut")
          : err === "Transcription failed"
          ? t("chatInput.dictationFailed")
          : err;
      toast.error(msg);
    },
  });
  // From the review deck the recorder has already stopped, so finishing with a
  // send/queue choice transcribes the reviewed recording instead.
  const stopAndFinishDictation = useCallback((after: SttAfter) => {
    if (submissionBlockedRef.current) return;
    if (isReviewing) confirmTranscribeDictation({ after });
    else stopDictation({ after });
  }, [isReviewing, confirmTranscribeDictation, stopDictation]);
  // While the recording deck replaces the textarea there is no focused input,
  // so Escape/Enter are handled at window level: Escape cancels/discard, Enter
  // retries after an error or converts the recording to text.
  useEffect(() => {
    if (!(isRecording || isPaused || isReviewing || isTranscribing || transcribeError)) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (composerGroupRef.current?.closest("[inert]")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        cancelDictation();
      } else if (e.key === "Enter" && !e.shiftKey && !isTranscribing) {
        // Let focused deck/toolbar controls keep their own activation;
        // only hijack Enter from the non-interactive page context.
        const target = e.target as HTMLElement | null;
        if (target && target.closest("button, input, textarea, select, a, [role='button']")) return;
        e.preventDefault();
        if (transcribeError) retryDictation();
        else if (isReviewing) confirmTranscribeDictation();
        else stopDictation();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isRecording, isPaused, isReviewing, isTranscribing, transcribeError, cancelDictation, retryDictation, confirmTranscribeDictation, stopDictation]);

  useImperativeHandle(ref, () => ({
    focus() {
      textareaRef.current?.focus();
    },
    insertIfEmpty(text: string, options?: PromptSendOptions) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim()) return;
      if (options?.promptOnly && text.trim()) setPromptOnly(true);
      setValue(text);
      setAtQuery(null);
      setSlashMatch(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    prependText(text: string) {
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const combined = [text, current].filter((t) => t.trim()).join("\n\n");
      setValue(combined);
      setAtQuery(null);
      setSlashMatch(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(combined.length, combined.length);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    insertText: insertTextAtCursor,
    addFiles(files: File[]) {
      processFiles(files);
    },
    openSessionInfo() {
      // No ring on this screen (mobile "hidden" placement) — nothing to open.
      if (ringHidden) return;
      setContextOpen(true);
    },
    retargetPendingRecovery(from, to) {
      const identity = draftRecoveryIdentityRef.current;
      if (identity.key === from) identity.key = to;
      for (const pending of inflightSendRecoveries) if (pending.key === from) pending.key = to;
    },
  }));
  const patchUpload = useCallback((id: string, patch: Partial<AttachedUpload>) => {
    setAttachedUploads((prev) => prev.map((upload) => (upload.id === id ? { ...upload, ...patch } : upload)));
  }, []);

  /** Uploads the chip's file to its host; a retry resumes at the host's offset (same id). While a transient failure
   *  waits to resume by itself, the chip keeps `uploading` and shows the failure in `error`. */
  const runUpload = useCallback((upload: AttachedUpload) => {
    if (!upload.file) return;
    const { id, size } = upload;
    let shownPercent = -1;
    let active: UploadHandle | undefined;
    let aborted = false;
    const resolveOwner = resolveUploadHostRef.current;
    const promise = (async () => {
      const hostId = upload.hostId || (resolveOwner ? await resolveOwner() : uploadHostIdRef.current);
      if (aborted) throw new DOMException("Upload cancelled", "AbortError");
      if (!hostId) throw new Error(t("agentSession.uploadOwnerUnavailable"));
      patchUpload(id, { hostId });
      active = uploadFile(upload.file!, hostId, (received) => {
        // One render per whole percent: the host acks up to every 16 ms.
        const percent = Math.floor((received * 100) / Math.max(1, size));
        if (percent === shownPercent) return;
        shownPercent = percent;
        patchUpload(id, { received });
      }, id, (error) => patchUpload(id, { error: error === null ? null : uploadErrorMessage(error) }));
      return await active.promise;
    })();
    const handle: UploadHandle = { id, promise, abort() { aborted = true; active?.abort(); } };
    uploadHandlesRef.current.set(id, handle);
    const settle = (patch: Partial<AttachedUpload>) => {
      // Removed or switched meanwhile: its abort ended it.
      if (uploadHandlesRef.current.get(id) !== handle) return;
      uploadHandlesRef.current.delete(id);
      patchUpload(id, patch);
    };
    handle.promise.then(
      ({ proof }) => settle({ status: "done", received: size, error: null, proof }),
      // 410: the worker already cancelled it on its host (the page went into the back/forward cache). A Retry under a
      // new id starts over, so the cancel still pending for this one can never reach it — and its old proof is gone
      // with it, so the replacement can never be credited with it.
      (error: unknown) => settle({ status: "error", error: uploadErrorMessage(error), ...(error instanceof UploadFailedError && error.status === 410 ? { id: randomUUID(), proof: undefined } : {}) }),
    );
  }, [patchUpload, t]);

  /** Attaches files As file and starts their uploads: up to MAX_UPLOAD_BYTES each, MAX_UPLOADS_PER_MESSAGE in all
   *  (the only refusals left, spec U2). `previewUrls[i]`: an image's thumbnail, made here when missing. Returns how
   *  many were attached. */
  const attachAsFiles = useCallback((files: File[], previewUrls: string[] = []): number => {
    const room = Math.max(0, MAX_UPLOADS_PER_MESSAGE - attachedUploadsRef.current.length);
    const fitting = files.flatMap((file, i) => (file.size <= MAX_UPLOAD_BYTES ? [{ file, previewUrl: previewUrls[i] }] : []));
    const added = fitting.slice(0, room).map(({ file, previewUrl }): AttachedUpload => ({
      id: randomUUID(),
      name: file.name,
      size: file.size,
      hostId: resolveUploadHostRef.current ? "" : uploadHostIdRef.current,
      file,
      received: 0,
      status: "uploading",
      error: null,
      previewUrl: previewUrl ?? (file.type.startsWith("image/") ? URL.createObjectURL(file) : null),
    }));
    if (fitting.length < files.length) {
      setAttachError(t("chatInput.attachmentUploadTooLarge", { count: files.length - fitting.length, size: `${MAX_UPLOAD_BYTES / 1024 ** 3} GB` }));
    } else if (added.length < fitting.length) {
      setAttachError(t("chatInput.attachmentUploadLimit", { count: MAX_UPLOADS_PER_MESSAGE }));
    }
    if (added.length === 0) return 0;
    // Counted at once: another batch in the same tick sees these.
    attachedUploadsRef.current = [...attachedUploadsRef.current, ...added];
    setAttachedUploads((prev) => [...prev, ...added]);
    added.forEach(runUpload);
    return added.length;
  }, [runUpload, t]);

  /** Whether `bytes` more of images (`extra` more of them) still fit the inline budget the send checks. */
  const fitsInline = useCallback((bytes: number, extra = 0): boolean => {
    const images = attachedImagesRef.current;
    const used = images.reduce((total, image) => total + attachedImageBytes(image), 0) + pendingImageBytesRef.current;
    return images.length + pendingImageCountRef.current + extra < MAX_ATTACHED_IMAGES && used + bytes <= MAX_TOTAL_ATTACHED_IMAGE_BYTES;
  }, []);

  /** Images go Inline while the message's inline budget has room; the rest go As file, with a notice. */
  const processImageFiles = useCallback(async (files: File[]) => {
    const imageFiles: File[] = [];
    const asFiles: File[] = [];
    let inlineBytes = 0;
    for (const file of files) {
      if (fitsInline(inlineBytes + file.size, imageFiles.length)) {
        imageFiles.push(file);
        inlineBytes += file.size;
      } else {
        asFiles.push(file);
      }
    }
    const switched = attachAsFiles(asFiles);
    if (switched > 0) setAttachNotice(t("chatInput.imagesAsFile", { count: switched }));
    if (!imageFiles.length) return;
    const revision = attachmentRevisionRef.current;
    const identityRevision = attachmentIdentityRevisionRef.current;
    pendingImageCountRef.current += imageFiles.length;
    pendingImageBytesRef.current += inlineBytes;
    const created: AttachedImage[] = [];
    try {
      const newImages = await Promise.all(
        imageFiles.map(async (file) => {
          const image: AttachedImage = { data: await readBase64(file), mimeType: file.type, previewUrl: URL.createObjectURL(file), file };
          created.push(image);
          return image;
        }),
      );
      // The composer was cleared/sent while the reads were in flight —
      // drop the batch instead of re-appending stale attachments.
      if (attachmentRevisionRef.current !== revision) {
        newImages.forEach(revokeImagePreview);
        return;
      }
      setAttachedImages((prev) => {
        // These reads already passed the picker budget before the move.
        // A merged target must not take away their reserved slots.
        const accepted = identityRevision !== attachmentIdentityRevisionRef.current
          ? newImages
          : newImages.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - prev.length));
        newImages.slice(accepted.length).forEach(revokeImagePreview);
        return [...prev, ...accepted];
      });
      setAttachError(null);
    } catch {
      // A failed read in the batch must not leak the siblings' blob URLs.
      created.forEach(revokeImagePreview);
      setAttachError(t("chatInput.attachmentImageReadFailed"));
    } finally {
      pendingImageCountRef.current -= imageFiles.length;
      pendingImageBytesRef.current -= inlineBytes;
    }
  }, [attachAsFiles, fitsInline, t]);

  /** Text is inlined while it fits the text budget; past it, when it turns out binary, and always for a PDF (omp reads
   *  it as a document; its decoded bytes are not text), it goes As file. */
  const processTextFiles = useCallback(async (files: File[]) => {
    // In-flight batches reserve their bytes too, so two overlapping drops
    // cannot each fit under the aggregate budget on their own.
    const { accepted: textFiles } = selectTextAttachments(files.filter((file) => file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)), {
      usedBytes: attachedTextFilesRef.current.reduce((total, file) => total + file.size, 0) + pendingTextFileBytesRef.current,
      usedSlots: attachedTextFilesRef.current.length + pendingTextFileCountRef.current,
    });
    attachAsFiles(files.filter((file) => !textFiles.includes(file)));
    if (!textFiles.length) return;
    const revision = attachmentRevisionRef.current;
    const identityRevision = attachmentIdentityRevisionRef.current;
    pendingTextFileCountRef.current += textFiles.length;
    pendingTextFileBytesRef.current += textFiles.reduce((total, file) => total + file.size, 0);
    try {
      const readFiles = await Promise.all(
        textFiles.map(async (file): Promise<AttachedTextFile> => ({
          name: file.name,
          mimeType: file.type,
          content: await file.text(),
          size: file.size,
        })),
      );
      // The composer was cleared/sent while the reads were in flight —
      // drop the batch instead of re-appending stale attachments.
      if (attachmentRevisionRef.current !== revision) return;
      // Binary content cannot be inlined into the prompt: NUL bytes, or
      // U+FFFD replacement characters left by mis-decoded binary (e.g.
      // UTF-16 text read as UTF-8).
      const binary = readFiles.map((file) => file.content.includes("\u0000") || file.content.includes("\uFFFD"));
      const newFiles = readFiles.filter((_, index) => !binary[index]);
      attachAsFiles(textFiles.filter((_, index) => binary[index]));
      setAttachedTextFiles((prev) => [
        ...prev,
        ...(identityRevision !== attachmentIdentityRevisionRef.current
          ? newFiles
          : newFiles.slice(0, Math.max(0, MAX_ATTACHED_TEXT_FILES - prev.length))),
      ]);
    } catch {
      setAttachError(t("chatInput.attachmentTextReadFailed"));
    } finally {
      pendingTextFileCountRef.current -= textFiles.length;
      pendingTextFileBytesRef.current -= textFiles.reduce((total, file) => total + file.size, 0);
    }
  }, [attachAsFiles, t]);

  const processFiles = useCallback((files: File[]) => {
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    const otherFiles = files.filter((file) => !file.type.startsWith("image/"));
    void processImageFiles(imageFiles);
    void processTextFiles(otherFiles);
  }, [processImageFiles, processTextFiles]);

  const processFilesRef = useRef(processFiles);
  processFilesRef.current = processFiles;
  const pasteClipboardImage = useCallback(async () => {
    setPlusMenuOpen(false);
    const revision = attachmentRevisionRef.current;
    try {
      // Start the read in the click gesture: Safari requires user activation.
      const items = await navigator.clipboard.read();
      const files: File[] = [];
      for (const item of items) {
        const type = item.types.find((type) => type.startsWith("image/"));
        if (!type) continue;
        try {
          // One past the inline budget goes As file, as from the picker.
          files.push(new File([await item.getType(type)], "clipboard-image", { type }));
        } catch {
          // One entry can disappear between the `types` snapshot and the read
          // (NotFoundError). Keep whatever the other items yielded.
        }
      }
      if (revision !== attachmentRevisionRef.current) return;
      if (files.length) processFilesRef.current(files);
      else setAttachError(t("chatInput.clipboardImageFailed"));
    } catch {
      if (revision === attachmentRevisionRef.current) setAttachError(t("chatInput.clipboardImageFailed"));
    }
  }, [t]);

  // The clipboard read API exists only in a secure context, so a plain-http LAN
  // session (`npm run dev:lan` on http://192.168.x.x) cannot use this at all.
  // Hide the item rather than offer an entry that can only fail. The plus menu
  // is never open on the server, so reading navigator here cannot desync.
  const canReadClipboardImages =
    typeof navigator !== "undefined" && typeof navigator.clipboard?.read === "function";

  const removeImage = useCallback((index: number) => {
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      return next;
    });
    setAttachError(null);
    setAttachNotice(null);
  }, []);

  const removeTextFile = useCallback((index: number) => {
    setAttachedTextFiles((prev) => prev.filter((_, fileIndex) => fileIndex !== index));
    setAttachError(null);
  }, []);

  const clearImages = useCallback(() => {
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, []);

  const clearTextFiles = useCallback(() => {
    setAttachedTextFiles([]);
  }, []);

  /** Removing a chip aborts its upload, or has the host delete what it staged. */
  const removeUpload = useCallback((id: string) => {
    const handle = uploadHandlesRef.current.get(id);
    uploadHandlesRef.current.delete(id);
    const hostId = attachedUploadsRef.current.find((upload) => upload.id === id)?.hostId;
    if (handle) handle.abort();
    else if (hostId) discardUpload(id, hostId);
    setAttachedUploads((prev) => {
      const removed = prev.find((upload) => upload.id === id);
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return prev.filter((upload) => upload.id !== id);
    });
    setAttachError(null);
    setAttachNotice(null);
  }, []);

  const retryUpload = useCallback((id: string) => {
    const upload = attachedUploadsRef.current.find((each) => each.id === id);
    if (!upload?.file || upload.status !== "error") return;
    patchUpload(id, { status: "uploading", error: null });
    runUpload(upload);
  }, [patchUpload, runUpload]);

  /** Inline -> As file: the image's file (rebuilt from its bytes for one restored from a draft) is uploaded instead. */
  const switchImageToFile = useCallback((image: AttachedImage) => {
    const file = image.file ?? new File(
      [Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0))],
      `image.${image.mimeType.slice("image/".length)}`,
      { type: image.mimeType },
    );
    if (!attachAsFiles([file], [image.previewUrl])) return;
    setAttachedImages((prev) => prev.filter((each) => each !== image));
  }, [attachAsFiles]);

  /** As file -> Inline, while it fits the inline budget: its upload is dropped. */
  const switchUploadToInline = useCallback(async (upload: AttachedUpload) => {
    const { id, file, previewUrl } = upload;
    if (!file || !previewUrl || !fitsInline(file.size)) return;
    const revision = attachmentRevisionRef.current;
    pendingImageCountRef.current += 1;
    pendingImageBytesRef.current += file.size;
    try {
      const data = await readBase64(file);
      if (attachmentRevisionRef.current !== revision || !attachedUploadsRef.current.some((each) => each.id === id)) return;
      const handle = uploadHandlesRef.current.get(id);
      uploadHandlesRef.current.delete(id);
      if (handle) handle.abort();
      else if (upload.hostId) discardUpload(id, upload.hostId);
      setAttachedUploads((prev) => prev.filter((each) => each.id !== id));
      setAttachedImages((prev) => [...prev, { data, mimeType: file.type, previewUrl, file }]);
    } catch {
      setAttachError(t("chatInput.attachmentImageReadFailed"));
    } finally {
      pendingImageCountRef.current -= 1;
      pendingImageBytesRef.current -= file.size;
    }
  }, [fitsInline, t]);

  /** After a send the uploads belong to the prompt: the chips go, what the host staged stays. Any still in flight
   *  (a cleared composer) is aborted. */
  const clearUploads = useCallback(() => {
    for (const handle of uploadHandlesRef.current.values()) handle.abort();
    uploadHandlesRef.current.clear();
    setAttachedUploads((prev) => {
      for (const upload of prev) if (upload.previewUrl) URL.revokeObjectURL(upload.previewUrl);
      return [];
    });
  }, []);

  const clearInput = useCallback(() => {
    setValue("");
    setPromptOnly(false);
    setAtQuery(null);
    setSlashMatch(null);
    setHistoryMenuOpen(false);
    if (draftKey) clearDraft(draftKey);
    if (draftKeyRef.current && draftKeyRef.current !== draftKey) clearDraft(draftKeyRef.current);
    clearImages();
    clearTextFiles();
    clearUploads();
    setAttachNotice(null);
    // Invalidate any attachment reads still in flight.
    attachmentRevisionRef.current += 1;
    setQueuedDeleteTarget(null);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [clearImages, clearTextFiles, clearUploads, draftKey]);

  useLayoutEffect(() => {
    if (!draftKey || draftKeyRef.current !== draftKey) return;
    const draft = captureDraft();
    persistedDraftRef.current = draft;
    setDraft(draftKey, draft);
  }, [attachedImages, attachedTextFiles, attachedUploads, draftKey, value, promptOnly, captureDraft]);

  useLayoutEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;

    if (draftIdentityMove !== consumedIdentityMoveRef.current
      && draftIdentityMove?.from === previousDraftKey && draftIdentityMove.to === draftKey) {
      consumedIdentityMoveRef.current = draftIdentityMove;
      attachmentIdentityRevisionRef.current += 1;
      draftRecoveryIdentityRef.current.key = draftKey;
      // The hook's transfer may precede this batch's mounted state updates.
      // Add only live deltas to its merged snapshot, not the source twice.
      const source = draftIdentityMove.sourceDraft ?? persistedDraftRef.current;
      const draft = getDraft(draftKey);
      setPromptOnly(promptOnlyRef.current || Boolean(draft?.promptOnly));
      draftKeyRef.current = draftKey;
      setValue((current) => {
        const transferred = draft?.value ?? "";
        if (!source || current === source.value) return transferred;
        const destination = source.value && transferred.startsWith(source.value)
          ? transferred.slice(source.value.length).replace(/^\n\n/, "")
          : transferred;
        return mergeRecoveredText(destination, { text: current });
      });
      setAttachedImages((current) => {
        // Match occurrences, not a set: intentional identical attachments in
        // the source or target must retain their original multiplicity.
        const remaining = [...(source?.images ?? [])];
        const added = current.filter((image) => {
          const index = remaining.findIndex((item) => item.data === image.data && item.mimeType === image.mimeType);
          if (index === -1 && source) return true;
          if (index !== -1) remaining.splice(index, 1);
          revokeImagePreview(image);
          return false;
        });
        return [...draftImagesToAttachedImages(draft?.images), ...added];
      });
      setAttachedTextFiles((current) => {
        const remaining = [...(source?.files ?? [])];
        const added = current.filter((file) => {
          const index = remaining.findIndex((item) => item.name === file.name && item.mimeType === file.mimeType
            && item.content === file.content && item.size === file.size);
          if (index === -1) return Boolean(source);
          remaining.splice(index, 1);
          return false;
        });
        return [...draftFilesToAttachedFiles(draft?.files), ...added];
      });
      // The same composer's uploads stay; the transferred draft's finished ones join them once.
      setAttachedUploads((current) => [
        ...draftUploadsToAttachedUploads(draft?.uploads).filter((upload) => !current.some((each) => each.id === upload.id)),
        ...current,
      ]);
      setQueuedDeleteTarget(null);
      return;
    }

    // Invalidate any attachment reads still in flight for the old session so
    // they cannot append onto the new session's composer, and drop any stale
    // validation banner along with the old draft.
    attachmentRevisionRef.current += 1;
    draftRecoveryIdentityRef.current = { key: draftKey };
    setAttachError(null);
    setAttachNotice(null);
    setQueuedDeleteTarget(null);

    if (previousDraftKey) {
      setDraft(previousDraftKey, captureDraft());
    }

    const draft = draftKey ? getDraft(draftKey) : null;
    draftKeyRef.current = draftKey;
    setPromptOnly(Boolean(draft?.promptOnly));
    setValue(draft?.value ?? "");
    setAtQuery(null);
    setSlashMatch(null);
    setHistoryMenuOpen(false);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return draftImagesToAttachedImages(draft?.images);
    });
    setAttachedTextFiles(draftFilesToAttachedFiles(draft?.files));
    // shortcut: an upload still in flight is lost on a switch, as on a reload; keep its handle across drafts if users
    // switch chats mid-upload often.
    for (const handle of uploadHandlesRef.current.values()) handle.abort();
    uploadHandlesRef.current.clear();
    setAttachedUploads((prev) => {
      for (const upload of prev) if (upload.previewUrl) URL.revokeObjectURL(upload.previewUrl);
      return draftUploadsToAttachedUploads(draft?.uploads);
    });
  }, [draftKey, draftIdentityMove, setPromptOnly, captureDraft]);

  // Recover text returned from a dismissed question-answer dialog or an
  // edited queued message: the recovery payload may target this composer's
  // key even if a newer local value exists, so merge it in front.
  useLayoutEffect(() => subscribeDraftRecovery((key, recovery) => {
    if (draftKeyRef.current !== key) return;
    const { text } = recovery;
    if (recovery.promptOnly) setPromptOnly(true);
    // Merge with pending edits rather than replacing them with a store snapshot.
    setValue((current) => mergeRecoveredText(current, recovery));
    const images = recovery.images ?? [];
    if (images.length) {
      setAttachedImages((prev) => [...prev, ...draftImagesToAttachedImages(images)]);
    }
    const files = draftFilesToAttachedFiles(recovery.files);
    if (files.length) {
      setAttachedTextFiles((prev) => [...prev, ...files]);
    }
    const uploads = draftUploadsToAttachedUploads(recovery.uploads);
    if (uploads.length) {
      setAttachedUploads((prev) => [...prev, ...uploads.filter((upload) => !prev.some((each) => each.id === upload.id))]);
    }
    setAtQuery(null);
    setSlashMatch(null);
    setHistoryMenuOpen(false);
    requestAnimationFrame(() => {
      if (draftKeyRef.current !== key) return;
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      ta.style.height = "auto";
      ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
    });
  }), []);

  useLayoutEffect(() => {
    if (value === lastMeasuredValueRef.current) return;
    lastMeasuredValueRef.current = value;
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    if (value) ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  }, [value]);
  useEffect(() => {
    return () => {
      // Drop any reads still in flight when the composer goes away entirely
      // (they would otherwise touch state/URLs of a dead component).
      attachmentRevisionRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const uploadHandles = uploadHandlesRef.current;
    return () => {
      attachedImagesRef.current.forEach(revokeImagePreview);
      for (const handle of uploadHandles.values()) handle.abort();
      for (const upload of attachedUploadsRef.current) if (upload.previewUrl) URL.revokeObjectURL(upload.previewUrl);
    };
  }, []);

  /** Send waits for every upload (spec U2): refused with a banner while one is in flight or failed. */
  const rejectsPendingUploads = useCallback((): boolean => {
    const uploads = attachedUploadsRef.current;
    const failed = uploads.filter((upload) => upload.status === "error").length;
    const uploading = uploads.filter((upload) => upload.status === "uploading").length;
    if (failed) setAttachError(t("chatInput.uploadsFailedBlock", { count: failed }));
    else if (uploading) setAttachError(t("chatInput.uploadsWaiting", { count: uploading }));
    return failed + uploading > 0;
  }, [t]);

  const [isSubmitting, setIsSubmitting] = useState(false);

  /** Run a client builtin. True once handled; the composer is cleared only on
   * success and only if it still holds what was sent (the user may have
   * started typing while the command ran). */
  const runBuiltinCommand = useCallback(async (msg: string, overrideText?: string, images?: AttachedImage[]): Promise<boolean> => {
    if (submissionBlockedRef.current || !onBuiltinCommand) return false;
    const sentValue = overrideText ?? valueRef.current;
    setIsSubmitting(true);
    try {
      const result = await onBuiltinCommand(msg, images);
      if (!result.handled) return false;
      if (!submissionBlockedRef.current && !result.error && !result.retainInput && (overrideText !== undefined || valueRef.current === sentValue)) clearInput();
      return true;
    } finally {
      setIsSubmitting(false);
    }
  }, [onBuiltinCommand, clearInput]);

  /** `/btw` asks a side question beside any run: never a prompt, never
   * queued. Attachments cannot ride along, so refuse and keep the draft
   * rather than drop them. False when `msg` is not `/btw`. */
  const sendSideQuestion = useCallback((msg: string, overrideText?: string): boolean => {
    if (!/^\/btw(\s|$)/.test(msg) || !onBuiltinCommand) return false;
    if (attachedImagesRef.current.length || attachedTextFilesRef.current.length || attachedUploadsRef.current.length) {
      toast.error(t("btw.attachmentsUnsupported"));
      return true;
    }
    runBuiltinCommand(msg, overrideText).catch(toastBtwError);
    return true;
  }, [onBuiltinCommand, runBuiltinCommand, t]);

  const handleSend = useCallback(async (overrideText?: string) => {
    const raw = overrideText ?? value;
    const msg = raw.trim();
    if (!msg && !attachedImages.length && !attachedTextFiles.length && !attachedUploads.length) return;
    if (submissionBlockedRef.current) return;
    onAudioUnlock?.();
    if (sendSideQuestion(msg, overrideText)) return;
    if (rejectsPendingUploads()) return;
    if (msg.startsWith("/") && onBuiltinCommand) {
      const expansion = expandWebSlashCommand(msg);
      // Attached files must not bypass a web prompt command: "/goal …" with
      // an attachment would otherwise reach omp as literal text and its goal
      // marker would never be set. The expanded prompt rides the normal send
      // pipeline with the images. Action builtins (copy/compact/…) cannot
      // carry attachments, so with attachments they keep the raw send below.
      if (attachedImages.length === 0 && attachedTextFiles.length === 0 && attachedUploads.length === 0
        || expansion.kind === "expand") {
        const prompt = composeMessageWithTextAttachments(expansion.kind === "expand" ? expansion.prompt : msg, attachedTextFiles);
        const validationError = validateOutgoingPrompt(prompt, attachedImages);
        if (validationError) {
          setAttachError(validationError);
          return;
        }
        if (await runBuiltinCommand(msg, overrideText, attachedImages.length ? attachedImages : undefined)) return;
      }
    }
    if (submissionBlockedRef.current) return;
    const composedMessage = composeMessageWithTextAttachments(msg, attachedTextFiles);
    const validationError = validateOutgoingPrompt(composedMessage, attachedImages);
    if (validationError) {
      setAttachError(validationError);
      return;
    }
    setAttachError(null);
    const key = draftKeyRef.current;
    const images = attachedImages.length ? attachedImages : undefined;
    const recovery = { text: msg, images: images?.map(imageToDraftImage), files: attachedTextFiles.length ? attachedTextFiles.map(textFileToDraftFile) : undefined, ...uploadRecovery(attachedUploads), ...(promptOnlyRef.current ? { promptOnly: true } : {}) };
    // Preserve explicit prompt intent when attachments would otherwise leave a shell-looking string.
    const sendTail: [uploads?: string[], proofs?: Record<string, string>, options?: PromptSendOptions] = uploadArgs(attachedUploads);
    if (attachedTextFiles.length || promptOnlyRef.current) sendTail[2] = { promptOnly: true };
    const pending = onSend(composedMessage, images, ...sendTail);
    clearInput();
    try {
      const result = await pending;
      if (result.status === "rejected") {
        const destination = result.recoveryKey ?? key;
        if (destination) recoverDraft(destination, recovery);
      }
    } catch (error) {
      if (key) recoverDraft(key, recovery);
      throw error;
    }
  }, [value, attachedImages, attachedTextFiles, attachedUploads, isStreaming, isSubmitting, onBuiltinCommand, onSend, clearInput, onAudioUnlock, rejectsPendingUploads, runBuiltinCommand, sendSideQuestion]);

  // Slash token follows the caret, not the input start: typing a slash after
  // real text must still open the palette (see extractSlashQuery).
  const [slashMatch, setSlashMatch] = useState<SlashQueryMatch | null>(null);
  const slashQuery = slashMatch === null ? null : slashMatch.query.toLowerCase();
  const isMidPromptSkillLookup = slashMatch?.mode === "mid-prompt";
  const [dormantSkillNames, setDormantSkillNames] = useState<Set<string>>(() => new Set());

  // The skill-dormancy lookup runs only while the slash menu is up; a remote
  // workspace has no daemon-backed skills route, so skip it there.
  const slashMenuOpenActive = slashQuery !== null;
  useEffect(() => {
    if (uploadHostId !== LOCAL_HOST_ID) { setDormantSkillNames(new Set()); return; }
    if (!slashMenuOpenActive || !cwd) return;
    const controller = new AbortController();
    void fetch(`/api/skills?cwd=${encodeURIComponent(cwd)}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ skills?: Array<{ name?: string; disableModelInvocation?: boolean }> }> : null)
      .then((data) => {
        if (!data || controller.signal.aborted) return;
        setDormantSkillNames(new Set((data.skills ?? []).flatMap((skill) => skill.disableModelInvocation && skill.name ? [skill.name] : [])));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [cwd, uploadHostId, slashMenuOpenActive]);

  const builtinSlashCommands: SlashCommandPaletteItem[] = React.useMemo(
    () => BUILTIN_SLASH_COMMAND_DEFS
      // The /advisor command is linked to Settings → Enable Advisor: hidden
      // from the palette while the advisor is disabled.
      .filter((def) => def.name !== "advisor" || advisorEnabled)
      .map((def) => ({
        name: def.name,
        description: t(def.descriptionKey),
        ...(def.argumentHintKey ? { argumentHint: t(def.argumentHintKey) } : {}),
        source: "builtin" as const,
      })),
    [t, advisorEnabled],
  );

  // Externally reported commands (extension/prompt/skill/ompBuiltin) group
  // below the client built-ins; any name the web UI intercepts itself —
  // whether an omp builtin or a user extension — is dropped so each command
  // appears exactly once and the client interception behavior is unchanged.
  const externalSlashCommands: SlashCommandPaletteItem[] = React.useMemo(
    () => (slashCommands ?? []).flatMap((command): SlashCommandPaletteItem[] => {
      const source = command.source as string;
      if (CLIENT_BUILTIN_COMMAND_NAMES.has(command.name)) return [];
      if (source === "builtin" || source === "ompBuiltin") {
        return [{ name: command.name, description: command.description, argumentHint: command.argumentHint, source: "ompBuiltin" }];
      }
      return [command];
    }),
    [slashCommands],
  );

  const filteredSlashCommands = (() => {
    if (slashQuery === null || slashMatch === null) return [];
    // Mid-prompt slash: only `/skill:` mentions execute there, so the palette
    // narrows to skills and the accepted pick inserts the normalized
    // `/skill:name` mention (port of upstream 4d50e354).
    if (isMidPromptSkillLookup) {
      return externalSlashCommands
        .filter((command) => {
          if (command.source !== "skill" && !command.name.startsWith("skill:")) return false;
          const cleanName = command.name.replace(/^skill:/i, "").toLowerCase();
          const fullName = command.name.toLowerCase();
          const description = command.description?.toLowerCase() ?? "";
          return cleanName.includes(slashQuery) || fullName.includes(slashQuery) || description.includes(slashQuery);
        })
        .sort((a, b) => {
          const rankDelta = slashMatchRank({ ...a, name: a.name.replace(/^skill:/i, "") }, slashQuery)
            - slashMatchRank({ ...b, name: b.name.replace(/^skill:/i, "") }, slashQuery);
          if (rankDelta !== 0) return rankDelta;
          const dormancyDelta = Number(isDormantSkillCommand(a, dormantSkillNames)) - Number(isDormantSkillCommand(b, dormantSkillNames));
          if (dormancyDelta !== 0) return dormancyDelta;
          return modelCollator.compare(a.name, b.name);
        });
    }
    // During a run the other builtins would only be queued as text; /btw runs beside the main run.
    const commands = [...(isStreaming ? builtinSlashCommands.filter((command) => command.name === "btw") : builtinSlashCommands), ...externalSlashCommands];
    return [...commands]
      .filter((command) => {
        const name = command.name.toLowerCase();
        const description = command.description?.toLowerCase() ?? "";
        return name.includes(slashQuery) || description.includes(slashQuery);
      })
      .sort((a, b) => {
        const rankDelta = slashMatchRank(a, slashQuery) - slashMatchRank(b, slashQuery);
        if (rankDelta !== 0) return rankDelta;
        const dormancyDelta = Number(isDormantSkillCommand(a, dormantSkillNames)) - Number(isDormantSkillCommand(b, dormantSkillNames));
        if (dormancyDelta !== 0) return dormancyDelta;
        return SLASH_SOURCE_ORDER[a.source] - SLASH_SOURCE_ORDER[b.source]
          || modelCollator.compare(a.name, b.name);
      });
  })();

  const groupedSlashCommands = (() => {
    const groups = new Map<SlashCommandSource, { source: SlashCommandSource; items: { command: SlashCommandPaletteItem; index: number }[] }>();
    for (const source of SLASH_SOURCES) {
      groups.set(source, { source, items: [] });
    }
    filteredSlashCommands.forEach((command, index) => {
      groups.get(command.source)?.items.push({ command, index });
    });
    return SLASH_SOURCES
      .map((source) => groups.get(source)!)
      .filter((group) => group.items.length > 0);
  })();

  const slashCommandCountLabel = slashQuery
    ? tn("chatInput.matchCount", filteredSlashCommands.length)
    : tn("chatInput.commandCount", filteredSlashCommands.length);

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    if (!cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    setAtQuery(extractAtQuery(text.slice(0, pos)));
  }, [cwd]);

  // Slash token state follows the caret (same shape as updateAtQuery); the
  // palette opens/closes via the effect keyed on the derived slashQuery.
  const updateSlashQuery = useCallback((text: string, cursor: number | null) => {
    const pos = cursor ?? text.length;
    setSlashMatch(extractSlashQuery(text.slice(0, pos)));
  }, []);

  const atQueryText = atQuery?.query ?? null;
  const atLocalMatches: FileIndexEntry[] = React.useMemo(() => (
    atQueryText !== null && fileIndex && fileIndex.workspaceKey === fileIndexOwner
      ? filterFileEntries(fileIndex.entries, atQueryText)
      : []
  ), [atQueryText, fileIndex, fileIndexOwner]);

  // When the client index is truncated (repo larger than the index cap),
  // local filtering cannot see deep files, so queries are also ranked
  // server-side against the full listing. A query with a directory prefix
  // goes to the server too: the server relaxes .gitignore filtering under
  // an explicitly typed prefix (#583), which the local listing cannot see.
  // Local matches render immediately and are replaced when the (debounced)
  // server result for the current query arrives; stale responses are
  // ignored via the query/cwd tag.
  const needsServerSearch = Boolean(atQueryText && fileIndex?.workspaceKey === fileIndexOwner && (fileIndex?.truncated || atQueryText.includes("/")));
  useEffect(() => {
    if (!needsServerSearch || !cwd || !atQueryText) return;
    const workspaceKey = fileIndexOwner;
    const controller = new AbortController();
    const query = atQueryText;
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ cwd, hostId: uploadHostId, q: query });
      if (sourceSessionId) params.set("sessionId", sourceSessionId);
      fetch(`/api/file-index?${params}`, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error(`file search failed: ${res.status}`);
          return res.json() as Promise<{ matches?: FileIndexEntry[] }>;
        })
        .then((data) => {
          if (!controller.signal.aborted && fileIndexOwnerRef.current === workspaceKey) {
            setAtServerResult({ workspaceKey, query, matches: data.matches ?? [] });
          }
        })
        .catch(() => {});
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [needsServerSearch, atQueryText, cwd, uploadHostId, sourceSessionId, fileIndexOwner]);

  const serverResultInUse = needsServerSearch
    && atServerResult !== null
    && atServerResult.workspaceKey === fileIndexOwner
    && atServerResult.query === atQueryText;
  const atMatches: FileIndexEntry[] = serverResultInUse ? atServerResult.matches : atLocalMatches;
  const historyMenuVisible = historyMenuOpen && inputHistory.length > 0;
  const slashMenuVisible = slashMenuOpen && slashQuery !== null;
  const atMenuVisible = atMenuOpen && atQuery !== null;
  const composerMenuId = historyMenuVisible
    ? historyListboxId
    : slashMenuVisible
      ? slashListboxId
      : atMenuVisible
        ? atListboxId
        : undefined;
  const composerActiveDescendant = historyMenuVisible
    ? `${historyListboxId}-${historyActiveIndex}`
    : slashMenuVisible && filteredSlashCommands.length > 0
      ? `${slashListboxId}-${slashActiveIndex}`
      : atMenuVisible && atMatches.length > 0
        ? `${atListboxId}-${atActiveIndex}`
        : undefined;

  // Open/reset the menu whenever the @token appears or changes (mirrors the
  // slash menu: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  useEffect(() => {
    if (atTokenKey === null) {
      setAtMenuOpen(false);
      setAtActiveIndex(0);
      return;
    }
    setAtMenuOpen(true);
    setAtActiveIndex(0);
  }, [atTokenKey]);

  // Fetch the file index when the menu opens. The server caches per cwd for
  // ~10s, so re-opening refreshes cheaply; while typing nothing refetches.
  const atTokenActive = atQuery !== null;
  useEffect(() => {
    if (!atTokenActive || !cwd) return;
    const workspaceKey = fileIndexOwner;
    const meta = fileIndexMetaRef.current;
    if (meta?.workspaceKey === workspaceKey && Date.now() - meta.fetchedAt < 10_000) return;
    if (fileIndexFetchingRef.current?.workspaceKey === workspaceKey) return;
    const controller = new AbortController();
    const request = { workspaceKey, controller };
    fileIndexFetchingRef.current = request;
    setFileIndexLoading(true);
    const params = new URLSearchParams({ cwd, hostId: uploadHostId });
    if (sourceSessionId) params.set("sessionId", sourceSessionId);
    fetch(`/api/file-index?${params}`, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`file index failed: ${res.status}`);
        return res.json() as Promise<{ files?: string[]; truncated?: boolean }>;
      })
      .then((data) => {
        if (controller.signal.aborted || fileIndexOwnerRef.current !== workspaceKey) return;
        setFileIndex({ workspaceKey, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated });
        fileIndexMetaRef.current = { workspaceKey, fetchedAt: Date.now() };
      })
      .catch(() => {
        if (fileIndexFetchingRef.current === request && !controller.signal.aborted) fileIndexMetaRef.current = null;
      })
      .finally(() => {
        if (fileIndexFetchingRef.current === request) {
          fileIndexFetchingRef.current = null;
          setFileIndexLoading(false);
        }
      });
    return () => {
      controller.abort();
      if (fileIndexFetchingRef.current === request) fileIndexFetchingRef.current = null;
    };
  }, [atTokenActive, cwd, uploadHostId, sourceSessionId, fileIndexOwner]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    if (!atQuery) return;
    const ta = textareaRef.current;
    const cursor = ta?.selectionStart ?? value.length;
    const before = value.slice(0, atQuery.start);
    let after = value.slice(cursor);
    // Completing inside a quoted token (@"my dir/… with the caret before the
    // closing quote): the replacement carries its own closing quote, so drop
    // the old one right after the caret (mirrors the TUI's applyCompletion).
    if (atQuery.quoted && after.startsWith('"')) {
      after = after.slice(1);
    }
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newValue = before + insert.text + after;
    const newPos = before.length + insert.cursorOffset;
    setValue(newValue);
    // setValue alone does not fire onChange — re-derive the token here. Files
    // end with a space (token closes, menu hides); directories end with "/"
    // before the caret (token stays open for drill-down into the directory).
    setAtQuery(extractAtQuery(newValue.slice(0, newPos)));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(newPos, newPos);
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    });
  }, [atQuery, value]);

  useEffect(() => {
    if (atActiveIndex >= atMatches.length) {
      setAtActiveIndex(Math.max(0, atMatches.length - 1));
    }
  }, [atMatches.length, atActiveIndex]);

  useEffect(() => {
    atItemRefs.current.length = atMatches.length;
  }, [atMatches.length]);

  useEffect(() => {
    if (!atMenuOpen) return;
    atItemRefs.current[atActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [atActiveIndex, atMenuOpen]);

  useEffect(() => {
    if (historyActiveIndex >= inputHistory.length) {
      setHistoryActiveIndex(Math.max(0, inputHistory.length - 1));
    }
  }, [inputHistory.length, historyActiveIndex]);

  useEffect(() => {
    historyItemRefs.current.length = inputHistory.length;
  }, [inputHistory.length]);

  useEffect(() => {
    if (!historyMenuOpen) return;
    historyItemRefs.current[historyActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [historyActiveIndex, historyMenuOpen]);

  const applyHistoryInput = useCallback((text: string) => {
    setValue(text);
    setHistoryMenuOpen(false);
    setHistoryActiveIndex(0);
    setAtQuery(null);
    setSlashMatch(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
    });
  }, []);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    // Replace only the slash token at the caret; text typed before it stays.
    // Mid-prompt picks normalize to `/skill:name` — only skill mentions
    // execute mid-prompt (port of upstream 4d50e354).
    const ta = textareaRef.current;
    const cursor = ta?.selectionStart ?? value.length;
    const start = slashMatch?.start ?? 0;
    const before = value.slice(0, start);
    const after = value.slice(cursor);
    const insertText = buildSlashInsertText(command.name, slashMatch?.mode ?? "leading");
    const nextValue = before + insertText + after;
    const caret = before.length + insertText.length;
    setValue(nextValue);
    setSlashMenuOpen(false);
    setSlashActiveIndex(0);
    setSlashMatch(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    });
  }, [slashMatch, value]);

  const sendQueued = useCallback((mode: "steer" | "followup", overrideText?: string) => {
    if (submissionBlockedRef.current) return;
    const raw = overrideText ?? value;
    const msg = raw.trim();
    if (!msg && !attachedImages.length && !attachedTextFiles.length && !attachedUploads.length) return;
    if (sendSideQuestion(msg, overrideText)) return;
    if (rejectsPendingUploads()) return;
    // `!cmd` runs right away during a run too, as in omp's terminal (upstream
    // #376); it is never queued as text. handleSend's shell branch dispatches it.
    // A prompt-only draft (attachments restored with prompt intent) is never a shell command.
    if (!promptOnlyRef.current && msg.startsWith("!") && !attachedImagesRef.current.length && !attachedTextFilesRef.current.length && !attachedUploadsRef.current.length) {
      void handleSend(overrideText);
      return;
    }
    const images = attachedImages.length ? attachedImages : undefined;
    const uploads = uploadArgs(attachedUploads);
    // The queue callbacks resolve false when omp refused the message: it goes
    // back, text and attachments together, to the draft it was sent from, even
    // if the user has typed or switched sessions since.
    const recoveryIdentity = draftRecoveryIdentityRef.current;
    const kept = { images: images?.map(imageToDraftImage), ...uploadRecovery(attachedUploads) };
    // #403: the send waits for omp as a held bubble in the transcript; the
    // composer only needs to win back the text when the store refused it.
    const trackSend = (queued: Promise<boolean>, text: string) => {
      const pending = { key: recoveryIdentity.key };
      inflightSendRecoveries.add(pending);
      const settle = () => inflightSendRecoveries.delete(pending);
      // The hook turns its own failures into `false`, so a rejection here is a
      // contract break: drop the registry entry and stay quiet (the send path
      // that broke owns its error surface), rather than leak it forever.
      void Promise.resolve(queued).then((ok) => {
        settle();
        if (ok === false && pending.key) recoverDraft(pending.key, { text, ...kept });
      }, settle);
    };
    onAudioUnlock?.();
    const streamingBehavior = mode === "steer" ? "steer" : "followUp";
    if (msg.startsWith("/") && onPromptWithStreamingBehavior) {
      const commandName = msg.slice(1).split(/\s+/)[0];
      // Same gate as the direct path (useAgentSession refuses /advisor while
      // disabled): queueing must not become a bypass around the toggle.
      if (commandName === "advisor" && !advisorEnabled) {
        toast.error(t("agentSession.advisorDisabled"));
        return;
      }
      // Web commands must be expanded even when queued: the raw slash text
      // would otherwise reach omp as a literal message (its /goal //plan are
      // TUI-only). Action commands (compact/...) keep the raw text so omp's
      // own ACP handlers can run them.
      const expansion = expandWebSlashCommand(msg);
      if (expansion.kind === "expand") {
        const prompt = composeMessageWithTextAttachments(expansion.prompt, attachedTextFiles);
        const validationError = validateOutgoingPrompt(prompt, attachedImages);
        if (validationError) {
          setAttachError(validationError);
          return;
        }
        trackSend(onPromptWithStreamingBehavior(prompt, streamingBehavior, images, ...uploads), prompt);
        setAttachError(null);
        clearInput();
        return;
      }
      if (expansion.kind === "usage-error") {
        toast.error(t("chatInput.commandUsageTitle"), t("agentSession.commandRequiresArgs", {
          command: expansion.command,
          usage: t(expansion.argumentHintKey),
        }));
        return;
      }
      const prompt = composeMessageWithTextAttachments(msg, attachedTextFiles);
      const validationError = validateOutgoingPrompt(prompt, attachedImages);
      if (validationError) {
        setAttachError(validationError);
        return;
      }
      trackSend(onPromptWithStreamingBehavior(prompt, streamingBehavior, images, ...uploads), prompt);
      setAttachError(null);
      clearInput();
      return;
    }
    const composedMessage = composeMessageWithTextAttachments(msg, attachedTextFiles);
    const composedError = validateOutgoingPrompt(composedMessage, attachedImages);
    if (composedError) {
      setAttachError(composedError);
      return;
    }
    if (mode === "steer" && onSteer) {
      trackSend(onSteer(composedMessage, images, ...uploads), composedMessage);
    } else if (mode === "followup" && onFollowUp) {
      trackSend(onFollowUp(composedMessage, images, ...uploads), composedMessage);
    }
    setAttachError(null);
    clearInput();
  }, [value, attachedImages, attachedTextFiles, attachedUploads, handleSend, onPromptWithStreamingBehavior, onSteer, onFollowUp, clearInput, onAudioUnlock, t, advisorEnabled, rejectsPendingUploads, sendSideQuestion]);
  // Stop must stay reachable WHILE a run is active: the primary button is
  // always Stop when streaming (queued follow-ups are still submitted via
  // Enter / the queued-follow-up bar). Previously a typed message replaced
  // Stop with a Queue button, so clicking what looked like Stop did nothing.
  // A dictation in progress or an attached file counts as "the composer
  // holds text": the primary button must take the same state it would have
  // with text present. (Master keeps Stop as the action while a run is
  // active, so this only ever matters when the run is not streaming.)
  const dictationCapturing = isRecording || isPaused || isReviewing;
  const hasAttachments = attachedImages.length > 0 || attachedTextFiles.length > 0 || attachedUploads.length > 0;
  const uploadingCount = attachedUploads.filter((upload) => upload.status === "uploading").length;
  const failedUploadCount = attachedUploads.filter((upload) => upload.status === "error").length;
  const uploadsBlockSend = uploadingCount + failedUploadCount > 0;
  const imageUploads = attachedUploads.filter((upload) => upload.previewUrl !== null);
  const fileUploads = attachedUploads.filter((upload) => upload.previewUrl === null);
  const primaryActionQueuesMessage =
    !isStreaming && !btwMode
    && (Boolean(value.trim()) || hasAttachments || dictationCapturing)
    && Boolean(onFollowUp);

  // The button follows the same Settings choice as Enter: soft keyboards have no
  // Enter to submit with, so this button is how touch devices steer.
  const primaryActionMode = primaryActionQueuesMessage && onSteer && getSubmitDuringRunBehavior() === "steer" ? "steer" : "followup";
  // `!cmd` runs at once even during a run (sendQueued hands it to handleSend), so the button must not offer to queue it.
  const primaryActionRunsShell = primaryActionQueuesMessage && bashMode;

  // ── Queued follow-up bar ────────────────────────────────────────────────
  // omp reports only a queued count over RPC; the texts are tracked in a
  // client-side mirror, so Edit/Delete/Steer act on that mirror through the
  // session hook's helpers.
  const queuedEntries = [
    ...(queuedMessages?.followUp ?? []).map((text, index) => ({
      kind: "follow-up" as const,
      text,
      origin: queuedMessages?.messageOrigins?.followUp[index] ?? null,
    })),
    ...(queuedMessages?.steering ?? []).map((text, index) => ({
      kind: "steer" as const,
      text,
      origin: queuedMessages?.messageOrigins?.steering[index] ?? null,
    })),
  ];
  const firstQueued = queuedEntries[0] ?? null;
  const queuedCount = queuedEntries.length;
  // #403: a send waiting for omp is a held bubble in the transcript, not a
  // queue row; the bar lists only what omp's own queue holds.
  const queueBarShown = queuedCount > 0;
  const [queueExpanded, setQueueExpanded] = useState(false);
  // Invalidate the pending confirmation when delivery or navigation changes the queue.
  const activeDeleteTarget = queuedDeleteTarget?.draftKey === draftKey
    && queuedDeleteTarget?.queue === queuedMessages ? queuedDeleteTarget : null;

  const [queueActionPending, setQueueActionPending] = useState(false);
  const queueActionPendingRef = useRef(false);

  // The per-item actions (edit/delete/steer) all go through one async
  // handler: edit and delete cancel the message in omp before touching the
  // local mirror, steer relabels it in omp; a busy guard keeps double-clicks
  // from racing the RPC against the same queue mirror.
  const handleQueueAction = useCallback(async (
    entry: { kind: "follow-up" | "steer"; text: string },
    action: "edit" | "delete" | "steer",
  ) => {
    if (queueActionPendingRef.current || (action === "steer" && submissionBlockedRef.current)) return;
    queueActionPendingRef.current = true;
    setQueueActionPending(true);
    // Pending queue edits retain this identity across confirmed moves only.
    const recoveryIdentity = draftRecoveryIdentityRef.current;
    try {
      if (action === "steer") {
        if (entry.kind === "follow-up") await onPromoteQueuedToSteer?.(entry.text);
        return;
      }
      const removed = await onRemoveQueuedMessage?.(
        entry.text, entry.kind === "steer" ? "steering" : "followUp",
      );
      setQueuedDeleteTarget(null);
      if (!removed || action !== "edit") return;
      if (draftKeyRef.current === recoveryIdentity.key) {
        // Same composer still owns the key — restore directly, preserving
        // the local edit UX (focus + caret at the end + autosize). omp
        // labels an image-only message "[Image]": not text when it has images.
        const restoredText = entry.text === "[Image]" && removed.length > 0 ? "" : entry.text;
        setValue(restoredText);
        setAttachedImages((prev) => [...prev, ...draftImagesToAttachedImages(removed)]);
        // A queue Edit retains the prompt-mode intent (upstream 165fe048): the
        // recovered text must not become a shell command just because it starts with "!".
        setPromptOnly(true);
        setAtQuery(null);
        setSlashMatch(null);
        setHistoryMenuOpen(false);
        requestAnimationFrame(() => {
          const ta = textareaRef.current;
          if (!ta) return;
          ta.focus();
          ta.setSelectionRange(restoredText.length, restoredText.length);
          ta.style.height = "auto";
          ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
        });
      } else {
        // The user switched sessions during the round-trip; write the text
        // and images back through the draft store so they reappear if that
        // session is reopened.
        recoverDraft(recoveryIdentity.key, { text: entry.text === "[Image]" && removed.length > 0 ? "" : entry.text, images: removed, promptOnly: true });
      }
    } catch (error) {
      setQueuedDeleteTarget(null);
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      queueActionPendingRef.current = false;
      setQueueActionPending(false);
    }
  }, [onRemoveQueuedMessage, onPromoteQueuedToSteer]);

  const handleItemDelete = useCallback((entry: { kind: "follow-up" | "steer"; text: string }) => {
    setQueuedDeleteTarget({ ...entry, draftKey, queue: queuedMessages });
  }, [draftKey, queuedMessages]);

  const handleQueuedEdit = useCallback(() => {
    if (!firstQueued) return;
    void handleQueueAction(firstQueued, "edit");
  }, [firstQueued, handleQueueAction]);

  const handleQueuedDelete = useCallback(() => {
    if (!firstQueued) return;
    handleItemDelete(firstQueued);
  }, [firstQueued, handleItemDelete]);

  const handleQueuedSteer = useCallback(() => {
    if (!firstQueued) return;
    void handleQueueAction(firstQueued, "steer");
  }, [firstQueued, handleQueueAction]);

  const getNextSlashIndex = useCallback((direction: "up" | "down" | "left" | "right") => {
    const lastIndex = filteredSlashCommands.length - 1;
    if (lastIndex < 0) return 0;

    if (direction === "left") return Math.max(0, slashActiveIndex - 1);
    if (direction === "right") return Math.min(lastIndex, slashActiveIndex + 1);

    const currentNode = slashItemRefs.current[slashActiveIndex];
    if (!currentNode) {
      return direction === "down"
        ? Math.min(lastIndex, slashActiveIndex + 1)
        : Math.max(0, slashActiveIndex - 1);
    }

    const currentRect = currentNode.getBoundingClientRect();
    const currentX = currentRect.left + currentRect.width / 2;
    const currentY = currentRect.top + currentRect.height / 2;
    let bestIndex = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let index = 0; index <= lastIndex; index += 1) {
      if (index === slashActiveIndex) continue;
      const node = slashItemRefs.current[index];
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const candidateY = rect.top + rect.height / 2;
      const verticalDelta = candidateY - currentY;
      if (direction === "down" ? verticalDelta <= 4 : verticalDelta >= -4) continue;

      const candidateX = rect.left + rect.width / 2;
      const score = Math.abs(verticalDelta) * 1000 + Math.abs(candidateX - currentX);
      if (score < bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }

    if (bestIndex >= 0) return bestIndex;
    return direction === "down"
      ? Math.min(lastIndex, slashActiveIndex + 1)
      : Math.max(0, slashActiveIndex - 1);
  }, [filteredSlashCommands.length, slashActiveIndex]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing =
        isComposingRef.current ||
        nativeEvent.isComposing ||
        nativeEvent.keyCode === 229;

      if (e.key === "Enter" && !e.shiftKey && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        toggleDictation();
        return;
      }

      if (historyMenuOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.min(Math.max(0, inputHistory.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHistoryMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && inputHistory[historyActiveIndex]) {
          e.preventDefault();
          applyHistoryInput(inputHistory[historyActiveIndex]);
          return;
        }
      }

      if (slashMenuOpen && slashQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("down"));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("up"));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("right"));
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("left"));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && filteredSlashCommands[slashActiveIndex]) {
          e.preventDefault();
          applySlashCommand(filteredSlashCommands[slashActiveIndex]);
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (atMenuOpen && atQuery !== null && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.min(Math.max(0, atMatches.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setAtMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      // Tab (or → at the end of the line) accepts the ghost word, like omp's editor.
      const ghost = wordPrediction.peek();
      if (
        ghost && ghost.text === value && !isComposing && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
        (e.key === "Tab" || e.key === "ArrowRight") &&
        e.currentTarget.selectionStart === ghost.cursor && e.currentTarget.selectionEnd === ghost.cursor
      ) {
        e.preventDefault();
        const taken = wordPrediction.take();
        if (taken) {
          const next = acceptGhost(taken);
          setValue(next.text);
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (!el) return;
            el.setSelectionRange(next.cursor, next.cursor);
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
          });
        }
        return;
      }
      if (e.key === "ArrowUp" && !isComposing && !isStreaming && inputHistory.length > 0 && value.trim().length === 0) {
        e.preventDefault();
        setSlashMenuOpen(false);
        setAtMenuOpen(false);
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        return;
      }

      // Esc stops the agent when no slash/@/history menu or IME composition is active.
      if (e.key === "Escape" && !isComposing && isStreaming && onAbort) {
        e.preventDefault();
        onAbort();
        return;
      }

      if (e.key === "Enter" && !e.shiftKey) {
        // On mobile, Enter inserts a newline unless "Mobile Enter to send"
        // (remote-access setting) is on; desktop always submits.
        if (isMobile && !mobileEnterToSend) return;
        e.preventDefault();
        if (submissionBlockedRef.current) return;
        if (isStreaming && (onSteer || onFollowUp)) {
          // Submit-during-run behavior comes from Settings (Queue follow-up by
          // default, or Steer current run); no in-composer selector.
          const behavior = getSubmitDuringRunBehavior();
          if (behavior === "steer" && onSteer) sendQueued("steer");
          else sendQueued("followup");
        } else {
          handleSend();
        }
      }
    },
    [isMobile, isStreaming, onSteer, onFollowUp, onAbort, slashMenuOpen, slashQuery, filteredSlashCommands, slashActiveIndex, applySlashCommand, sendQueued, handleSend, getNextSlashIndex, atMenuOpen, atQuery, atMatches, atActiveIndex, applyAtCompletion, historyMenuOpen, inputHistory, historyActiveIndex, applyHistoryInput, value, toggleDictation, wordPrediction]
  );

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imageItems = items.filter((item) => item.type.startsWith("image/"));
    if (!imageItems.length) return;
    e.preventDefault();
    const files = imageItems.map((item) => item.getAsFile()).filter((f): f is File => f !== null);
    processFiles(files);
  }, [processFiles]);

  useEffect(() => {
    if (slashQuery === null) {
      setSlashMenuOpen(false);
      setSlashActiveIndex(0);
      slashCommandsRequestedRef.current = false;
      return;
    }
    setSlashMenuOpen(true);
    setSlashActiveIndex(0);
    if (!slashCommandsRequestedRef.current && onLoadSlashCommands) {
      slashCommandsRequestedRef.current = true;
      Promise.resolve(onLoadSlashCommands()).catch(() => {
        slashCommandsRequestedRef.current = false;
      });
    }
  }, [slashQuery, onLoadSlashCommands]);

  useEffect(() => {
    if (slashActiveIndex >= filteredSlashCommands.length) {
      setSlashActiveIndex(Math.max(0, filteredSlashCommands.length - 1));
    }
  }, [filteredSlashCommands.length, slashActiveIndex]);

  useEffect(() => {
    slashItemRefs.current.length = filteredSlashCommands.length;
  }, [filteredSlashCommands.length]);

  useEffect(() => {
    if (!slashMenuOpen) return;
    slashItemRefs.current[slashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [slashActiveIndex, slashMenuOpen]);

  // Build model options: prefer modelList (has provider info), fallback to modelNames
  const [visibleModelKeys, setVisibleModelKeys] = useState<Set<string> | null>(null);
  useEffect(() => {
    const refresh = () => setVisibleModelKeys(readVisibleModelKeys());
    const refreshFromStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === COMPOSER_MODELS_STORAGE_KEY) refresh();
    };
    refresh();
    window.addEventListener("omp-composer-models-change", refresh);
    window.addEventListener("storage", refreshFromStorage);
    return () => {
      window.removeEventListener("omp-composer-models-change", refresh);
      window.removeEventListener("storage", refreshFromStorage);
    };
  }, []);

  const modelOptions: ModelOption[] = React.useMemo(() => {
    if (modelList && modelList.length > 0) {
      return modelList.map((m) => ({ provider: m.provider, modelId: m.id, name: m.name }))
        .filter((m) => visibleModelKeys === null || visibleModelKeys.has(`${m.provider}:${m.modelId}`))
        .sort((a, b) => compareModelOptions(modelCollator, a, b));
    }
    return Object.entries(modelNames ?? {}).map(([modelId, name]) => ({
      provider: model?.provider ?? "unknown",
      modelId,
      name,
    })).sort((a, b) => compareModelOptions(modelCollator, a, b));
  }, [modelList, modelNames, model?.provider, visibleModelKeys, modelCollator]);

  const filteredModelOptions = React.useMemo(
    () => filterModelOptions(modelOptions, modelSearchQuery, locale),
    [locale, modelOptions, modelSearchQuery],
  );

  // Group options by provider, preserving insertion order.
  const modelsByProvider: { provider: string; options: ModelOption[] }[] = React.useMemo(() => {
    const groups: { provider: string; options: ModelOption[] }[] = [];
    for (const opt of filteredModelOptions) {
      const group = groups.find((g) => g.provider === opt.provider);
      if (group) group.options.push(opt);
      else groups.push({ provider: opt.provider, options: [opt] });
    }
    return groups;
  }, [filteredModelOptions]);

  const displayModelName = model
    ? (modelOptions.find((o) => o.modelId === model.modelId && o.provider === model.provider)?.name
        ?? modelNameOverride
        ?? modelNames?.[`${model.provider}:${model.modelId}`]
        ?? model.modelId)
    : null;
  const currentName = displayModelName;
  // A failed load surfaces modelError; only an in-flight load shows the
  // loading chip, so "no models" can only appear after the fetch settled.
  const showModelsLoading = Boolean(modelsLoading) && !modelError;
  const modelSelectorDisabled = isStreaming || modelSwitching === true || (showModelsLoading && modelOptions.length === 0);

  // Composer context ring: live totals, falling back to the session snapshot.
  const ringCtx = contextUsage ?? sessionStats?.contextUsage ?? null;
  const ringPct = ringCtx?.percent ?? null;
  const ringTone = ringPct !== null && ringPct > 90
    ? "var(--status-error)"
    : ringPct !== null && ringPct > 70
      ? "var(--status-warning)"
      : "var(--text-muted)";
  const ringTitle = ringCtx?.contextWindow
    ? [
        ringPct !== null ? formatPercent(ringPct) : null,
        ringCtx.tokens !== null && ringCtx.tokens !== undefined
          ? `${formatCompactNumber(ringCtx.tokens)} / ${formatCompactNumber(ringCtx.contextWindow)}`
          : formatCompactNumber(ringCtx.contextWindow),
        t("chatInput.compactContext"),
      ].filter(Boolean).join(" · ")
    : t("chatInput.compactContext");

  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactVerb = compactResult?.reason && compactResult.reason !== "manual"
    ? t("chatInput.compactedWithReason", {
        reason: `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)}`,
      })
    : t("chatInput.compacted");
  const compactResultText = compactResult
    ? t("chatInput.compactResult", {
        verb: compactVerb,
        before: formatTokenCount(compactResult.tokensBefore, locale),
        after: formatTokenCount(compactResult.estimatedTokensAfter, locale),
        saved: formatTokenCount(compactSavedTokens, locale),
      })
    : null;
  // The session's active toolset (#356 item 2): what this session was spawned
  // with when known, else the preset a new session would spawn with. A
  // restricted toolset is loud: a badge by the context gauge, and a persistent
  // banner while the session is known to run restricted.
  const activeToolPreset = sessionToolPreset ?? toolPreset ?? "full";
  const toolPresetKnown = sessionToolPreset != null || isNewSession === true;
  const activeToolCount = getToolPresetToolCount(activeToolPreset);
  const toolsetBadgeLabel = `tools: ${activeToolPreset}${activeToolCount === null ? "" : ` (${activeToolCount})`}`;
  const restrictedToolPreset = toolPresetKnown && activeToolPreset !== "full" ? activeToolPreset : null;
  const thinkingDisabled = isStreaming || !!thinkingLevelDisabled;
  const autoOptionLabel = useDraftThinkingDefault ? t("chatInput.thinkingAuto") : t("chatInput.reasoningAuto");
  const thinkingDisplayLabel = (() => {
    if (configuredThinkingLevel === "auto") {
      return observedThinkingLevel && observedThinkingLevel !== "auto"
        ? t("chatInput.reasoningAutoTurn", { level: observedThinkingLevel })
        : autoOptionLabel;
    }
    if (configuredThinkingLevel) return t("chatInput.reasoningFixed", { level: configuredThinkingLevel });
    if (observedThinkingLevel) return t("chatInput.reasoningLevel", { level: observedThinkingLevel });
    return t("chatInput.reasoningUnknown");
  })();
  const thinkingLevelOptions = React.useMemo(
    () => selectableThinkingLevels(availableThinkingLevels),
    [availableThinkingLevels],
  );
  // A run or a pending change can lock an already open picker.
  useEffect(() => {
    if (thinkingDisabled) setThinkingDropdownOpen(false);
  }, [thinkingDisabled]);

  useLayoutEffect(() => {
    const wrap = contextWrapRef.current;
    if (!contextOpen || !wrap) return;
    // --ui-scale zooms <html>: the rect is in painted pixels, styles are not.
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-scale")) || 1;
    const ringTop = wrap.getBoundingClientRect().top / scale;
    setContextMaxHeight(Math.max(160, ringTop - 16));
    setContextRingTop(ringTop);
  }, [contextOpen]);
  // Focus management for the context popover (it can live in the top bar):
  // move focus into the dialog on open and back to the opener on close, so
  // keyboard users are not stranded on the removed trigger.
  useLayoutEffect(() => {
    const panel = contextWrapRef.current?.querySelector<HTMLElement>('[role="dialog"]');
    if (contextOpen && panel) {
      const active = document.activeElement;
      contextReturnFocusRef.current ??= active instanceof HTMLElement ? active : null;
      panel.focus();
    } else if (!contextOpen) {
      const previous = contextReturnFocusRef.current;
      contextReturnFocusRef.current = null;
      const active = document.activeElement;
      if (previous?.isConnected && (active === document.body || contextWrapRef.current?.contains(active))) {
        previous.focus();
      }
    }
  }, [contextOpen, contextContainer]);
  // Escape closes the popover before the composer (or the global shortcut
  // layer) can consume it and stop the running agent turn.
  useEffect(() => {
    if (!contextOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      const panel = contextWrapRef.current?.querySelector<HTMLElement>('[role="dialog"]');
      if (!panel?.getClientRects().length) return;
      const popup = event.target instanceof Element
        ? event.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')
        : null;
      if (popup && !contextWrapRef.current?.contains(popup)) return;
      // Capture-phase: fires before the composer's bubble keydown and the
      // window-level abort handler, so Stop keeps working.
      event.preventDefault();
      event.stopPropagation();
      setContextOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [contextOpen]);

  useEffect(() => {
    if (!modelDropdownOpen) {
      setModelSearchQuery("");
      return;
    }
    requestAnimationFrame(() => modelSearchInputRef.current?.focus());
  }, [modelDropdownOpen]);

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (
        dropdownRef.current && !dropdownRef.current.contains(e.target as Node) &&
        modelDropdownPanelRef.current && !modelDropdownPanelRef.current.contains(e.target as Node)
      ) {
        setModelDropdownOpen(false);
      }
      if (thinkingDropdownRef.current && !thinkingDropdownRef.current.contains(e.target as Node)) {
        setThinkingDropdownOpen(false);
      }
      if (plusMenuRef.current && !plusMenuRef.current.contains(e.target as Node)) {
        setPlusMenuOpen(false);
        setPlusExpanded(null);
      }
      if (
        contextWrapRef.current && !contextWrapRef.current.contains(e.target as Node) &&
        !(sessionInfoWrapRef.current && sessionInfoWrapRef.current.contains(e.target as Node))
      ) {
        setContextOpen(false);
      }
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node) && !textareaRef.current?.contains(e.target as Node)) {
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  return (
    <div
      ref={composerGroupRef}
      role="group"
      aria-label={t("chatInput.composerLabel")}
      style={{
        flexShrink: 0,
        width: isMobile || narrowColumn ? "100%" : undefined,
        background: "transparent",
         // narrowColumn means the host container already pads the sides
         // (desktop chat column / mobile new-session hero column with px-4),
         // so the root must not add a second horizontal gutter on top.
         padding: narrowColumn
           ? `0 0 calc(8px + env(safe-area-inset-bottom))`
           : isMobile
             ? `0 ${CHAT_COLUMN_GUTTER} calc(8px + env(safe-area-inset-bottom))`
             : `0 ${CHAT_COLUMN_GUTTER} calc(8px + env(safe-area-inset-bottom)) ${CHAT_COLUMN_GUTTER}`,
      }}
    >
      <ConfirmDialog
        open={activeDeleteTarget !== null}
        onOpenChange={(open) => { if (!open) setQueuedDeleteTarget(null); }}
        title={t("chatInput.queuedDeleteTitle")}
        description={(
          <>
            {t("chatInput.queuedDeleteConfirmBody")}
            <span style={{ display: "block", marginTop: 12, maxHeight: 180, overflowY: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {activeDeleteTarget?.text}
            </span>
          </>
        )}
        confirmLabel={t("chatInput.queuedDelete")}
        cancelLabel={t("chatInput.cancel")}
        danger
        busy={queueActionPending}
        onConfirm={async () => {
          if (!activeDeleteTarget) return;
          await handleQueueAction(activeDeleteTarget, "delete");
        }}
      />
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        // Accept every file type: the handler below reads any non-image file
        // as text (rejecting binary content), so restricting the picker would
        // only hide files the app can attach (code, config, logs, ...).
        accept="*/*"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          processFiles(files);
          e.target.value = "";
        }}
      />
      <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto" }}>
        <ModelErrorBanner error={modelError} />
        <ComposerModeStatus goal={activeGoal} goalInfo={goalInfo} onGoalCommand={onGoalCommand} onTrackGoal={onTrackGoal} showGoalTokenBudget={showGoalTokenBudget} plan={activePlan} onOpenPlan={onOpenPlan} />
        {/* Retry banner */}
        {retryInfo && (() => {
          const remainingSec = (retryInfo.delayMs !== undefined && retryInfo.startedAt !== undefined)
            ? (() => {
                const effectiveNow = Math.max(retryNow, retryInfo.startedAt);
                const maxSec = Math.ceil(retryInfo.delayMs / 1000);
                return Math.max(0, Math.min(maxSec, Math.ceil((retryInfo.startedAt + retryInfo.delayMs - effectiveNow) / 1000)));
              })()
            : undefined;
          return (
            <div style={{
              marginBottom: 8, padding: "5px 10px",
              background: "color-mix(in srgb, var(--status-warning) 8%, transparent)", border: "1px solid color-mix(in srgb, var(--status-warning) 25%, transparent)",
              borderRadius: 6, fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--status-warning)",
              display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6,
            }}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
              <span tabIndex={0} style={{ flex: "1 1 160px", minWidth: 0, maxHeight: 120, overflowY: "auto", overflowWrap: "anywhere" }}>
                {remainingSec !== undefined
                  ? t("chatInput.retryingWithCountdown", { attempt: retryInfo.attempt, maxAttempts: retryInfo.maxAttempts, seconds: remainingSec })
                  : t("chatInput.retrying", { attempt: retryInfo.attempt, maxAttempts: retryInfo.maxAttempts })}
                {retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
              </span>
              {onAbortRetry && (
                <Tooltip content="Stop the automatic retry and leave the failed turn as-is">
                  <button
                  type="button"
                  onClick={onAbortRetry}
                  style={{
                    marginLeft: "auto",
                    flexShrink: 0,
                    padding: "3px 9px",
                    fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                    color: "var(--status-warning)",
                    background: "transparent",
                    border: "1px solid color-mix(in srgb, var(--status-warning) 45%, transparent)",
                    borderRadius: 6,
                    cursor: "pointer",
                    maxWidth: "100%",
                    whiteSpace: "normal",
                    overflowWrap: "anywhere",
                    transition: "background var(--dur-fast) var(--ease-out-warm)",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "color-mix(in srgb, var(--status-warning) 12%, transparent)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                >
                  Abort retry
                </button>
                </Tooltip>
              )}
            </div>
          );
        })()}
        {compactResultText && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "color-mix(in srgb, var(--status-success) 8%, transparent)", border: "1px solid color-mix(in srgb, var(--status-success) 24%, transparent)",
            borderRadius: 6, fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--status-success)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {compactResultText}
          </div>
        )}
        {/* Attachment notices and previews */}
        {attachError && (
          <div role="alert" style={{
            marginBottom: 8, padding: "5px 10px",
            background: "color-mix(in srgb, var(--status-error) 7%, transparent)", border: "1px solid color-mix(in srgb, var(--status-error) 30%, transparent)",
            borderRadius: 6, fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--status-error)",
          }}>
            {attachError}
          </div>
        )}
        {attachNotice && !attachError && (
          <div role="status" style={{
            marginBottom: 8, padding: "5px 10px",
            background: "var(--bg-subtle)", border: "1px solid var(--border)",
            borderRadius: 6, fontSize: 12, color: "var(--text-muted)",
          }}>
            {attachNotice}
          </div>
        )}
        {(attachedImages.length > 0 || imageUploads.length > 0) && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedImages.map((img, i) => (
              <ImageChip
                key={i}
                previewUrl={img.previewUrl}
                upload={null}
                canSwitch
                onSwitch={() => switchImageToFile(img)}
                onRemove={() => removeImage(i)}
              />
            ))}
            {imageUploads.map((upload) => (
              <ImageChip
                key={upload.id}
                previewUrl={upload.previewUrl}
                upload={upload}
                canSwitch={upload.file !== null && fitsInline(upload.size)}
                onSwitch={() => void switchUploadToInline(upload)}
                onRemove={() => removeUpload(upload.id)}
                onRetry={() => retryUpload(upload.id)}
              />
            ))}
          </div>
        )}
        {(attachedTextFiles.length > 0 || fileUploads.length > 0) && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedTextFiles.map((file, i) => (
              <div
                key={i}
                style={{
                  display: "flex", alignItems: "center", gap: 7,
                  maxWidth: 260, height: 30,
                  padding: "0 6px 0 9px",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  background: "var(--bg-panel)",
                  fontSize: 12,
                  color: "var(--text)",
                }}
              >
                <span style={{ flexShrink: 0, display: "flex", color: "var(--text-muted)" }}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
                    <polyline points="14 2 14 8 20 8" />
                  </svg>
                </span>
                <span
                  title={file.name}
                  style={{
                    minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                    fontFamily: "var(--font-mono)", fontSize: 11.5,
                  }}
                >
                  {file.name}
                </span>
                <span style={{ flexShrink: 0, fontSize: 10, color: "var(--text-dim)" }}>
                  {file.size < 1024 ? `${file.size} B` : `${Math.round(file.size / 1024)} KB`}
                </span>
                <button
                  className="attachment-remove-button"
                  onClick={() => removeTextFile(i)}
                  title={t("chatInput.removeFile")}
                  aria-label={t("chatInput.removeFile")}
                  style={{
                    flexShrink: 0, width: 18, height: 18,
                    borderRadius: "50%",
                    display: "flex", alignItems: "center", justifyContent: "center",
                    background: "transparent", border: "none",
                    cursor: "pointer", padding: 0, color: "var(--text-muted)",
                    transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; e.currentTarget.style.background = "transparent"; }}
                >
                  <svg width="9" height="9" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>

              </div>
            ))}
            {fileUploads.map((upload) => (
              <UploadChip key={upload.id} upload={upload} onRemove={() => removeUpload(upload.id)} onRetry={() => retryUpload(upload.id)} />
            ))}
          </div>
        )}

        {/* Main input */}
        <div style={{ position: "relative" }}>
          {historyMenuVisible && (
            <div
              ref={historyMenuRef}
              className="dropdown-surface"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: 120,
                maxHeight: "min(44vh, 360px)",
              }}
            >
              <Tooltip content={t("chatInput.inputHistory")}>
                <div
                style={{
                  height: 30,
                  padding: "0 10px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  color: "var(--text-dim)",
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                  <path d="M12 7v5l3 2" />
                </svg>
              </div>
              </Tooltip>
              <div
                id={historyListboxId}
                role="listbox"
                aria-label={t("chatInput.inputHistory")}
                style={{
                  maxHeight: "calc(min(44vh, 360px) - 31px)",
                  overflowY: "auto",
                  padding: 4,
                }}
              >
                {inputHistory.map((item, index) => {
                  const active = index === historyActiveIndex;
                  return (
                    <button
                      key={`${index}:${item}`}
                      ref={(node) => {
                        historyItemRefs.current[index] = node;
                      }}
                      type="button"
                      id={`${historyListboxId}-${index}`}
                      role="option"
                      aria-selected={active}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyHistoryInput(item);
                      }}
                      onMouseEnter={() => setHistoryActiveIndex(index)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "7px 8px",
                        border: "none",
                        borderRadius: 6,
                        background: active ? "var(--bg-selected)" : "none",
                        color: "var(--text)",
                        cursor: "pointer",
                        textAlign: "left",
                        fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))",
                        lineHeight: 1.45,
                      }}
                    >
                      <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)", paddingTop: 1 }}>
                        {index + 1}
                      </span>
                      <span style={{ minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere" }}>
                        {item}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {slashMenuVisible && (
            <div
              className="dropdown-surface"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: 120,
                maxHeight: "min(56vh, 460px)",
              }}
            >
              <div
                style={{
                  padding: "8px 10px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                  color: "var(--text-dim)",
                }}
              >
                <span>{slashCommandsLoading ? t("chatInput.loadingCommands") : t("chatInput.slashCommandsHeader", { countLabel: slashCommandCountLabel })}</span>
                <span style={{ fontFamily: "var(--font-mono)" }}>{t("chatInput.tabEnterHint")}</span>
              </div>
              <div
                id={slashListboxId}
                role="listbox"
                aria-label={t("chatInput.slashCommandsHeader", { countLabel: slashCommandCountLabel })}
                style={{
                  maxHeight: "calc(min(56vh, 460px) - 34px)",
                  overflowY: "auto",
                  padding: 10,
                }}
              >
                {!slashCommandsLoading && filteredSlashCommands.length === 0 ? (
                  <div style={{ padding: "2px 2px 4px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-dim)" }}>
                    {t("chatInput.noCommandsFound")}
                  </div>
                ) : (
                  groupedSlashCommands.map((group) => (
                    <section key={group.source} role="group" aria-label={t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])} style={{ marginBottom: 12 }}>
                      <div
                        style={{
                          position: "sticky",
                          top: -10,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 0 6px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: "calc(10px * var(--ui-font-scale-sm, 1))",
                          fontWeight: 600,
                          textTransform: "uppercase",
                        }}
                      >
                        <span>{t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>{group.items.length}</span>
                      </div>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(174px, 1fr))",
                          gap: 4,
                        }}
                      >
                        {group.items.map(({ command, index }) => {
                          const active = index === slashActiveIndex;
                          const dormant = isDormantSkillCommand(command, dormantSkillNames);
                          return (
                            <Tooltip key={`${command.source}:${command.name}`} content={[`/${command.name}`, command.argumentHint, command.description].filter(Boolean).join(" — ")}>
                              <button
                              ref={(node) => {
                                slashItemRefs.current[index] = node;
                              }}
                              type="button"
                              id={`${slashListboxId}-${index}`}
                              role="option"
                              aria-selected={active}
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applySlashCommand(command);
                              }}
                              onMouseEnter={() => setSlashActiveIndex(index)}
                              style={{
                                width: "100%",
                                minWidth: 0,
                                minHeight: 34,
                                display: "flex",
                                alignItems: "center",
                                gap: 7,
                                padding: "5px 8px",
                                border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                                borderRadius: 7,
                                background: active ? "var(--bg-selected)" : "var(--bg-panel)",
                                color: dormant ? "var(--text-dim)" : "var(--text)",
                                cursor: "pointer",
                                textAlign: "left",
                                boxShadow: active ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
                              }}
                            >
                              <span style={{
                                flexShrink: 0,
                                fontSize: "calc(13px * var(--ui-font-scale-lg, 1))",
                                fontFamily: "var(--font-mono)",
                                whiteSpace: "nowrap",
                              }}>
                                /{command.name}
                                {command.argumentHint && (
                                  <span style={{ marginLeft: 6, fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)" }}>{command.argumentHint}</span>
                                )}
                                {dormant && <span style={{ marginLeft: 6, fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)" }}>{t("chatInput.dormant")}</span>}
                              </span>
                              {command.description && (
                                <span style={{
                                  minWidth: 0,
                                  display: "-webkit-box",
                                  WebkitBoxOrient: "vertical",
                                  WebkitLineClamp: 1,
                                  overflow: "hidden",
                                  fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))",
                                  lineHeight: 1.35,
                                  color: "var(--text-dim)",
                                }}>
                                  {command.description}
                                </span>
                              )}
                            </button>
                            </Tooltip>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
          {atMenuVisible && (() => {
            const indexLoading = fileIndexLoading && (!fileIndex || fileIndex.workspaceKey !== fileIndexOwner);
            const matchCountLabel = tn("chatInput.matchCount", atMatches.length);
            // With a truncated index, local results are provisional — the
            // debounced server search over the full listing replaces them.
            const truncatedHint = fileIndex?.workspaceKey === fileIndexOwner && fileIndex.truncated && !serverResultInUse
              ? ` · ${atQuery.query ? t("chatInput.searchingAllFiles") : t("chatInput.indexTruncated")}`
              : "";
            return (
              <div
                className="dropdown-surface"
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: "calc(100% + 8px)",
                  zIndex: 120,
                  maxHeight: "min(48vh, 400px)",
                }}
              >
                <div
                  style={{
                    padding: "8px 10px",
                    borderBottom: "1px solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                    color: "var(--text-dim)",
                  }}
                >
                  <span>
                    {indexLoading
                      ? t("chatInput.loadingFiles")
                      : `${t("chatInput.filesHeader", { countLabel: matchCountLabel })}${truncatedHint}`}
                  </span>
                  <span style={{ fontFamily: "var(--font-mono)" }}>{t("chatInput.tabEnterHint")}</span>
                </div>
                <div
                  id={atListboxId}
                  role="listbox"
                  aria-label={t("chatInput.filesHeader", { countLabel: matchCountLabel })}
                  style={{
                    maxHeight: "calc(min(48vh, 400px) - 34px)",
                    overflowY: "auto",
                    padding: 4,
                  }}
                >
                  {!indexLoading && atMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-dim)" }}>
                      {needsServerSearch && !serverResultInUse ? t("chatInput.searching") : t("chatInput.noMatchingFiles")}
                    </div>
                  ) : (
                    atMatches.map((entry, index) => {
                      const active = index === atActiveIndex;
                      const name = entry.path.split("/").pop() ?? entry.path;
                      const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
                      return (
                        <button
                          key={`${entry.isDir ? "d" : "f"}:${entry.path}`}
                          ref={(node) => {
                            atItemRefs.current[index] = node;
                          }}
                          type="button"
                          id={`${atListboxId}-${index}`}
                          role="option"
                          aria-selected={active}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyAtCompletion(entry);
                          }}
                          onMouseEnter={() => setAtActiveIndex(index)}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 8px",
                            border: "none",
                            borderRadius: 6,
                            background: active ? "var(--bg-selected)" : "none",
                            color: "var(--text)",
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))",
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}
                          </span>
                          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {dirPrefix && <span style={{ color: "var(--text-dim)" }}>{dirPrefix}</span>}
                            {name}
                            {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}
        {/* Queued prompts panel / bar — attached to composer's top edge.
            When 1 item: compact single row. When multiple items: compact row with expand toggle, or full list when expanded. */}
        {queueBarShown && (
          <div
            aria-label={t("chatInput.queuedPrompts")}
            style={{
              border: "1px solid var(--border)",
              borderBottom: "none",
              borderRadius: "var(--radius-card) var(--radius-card) 0 0",
              background: "var(--bg-panel)",
              overflow: "hidden",
            }}
          >
            {queuedCount === 0 ? null : queuedCount === 1 ? (
              <div style={{
                padding: "5px 8px 5px 12px",
                display: "flex",
                alignItems: "center",
                gap: 8,
                minWidth: 0,
              }}>
                <span style={{
                  flexShrink: 0,
                  fontSize: "calc(10px * var(--ui-font-scale-sm, 1))",
                  fontWeight: 600,
                  letterSpacing: "0.06em",
                  textTransform: "uppercase",
                  color: "var(--text-muted)",
                }}>
                  {firstQueued?.kind === "steer" ? t("chatInput.queuedSteer") : t("chatInput.queuedFollowUp")}
                </span>
                <Tooltip content={firstQueued?.text}>
                  <span
                  style={{
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                    color: "var(--text-muted)",
                  }}
                >
                  {firstQueued?.origin?.kind === "session" && firstQueued.origin.session
                    ? `[From ${firstQueued.origin.session.name?.trim() || "Untitled session"}] `
                    : firstQueued?.origin?.kind === "github" && firstQueued.origin.github
                      ? `[${firstQueued.origin.github.repo}#${firstQueued.origin.github.number}] `
                      : ""}
                  {firstQueued?.text}
                </span>
                </Tooltip>
                <QueuedActionButton onClick={handleQueuedEdit} title={t("chatInput.queuedEditTitle")}>
                  {t("chatInput.queuedEdit")}
                </QueuedActionButton>
                <QueuedActionButton onClick={handleQueuedDelete} title={t("chatInput.queuedDeleteTitle")}>
                  {t("chatInput.queuedDelete")}
                </QueuedActionButton>
                {firstQueued?.kind === "follow-up" && (
                  <QueuedActionButton onClick={handleQueuedSteer} title={t("chatInput.queuedSteerTitle")} accent>
                    {t("chatInput.queuedSteerAction")}
                  </QueuedActionButton>
                )}
              </div>
            ) : (
              <div>
                <div style={{
                  padding: "5px 8px 5px 12px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  borderBottom: queueExpanded ? "1px solid var(--border)" : "none",
                }}>
                  <Tooltip content={queueExpanded ? t("chatInput.collapseQueued") : t("chatInput.expandQueued")}>
                    <button
                    type="button"
                    onClick={() => setQueueExpanded((prev) => !prev)}
                    aria-expanded={queueExpanded}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      background: "none",
                      border: "none",
                      padding: 0,
                      cursor: "pointer",
                      color: "var(--text-muted)",
                      fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                      fontWeight: 600,
                      letterSpacing: "0.04em",
                      textTransform: "uppercase",
                      minWidth: 0,
                      flex: 1,
                      textAlign: "left",
                    }}
                  >
                    <ChevronDown
                      size={13}
                      strokeWidth={2}
                      style={{
                        transform: queueExpanded ? "rotate(0deg)" : "rotate(-90deg)",
                        transition: "transform var(--dur-fast) var(--ease-out-warm)",
                        flexShrink: 0,
                      }}
                      aria-hidden
                    />
                    <span>{t("chatInput.queuedPrompts")}</span>
                    <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))" }}>({queuedCount})</span>
                    {!queueExpanded && firstQueued && (
                      <span
                        style={{
                          marginLeft: 4,
                          color: "var(--text-dim)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                          fontWeight: 400,
                          textTransform: "none",
                        }}
                      >
                        {firstQueued.origin?.kind === "session" && firstQueued.origin.session
                          ? `[From ${firstQueued.origin.session.name?.trim() || "Untitled session"}] `
                          : firstQueued.origin?.kind === "github" && firstQueued.origin.github
                            ? `[${firstQueued.origin.github.repo}#${firstQueued.origin.github.number}] `
                            : ""}
                        {firstQueued.kind === "steer" ? `[${t("chatInput.queuedSteer")}] ` : ""}{firstQueued.text}
                      </span>
                    )}
                  </button>
                  </Tooltip>
                  <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      onClick={() => setQueueExpanded((prev) => !prev)}
                      style={{
                        background: "none",
                        border: "none",
                        padding: "2px 6px",
                        cursor: "pointer",
                        color: "var(--text-dim)",
                        fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                      }}
                    >
                      {queueExpanded ? t("chatInput.collapseQueued") : t("chatInput.expandQueued")}
                    </button>
                  </div>
                </div>
                {queueExpanded && (
                  <div style={{
                    maxHeight: 180,
                    overflowY: "auto",
                    display: "flex",
                    flexDirection: "column",
                    gap: 1,
                    background: "var(--bg-subtle)",
                    padding: "4px 0",
                  }}>
                    {queuedEntries.map((entry, idx) => (
                      <div
                        key={`${entry.kind}:${idx}:${entry.text}`}
                        style={{
                          padding: "4px 8px 4px 12px",
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          background: "var(--bg-panel)",
                          fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                        }}
                      >
                        <span style={{
                          flexShrink: 0,
                          fontSize: "calc(9.5px * var(--ui-font-scale-sm, 1))",
                          fontWeight: 600,
                          letterSpacing: "0.05em",
                          textTransform: "uppercase",
                          padding: "1px 4px",
                          borderRadius: 4,
                          background: entry.kind === "steer" ? "color-mix(in srgb, var(--accent) 15%, transparent)" : "var(--bg)",
                          border: `1px solid ${entry.kind === "steer" ? "var(--accent)" : "var(--border)"}`,
                          color: entry.kind === "steer" ? "var(--accent)" : "var(--text-muted)",
                        }}>
                          {entry.kind === "steer" ? t("chatInput.queuedSteer") : t("chatInput.queuedFollowUp")}
                        </span>
                        {entry.origin?.kind === "session" && entry.origin.session ? (
                          <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>
                            From {entry.origin.session.name?.trim() || "Untitled session"}
                          </span>
                        ) : entry.origin?.kind === "github" && entry.origin.github ? (
                          <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10 }}>
                            {entry.origin.github.repo}#{entry.origin.github.number}
                          </span>
                        ) : null}
                        <Tooltip content={entry.text}>
                          <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            color: "var(--text)",
                            fontFamily: "var(--font-mono)",
                            fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))",
                          }}
                        >
                          {entry.text}
                        </span>
                        </Tooltip>
                        <QueuedActionButton onClick={() => void handleQueueAction(entry, "edit")} title={t("chatInput.queuedEditTitle")}>
                          {t("chatInput.queuedEdit")}
                        </QueuedActionButton>
                        <QueuedActionButton onClick={() => handleItemDelete(entry)} title={t("chatInput.queuedDeleteTitle")}>
                          {t("chatInput.queuedDelete")}
                        </QueuedActionButton>
                        {entry.kind === "follow-up" && (
                          <QueuedActionButton onClick={() => void handleQueueAction(entry, "steer")} title={t("chatInput.queuedSteerTitle")} accent>
                            {t("chatInput.queuedSteerAction")}
                          </QueuedActionButton>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        {/* Restricted toolset banner (#356 item 2): persistent while this
            session is known to run restricted. Changing the preset only
            affects new sessions (see the toolPresetNotice); this session
            keeps its tools, so the banner stays until a new session starts. */}
        {restrictedToolPreset && onToolPresetChange && (
          <div
            role="status"
            style={{
              border: "1px solid var(--status-warning)",
              borderBottom: "none",
              borderRadius: "var(--radius-card) var(--radius-card) 0 0",
              background: "color-mix(in srgb, var(--status-warning) 12%, var(--bg-panel))",
              padding: "8px 14px",
              display: "flex",
              alignItems: "center",
              gap: 10,
              fontSize: 12,
              color: "var(--text)",
            }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>
              {restrictedToolPreset === "none"
                ? t("chatInput.restrictedToolsBannerNone")
                : t("chatInput.restrictedToolsBanner", { count: getToolPresetToolCount(restrictedToolPreset) ?? 0 })}
            </span>
            <button
              type="button"
              onClick={() => onToolPresetChange("full")}
              style={{
                flexShrink: 0,
                height: 26,
                padding: "0 10px",
                background: "var(--bg-subtle)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-control)",
                color: "var(--text)",
                cursor: "pointer",
                fontSize: 12,
                fontWeight: 600,
              }}
            >
              {t("chatInput.restoreFullTools")}
            </button>
          </div>
        )}
        <div
          data-shell={shellMode}
            className={`chat-input-shell ${isStreaming ? "chat-input-shell-streaming" : ""}`}
            style={{
              display: "flex",
              flexDirection: "column",
              background: btwMode
                ? "color-mix(in srgb, var(--accent) 8%, var(--bg))"
                : bashMode
                  ? "var(--shell-bg, var(--bg))"
                  : composerAccentBg === "themed"
                    ? "color-mix(in srgb, var(--accent) 8%, var(--bg))"
                    : composerAccentBg === "dimmed"
                      ? "var(--bg-panel)"
                      : "var(--bg)",
              border: btwMode ? "1px solid var(--accent)" : `1px solid ${bashMode ? "var(--shell-border, var(--tool-bg))" : isStreaming ? "color-mix(in srgb, var(--accent) 25%, transparent)" : "color-mix(in srgb, var(--border) 70%, transparent)"}`,
              borderRadius: "var(--radius-card)",
              padding: "12px 12px 10px 14px",
              boxShadow: isStreaming ? "0 0 14px -2px color-mix(in srgb, var(--accent) 18%, transparent), var(--shadow-card)" : "var(--shadow-card)",
              position: "relative",
            } as React.CSSProperties}
          >
            {isStreaming && (
              <svg className="chat-input-beam-svg" aria-hidden="true">
                <rect
                  x="0.75"
                  y="0.75"
                  width="calc(100% - 1.5px)"
                  height="calc(100% - 1.5px)"
                  rx="12"
                  fill="none"
                  stroke="url(#chatInputBeamGrad)"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  pathLength="100"
                  strokeDasharray="30 70"
                  className="chat-input-beam-rect"
                />
                <defs>
                  <linearGradient id="chatInputBeamGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                    <stop offset="0%" stopColor="var(--accent)" stopOpacity="0" />
                    <stop offset="55%" stopColor="var(--accent)" stopOpacity="0.6" />
                    <stop offset="88%" stopColor="color-mix(in srgb, #ffffff 35%, var(--accent))" stopOpacity="0.85" />
                    <stop offset="100%" stopColor="color-mix(in srgb, #ffffff 55%, var(--accent))" stopOpacity="0.9" />
                  </linearGradient>
                </defs>
              </svg>
            )}
          {isRecording || isPaused || isReviewing || isTranscribing || transcribeError ? (
            <RecordingDeck
              captureRef={captureRef}
              isPaused={isPaused}
              isReviewing={isReviewing}
              isTranscribing={isTranscribing}
              isPlayingPreview={isPlayingPreview}
              previewCurrentTime={previewCurrentTime}
              previewDuration={previewDuration}
              transcribeError={transcribeError}
              onPauseResume={togglePauseDictation}
              onConvert={stopDictation}
              onRetry={retryDictation}
              onPlayPreview={isPlayingPreview ? pausePreviewDictation : playPreviewDictation}
              onSeekPreview={seekPreviewDictation}
              onConfirmTranscribe={confirmTranscribeDictation}
              onDiscard={cancelDictation}
            />
          ) : (
          <div style={{ position: "relative" }}>
          <GhostMirror ref={ghostMirrorRef} textareaRef={textareaRef} prediction={wordPrediction} value={value} />
          <textarea
            ref={textareaRef}
            aria-label={t("chatInput.composerLabel")}
            aria-expanded={Boolean(composerMenuId)}
            aria-controls={composerMenuId}
            aria-activedescendant={composerActiveDescendant}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              if (!e.target.value) setPromptOnly(false);
              setHistoryMenuOpen(false);
              updateAtQuery(e.target.value, e.target.selectionStart);
              updateSlashQuery(e.target.value, e.target.selectionStart);
              if (!isComposingRef.current) {
                wordPrediction.update(e.target.value, e.target.selectionStart, e.target.selectionEnd);
              }
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
              updateSlashQuery(el.value, el.selectionStart);
              if (!isComposingRef.current) wordPrediction.update(el.value, el.selectionStart, el.selectionEnd);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              updateAtQuery(el.value, el.selectionStart);
              wordPrediction.update(el.value, el.selectionStart, el.selectionEnd);
            }}
            onPaste={handlePaste}
            placeholder={t("chatInput.placeholder")}
            rows={1}
            style={{
              width: "100%",
              background: "none",
              border: "none",
              outline: "none",
              resize: "none",
              color: "var(--text)",
              fontSize: "calc(14px * var(--ui-font-scale-lg, 1))",
              lineHeight: 1.6,
              fontFamily: bashMode ? "var(--font-mono)" : "inherit",
              minHeight: 24,
              maxHeight: 200,
              overflow: "auto",
            }}
          />
          </div>
          )}

          {/* Toolbar: attachment · advisor · model · settings · reasoning · fast · compact · send/queue/stop */}

          {/* Toolbar: attachment · model · settings · reasoning · fast · context ring · send/stop */}
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: 2,
            marginTop: 8,
            paddingTop: 8,
            borderTop: "1px solid color-mix(in srgb, var(--border) 62%, transparent)",
            flexWrap: isMobile ? "wrap" : "nowrap",
          }}>
            {/* Plus menu — attachment · tools submenu · advisor submenu */}
            <div ref={plusMenuRef} style={{ position: "relative", flexShrink: 0 }}>
              <Tooltip content={t("chatInput.plusMenu")}>
                <button
                onClick={() => { setPlusMenuOpen((v) => !v); setPlusExpanded(null); }}
                aria-label={t("chatInput.plusMenu")}
                aria-expanded={plusMenuOpen}
                aria-haspopup="menu"
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 28, height: 28, padding: 0,
                  background: plusMenuOpen ? "var(--bg-hover)" : "none",
                  border: "none",
                  borderRadius: 7,
                  color: plusMenuOpen ? "var(--text)" : "var(--text-muted)",
                  cursor: "pointer",
                  transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = plusMenuOpen ? "var(--bg-hover)" : "none"; e.currentTarget.style.color = plusMenuOpen ? "var(--text)" : "var(--text-muted)"; }}
              >
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
              </button>
              </Tooltip>
              {plusMenuOpen && (
                <div
                  className="picker-panel"
                  role="menu"
                  aria-label={t("chatInput.plusMenu")}
                  onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setPlusMenuOpen(false); } }}
                  style={{
                    position: "absolute", left: 0, bottom: "calc(100% + 8px)",
                    zIndex: 100, width: 230, maxWidth: "calc(100vw - 32px)",
                    maxHeight: "min(340px, calc(100dvh - 32px))", overflowY: "auto",
                  }}
                >
                  <div className="picker-panel-header">
                    <Plus size={12} strokeWidth={2} style={{ color: "var(--text-muted)", flexShrink: 0 }} aria-hidden="true" />
                    <span className="picker-panel-title">{t("chatInput.plusMenu")}</span>
                  </div>
                  <Tooltip content={t("chatInput.attachFile")}>
                    <button
                    role="menuitem"
                    onClick={() => { setPlusMenuOpen(false); fileInputRef.current?.click(); }}
                    style={{
                      display: "flex", alignItems: "center", gap: 8, width: "100%",
                      padding: "7px 10px", border: 0, borderRadius: 5,
                      background: "transparent", color: "var(--text-muted)",
                      cursor: "pointer", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "left",
                    }}
                  >
                    <Paperclip size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} aria-hidden="true" />
                    <span style={{ flex: 1 }}>{t("chatInput.attachFile")}</span>
                  </button>
                  </Tooltip>
                  {canReadClipboardImages && (
                    <Tooltip content={t("chatInput.pasteImage")}>
                      <button
                      role="menuitem"
                      type="button"
                      onClick={() => void pasteClipboardImage()}
                      style={{
                        display: "flex", alignItems: "center", gap: 8, width: "100%",
                        padding: "7px 10px", border: 0, borderRadius: 5,
                        background: "transparent", color: "var(--text-muted)",
                        cursor: "pointer", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "left",
                      }}
                    >
                      <ClipboardPaste size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} aria-hidden="true" />
                      <span style={{ flex: 1 }}>{t("chatInput.pasteImage")}</span>
                    </button>
                    </Tooltip>
                  )}
                  {onToolPresetChange && (
                    <>
                      <Tooltip content={t("chatInput.changeToolPresetTitle", { preset: toolPreset ?? "full" })}>
                        <button
                        role="menuitem"
                        aria-expanded={plusExpanded === "tools"}
                        onClick={() => setPlusExpanded((v) => (v === "tools" ? null : "tools"))}
                        style={{
                          display: "flex", alignItems: "center", gap: 8, width: "100%",
                          padding: "7px 10px", border: 0, borderRadius: 5,
                          background: plusExpanded === "tools" ? "var(--bg-selected)" : "transparent",
                          color: "var(--text-muted)", cursor: "pointer", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "left",
                        }}
                      >
                        <Wrench size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} aria-hidden="true" />
                        <span style={{ flex: 1 }}>{t("chatInput.toolPresetLabel")}</span>
                        <span style={{ color: "var(--text-dim)", textTransform: "capitalize" }}>{toolPreset ?? "full"}</span>
                        <ChevronDown size={12} strokeWidth={1.8} style={{ flexShrink: 0, opacity: 0.7, transform: plusExpanded === "tools" ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
                      </button>
                      </Tooltip>
                      {plusExpanded === "tools" && TOOL_PRESET_OPTIONS.map((opt) => {
                        const isActive = (toolPreset ?? "full") === opt.value;
                        return (
                          <Tooltip key={opt.value} content={t(opt.descriptionKey)}>
                            <button
                            className="picker-row"
                            role="menuitemradio"
                            aria-checked={isActive}
                            data-active={isActive}
                           
                            onClick={() => { setPlusMenuOpen(false); if (!isActive) onToolPresetChange(opt.value); }}
                            style={{ paddingLeft: 30 }}
                          >
                            <span className="picker-check">
                              {isActive && <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>}
                            </span>
                            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textTransform: "capitalize" }}>{opt.value}</span>
                          </button>
                          </Tooltip>
                        );
                      })}
                    </>
                  )}
                  {onAdvisorChange && (
                    <>
                      <Tooltip content={advisorEnabled ? t("chatInput.advisorDisableTitle", { model: advisorModel?.name ?? t("messageView.advisorLabel"), reasoning: advisorModel?.reasoning ?? t("chatInput.advisorReasoningDefault") }) : t("chatInput.advisorEnableTitle")}>
                        <button
                        role="menuitem"
                        aria-expanded={plusExpanded === "advisor"}
                        onClick={() => setPlusExpanded((v) => (v === "advisor" ? null : "advisor"))}
                        style={{
                          display: "flex", alignItems: "center", gap: 8, width: "100%",
                          padding: "7px 10px", border: 0, borderRadius: 5,
                          background: plusExpanded === "advisor" ? "var(--bg-selected)" : "transparent",
                          color: advisorEnabled ? "var(--accent)" : "var(--text-muted)", cursor: "pointer", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "left",
                        }}
                      >
                        <Sparkles size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} aria-hidden="true" />
                        <span style={{ flex: 1 }}>{t("messageView.advisorLabel")}</span>
                        <span style={{ color: "var(--text-dim)" }}>{advisorEnabled ? t("chatInput.plusOn") : t("chatInput.plusOff")}</span>
                        <ChevronDown size={12} strokeWidth={1.8} style={{ flexShrink: 0, opacity: 0.7, transform: plusExpanded === "advisor" ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
                      </button>
                      </Tooltip>
                      {plusExpanded === "advisor" && (
                        <Tooltip content={advisorEnabled ? t("chatInput.advisorDisableTitle", { model: advisorModel?.name ?? t("messageView.advisorLabel"), reasoning: advisorModel?.reasoning ?? t("chatInput.advisorReasoningDefault") }) : t("chatInput.advisorEnableTitle")}>
                          <button
                          className="picker-row"
                          role="menuitem"
                          onClick={() => { setPlusMenuOpen(false); onAdvisorChange(!advisorEnabled); }}
                          style={{ paddingLeft: 30 }}
                        >
                          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {advisorEnabled ? t("chatInput.advisorDisableTitle", { model: advisorModel?.name ?? t("messageView.advisorLabel"), reasoning: advisorModel?.reasoning ?? t("chatInput.advisorReasoningDefault") }) : t("chatInput.advisorEnableTitle")}
                          </span>
                        </button>
                        </Tooltip>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Model selector — compact text button with dropdown */}
            {(modelOptions.length > 0 || currentName || modelError || showModelsLoading) && onModelChange && (
              <div ref={dropdownRef} style={{ position: "relative", minWidth: 0 }}>
                <Tooltip content={modelSwitching ? t("chatInput.switchingModel") : modelOptions.length > 0
                    ? t("chatInput.changeModel") : showModelsLoading ? t("chatInput.loadingModels") : t("chatInput.noAvailableModels")}>
                  <button
                  onClick={(e) => {
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    setModelDropdownRect({ top: rect.top, left: rect.left, width: rect.width });
                    setModelDropdownOpen((v) => !v);
                  }}
                  disabled={modelSelectorDisabled}
                  style={{
                    display: "flex", alignItems: "center", gap: 5,
                    height: 28,
                    maxWidth: 190,
                    padding: "0 8px",
                    overflow: "hidden",
                    background: modelDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: 7,
                    color: "var(--text-muted)",
                    cursor: modelSelectorDisabled ? "not-allowed" : "pointer",
                    fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                    opacity: modelSelectorDisabled ? 0.5 : 1,
                    transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = modelDropdownOpen ? "var(--bg-hover)" : "none";
                    e.currentTarget.style.color = "var(--text-muted)";
                  }}
                  aria-expanded={modelDropdownOpen}
                  aria-haspopup="dialog"
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                    <rect x="4" y="4" width="16" height="16" rx="2" />
                    <rect x="9" y="9" width="6" height="6" />
                    <line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" />
                    <line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" />
                    <line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" />
                    <line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" />
                  </svg>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                    {currentName ?? (modelOptions.length > 0
                      ? t("chatInput.selectModel")
                      : showModelsLoading ? t("chatInput.loadingModels") : t("chatInput.noModels"))}
                  </span>
                  <ChevronDown size={12} strokeWidth={1.8} style={{ flexShrink: 0, opacity: 0.7, transform: modelDropdownOpen ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
                </button>
                </Tooltip>
                {modelDropdownOpen && modelDropdownRect && (() => {
                  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
                  const bottom = viewportHeight - modelDropdownRect.top + 6;
                  const maxH = Math.max(120, Math.min(modelDropdownRect.top - 8, viewportHeight * 0.6));
                  const panelPos: React.CSSProperties = isMobile
                    ? { left: 8, right: 8, maxWidth: "calc(100vw - 16px)" }
                    : { left: modelDropdownRect.left, width: "max-content", minWidth: modelDropdownRect.width, maxWidth: "calc(100vw - 16px)" };
                  return (
                    <div ref={modelDropdownPanelRef} className="picker-panel" style={{
                      position: "fixed",
                      bottom,
                      ...panelPos,
                      zIndex: 500,
                      display: "flex", flexDirection: "column",
                      maxHeight: maxH,
                    }}>
                      <div className="picker-panel-header">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--text-muted)" }}>
                          <rect x="4" y="4" width="16" height="16" rx="2" />
                          <rect x="9" y="9" width="6" height="6" />
                        </svg>
                        <span className="picker-panel-title">{t("chatInput.modelsLabel")}</span>
                        <span className="picker-panel-count">{modelOptions.length}</span>
                      </div>
                      <label className="picker-search">
                        <Search size={13} strokeWidth={1.8} color="var(--text-dim)" aria-hidden="true" />
                        <input
                          ref={modelSearchInputRef}
                          type="search"
                          autoComplete="off"
                          spellCheck={false}
                          value={modelSearchQuery}
                          onChange={(e) => setModelSearchQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setModelDropdownOpen(false);
                            }
                          }}
                          placeholder={t("chatInput.searchModels")}
                          aria-label={t("chatInput.searchModels")}
                        />
                      </label>
                      <div className="picker-list">
                        {modelsByProvider.length === 0 ? (
                          <div style={{ padding: "9px 8px", color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", whiteSpace: "nowrap" }}>
                            {modelSearchQuery.trim() ? t("chatInput.noMatchingModels") : showModelsLoading ? t("chatInput.loadingModels") : t("chatInput.noAvailableModels")}
                          </div>
                        ) : modelsByProvider.map((group) => (
                          <div key={group.provider}>
                            <div className="picker-group-label">{group.provider}</div>
                            {group.options.map((opt) => {
                              const isActive = opt.modelId === model?.modelId && opt.provider === model?.provider;
                              return (
                                <button
                                  className="picker-row"
                                  data-active={isActive}
                                  key={`${opt.provider}:${opt.modelId}`}
                                  onClick={() => { setModelDropdownOpen(false); if (!isActive || isAutoModelSelection) onModelChange(opt.provider, opt.modelId); }}
                                >
                                  <span className="picker-check">
                                    {isActive && <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>}
                                  </span>
                                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{opt.name}</span>
                                </button>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}

            {/* Thinking selector — compact, expressive, and consistent with models */}
            {onThinkingLevelChange && (
              <div ref={thinkingDropdownRef} className="composer-thinking-control" style={{ position: "relative", minWidth: 0 }}>
                <Tooltip content={t("chatInput.changeReasoningTitle", { level: thinkingDisplayLabel })}>
                  <button
                  onClick={() => setThinkingDropdownOpen((v) => !v)}
                  disabled={thinkingDisabled}
                  title={t("chatInput.changeReasoningTitle", { level: thinkingDisplayLabel })}
                  aria-controls={thinkingMenuId}
                  aria-label={`${t("chatInput.changeReasoning")}: ${thinkingDisplayLabel}`}
                  aria-expanded={thinkingDropdownOpen}
                  aria-haspopup="menu"
                  style={{
                    display: "flex", alignItems: "center", gap: 5,
                    height: 28, padding: "0 8px", background: thinkingDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none", borderRadius: 7, color: "var(--text-muted)", cursor: thinkingDisabled ? "not-allowed" : "pointer",
                    opacity: thinkingDisabled ? 0.5 : 1, fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                    transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
                  }}
                  onMouseEnter={(e) => { if (!thinkingDisabled) { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; } }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = thinkingDropdownOpen ? "var(--bg-hover)" : "none"; e.currentTarget.style.color = "var(--text-muted)"; }}
                >
                  {/* TUI-style level glyph; wide toolbars also show the level
                      name (label hidden by CSS on narrow toolbars) and the
                      label always stays in title/aria. */}
                  {configuredThinkingLevel ? <ThinkingGlyph level={configuredThinkingLevel} /> : (
                    <span className="composer-thinking-glyph" aria-hidden="true"><Brain /></span>
                  )}
                  <span className="composer-thinking-label" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textTransform: "capitalize" }}>{thinkingDisplayLabel}</span>
                  <ChevronDown size={12} strokeWidth={1.8} style={{ flexShrink: 0, opacity: 0.7, transform: thinkingDropdownOpen ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
                </button>
                </Tooltip>
                {thinkingDropdownOpen && (
                  <div
                    className="picker-panel"
                    id={thinkingMenuId}
                    role="menu"
                    style={{
                      position: "absolute", bottom: "calc(100% + 6px)", left: 0,
                      zIndex: 100, width: 190, maxWidth: "calc(100vw - 32px)",
                    }}
                  >
                    <div className="picker-panel-header">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--text-muted)" }}>
                        <path d="M9.5 2A5.5 5.5 0 0 0 4 7.5c0 1.7.78 3.21 2 4.21V14a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1v-2.29c1.22-1 2-2.51 2-4.21A5.5 5.5 0 0 0 9.5 2z" />
                        <line x1="7" y1="18" x2="12" y2="18" />
                      </svg>
                      <span className="picker-panel-title">{t("chatInput.reasoningLabel")}</span>
                      <span className="picker-panel-count">{thinkingLevelOptions.length}</span>
                    </div>
                    <div className="picker-thinking-cards">
                      {thinkingLevelOptions.map((lvl) => {
                        const isActive = configuredThinkingLevel === lvl;
                        const mapped = thinkingLevelMap && Object.hasOwn(thinkingLevelMap, lvl) ? thinkingLevelMap[lvl] : undefined;
                        const displayLabel = lvl === "auto" ? autoOptionLabel : mapped && mapped !== lvl ? `${lvl} → ${mapped}` : lvl;
                        return (
                          <button
                            className="picker-thinking-card"
                            data-active={isActive}
                            role="menuitemradio"
                            aria-checked={isActive}
                            key={lvl}
                            onClick={() => { setThinkingDropdownOpen(false); if (!isActive && !thinkingDisabled) onThinkingLevelChange(lvl); }}
                          >
                            <span className="picker-check">
                              {isActive && <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>}
                            </span>
                            <ThinkingGlyph level={lvl} />
                            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textTransform: "capitalize" }}>{displayLabel}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="picker-panel-footer">
                      <span>{t("chatInput.appliesNextPrompt")}</span>
                      <span style={{ fontWeight: 600, color: "var(--text-muted)", textTransform: "capitalize" }}>{thinkingDisplayLabel}</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div style={{ flex: 1 }} />

            {/* Fast toggle — only for models that support fast mode. Stays
                visible while the agent runs (disabled) so it does not look
                like fast mode was reset; the toggle affects the family tier
                for the next prompt. */}
            {fastModeSupported && onFastModeChange && (
              <Tooltip content={fastModeEnabled && fastModeActive === false ? "Fast mode is enabled but inactive for this model" : `Turn OMP Fast mode ${fastModeEnabled ? "off" : "on"} for this model`}>
                <button
                type="button"
                onClick={() => { if (isStreaming) return; onFastModeChange(!fastModeEnabled); }}
                disabled={isStreaming}
                aria-pressed={fastModeEnabled}
                style={{
                  display: "flex", alignItems: "center", gap: 5,
                  height: 28,
                  padding: "0 8px",
                  background: fastModeEnabled ? "var(--bg-selected)" : "none",
                  border: "none",
                  borderRadius: 7,
                  color: fastModeEnabled && fastModeActive === false ? "var(--status-warning)" : fastModeEnabled ? "var(--accent)" : "var(--text-muted)",
                  cursor: isStreaming ? "not-allowed" : "pointer",
                  opacity: isStreaming ? 0.5 : 1,
                  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                  fontWeight: 600,
                  transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
                }}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
                </svg>
                {t("chatInput.fastLabel")}
              </button>
              </Tooltip>
            )}

            {/* Slow toggle — only when omp reports /slow applies to the
                active model. A `global` scope is a persisted omp setting
                shared by every session; `session` is this session's flex
                tier — the tooltip says which. */}
            {slowModeSupported && onSlowModeChange && (
              <button
                type="button"
                className="composer-slow-control"
                onClick={() => { if (isStreaming) return; onSlowModeChange(!slowModeEnabled); }}
                disabled={isStreaming}
                title={t(slowModeScope === "global" ? "chatInput.slowTitleGlobal" : "chatInput.slowTitleSession")}
                aria-label={t("chatInput.slowLabel")}
                aria-pressed={slowModeEnabled}
                style={{
                  display: "flex", alignItems: "center", gap: 5,
                  height: 28,
                  padding: "0 8px",
                  background: slowModeEnabled ? "var(--bg-selected)" : "none",
                  border: "none",
                  borderRadius: 7,
                  color: slowModeEnabled ? "var(--accent)" : "var(--text-muted)",
                  cursor: isStreaming ? "not-allowed" : "pointer",
                  opacity: isStreaming ? 0.5 : 1,
                  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                  fontWeight: 600,
                  transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
                }}
              >
                <Snail size={11} aria-hidden="true" />
                {t("chatInput.slowLabel")}
              </button>
            )}

            {/* Provider usage-limit stage (wrap-up allowance or /slow low
                priority), warning-colored like the TUI status line so
                past-the-limit service is never mistaken for normal.
                Layout lives in globals.css (own row on mobile). */}
            {usageLimitLabel && (
              <div className="composer-usage-limit-badge" role="status" aria-live="polite" title={usageLimitLabel}>
                {usageLimitLabel}
              </div>
            )}

            {/* Advisor — visible while enabled for this chat; lit while it reviews the running turn; click to toggle */}
            {(advisorEnabled || advisorActive) && (
              <Tooltip content={t(advisorActive ? "chatInput.advisorReviewingTitle" : "chatInput.advisorDisableTitle", {
                  model: advisorModel?.name ?? t("messageView.advisorLabel"),
                  reasoning: advisorModel?.reasoning ?? t("chatInput.advisorReasoningDefault"),
                })}>
                <button
                type="button"
                onClick={() => onAdvisorChange?.(!advisorEnabled)}
                aria-label={t(advisorActive ? "chatInput.advisorReviewingTitle" : "chatInput.advisorDisableTitle", {
                  model: advisorModel?.name ?? t("messageView.advisorLabel"),
                  reasoning: advisorModel?.reasoning ?? t("chatInput.advisorReasoningDefault"),
                })}
                style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 26, height: 26, flexShrink: 0, padding: 0, border: "none", background: "none", cursor: "pointer", color: advisorActive ? "var(--accent)" : "var(--text-muted)" }}
              >
                <Zap size={14} strokeWidth={2} fill="currentColor" aria-hidden="true" />
              </button>
              </Tooltip>
            )}

            {/* Active toolset badge (#356 item 2): what this session runs
                with, next to the model/context gauge. Select it to change
                the preset (applies to new sessions). */}
            {onToolPresetChange && (
              <button
                type="button"
                onClick={() => { setPlusMenuOpen(true); setPlusExpanded("tools"); }}
                title={toolPresetKnown
                  ? t("chatInput.toolsetBadgeTitle", { preset: activeToolPreset })
                  : t("chatInput.toolsetBadgeTitleUnknown", { preset: activeToolPreset })}
                aria-label={toolPresetKnown
                  ? t("chatInput.toolsetBadgeTitle", { preset: activeToolPreset })
                  : t("chatInput.toolsetBadgeTitleUnknown", { preset: activeToolPreset })}
                className="ui-focus-ring"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  height: 28,
                  padding: "0 8px",
                  flexShrink: 0,
                  background: restrictedToolPreset ? "color-mix(in srgb, var(--status-warning) 12%, transparent)" : "none",
                  border: restrictedToolPreset ? "1px solid var(--border)" : "1px solid var(--border)",
                  borderRadius: 7,
                  color: restrictedToolPreset ? "var(--status-warning)" : "var(--text-muted)",
                  cursor: "pointer",
                  fontSize: 11.5,
                  fontFamily: "var(--font-mono)",
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                }}
              >
                {toolsetBadgeLabel}
              </button>
            )}

            {/* The ring's composer anchor: hidden while the ring portals to
                the mobile top bar or the placement hides it entirely. */}
            {onCompact && (
              <div ref={setComposerContextContainer} style={{ display: ringInTopbar || ringHidden ? "none" : undefined, flexShrink: 0 }} />
            )}
            {!ringHidden && onCompact && contextContainer && createPortal(
              <div ref={contextWrapRef} style={{ position: "relative", flexShrink: 0 }}>
                <Tooltip content={ringTitle}>
                  <button
                  type="button"
                  onClick={() => setContextOpen((open) => !open)}
                  aria-label={t("composerContext.title")}
                  aria-expanded={contextOpen}
                  aria-haspopup="dialog"
                  className="ui-focus-ring"
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: ringInTopbar ? 44 : 28, height: ringInTopbar ? 44 : 28, padding: 0,
                    background: contextOpen ? "var(--bg-hover)" : "none", border: "none",
                    borderRadius: 7,
                    color: isCompacting ? "var(--accent)" : "var(--text-muted)",
                    cursor: "pointer",
                    transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = contextOpen ? "var(--bg-hover)" : "none"; }}
                >
                  {isCompacting ? (
                    <Loader2 size={14} strokeWidth={2} className="icon-spin" aria-hidden="true" />
                  ) : (
                    <span style={{ position: "relative", width: 20, height: 20, display: "inline-flex" }} aria-hidden="true">
                      <svg width="20" height="20" viewBox="0 0 20 20">
                        <circle cx="10" cy="10" r="8" fill="none" stroke="var(--border)" strokeWidth="2.5" />
                        {ringPct !== null && (
                          <circle
                            cx="10"
                            cy="10"
                            r="8"
                            fill="none"
                            stroke={ringTone}
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeDasharray={2 * Math.PI * 8}
                            strokeDashoffset={2 * Math.PI * 8 * (1 - Math.min(100, Math.max(0, ringPct)) / 100)}
                            transform="rotate(-90 10 10)"
                            style={{ transition: "stroke-dashoffset var(--dur-med) var(--ease-out-warm)" }}
                          />
                        )}
                      </svg>
                      {ringPct !== null && (
                        <span style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "calc(7px * var(--ui-font-scale-sm, 1))", fontWeight: 700, fontFamily: "var(--font-mono)", color: ringTone }}>
                          {Math.round(ringPct)}
                        </span>
                      )}
                    </span>
                  )}
                </button>
                </Tooltip>
                {contextOpen && (
                  <div
                    role="dialog"
                    aria-label={t("composerContext.title")}
                    tabIndex={-1}
                    className="picker-panel"
                    style={{
                      position: ringInTopbar || ringMobileComposer ? "fixed" : "absolute",
                      ...(ringInTopbar
                        ? { top: "calc(var(--shell-topbar-height) + 8px)", left: 8, right: 8 }
                        : ringMobileComposer
                          // Full-width sheet above the ring: the ring sits in
                          // the composer's right cluster, so an absolutely
                          // anchored 360px panel would hang off the left edge.
                          ? { left: 8, right: 8, bottom: contextRingTop === undefined ? undefined : `calc(100dvh - ${contextRingTop}px + 8px)` }
                          : { bottom: "calc(100% + 8px)", right: 0, width: 360, maxWidth: "min(360px, calc(100vw - 32px))" }),
                      background: "var(--bg-panel)",
                      border: "1px solid var(--border)",
                      borderRadius: "var(--radius-card)",
                      boxShadow: "var(--shadow-pop)",
                      zIndex: 60,
                      padding: 0,
                      maxHeight: ringInTopbar
                        ? "calc(100dvh - var(--shell-topbar-height) - 24px)"
                        : ringMobileComposer
                          ? contextRingTop === undefined ? undefined : Math.max(160, contextRingTop - 68)
                          : contextMaxHeight,
                      overflow: "hidden",
                    }}
                  >
                    {/* One-shot background glare: plays once on open (element
                        remounts each time the popover opens). */}
                    <div className="popover-glare" aria-hidden="true" />
                    <div style={{ overflowY: "auto", maxHeight: ringInTopbar
                        ? "calc(100dvh - var(--shell-topbar-height) - 24px)"
                        : ringMobileComposer
                          ? contextRingTop === undefined ? undefined : Math.max(160, contextRingTop - 68)
                          : contextMaxHeight, padding: 12 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 10 }}>
                      <span style={{ fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", fontWeight: 700, color: "var(--text)" }}>{t("composerContext.title")}</span>
                      {ringPct !== null && (
                        <span style={{ fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", fontFamily: "var(--font-mono)", fontWeight: 700, color: ringTone, fontVariantNumeric: "tabular-nums" }}>
                          {formatPercent(ringPct)}
                        </span>
                      )}
                    </div>
                    <ContextDetailPanel
                      sessionStats={sessionStats}
                      contextUsage={contextUsage}
                      modelCapacity={modelCapacity}
                      generationSpeed={generationSpeed}
                    />
                    <Tooltip content={isCompacting ? t("chatInput.stopCompaction") : t("chatInput.compactContext")}>
                      <button
                      type="button"
                      onClick={() => {
                        if (isCompacting) onAbortCompaction?.();
                        else onCompact?.();
                        setContextOpen(false);
                      }}
                      disabled={isStreaming && !isCompacting}
                      style={{
                        display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
                        width: "100%", boxSizing: "border-box", height: 30, marginTop: 10, padding: "0 12px",
                        background: "var(--bg-subtle)", border: "1px solid var(--border)", borderRadius: "var(--radius-control)",
                        color: isCompacting ? "var(--accent)" : "var(--text)",
                        cursor: isStreaming && !isCompacting ? "not-allowed" : "pointer",
                        opacity: isStreaming && !isCompacting ? 0.5 : 1,
                        fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", fontWeight: 600,
                        transition: "background var(--dur-fast) var(--ease-out-warm)",
                      }}
                      onMouseEnter={(e) => { if (!(isStreaming && !isCompacting)) e.currentTarget.style.background = "var(--bg-hover)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "var(--bg-subtle)"; }}
                    >
                      {isCompacting ? (
                        <Loader2 size={13} strokeWidth={2} className="icon-spin" aria-hidden="true" />
                      ) : (
                        <Shrink size={13} strokeWidth={2} aria-hidden="true" />
                      )}
                      {isCompacting ? t("chatInput.stopCompaction") : t("chatInput.compactContext")}
                    </button>
                    </Tooltip>
                    </div>
                  </div>
                )}
              </div>,
              contextContainer,
            )}

            {/* Dictation */}
            <Tooltip content={isRecording || isPaused || isReviewing || isTranscribing || transcribeError
                ? (transcribeError ? t("chatInput.discardDictation") : t("chatInput.cancelDictation"))
                : t("chatInput.startDictation")}>
              <button
              type="button"
              onClick={isRecording || isPaused || isReviewing || isTranscribing || transcribeError ? cancelDictation : toggleDictation}
              disabled={isTranscribing}
              aria-label={isRecording || isPaused || isReviewing || isTranscribing || transcribeError
                ? (transcribeError ? t("chatInput.discardDictation") : t("chatInput.cancelDictation"))
                : t("chatInput.startDictation")}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: 28, height: 28, padding: 0,
                background: isRecording || isPaused || isReviewing || isTranscribing || transcribeError
                  ? "color-mix(in srgb, var(--status-error) 15%, transparent)" : "none",
                border: isRecording || isPaused || isReviewing || isTranscribing || transcribeError
                  ? "1px solid var(--status-error)" : "none",
                borderRadius: 7,
                color: isRecording || isPaused || isReviewing || isTranscribing || transcribeError
                  ? "var(--status-error)" : "var(--text-muted)",
                cursor: isTranscribing ? "wait" : "pointer",
                transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
              }}
              onMouseEnter={(e) => { if (!isRecording && !isPaused && !isReviewing && !isTranscribing) e.currentTarget.style.background = "var(--bg-hover)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = isRecording || isPaused || isReviewing || isTranscribing || transcribeError ? "color-mix(in srgb, var(--status-error) 15%, transparent)" : "none"; }}
            >
              {isTranscribing ? (
                <Loader2 size={14} strokeWidth={1.8} className="animate-spin" aria-hidden="true" />
              ) : isRecording || isPaused || isReviewing || transcribeError ? (
                <X size={14} strokeWidth={1.8} aria-hidden="true" />
              ) : (
                <Mic size={14} strokeWidth={1.8} aria-hidden="true" />
              )}
            </button>
            </Tooltip>
            {/* Full-screen editor for long prompts */}
            <button
              type="button"
              onClick={() => setEditorFullscreen(true)}
              title={t("chatInput.expandEditor")}
              aria-label={t("chatInput.expandEditor")}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: 28, height: 28, padding: 0,
                background: "none",
                border: "none",
                borderRadius: 7,
                color: "var(--text-muted)",
                cursor: "pointer",
                transition: "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm)",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
            >
              <Maximize2 size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
            {/* Primary action: Send (idle) / Steer or Queue (typed while a run owns the session but is not streaming, per Settings) / Stop (running) */}
            {primaryActionQueuesMessage ? (
              <Tooltip content={t(primaryActionMode === "steer" ? "chatInput.steerNowTitle" : "chatInput.queueMessage")}>
                <button
                type="button"
                onClick={() => {
                  if (dictationCapturing) stopAndFinishDictation(primaryActionMode);
                  else sendQueued(primaryActionMode);
                }}
                disabled={submissionBlocked || isTranscribing}
                title={primaryActionRunsShell ? t("chatInput.runShell") : t(primaryActionMode === "steer" ? "chatInput.steerNowTitle" : "chatInput.queueMessage")}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  height: 28,
                  padding: "0 14px",
                  background: "var(--accent-strong)",
                  border: "none",
                  borderRadius: 8,
                  color: "var(--on-accent)",
                  cursor: "pointer",
                  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                  fontWeight: 600,
                  transition: "background var(--dur-fast) var(--ease-out-warm)",
                }}
              >
                {primaryActionRunsShell
                  ? <Terminal size={13} strokeWidth={2} aria-hidden="true" />
                  : primaryActionMode === "steer"
                  ? <CornerDownRight size={13} strokeWidth={2} aria-hidden="true" />
                  : <ListChecks size={13} strokeWidth={2} aria-hidden="true" />}
                {t(primaryActionRunsShell ? "chatInput.runShell" : primaryActionMode === "steer" ? "chatInput.steer" : "chatInput.queue")}
              </button>
              </Tooltip>
            ) : sendPending ? (
              <Tooltip content={t("chatInput.stopAgent")}>
                <button
                type="button"
                onClick={onAbort}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  height: 28,
                  padding: "0 14px",
                  background: "var(--accent-strong)",
                  border: "none",
                  borderRadius: 8,
                  color: "var(--on-accent)",
                  cursor: "pointer",
                  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                  fontWeight: 600,
                  transition: "background var(--dur-fast) var(--ease-out-warm)",
                }}
              >
                <Loader2 size={12} strokeWidth={2} className="animate-spin" aria-hidden="true" />
                {t("chatInput.sending")}
              </button>
              </Tooltip>
            ) : isStreaming && !btwMode ? (
              <Tooltip content={t("chatInput.stopAgent")}>
                <button
                type="button"
                onClick={isCompacting ? onAbortCompaction : onAbort}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  height: 28,
                  padding: "0 14px",
                  background: "var(--accent-strong)",
                  border: "none",
                  borderRadius: 8,
                  color: "var(--on-accent)",
                  cursor: "pointer",
                  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                  fontWeight: 600,
                  transition: "background var(--dur-fast) var(--ease-out-warm)",
                }}
              >
                <svg width="9" height="9" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                  <rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="currentColor" />
                </svg>
                {t("chatInput.stop")}
              </button>
              </Tooltip>
            ) : (
              <Tooltip content={isRecording || isPaused || isReviewing ? t("chatInput.sendDictation") : t("chatInput.send")}>
                <button
                type="button"
                onClick={isRecording || isPaused || isReviewing ? () => stopAndFinishDictation("send") : () => void handleSend()}
                disabled={submissionBlocked || isTranscribing || isSubmitting || (!btwMode && uploadsBlockSend) || !(isRecording || isPaused || isReviewing || value.trim() || hasAttachments)}
                title={!btwMode && uploadsBlockSend
                  ? (failedUploadCount > 0 ? t("chatInput.uploadsFailedBlock", { count: failedUploadCount }) : t("chatInput.uploadsWaiting", { count: uploadingCount }))
                  : isRecording || isPaused || isReviewing ? t("chatInput.sendDictation") : t("chatInput.send")}
                style={{
                  display: "flex", alignItems: "center", gap: 6,
                  height: 28,
                  padding: "0 14px",
                  background: (isRecording || isPaused || isReviewing || isTranscribing || value.trim() || hasAttachments) && !isSubmitting ? "var(--accent-strong)" : "var(--bg-panel)",
                  border: "none",
                  borderRadius: 8,
                  color: (isRecording || isPaused || isReviewing || isTranscribing || value.trim() || hasAttachments) && !isSubmitting ? "var(--on-accent)" : "var(--text-dim)",
                  cursor: submissionBlocked || (!btwMode && uploadsBlockSend) ? "not-allowed" : isTranscribing ? "wait" : ((isRecording || isPaused || isReviewing || value.trim() || hasAttachments) && !isSubmitting ? "pointer" : "not-allowed"),
                  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                  fontWeight: 600,
                  boxShadow: (isRecording || isPaused || isReviewing || isTranscribing || value.trim() || hasAttachments) && !isSubmitting ? "var(--shadow-card)" : "none",
                  transition: "background var(--dur-fast) var(--ease-out-warm), box-shadow var(--dur-fast) var(--ease-out-warm)",
                }}
              >
                {isTranscribing || (!btwMode && uploadingCount > 0) ? (
                  <Loader2 size={12} strokeWidth={2} className="animate-spin" aria-hidden="true" />
                ) : (
                  <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="2" y1="7" x2="11" y2="7" />
                    <polyline points="7.5 3 12 7 7.5 11" />
                  </svg>
                )}
                {!btwMode && uploadingCount > 0 ? t("chatInput.uploadsPending", { count: uploadingCount }) : t("chatInput.send")}
              </button>
              </Tooltip>
            )}
          </div>
          </div>
        </div>

        {/* Session Info — moved from the top bar (Interface & Behavior switch
            controls visibility; the Context gauge above is always shown). */}
        {sessionInfoButtonVisible && (sessionStats || contextUsage || modelCapacity || generationSpeed) && (
          <div
            ref={sessionInfoWrapRef}
            style={{ display: "flex", justifyContent: "center", position: "relative", marginTop: 4 }}
          >
            <SessionInfoButton
              sessionStats={sessionStats ?? null}
              contextUsage={contextUsage ?? null}
              modelCapacity={modelCapacity ?? null}
              generationSpeed={generationSpeed ?? null}
              open={contextOpen}
              onToggle={() => setContextOpen((open) => !open)}
            />
          </div>
        )}

        {/* Bash mode status label */}
        {bashMode && (
          <div className="shell-mode-label text-xs px-2 py-1" data-shell={shellMode} style={{ marginTop: 4 }}>
            {bashExcluded ? t("chatInput.shellLocal") : t("chatInput.shellToModel")}
          </div>
        )}


      </div>
      {editorFullscreen && createPortal(
        <div
          role="dialog"
          aria-label={t("chatInput.fullscreenEditor")}
          aria-modal="true"
          style={{
            position: "fixed", inset: 0, zIndex: 100,
            display: "flex", flexDirection: "column",
            background: "var(--bg)", padding: "16px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
            <span style={{ flex: 1, minWidth: 0, fontSize: 14, fontWeight: 600, color: "var(--text)" }}>{t("chatInput.fullscreenEditor")}</span>
            <span style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("chatInput.fullscreenEditorHint")}</span>
            <button
              type="button"
              onClick={() => setEditorFullscreen(false)}
              title={t("chatInput.doneEditing")}
              aria-label={t("chatInput.doneEditing")}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: 32, height: 32, padding: 0,
                background: "var(--bg-panel)", border: "1px solid var(--border)",
                borderRadius: 8, color: "var(--text)", cursor: "pointer",
                fontSize: 13, fontWeight: 600,
              }}
            >
              <X size={14} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
          <textarea
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.stopPropagation(); setEditorFullscreen(false); }
              else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); setEditorFullscreen(false); void handleSend(); }
            }}
            placeholder={t("chatInput.placeholder")}
            aria-label={t("chatInput.fullscreenEditor")}
            style={{
              flex: 1, minHeight: 0, width: "100%",
              background: "var(--bg-panel)",
              border: "1px solid var(--border)", borderRadius: "var(--radius-card)",
              outline: "none", resize: "none",
              color: "var(--text)",
              fontSize: "var(--chat-user-font-size)",
              lineHeight: "var(--chat-line-height)",
              fontFamily: "inherit",
              padding: "12px 14px",
            }}
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
            <button
              type="button"
              onClick={() => setEditorFullscreen(false)}
              style={{
                display: "flex", alignItems: "center", height: 32, padding: "0 14px",
                background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 8,
                color: "var(--text)", cursor: "pointer", fontSize: 13, fontWeight: 600,
              }}
            >
              {t("chatInput.doneEditing")}
            </button>
            <button
              type="button"
              onClick={() => { setEditorFullscreen(false); void handleSend(); }}
              disabled={submissionBlocked || !(value.trim() || hasAttachments)}
              style={{
                display: "flex", alignItems: "center", height: 32, padding: "0 14px",
                background: "var(--accent-strong)", border: "none", borderRadius: 8,
                color: "var(--on-accent)", cursor: "pointer", fontSize: 13, fontWeight: 600,
              }}
            >
              {t("chatInput.send")}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}));
