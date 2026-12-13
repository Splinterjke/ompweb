"use client";
import { Dialog, DialogClose, DialogContent, DialogTitle, Tooltip } from "./ui/primitives";
import { sendAgentCommand } from "@/lib/agent-client";
import { AgentLinkContext, agentLinkTarget } from "../lib/agent-links";
import { GithubRepoContext } from "../lib/github-refs";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, Loader2 } from "lucide-react";
import { useSpeechSynthesis, SpeechSynthesisProvider } from "@/hooks/useSpeechSynthesis";
import type { AgentMessage, AssistantMessage, CustomMessage, SessionInfo, SessionTreeNode, ToolResultMessage, UiCustomFrame } from "@/lib/types";
import { translate, useI18n } from "@/lib/i18n";
import { isGroupAnchor } from "@/lib/chat-segments";
import { collectToolResults } from "@/lib/passive-tool-context";
import { isReplyBlock } from "@/lib/message-display";
import { buildTurnPlan, renderTranscriptGroupRow, type RenderMessage, type TurnPlan } from "./ChatWindow-transcript-group-row";
import { ChatLiveTail } from "./ChatWindow-live-tail";
import { HeldMessageView, MessageView } from "./MessageView";
import { ToolExpansionProvider } from "./tool-expansion";
import type { MessageTimeFormat, HubBarLayout, HubBarsVisibility, LiveStatusPlacement, ComposerAccentBg, ContextRingMobilePlacement } from "./AppShell";
import { resolveForkTargets } from "@/lib/chat-fork";
import { ChatInput, type ChatInputHandle } from "./ChatInput";
import type { ChatDraft } from "@/lib/draft-store";
import { ExtensionDialog } from "./ExtensionDialog";
import { SubagentTranscript } from "./SubagentTranscript";
import { BtwHistoryDialog, type BtwPanelProps } from "./BtwPanel";
import { ChatMinimap } from "./ChatMinimap";
import { ComposerPanels } from "./ComposerPanels";
import { SkillDiagnosticsNotice } from "./SkillDiagnostics";
import { WorkspaceState } from "./WorkspaceState";
import { SessionLoading } from "./SessionLoading";
import { CHAT_COLUMN_GUTTER, CHAT_COLUMN_MAX_WIDTH } from "@/lib/chat-layout";
import { EmptyChatHero } from "./EmptyChatHero";
import { useAgentSession, type AgentPhase, type ModelEntry, type NoticeItem, type SubagentInfo } from "@/hooks/useAgentSession";
import { useAudio } from "@/hooks/useAudio";
import { useChatSearchHighlights } from "@/hooks/useChatSearchHighlights";
import type { SearchMatchTarget } from "./SessionSearchMatches";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useIsMobile } from "@/hooks/useIsMobile";
import type { SessionStatsInfo, GenerationSpeedInfo } from "@/lib/pi-types";
import type { ProviderUsageContext } from "@/lib/provider-usage-types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { resolveAvailableThinkingLevels } from "@/lib/thinking-levels";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";

import {
  buildChatGroups,
  computeWindow,
  estimateGroupHeight,
  GroupHeightCache,
  VIRTUAL_OVERSCAN,
  type ChatGroup,
  type VirtualWindow,
} from "@/lib/chat-groups";
import { isLinkUp, type HostStatus } from "@/lib/hosts/host";
import { newChatDraftKey, remoteHostId } from "@/lib/project-ordering";
import { WorkspaceFileContext } from "@/lib/workspace-file-context";
import type { WorkspaceFileSource } from "@/lib/workspace-types";
import { getFileName } from "@/lib/file-paths";

interface Props {
  session: SessionInfo | null;
  selectedSubagentId?: string;
  onSelectSubagent: (agent: SubagentInfo | null) => void;
  /** Push the live subagent roster up to AppShell for the Agents panel.
   *  Called with the latest roster array reference on every change and with
   *  null when this session view unmounts (session switch). */
  onSubagentsChange?: (roster: SubagentInfo[] | null) => void;
  newSessionCwd: string | null;
  /** Host a fresh chat starts on (this machine when absent). */
  newSessionHostId?: string;
  newSessionCreationId?: string;
  newSessionPoolId?: string;
  newSessionProjectId?: string;
  newSessionInitialization?: string;
  onNewSessionInitialization?: (body: string) => void;
  /** The chat's host from the `hosts` channel: the source of truth until a
   *  `host_status` frame reports a change, and for a chat opened mid-outage. */
  hostStatus?: HostStatus;
  hostLabel?: string;
  /** Workspace picker rendered above the new-session composer (owns the destination cwd). */
  newSessionWorkspace?: ReactNode;
  toolCallsDefaultCollapsed?: boolean;
  /** Interface & Behavior "Hide tool activity while working": fold a running
   *  turn's tool activity into Process details rows, like finished turns do. */
  hideToolActivity?: boolean;
  /** Interface & Behavior pref forwarded to the goal bar's token readout. */
  showGoalTokenBudget?: boolean;
  thinkingDisplayMode?: "auto" | "collapsed" | "expanded";
  thinkingAutoFollow?: boolean;
  /** UI `neverFoldActivity`: render every turn flat, no Process details rows. */
  neverFoldActivity?: boolean;
  /** UI `showToolCallsUnfolded`: tool call rows stay out of Process details. */
  showToolCallsUnfolded?: boolean;
  /** omp `hideThinkingBlock`: omit thinking blocks from the transcript. */
  hideThinkingBlock?: boolean;
  /** Show the copy/fork/edit buttons under messages (Interface & Behavior switch). */
  messageActionsVisible?: boolean;
  /** Show every tool call's full input without the "Show full input" press
   *  (Interface & Behavior switch, off by default). */
  toolInputExpanded?: boolean;
  /** Timestamp format for message times (Interface & Behavior switch). */
  messageTimeFormat?: MessageTimeFormat;
  /** Global omp default (`advisor.enabled`): brand-new chats start with Advisor on when true. */
  advisorDefault?: boolean;
  onAgentEnd?: () => void;
  onSessionCreated?: (session: SessionInfo) => void;
  onSessionForked?: (newSessionId: string) => void;
  onSessionMoved?: (oldId: string, newId: string) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemPromptLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  /** Ask the shell to open the session stats panel (the agent's /session). */
  onSessionStatsPanelOpen?: () => void;
  /** Mirrors the session's provider-usage context to the shell (null clears). */
  onProviderUsageContextChange?: (context: ProviderUsageContext | null) => void;
  /** Mirrors live generation speed to the shell (null clears). */
  onGenerationSpeedChange?: (speed: GenerationSpeedInfo | null) => void;
  /** Open Settings → API Keys & Providers (from the model picker). */
  /** Mirrors the session's busy state (a run or a shell command in flight) to
   *  the shell; actions that cannot run mid-turn disable on it. */
  onBusyChange?: (busy: boolean) => void;
  /** Show the Session Info button below the composer (Interface & Behavior switch). */
  sessionInfoButtonVisible?: boolean;
  /** Mobile top-bar mount point for the session information control. */
  sessionInfoContainer?: HTMLDivElement | null;
  /** Context ring placement on phone screen sizes (Interface & Behavior). */
  contextRingMobile?: ContextRingMobilePlacement;
  /** Show the jump-to-bottom button above the composer (Interface & Behavior switch). */
  showJumpToBottomButton?: boolean;
  /** Composer hub bar stacking: vertical column or horizontal row (Interface & Behavior). */
  hubBarLayout?: HubBarLayout;
  /** Per-bar visibility for the composer hub bars (Interface & Behavior). */
  hubBarsVisible?: HubBarsVisibility;
  /** Where the transient live session status renders: merged into the hub
   *  bar header rows ("bar", default) or the classic standalone bouncing
   *  O-M-P line in the transcript ("inline"). */
  liveStatusPlacement?: LiveStatusPlacement;
  /** Composer shell background secondary color (Interface & Behavior select):
   *  off = plain page bg, dimmed = panel bg, themed = accent tint. */
  composerAccentBg?: ComposerAccentBg;
  /** Opens the Git tab in the right workbench (from the composer git bar). */
  onOpenGitTab?: () => void;
  onOpenFile?: (filePath: string, name: string, source: WorkspaceFileSource) => void;
  /** Handles the open_url host tool; may confirm with the user first. */
  onOpenUrl?: (url: string) => string;
  /** Open the session's plan document in the right sidebar panel. */
  onOpenPlan?: () => void;
  /** The sidebar search query: its hits are highlighted ("" for none). */
  searchQuery?: string;
  /** A hit picked in the sidebar for this session: scrolled to and marked current. */
  searchTarget?: SearchMatchTarget | null;
  /** The target was used; the owner drops it so a later remount does not jump again. */
  onSearchTargetHandled?: () => void;
}

// Silence clock threshold: a live run whose stream has carried no frame to
// this tab for this many seconds shows the elapsed silence on the live status.
export const LIVE_STATUS_SILENCE_SECONDS = 15;

export function formatSilence(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return minutes > 0 ? `${minutes}:${String(rest).padStart(2, "0")}` : `${rest}s`;
}

function phaseLabel(phase: AgentPhase): string {
  if (phase?.kind === "running_tools") {
    const names = phase.tools.map((tool) => tool.name);
    if (names.length === 0) return translate("chatWindow.runningTool");
    if (names.length <= 3) return translate("chatWindow.runningNamed", { names: names.join(", ") });
    return translate("chatWindow.runningNamedMore", { names: names.slice(0, 2).join(", "), more: names.length - 2 });
  }
  if (phase?.kind === "waiting_model") return translate("chatWindow.waitingModel");
  if (phase?.kind === "running_command") return translate("chatWindow.runningCommand");
  return translate("chatWindow.thinking");
}

// Trigger the next history page while the sentinel is still this far below
// the top edge, so a normal upward scroll seamlessly continues into the newly
// loaded messages. Triggering only at the very top made the load invisible:
// the restore anchored the viewport to the old content, so the user parked on
// the banner and the load looked like a no-op.

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

function assistantSpeech(
  messages: AgentMessage[],
  entryIds: string[],
  streaming: Partial<AgentMessage> | null,
): { id: string; text: string } | null {
  const textOf = (content: unknown): string => {
    if (!Array.isArray(content)) return "";
    return content
      .filter((block: unknown): block is { type: "text"; text: string } => {
        if (!block || typeof block !== "object") return false;
        if (!("type" in block) || block.type !== "text") return false;
        return "text" in block && typeof block.text === "string";
      })
      .map((block) => block.text)
      .join("\n\n");
  };

  if (streaming && streaming.role === "assistant") {
    const text = textOf(streaming.content);
    if (text.trim()) {
      return { id: streaming.timestamp ? String(streaming.timestamp) : "msg", text };
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "assistant") continue;
    const text = textOf(message.content);
    if (!text.trim()) break;
    return { id: entryIds[i] ?? (message.timestamp ? String(message.timestamp) : "msg"), text };
  }
  return null;
}

interface CommittedTranscriptProps {
  messages: AgentMessage[];
  entryIds: string[];
  conversationMeta: { toolResultsMap: Map<string, ToolResultMessage>; lastAnchorIdx: number; visibleRefIndexByMessage: Map<number, number> };
  messageRefs: React.RefObject<(HTMLDivElement | null)[]>;
  isStreaming: boolean;
  sessionBusy: boolean;
  isNew: boolean;
  forkingEntryId: string | null;
  handleFork: (entryId: string, editPrompt: boolean) => void;
  isCompacting: boolean;
  editingEntryId: string | null;
  handleEdit: (entryId: string, content: string) => Promise<boolean>;
  modelNames: Record<string, string>;
  messageCwd: string | undefined;
  onOpenFile?: (filePath: string) => void;
  onOpenSubagent?: (agentId: string, fallback?: { label?: string; status?: string }) => void;
  sessionId: string | undefined;
  toolCallsDefaultCollapsed: boolean;
  /** Fold a running turn's tool activity; off restores the flat live tail. */
  hideToolActivity: boolean;
  thinkingDisplayMode?: "auto" | "collapsed" | "expanded";
  thinkingAutoFollow?: boolean;
  /** omp `hideThinkingBlock`: omit thinking from the transcript. */
  hideThinkingBlock?: boolean;
  /** UI pref: tool call rows stay out of Process details. */
  showToolCallsUnfolded: boolean;
  messageActionsVisible?: boolean;
  toolInputExpanded?: boolean;
  messageTimeFormat?: MessageTimeFormat;
  /** Message-group index (doc 14 T2.1): O(n) pass, no JSX. */
  groups: ChatGroup[];
  /** Group height cache: measured heights replace estimates (T2.2). */
  layout: GroupHeightCache;
  /** Scroll window over groups, computed from scrollTop + viewport. */
  window: VirtualWindow;
  /** Fired when measured group heights change the layout (window re-derive). */
  onLayoutChanged?: () => void;
}

/**
 * The committed (non-streaming) transcript. Extracted from ChatWindow and
 * memoized over the committed messages so token-streaming updates (which only
 * change `streamingMessage`, rendered separately) do not re-run the O(history)
 * grouping/splitting work at display-frame cadence.
 */
const CommittedTranscript = memo(function CommittedTranscript({
  messages, entryIds, conversationMeta, messageRefs, isStreaming, sessionBusy, isCompacting, isNew, forkingEntryId, editingEntryId,
  handleFork, handleEdit, modelNames, messageCwd, onOpenFile, onOpenSubagent, sessionId,
  toolCallsDefaultCollapsed, hideToolActivity = true, showToolCallsUnfolded = false, thinkingDisplayMode, thinkingAutoFollow = true, hideThinkingBlock = false, messageActionsVisible = true, toolInputExpanded = false, messageTimeFormat = "24h", groups, layout, window: win, onLayoutChanged,
}: CommittedTranscriptProps) {
  const { toolResultsMap, lastAnchorIdx, visibleRefIndexByMessage } = conversationMeta;
  // The user's expand/collapse choice per process-details group, keyed by the
  // anchor entry id. Lifted out of ProcessDetailsGroup's local state so a
  // group the user expanded cannot be silently re-collapsed when it is
  // remounted (virtual-window recycling, a transcript reload from an
  // external file write, or a live-tail ↔ process-group switch).
  const [processExpanded, setProcessExpanded] = useState<Record<string, boolean>>({});
  const handleProcessToggle = useCallback((key: string, next: boolean) => {
    setProcessExpanded((prev) => (prev[key] === next ? prev : { ...prev, [key]: next }));
  }, []);
  // omp's `branch` command accepts a user entry only; see lib/chat-fork.ts.
  const forkTargets = useMemo(() => resolveForkTargets(messages, entryIds), [messages, entryIds]);
  const attachVisibleRef = (idx: number, refIndex: number) => (el: HTMLDivElement | null) => {
    messageRefs.current[refIndex] = el;
  };

  const renderMessage: RenderMessage = (idx, options = {}) => {
    const msg = options.messageOverride ?? messages[idx];
    const isVisible = msg.role === "user" || msg.role === "assistant";
    const currentRefIdx = visibleRefIndexByMessage.get(idx);
    const keyPrefix = options.keyPrefix ?? "message";
    let showTimestamp = false;
    if (msg.role === "assistant") {
      showTimestamp = true;
      for (let j = idx + 1; j < messages.length; j++) {
        const r = messages[j].role;
        if (r === "user") break;
        if (r === "assistant") { showTimestamp = false; break; }
      }
      // Hide on the currently-streaming tail (the streaming bubble owns the live timestamp)
      if (showTimestamp && isStreaming && idx === messages.length - 1) {
        showTimestamp = false;
      }
    }
    if (options.showTimestamp !== undefined) showTimestamp = options.showTimestamp;
    const forkTarget = forkTargets[idx];
    // Assistant rows fork from reply text or a visible error, not from each thinking/tool step:
    // every row of a turn forks at the same prompt, so the extra buttons were only clutter.
    const forkableRow = msg.role !== "assistant" || !!msg.errorMessage?.trim() || (Array.isArray(msg.content) && msg.content.some(isReplyBlock));
    const canOfferFork = !sessionBusy && !isNew && !!forkTarget && forkableRow;
    const canOfferEdit = !sessionBusy && !isCompacting && !isNew && msg.role === "user" && !msg.branchSummary && !!entryIds[idx];
    const historyMutationPending = forkingEntryId !== null || editingEntryId !== null;
    const view = (
      <MessageView
        key={`${keyPrefix}-view-${idx}`}
        message={msg}
        toolResults={toolResultsMap}
        modelNames={modelNames}
        cwd={messageCwd}
        onOpenFile={onOpenFile}
        onOpenSubagent={onOpenSubagent}
        entryId={entryIds[idx]}
        forkEntryId={forkTarget?.entryId}
        forkEditsPrompt={forkTarget?.editPrompt}
        onFork={canOfferFork ? handleFork : undefined}
        forking={forkingEntryId === forkTarget?.entryId}
        forkDisabled={historyMutationPending}
        onEdit={canOfferEdit ? handleEdit : undefined}
        editing={editingEntryId === entryIds[idx]}
        editDisabled={historyMutationPending}
        showTimestamp={showTimestamp}
        prevTimestamp={idx > 0 ? (messages[idx - 1] as AgentMessage & { timestamp?: number }).timestamp : undefined}
        sessionId={sessionId}
        toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
        toolInputExpanded={toolInputExpanded}
        thinkingDisplayMode={thinkingDisplayMode}
        thinkingAutoFollow={thinkingAutoFollow}
        hideThinking={hideThinkingBlock}
        sourceBlockIndices={options.sourceBlockIndices}
        messageActionsVisible={messageActionsVisible}
        timeFormat={messageTimeFormat}
      />
    );
    if (!isVisible || options.attachRef === false || currentRefIdx === undefined) return view;
    return (
      <div key={`${keyPrefix}-${idx}`} ref={attachVisibleRef(idx, currentRefIdx)}>
        {view}
      </div>
    );
  };

  // --- 组高度测量（T2.2）---
  // 窗口内已挂载组由 ResizeObserver 观察；rAF 合并测量并写回高度缓存。
  // 这里绝不能在测量回调里改写 scrollTop：虚拟窗口每次回收/挂载都会
  // 触发测量，补偿 scrollTop 又会触发新的窗口和测量，形成上下滚动的
  // 反馈环。会话恢复/跟随逻辑是滚动位置的唯一权威，测量只重算窗口。
  const measuredGroupsRef = useRef(new Map<number, HTMLDivElement>());
  const pendingResizeHeightsRef = useRef(new Map<number, number>());
  const groupRefCallbacksRef = useRef(new Map<number, (el: HTMLDivElement | null) => void>());
  const measureRafRef = useRef<number | null>(null);
  const winRef = useRef(win);
  winRef.current = win;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const groupRoRef = useRef<ResizeObserver | null>(null);
  const onLayoutChangedRef = useRef(onLayoutChanged);
  onLayoutChangedRef.current = onLayoutChanged;
  // Large height corrections glided, not snapped. A measurement landing on a
  // mounted group changes the virtual spacers and with them the scroll height
  // — the browser's scroll anchoring keeps the content still, so the whole
  // delta lands on the scrollbar thumb. On long transcripts the first frame
  // after a mount corrected several thousand px at once: the thumb visibly
  // kicked (the "juddering scrollbar"). Applying such a delta over a few
  // frames keeps the content exactly as stable (anchoring compensates every
  // frame) and turns the thumb kick into a short glide.
  const HEIGHT_GLIDE_PX = 400;
  const heightTargetsRef = useRef(new Map<number, number>());
  const heightGlideRafRef = useRef<number | null>(null);
  const runHeightGlide = useCallback(() => {
    heightGlideRafRef.current = null;
    const targets = heightTargetsRef.current;
    if (targets.size === 0) return;
    let changed = false;
    for (const [groupIdx, target] of [...targets]) {
      const current = layoutRef.current.height(groupIdx);
      const delta = target - current;
      if (!Number.isFinite(delta) || Math.abs(delta) < 1) {
        targets.delete(groupIdx);
        continue;
      }
      const step = Math.max(40, Math.ceil(Math.abs(delta) / 10));
      const next = delta > 0 ? Math.min(target, current + step) : Math.max(target, current - step);
      layoutRef.current.measure(groupIdx, next);
      changed = true;
      if (next === target) targets.delete(groupIdx);
    }
    if (changed) {
      onLayoutChangedRef.current?.();
      if (targets.size > 0 && heightGlideRafRef.current === null) {
        heightGlideRafRef.current = typeof requestAnimationFrame === "function"
          ? requestAnimationFrame(runHeightGlide)
          : window.setTimeout(runHeightGlide, 16);
      }
    }
  }, []);
  const scheduleHeightGlide = useCallback(() => {
    if (heightGlideRafRef.current === null) {
      heightGlideRafRef.current = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(runHeightGlide)
        : window.setTimeout(runHeightGlide, 16);
    }
  }, [runHeightGlide]);
  // A rebuilt cache has its own anchors and seeds; targets of the old one
  // must not leak into it.
  useEffect(() => {
    heightTargetsRef.current.clear();
  }, [layout]);
  useEffect(() => () => {
    heightTargetsRef.current.clear();
  }, []);

  const flushMeasurements = useCallback(() => {
    measureRafRef.current = null;
    let changed = false;
    const pendingHeights = pendingResizeHeightsRef.current;
    for (const [groupIdx, el] of measuredGroupsRef.current) {
      // Callback refs normally remove recycled nodes. isConnected is a
      // defensive final guard for a React/ResizeObserver ordering race.
      if (!el.isConnected) {
        groupRoRef.current?.unobserve(el);
        measuredGroupsRef.current.delete(groupIdx);
        pendingHeights.delete(groupIdx);
        continue;
      }
      // Prefer zero-reflow measurement directly from ResizeObserver entry
      let height = pendingHeights.get(groupIdx);
      if (height === undefined) {
        if (layoutRef.current.isMeasured(groupIdx)) {
          continue;
        }
        height = el.offsetHeight;
      }
      const delta = height - layoutRef.current.height(groupIdx);
      if (Math.abs(delta) > HEIGHT_GLIDE_PX) {
        // Big correction: glide the thumb (see HEIGHT_GLIDE_PX above). A
        // fresher measurement replaces the running target.
        heightTargetsRef.current.set(groupIdx, height);
      } else {
        heightTargetsRef.current.delete(groupIdx);
        if (layoutRef.current.measure(groupIdx, height) !== 0) {
          changed = true;
        }
      }
    }
    pendingHeights.clear();
    if (heightTargetsRef.current.size > 0) scheduleHeightGlide();
    if (changed) onLayoutChangedRef.current?.();
  }, [scheduleHeightGlide]);

  const scheduleMeasurement = useCallback(() => {
    if (measureRafRef.current === null) {
      measureRafRef.current = typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(flushMeasurements)
        : window.setTimeout(flushMeasurements, 0);
    }
  }, [flushMeasurements]);

  const handleGroupResize = useCallback((entries: ResizeObserverEntry[]) => {
    for (const entry of entries) {
      const target = entry.target as HTMLElement;
      const groupIdxStr = target.getAttribute("data-vg");
      if (groupIdxStr == null) continue;
      const groupIdx = Number(groupIdxStr);
      let height = 0;
      if (entry.borderBoxSize && entry.borderBoxSize.length > 0) {
        height = entry.borderBoxSize[0].blockSize;
      } else {
        height = entry.contentRect.height;
      }
      if (height > 0) {
        pendingResizeHeightsRef.current.set(groupIdx, Math.round(height));
      }
    }
    scheduleMeasurement();
  }, [scheduleMeasurement]);

  // Keep one callback per group index. A newly-created callback every render
  // makes React detach and re-attach every visible group, which turns a simple
  // scroll into a ResizeObserver storm.
  const attachGroupRef = useCallback((groupIdx: number) => {
    const cached = groupRefCallbacksRef.current.get(groupIdx);
    if (cached) return cached;
    const callback = (el: HTMLDivElement | null) => {
      const previous = measuredGroupsRef.current.get(groupIdx);
      if (previous === el) return;
      if (previous) groupRoRef.current?.unobserve(previous);
      if (!el) {
        measuredGroupsRef.current.delete(groupIdx);
        return;
      }
      measuredGroupsRef.current.set(groupIdx, el);
      if (typeof ResizeObserver !== "undefined") {
        const ro = groupRoRef.current ?? (groupRoRef.current = new ResizeObserver(handleGroupResize));
        ro.observe(el);
      }
      // Some embedded/webview runtimes do not expose ResizeObserver. The
      // rAF fallback still captures the initial box and prevents estimated
      // heights from poisoning the bottom anchor (later user scrolls trigger
      // another render/measurement).
      scheduleMeasurement();
    };
    groupRefCallbacksRef.current.set(groupIdx, callback);
    return callback;
  }, [handleGroupResize, scheduleMeasurement]);

  // A session switch can reuse an existing group wrapper at the same index.
  // Ensure its new layout receives one measurement even if its box size is
  // coincidentally unchanged and ResizeObserver does not emit a record.
  useEffect(() => {
    if (measuredGroupsRef.current.size > 0) scheduleMeasurement();
  }, [layout, scheduleMeasurement]);

  // Ref callbacks are allowed to run before or after effects depending on
  // the renderer. Re-schedule after every virtual-window change as a
  // defensive fallback so an initial mount cannot remain on estimates.
  useEffect(() => {
    scheduleMeasurement();
  }, [win.startGroup, win.endGroup, scheduleMeasurement]);

  // Last-resort initial measurement for constrained embedded browsers. Some
  // WebViews expose neither ResizeObserver nor a functional callback-ref
  // scheduling path; without a synchronous post-paint probe, their large
  // text estimates become permanent spacers and the conversation appears
  // blank. This query only touches the 3–7 virtualized groups, never the
  // full transcript.
  useEffect(() => {
    if (typeof ResizeObserver !== "undefined") return;
    let changed = false;
    for (const node of document.querySelectorAll<HTMLElement>("[data-vg]")) {
      const rawIndex = node.dataset.vg;
      const groupIdx = rawIndex === undefined ? Number.NaN : Number(rawIndex);
      if (!Number.isInteger(groupIdx)) continue;
      if (layout.measure(groupIdx, node.offsetHeight) !== 0) changed = true;
    }
    if (changed) onLayoutChangedRef.current?.();
  }, [layout, win.startGroup, win.endGroup]);

  useEffect(() => () => {
    groupRoRef.current?.disconnect();
    measuredGroupsRef.current.clear();
    groupRefCallbacksRef.current.clear();
    if (measureRafRef.current !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(measureRafRef.current);
      else clearTimeout(measureRafRef.current);
    }
  }, []);

  // --- 组渲染计划（T2.1：只为窗口内组构造 JSX）---
  // Folded-render plans for anchored turns, keyed by anchor entry id. A plan
  // survives while its turn's messages keep their identity, so finished turns
  // reuse the very same override objects across streaming batches — their rows'
  // memo comparators pass and the visible transcript stops re-rendering as a
  // whole when a tool commits. Stale entries are pruned after the window loop.
  const turnPlansRef = useRef(new Map<string, TurnPlan>());
  const renderGroup = (group: ChatGroup, groupIndex: number): ReactNode => {
    const { userIdx, finalAssistantIdx, processIndices, tailIndices, endIdx } = group;
    const isLiveTail = (sessionBusy || isStreaming) && endIdx === messages.length && userIdx === lastAnchorIdx;
    // "Hide tool activity while working" (on by default) folds the running
    // turn into Process details rows the same way finished turns fold,
    // instead of rendering the flat live tail (port of upstream 84e4bd1b).
    if ((finalAssistantIdx === -1 || isLiveTail) && !(hideToolActivity && isLiveTail)) {
      // Live tail: the committed final assistant message is rendered inline
      // (the streaming bubble only holds the not-yet-committed message, so
      // including finalAssistantIdx can never double-render it). Without this,
      // at message_end the committed message is in neither path: the transcript
      // skips it and the bubble is reset — it would vanish until the next
      // commit or the end of the run.
      const liveIndices = finalAssistantIdx >= 0
        ? [userIdx, ...processIndices, finalAssistantIdx, ...tailIndices]
        : [userIdx, ...processIndices, ...tailIndices];
      return (
        <Fragment key={"g-" + (entryIds[userIdx] ?? userIdx)}>
          {liveIndices.map((i) => renderMessage(i))}
        </Fragment>
      );
    }
    const processGroupKey = entryIds[userIdx] ?? String(userIdx);
    // TUI-style folding: agent text is always visible; each run of activity
    // text folds into one collapsed row.
    // Expanded-by-default thinking, and tool calls when asked, stay out of the
    // fold: folding on commit would hide the block the preference just opened.
    const showThinking = thinkingDisplayMode === "expanded";
    // Reuse the turn's plan (segments + override objects) while its messages
    // are identity-stable — the ONLY way the rows' memo comparators pass and
    // finished turns stop re-rendering on every streaming batch / tool commit.
    let plan = turnPlansRef.current.get(processGroupKey);
    const turnLen = endIdx - userIdx;
    if (!plan || plan.endIdx !== endIdx || plan.hideThinking !== hideThinkingBlock
      || plan.showThinking !== showThinking || plan.showToolCalls !== showToolCallsUnfolded
      || plan.slice.length !== turnLen || plan.slice.some((m, i) => m !== messages[userIdx + i])) {
      plan = buildTurnPlan(messages, userIdx, endIdx, { hideThinking: hideThinkingBlock, showThinking, showToolCalls: showToolCallsUnfolded });
      turnPlansRef.current.set(processGroupKey, plan);
    }
    // The segment split, message overrides and Process details folds render
    // through the transcript-group seam; expansion state stays here so a
    // user's open/collapse choice survives remounts and window recycling.
    const nodes = renderTranscriptGroupRow({
      messages,
      userIdx,
      plan,
      renderMessage,
      entryKey: processGroupKey,
      messageRefs,
      visibleRefIndexByMessage,
      isExpanded: (foldKey) => processExpanded[foldKey] === true,
      onToggle: handleProcessToggle,
    });
    return <Fragment key={"g-" + (entryIds[userIdx] ?? userIdx)}>{nodes}</Fragment>;
  };

  // 窗口内组 → JSX；上下 spacer 撑起完整滚动条（双向回收 DOM）。
  // Group indices restart at zero for every session. Include the session id in
  // the host key so React never reconciles a turn layout from one session into
  // a structurally different turn at the same index (that produced an
  // insertBefore NotFoundError during rapid sidebar switches).
  const virtualKeyPrefix = sessionId ?? "new-session";
  const windowGroups: ReactNode[] = [];
  for (let g = win.startGroup; g < win.endGroup; g++) {
    // Reserve the group's cached height while it is not settled (unmeasured,
    // or a glide target is still running): the mounted DOM then occupies
    // exactly what the spacers account for, so a group entering the window
    // cannot inflate the scroll document by its estimate error — the
    // document height only ever moves through the cache, and large
    // corrections glide. The inner div keeps the natural box for the
    // ResizeObserver while the clamped wrapper clips it.
    const settled = layout.isMeasured(g) && !heightTargetsRef.current.has(g);
    windowGroups.push(
      <div
        key={virtualKeyPrefix + "-vg-" + (entryIds[groups[g].userIdx] ?? g)}
        data-committed="true"
        style={settled ? undefined : { height: layout.height(g), overflow: "hidden" }}
      >
        <div data-vg={g} ref={attachGroupRef(g)}>
          {renderGroup(groups[g], g)}
        </div>
      </div>,
    );
  }
  // Prune plans whose anchor is gone (session switch, reload, compaction view
  // toggle): the key is the anchor's entry id, so a rebuilt transcript with
  // different anchors never reuses a stale plan.
  if (turnPlansRef.current.size > groups.length) {
    const liveKeys = new Set<string>();
    for (const group of groups) liveKeys.add(entryIds[group.userIdx] ?? String(group.userIdx));
    for (const key of turnPlansRef.current.keys()) {
      if (!liveKeys.has(key)) turnPlansRef.current.delete(key);
    }
  }

  return (
    <>
      <div aria-hidden style={{ height: win.topPad }} />
      {windowGroups}
      <div aria-hidden style={{ height: win.bottomPad }} />
    </>
  );
});
// Distance from the chat bottom that still counts as "at the bottom" for the
// jump-to-bottom button; a small tolerance absorbs the content padding below
// the end marker so the button does not flicker in at the very end.
const JUMP_TO_BOTTOM_THRESHOLD_PX = 80;
// Tighter zone in which a layout-driven content growth re-pins the view to
// the bottom (matches the hook's FOLLOW_BOTTOM_TOLERANCE_PX follow rule);
// a reader parked further above the bottom keeps their place.
const BOTTOM_FOLLOW_TOLERANCE_PX = 24;
export function ChatWindow({ session, selectedSubagentId, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, hostStatus: channelHostStatus, hostLabel, newSessionWorkspace, toolCallsDefaultCollapsed = true, hideToolActivity = true, neverFoldActivity = false, showToolCallsUnfolded = false, showGoalTokenBudget = false, thinkingDisplayMode = "auto", thinkingAutoFollow = true, hideThinkingBlock = false, messageActionsVisible = true, toolInputExpanded = false, messageTimeFormat = "24h", advisorDefault = false, onAgentEnd, onSessionCreated, onSessionForked, onSessionMoved, modelsRefreshKey, chatInputRef, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onSessionStatsChange, onSessionStatsPanelOpen, onProviderUsageContextChange, onGenerationSpeedChange, onBusyChange, sessionInfoButtonVisible, sessionInfoContainer, contextRingMobile, showJumpToBottomButton = true, hubBarLayout = "stack", hubBarsVisible = { git: true, tasks: true, subagents: true }, liveStatusPlacement = "bar", composerAccentBg = "off", onOpenGitTab, onOpenFile: onOpenWorkspaceFile, onOpenUrl, onSelectSubagent, onOpenPlan, onSubagentsChange, searchQuery = "", searchTarget = null, onSearchTargetHandled }: Props) {
  const { t, tn } = useI18n();
  const fileSource = useMemo<WorkspaceFileSource>(() => ({
    hostId: session?.hostId ?? newSessionHostId ?? "local",
    cwd: session?.cwd ?? newSessionCwd, sessionId: session?.id ?? null,
  }), [session?.hostId, session?.cwd, session?.id, newSessionHostId, newSessionCwd]);
  const onOpenFile = useMemo(() => onOpenWorkspaceFile
    ? (filePath: string) => onOpenWorkspaceFile(filePath, getFileName(filePath), fileSource)
    : undefined, [onOpenWorkspaceFile, fileSource]);
  const { playDoneSound, unlockAudio } = useAudio();
  const isMobile = useIsMobile();
  const chatColumnPadding = `0 ${CHAT_COLUMN_GUTTER}`;
  const internalChatInputRef = useRef<ChatInputHandle | null>(null);
  const composerRef = chatInputRef ?? internalChatInputRef;
  const [composerIdentityMove, setComposerIdentityMove] = useState<{ from: string; to: string; sourceDraft?: ChatDraft }>();
  const handleSessionMoved = useCallback((oldId: string, newId: string, sourceDraft?: ChatDraft) => {
    if (!onSessionMoved) return;
    // A confirmed Edit changes this conversation's owner, not its composer.
    // Keep pending reads, capture and transcription alive while rekeying drafts.
    // Queue HTTP responses can settle before React commits the new draft key.
    composerRef.current?.retargetPendingRecovery(oldId, newId);
    setComposerIdentityMove({ from: oldId, to: newId, sourceDraft });
    onSessionMoved(oldId, newId);
  }, [composerRef, onSessionMoved]);
  // 稳定化草稿插入引用：EmptyChatHero 的推荐词点击
  const handleInsertDraft = useCallback((content: string) => {
    composerRef.current?.insertIfEmpty(content);
  }, [composerRef]);

  // Wrap onAgentEnd to play the completion sound. This is more reliable than
  // wrapping handleAgentEventRef because useAgentSession overwrites that ref
  // on every render (it syncs the latest callback), which would blow away an
  // externally-installed wrapper after the first re-render. playDoneSound
  // checks the sound preference itself.
  const tts = useSpeechSynthesis();
  const ttsRef = useRef(tts);
  useEffect(() => {
    ttsRef.current = tts;
  }, [tts]);
  // omp calls onAgentEnd in the same tick as the state update that commits the
  // finished reply, so reading the transcript here would still see the previous
  // one. Flag it instead and speak from the render that carries it.
  const autoplayPendingRef = useRef(false);
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const wrappedOnAgentEnd = useCallback(() => {
    playDoneSoundRef.current();
    if (ttsRef.current.autoPlayEnabled) autoplayPendingRef.current = true;
    onAgentEnd?.();
  }, [onAgentEnd]);

  const {
    loading, error, messages, entryIds, showPreCompactionHistory, streamState,
    agentRunning, bashRunning, pendingBash, deferredBash, turnStarting, historyToggling, modelNames, modelList, modelsLoading, modelError, modelThinkingLevels, modelThinkingLevelMaps, thinkingLevel, configuredThinkingLevel, observedThinkingLevel, thinkingLevelDisabled, fastModeEnabled, fastModeActive, slowModeSupported, slowModeEnabled, slowModeScope, usageLimit,
    toolPreset, sessionToolPreset,
    liveModelMeta,
    retryInfo, contextUsage, forkingEntryId, editingEntryId, liveToolResults,
    modelSwitching, modelRestoreFailure,
    isCompacting, compactResult, tokensPerSecond, displayModel: displayModelValue, sessionStats,
    slashCommands, slashCommandsLoading, queuedMessages, advisorActive, advisorEnabled, handleAdvisorChange,
    skillDiagnostics, setSkillStartupDiagnostics,
    notices, dismissNotice, extensionDialog, extensionCustomUi, extensionStatuses, extensionWidgets, respondToExtensionUi, sendExtensionCustomInput,
    isAutoModelSelection,
    agentPhase, activeGoal, activePlan, planInfo,
    subagents, subagentEvents, subagentTranscriptVersions, activeSubagentCount, currentTodoPhase, todoPhases,
    goal, sendGoalCommand, trackGoal,
    isNew, hostStatus: frameHostStatus,
    sessionIdRef, messagesEndRef, scrollContainerRef, holdScrollPosition,
    handleSend, handleAbort, handleFork, handleEdit, handleModelChange, retrySession, scrollToBottom,
    handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction, handleCompact,
    heldMessages, deleteHeldMessage, retryHeldMessage,
    silentSeconds, lastRunError, dismissLastRunError,
    handleToolPresetChange,
    removeQueuedMessage, promoteQueuedToSteer,
    handleBuiltinSlashCommand, togglePreCompactionHistory,
    btw, askBtw,
    handleThinkingLevelChange, handleFastModeChange, handleSlowModeChange, handleModelRestore, handleCycleModel, handleCycleThinkingLevel, handleAbortRetry, loadSlashCommands,
    resolveUploadHost,
  } = useAgentSession({
    session, newSessionCwd, newSessionHostId, newSessionCreationId, newSessionPoolId, newSessionProjectId, newSessionInitialization, onNewSessionInitialization, advisorDefault, onAgentEnd: wrappedOnAgentEnd, onSessionCreated, onSessionForked, onSessionMoved: handleSessionMoved,
    modelsRefreshKey, chatInputRef: composerRef, onBranchDataChange, onSystemPromptChange, onSystemPromptLoaderChange, onSessionStatsPanelOpen,
    onOpenFile: onOpenWorkspaceFile, onOpenUrl,
  });
  // The restore dialog re-opens on every fresh failure; dismissing one stays
  // dismissed until a new sendPrompt failure produces a new record.
  const [restoreDismissed, setRestoreDismissed] = useState(false);
  useEffect(() => setRestoreDismissed(false), [modelRestoreFailure]);

  useEffect(() => {
    if (!autoplayPendingRef.current) return;
    autoplayPendingRef.current = false;
    const speech = assistantSpeech(messages, entryIds, streamState.streamingMessage);
    if (speech) ttsRef.current.speak(speech.id, speech.text);
  }, [messages, entryIds, streamState, agentRunning]);
  const sessionBusy = agentRunning || bashRunning;
  const modelCapacity = useMemo(() => {
    if (!displayModelValue) return null;
    const model = modelList.find((entry) => entry.provider === displayModelValue.provider && entry.id === displayModelValue.modelId);
    if (!model || (!model.contextWindow && !model.maxTokens)) return null;
    return { contextWindow: model.contextWindow, maxTokens: model.maxTokens };
  }, [displayModelValue, modelList]);

  const providerUsageContext = useMemo<ProviderUsageContext | null>(
    () => displayModelValue ? { provider: displayModelValue.provider, modelId: displayModelValue.modelId } : null,
    // Deps are the primitive identity of the model — a new wrapper object
    // per streaming frame must not re-create the context.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [displayModelValue?.provider, displayModelValue?.modelId],
  );
  useEffect(() => {
    onProviderUsageContextChange?.(providerUsageContext);
    return () => onProviderUsageContextChange?.(null);
  }, [onProviderUsageContextChange, providerUsageContext]);
  const hasCompaction = messages.some((message) => message.role === "custom" && (message as CustomMessage).customType === "compaction");
  const [generationSpeed, setGenerationSpeed] = useState<GenerationSpeedInfo | null>(null);
  const speedSamplesRef = useRef<number[]>([]);
  // Source of truth is omp's own get_state.tokensPerSecond (polled by the
  // session hook), not a client-side char-count estimate. Distinct reported
  // values feed the rolling AVG; repeated polls of the same value are ignored.
  const lastPublishedSpeedRef = useRef<number | null>(null);
  useEffect(() => {
    if (tokensPerSecond === null || !Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) {
      // Clear the live value; the session average remains visible.
      if (lastPublishedSpeedRef.current !== null) {
        lastPublishedSpeedRef.current = null;
        setGenerationSpeed((previous) => previous ? { ...previous, current: null } : previous);
      }
      return;
    }
    const quantized = Math.round(tokensPerSecond * 10) / 10;
    if (quantized === lastPublishedSpeedRef.current) return;
    lastPublishedSpeedRef.current = quantized;
    const samples = [...speedSamplesRef.current, quantized].slice(-32);
    speedSamplesRef.current = samples;
    setGenerationSpeed({
      current: quantized,
      average: samples.reduce((sum, sample) => sum + sample, 0) / samples.length,
    });
  }, [tokensPerSecond]);
  // Rehydrate the session average from on-disk history after a reload: the
  // per-message generation speed is derivable from assistant usage.output and
  // the timestamp gap to the previous message, so AVG survives refreshes.
  const speedHydratedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (sessionBusy || messages.length === 0) return;
    const sessionKey = session?.id ?? newSessionCwd ?? null;
    if (!sessionKey || speedHydratedSessionRef.current === sessionKey) return;
    speedHydratedSessionRef.current = sessionKey;
    const samples: number[] = [];
    // One forward pass carrying the latest seen timestamp: a per-assistant
    // backward scan is O(N²) on long histories full of timestamp-less roles.
    let prevTs: number | undefined;
    for (const msg of messages) {
      const hasTs = "timestamp" in msg && typeof msg.timestamp === "number";
      const ts = hasTs ? msg.timestamp : undefined;
      if (msg.role !== "assistant" || !msg.usage || ts === undefined) {
        if (ts !== undefined) prevTs = ts;
        continue;
      }
      if (prevTs !== undefined) {
        const secs = (ts - prevTs) / 1000;
        // The timestamp gap includes thinking + tool time, so a naive
        // output/secs rate can be absurdly low; and tool-only turns (zero
        // output) divide by near-zero gaps into absurdly high spikes. Keep
        // only plausible text-generation rates.
        if (secs > 1) {
          const sample = msg.usage.output / secs;
          if (Number.isFinite(sample) && sample > 0.5 && sample <= 500) samples.push(sample);
        }
      }
      prevTs = ts;
    }
    if (samples.length === 0) return;
    const recent = samples.slice(-32);
    speedSamplesRef.current = recent;
    setGenerationSpeed((previous) => ({
      current: previous?.current ?? null,
      average: recent.reduce((sum, sample) => sum + sample, 0) / recent.length,
    }));
  }, [messages, sessionBusy, session?.id, newSessionCwd]);

  // Mirror the speed readout to the shell (Settings/stats surfaces), clearing
  // it when this chat unmounts.
  useEffect(() => { onGenerationSpeedChange?.(generationSpeed); }, [generationSpeed, onGenerationSpeedChange]);
  useEffect(() => () => { onGenerationSpeedChange?.(null); }, [onGenerationSpeedChange]);

  // Register the abort handler for the global Esc shortcut. The cleanup
  // matters: unmounting mid-run must not leave the module-global handler
  // pointing at this (now unmounted) instance's handleAbort.
  useEffect(() => {
    registerAbortHandler(sessionBusy && !selectedSubagentId ? handleAbort : null);
    return () => registerAbortHandler(null);
  }, [sessionBusy, handleAbort, selectedSubagentId]);

  // Cycle model / thinking level via ⌘/Ctrl+Alt+M and ⌘/Ctrl+Alt+T (RPC
  // cycle_model / cycle_thinking_level). Meta/Alt combos avoid clashing with
  // ordinary typing in the composer.
  useEffect(() => {
    if (!session || selectedSubagentId) return;
    const handler = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "m") {
        e.preventDefault();
        void handleCycleModel();
      } else if (key === "t") {
        e.preventDefault();
        void handleCycleThinkingLevel();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [session, selectedSubagentId, handleCycleModel, handleCycleThinkingLevel]);

  const draftKey = session?.id ?? (newSessionPoolId && newSessionProjectId ? `new:pool:${newSessionPoolId}:${newSessionProjectId}` : newSessionCwd ? newChatDraftKey(newSessionCwd, newSessionHostId) : undefined);
  // --- 虚拟化（doc 14 T2.1/T2.2）---
  // 消息全量在内存（session-reader 全量解析）；组索引只依赖消息结构，
  // 流式 token 帧（length/id 不变）复用缓存，不重建。
  const groupsKey = (neverFoldActivity ? "nf:" : "") + messages.length + ":" + (messages.length > 0 ? String((messages[messages.length - 1] as { id?: unknown }).id ?? "") : "");
  const groupsRef = useRef<{ key: string; groups: ChatGroup[] } | null>(null);
  const groups = useMemo(() => {
    if (groupsRef.current?.key === groupsKey) return groupsRef.current.groups;
    const built = buildChatGroups(messages, (m: unknown) => isGroupAnchor(m as AgentMessage), { neverFold: neverFoldActivity });
    groupsRef.current = { key: groupsKey, groups: built };
    return built;
  }, [messages, groupsKey, neverFoldActivity]);
  // On rebuild, seed the previous cache's MEASURED heights into the new one,
  // keyed by the anchor's ENTRY id: streaming growth / tool-result commits
  // then no longer revert every group to its estimate (the full-transcript
  // height reflow the reader sees as "everything jumps" when a tool ends).
  // Messages carry no id field — entryIds is the only stable per-row anchor.
  // A session switch changes every anchor id, so nothing foreign is seeded.
  const layoutRef = useRef<{ key: string; layout: GroupHeightCache; groups: ChatGroup[]; entryIds: string[] } | null>(null);
  const layout = useMemo(() => {
    if (layoutRef.current?.key === groupsKey) return layoutRef.current.layout;
    const built = new GroupHeightCache(groups, messages, estimateGroupHeight);
    const prev = layoutRef.current;
    if (prev) {
      // Previous measured heights → anchor entry-id index.
      const measuredByAnchor = new Map<string, number>();
      for (let g = 0; g < prev.groups.length; g++) {
        if (!prev.layout.isMeasured(g)) continue;
        const anchor = prev.entryIds[prev.groups[g].userIdx] ?? "";
        if (anchor !== "") measuredByAnchor.set(anchor, prev.layout.height(g));
      }
      if (measuredByAnchor.size > 0) {
        const seed = new Map<number, number>();
        for (let g = 0; g < groups.length; g++) {
          const anchor = entryIds[groups[g].userIdx] ?? "";
          const h = anchor !== "" ? measuredByAnchor.get(anchor) : undefined;
          if (h !== undefined) seed.set(g, h);
        }
        built.seedMeasured(seed);
      }
    }
    layoutRef.current = { key: groupsKey, layout: built, groups, entryIds };
    return built;
  }, [groups, messages, entryIds, groupsKey]);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  // Drives the jump-to-bottom button: true while the viewport is within
  // JUMP_TO_BOTTOM_THRESHOLD_PX of the end. Programmatic scrolls update it
  // explicitly because they do not always fire the scroll event.
  const [atBottom, setAtBottom] = useState(true);
  // "Pinned at the true bottom" per the hook's own follow tolerance, updated
  // on every syncAtBottom call (scroll-event rAF and viewport re-seeds).
  // Content growing BELOW the fold moves neither scrollTop nor the scroll
  // event, so the ref stays at its pre-growth value — exactly what tells the
  // layout-follow effect (below) that a re-pin is wanted.
  const bottomFollowRef = useRef(true);
  const syncAtBottom = useCallback((el: HTMLDivElement) => {
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = gap <= JUMP_TO_BOTTOM_THRESHOLD_PX;
    bottomFollowRef.current = gap <= BOTTOM_FOLLOW_TOLERANCE_PX;
    setAtBottom((prev) => (prev === nearBottom ? prev : nearBottom));
  }, []);
  // Measured heights shift which group sits at any scroll offset; the window
  // must re-derive when a measurement lands (plain `revision` on the cache
  // would not re-render React, so this is state).
  const [layoutRevision, setLayoutRevision] = useState(0);
  // 滚动位置 → 可见组窗口（O(log n) 二分；双向回收由窗口移动自然完成）。
  const win = useMemo(() => computeWindow(layout, scrollTop, viewportHeight, VIRTUAL_OVERSCAN), [layout, layoutRevision, scrollTop, viewportHeight]);
  const remoteWorkspace = session ? remoteHostId(session.hostId) !== undefined : newSessionHostId !== undefined;
  // The hosts channel is the source of truth; a frame only speaks before its first snapshot.
  const currentHostStatus = channelHostStatus ?? frameHostStatus;
  const hostBanner = currentHostStatus && !isLinkUp(currentHostStatus) ? <HostOfflineBanner host={hostLabel ?? ""} /> : null;
  const scrollRafRef = useRef<number | null>(null);
  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
      setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      syncAtBottom(el);
    });
  }, [scrollContainerRef, syncAtBottom]);
  // Subagents-in-main-pane (upstream c1245736): the selected child replaces
  // the transcript; focus returns to the opener when the view closes.
  const selectedSubagent = useMemo(() => selectedSubagentId ? agentLinkTarget([selectedSubagentId], subagents) : null, [selectedSubagentId, subagents]);
  const openerRef = useRef<HTMLElement | null>(null);
  const childNavRef = useRef({ selectedSubagentId, onSelectSubagent, setBtwHistoryOpen: btw.setHistoryOpen });
  childNavRef.current = { selectedSubagentId, onSelectSubagent, setBtwHistoryOpen: btw.setHistoryOpen };
  const openSubagent = useCallback((child: SubagentInfo) => {
    const nav = childNavRef.current;
    if (!nav.selectedSubagentId && document.activeElement instanceof HTMLElement) openerRef.current = document.activeElement;
    nav.setBtwHistoryOpen(false);
    nav.onSelectSubagent(child);
  }, []);
  const shownChildRef = useRef(selectedSubagentId);
  useEffect(() => {
    const returned = shownChildRef.current && !selectedSubagentId;
    shownChildRef.current = selectedSubagentId;
    if (!returned) return;
    const opener = openerRef.current;
    openerRef.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (opener?.isConnected && opener.getClientRects().length) opener.focus();
    else scrollContainerRef.current?.focus({ preventScroll: true });
  }, [selectedSubagentId, scrollContainerRef]);
  const dialogId = extensionDialog?.id;
  const customUiId = extensionCustomUi?.id;
  useEffect(() => {
    if (dialogId !== undefined && childNavRef.current.selectedSubagentId) childNavRef.current.onSelectSubagent(null);
  }, [dialogId]);
  useEffect(() => {
    if (customUiId !== undefined && selectedSubagentId) childNavRef.current.onSelectSubagent(null);
  }, [customUiId, selectedSubagentId]);
  // The empty new-session screen has its own scroller, so the conversation's
  // scroller mounts after the first send without a remount or a load — the
  // effects below must re-attach when that flag flips, not just on load.
  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  // Widen the virtual group window until it includes the message's transcript
  // row: the fork's window follows scrollTop, so revealing scrolls the
  // scroller to the group's offset and reports pending until the re-derived
  // window (a new revealMessage identity) renders it.
  const revealMessage = useCallback((messageIndex: number) => {
    const groupIdx = groups.findIndex((g) => messageIndex >= g.startIdx && messageIndex < g.endIdx);
    if (groupIdx < 0) return true;
    if (groupIdx >= win.startGroup && groupIdx < win.endGroup) return true;
    const el = scrollContainerRef.current;
    if (!el) return true;
    // Land near the group's middle so the overscan covers the row either way.
    const top = Math.max(0, Math.min(layout.offsetOf(groupIdx) + layout.height(groupIdx) / 2 - viewportHeight / 2, layout.totalHeight));
    el.scrollTo({ top, behavior: "instant" as ScrollBehavior });
    setScrollTop(top);
    return false;
  }, [groups, win.startGroup, win.endGroup, layout, viewportHeight, scrollContainerRef]);
  // Re-center a jumped-to element (a sidebar search hit) until the layout above
  // it stops settling: the jump's scrollIntoView runs while the groups above
  // are still height ESTIMATES, and every measurement batch moves the target.
  // The pendingAnchor loop re-applies the centering on each layoutRevision and
  // on its own 150 ms tick, resolving once the document top has held for
  // NODE_JUMP_SETTLE_MS; a user scroll/press cancels it like any other anchor.
  const stabilizeJump = useCallback((el: Element, entryId: string) => {
    pendingAnchorRef.current = { kind: "node", el, entryId, lastMoveAt: 0 };
    lastDomTopRef.current = null;
    applyPendingAnchorRef.current();
    if (anchorRetryTimerRef.current !== null) clearTimeout(anchorRetryTimerRef.current);
    anchorRetryTimerRef.current = window.setTimeout(() => {
      anchorRetryTimerRef.current = null;
      applyPendingAnchorRef.current();
    }, 300);
  }, []);
  useChatSearchHighlights({
    container: scrollContainerRef,
    query: searchQuery,
    target: searchTarget,
    ready: !loading && !isEmptyNew,
    entryIds,
    revealMessage,
    holdScrollPosition,
    stabilizeAfterJump: stabilizeJump,
    onTargetHandled: onSearchTargetHandled,
  });
  // `onScroll` is not guaranteed to fire when the first session render sets
  // scrollTop programmatically. Seed the viewport dimensions immediately and
  // keep them in sync with the chat column so the virtual window can detect
  // the real bottom instead of retaining a giant bottom spacer.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || isEmptyNew) return;
    const syncViewport = () => {
      setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
      setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      syncAtBottom(el);
    };
    syncViewport();
    // A scroller that shrinks (the phone keyboard opening, the composer or an
    // ask panel growing) keeps its top edge, so the newest messages slide
    // under the composer. Keep a reader whose old view reached the bottom there.
    let height = el.clientHeight;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
      // Judged by the PREVIOUS height, so content that grew below the reader
      // (an expanded tool call) does not count as being at the bottom.
      const wasAtBottom = el.scrollTop + height >= el.scrollHeight - 96;
      height = el.clientHeight;
      if (wasAtBottom) el.scrollTop = el.scrollHeight;
      syncViewport();
    });
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [loading, isEmptyNew, session?.id, scrollContainerRef, syncAtBottom]);
  // The jump-to-bottom button must track programmatic scrolls and content
  // growth, not just user scroll events: re-derive from the live DOM on
  // every scroll batch and layout revision.
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    syncAtBottom(el);
  }, [scrollTop, viewportHeight, layoutRevision, scrollContainerRef, syncAtBottom]);
  // 测量落定后按意图校正滚动位置：打开会话时锚定到底部、minimap 节点
  // 跳转时锚定到目标组。测量在多次 rAF 批次中逐批落定（每次滚动暴露的
  // 新组才被实测），因此锚定保持存活、每次 layoutRevision 都用最新缓存
  // 重新应用，直到目标位置稳定（收敛）或用户输入取消。另设一次性 300ms
  // 兜底重试，覆盖测量 revision 迟迟不到的极端环境。
  // 流式跟随由 useAgentSession 驱动，不经过这里。
  // The document top of a jumped-to node must hold steady for this long before
  // the anchor resolves; measurement batches land in bursts and a merely
  // "stable twice" check resolves while more are still queued.
  const NODE_JUMP_SETTLE_MS = 600;
  const pendingAnchorRef = useRef<{ kind: "bottom" } | { kind: "group"; groupIndex: number } | { kind: "node"; el: Element; entryId: string; lastMoveAt: number } | null>(null);
  const lastAppliedAnchorTargetRef = useRef<number | null>(null);
  const lastDomTopRef = useRef<number | null>(null);
  const lastBottomScrollHeightRef = useRef<number | null>(null);
  const anchorRetryTimerRef = useRef<number | null>(null);
  const nodeTickTimerRef = useRef<number | null>(null);
  const applyPendingAnchor = useCallback(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    const el = scrollContainerRef.current;
    if (anchor.kind === "bottom") {
      if (!el) return;
      // The sentinel sits after the virtualized bottom spacer. It can be
      // visible while the viewport is still thousands of pixels above the
      // real bottom, so its rect is not a reliable anchor for virtualization.
      // Always use the scroll container's actual maximum offset.
      const scrollHeight = el.scrollHeight;
      // 程序化滚动不一定触发 scroll 事件（部分环境/动画路径）；滚动可能由
      // useAgentSession 的 scrollToBottom 或上一次应用完成，因此这里无条件
      // 同步 state——否则虚拟窗口停留在旧滚动位置（视口显示空白 spacer）。
      setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
      setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      const target = Math.max(0, scrollHeight - el.clientHeight);
      if (Math.abs(el.scrollTop - target) > 4) {
        el.scrollTop = target;
        setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
      }
      // Programmatic scrollTop writes may not fire a scroll event, so the
      // at-bottom state and the layout-follow pin must be synced here too.
      syncAtBottom(el);
      // Require both a real bottom offset and a stable scrollHeight across
      // applications. Group measurements can grow the virtualized content in
      // several ResizeObserver batches; keeping the anchor pending until the
      // height settles prevents the blank tail seen after opening a session.
      if (Math.abs(el.scrollTop - target) <= 4 && lastBottomScrollHeightRef.current !== null
        && Math.abs(scrollHeight - lastBottomScrollHeightRef.current) < 2) {
        pendingAnchorRef.current = null;
        lastBottomScrollHeightRef.current = null;
        return;
      }
      lastBottomScrollHeightRef.current = scrollHeight;
      return;
    }
    if (anchor.kind === "node") {
      // Search-hit jump: the row stays mounted; re-center it while the groups
      // above it are still settling. Its DOCUMENT position only moves when the
      // layout above changes (measured heights replace estimates), and those
      // batches keep arriving long after the first two applications looked
      // quiet — so the anchor resolves only after the document top has held
      // for a full settling window, ticking on its own timer while pending.
      if (!el) return;
      const node = anchor.el.isConnected
        ? anchor.el
        : el.querySelector(`[data-message-text][data-entry-id="${CSS.escape(anchor.entryId)}"]`);
      if (!node) {
        pendingAnchorRef.current = null;
        lastDomTopRef.current = null;
        if (nodeTickTimerRef.current !== null) { clearTimeout(nodeTickTimerRef.current); nodeTickTimerRef.current = null; }
        return;
      }
      const nodeRect = node.getBoundingClientRect();
      const elBox = el.getBoundingClientRect();
      const docTop = nodeRect.top - elBox.top + el.scrollTop;
      const now = performance.now();
      if (lastDomTopRef.current === null || Math.abs(docTop - lastDomTopRef.current) >= 2) {
        lastDomTopRef.current = docTop;
        anchor.lastMoveAt = now;
      }
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = Math.max(0, Math.min(max, docTop - (el.clientHeight - nodeRect.height) / 2));
      setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
      setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      // Programmatic scrollTop writes may not fire a scroll event (see the
      // bottom branch): keep the at-bottom tracking in sync.
      syncAtBottom(el);
      if (now - anchor.lastMoveAt >= NODE_JUMP_SETTLE_MS) {
        pendingAnchorRef.current = null;
        lastDomTopRef.current = null;
        if (nodeTickTimerRef.current !== null) { clearTimeout(nodeTickTimerRef.current); nodeTickTimerRef.current = null; }
        return;
      }
      if (nodeTickTimerRef.current === null) {
        nodeTickTimerRef.current = window.setTimeout(() => {
          nodeTickTimerRef.current = null;
          applyPendingAnchorRef.current();
        }, 150);
      }
      return;
    }
    if (!el || anchor.groupIndex >= layout.count) return;
    // 目标组已挂载 → 用真实渲染位置重居中（与 minimap 节点同一坐标空间，
    // 不受上方未实测组估算误差影响）；未挂载时退回缓存偏移（首次跳转）。
    const mounted = el.querySelector(`[data-vg="${anchor.groupIndex}"]`) as HTMLElement | null;
    const elRect = el.getBoundingClientRect();
    let target: number;
    if (mounted) {
      const mRect = mounted.getBoundingClientRect();
      const realTop = mRect.top - elRect.top + el.scrollTop;
      // 组自身位置也必须在两次应用间稳定（上方组测量落定会移动它），
      // 否则继续重应用直到上方测量收敛。
      if (lastDomTopRef.current !== null && Math.abs(realTop - lastDomTopRef.current) < 2) {
        pendingAnchorRef.current = null;
        lastAppliedAnchorTargetRef.current = null;
        lastDomTopRef.current = null;
        return;
      }
      lastDomTopRef.current = realTop;
      target = realTop - Math.max(0, (el.clientHeight - mounted.offsetHeight) / 2);
    } else {
      lastDomTopRef.current = null;
      const groupTop = layout.offsetOf(anchor.groupIndex);
      const groupHeight = layout.height(anchor.groupIndex);
      target = groupTop - Math.max(0, (el.clientHeight - groupHeight) / 2);
    }
    const clamped = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, target));
    // 连续两次应用的目标差 <2px → 收敛，锚定消费。
    if (lastAppliedAnchorTargetRef.current !== null && Math.abs(clamped - lastAppliedAnchorTargetRef.current) < 2) {
      pendingAnchorRef.current = null;
      lastAppliedAnchorTargetRef.current = null;
      lastDomTopRef.current = null;
      return;
    }
    lastAppliedAnchorTargetRef.current = clamped;
    el.scrollTop = clamped;
    // 程序化滚动同步 state（见 bottom 分支注释）。
    setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
    setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
  }, [layout, scrollContainerRef, messagesEndRef, syncAtBottom]);
  // Latest applyPendingAnchor in a ref so the session-open anchor effect below
  // can depend only on session?.id. With applyPendingAnchor itself in the deps
  // the effect re-ran on every layout change (i.e. every committed message),
  // re-arming the bottom anchor and its 300ms retry — which yanked the user
  // back to the bottom mid-run, e.g. right after a thinking block finished and
  // the next message committed. The anchor now (re)arms only on session
  // change; the layoutRevision effect and user-scroll cancels are the only
  // other writers of pendingAnchorRef.
  const applyPendingAnchorRef = useRef(applyPendingAnchor);
  applyPendingAnchorRef.current = applyPendingAnchor;
  // 打开会话：锚定底部 + 300ms 兜底重试（测量 revision 迟迟不到时按当时
  // DOM 校正一次；用户滚动/点击会取消，重试时锚定已空则无操作）。
  useEffect(() => {
    pendingAnchorRef.current = { kind: "bottom" };
    lastBottomScrollHeightRef.current = null;
    if (anchorRetryTimerRef.current !== null) clearTimeout(anchorRetryTimerRef.current);
    anchorRetryTimerRef.current = window.setTimeout(() => {
      anchorRetryTimerRef.current = null;
      applyPendingAnchorRef.current();
    }, 300);
  }, [session?.id]);
  useEffect(() => {
    applyPendingAnchor();
  }, [layoutRevision, applyPendingAnchor]);
  const scrollToGroupForIndex = useCallback((groupIndex: number) => {
    const el = scrollContainerRef.current;
    if (!el || groupIndex < 0 || groupIndex >= layout.count) return;
    // 组已挂载（点击可见节点）→ 直接按真实位置跳转；否则按缓存估算跳转，
    // 挂载后由 applyPendingAnchor 用 DOM 位置收敛。
    const mounted = el.querySelector(`[data-vg="${groupIndex}"]`) as HTMLElement | null;
    const elRect = el.getBoundingClientRect();
    let target: number;
    if (mounted) {
      const mRect = mounted.getBoundingClientRect();
      const realTop = mRect.top - elRect.top + el.scrollTop;
      target = realTop - Math.max(0, (el.clientHeight - mounted.offsetHeight) / 2);
    } else {
      const groupTop = layout.offsetOf(groupIndex);
      const groupHeight = layout.height(groupIndex);
      target = groupTop - Math.max(0, (el.clientHeight - groupHeight) / 2);
    }
    el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, target));
    // 程序化滚动同步 state（见 bottom 分支注释）。
    setScrollTop((prev) => (prev === el.scrollTop ? prev : el.scrollTop));
    setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
    pendingAnchorRef.current = { kind: "group", groupIndex };
    lastAppliedAnchorTargetRef.current = null;
    // 兜底：测量 revision 迟迟不到时，300ms 后按当时缓存再校正一次。
    if (anchorRetryTimerRef.current !== null) clearTimeout(anchorRetryTimerRef.current);
    anchorRetryTimerRef.current = window.setTimeout(() => {
      anchorRetryTimerRef.current = null;
      applyPendingAnchor();
    }, 300);
  }, [layout, scrollContainerRef, applyPendingAnchor]);
  useEffect(() => () => {
    if (anchorRetryTimerRef.current !== null) clearTimeout(anchorRetryTimerRef.current);
    if (nodeTickTimerRef.current !== null) clearTimeout(nodeTickTimerRef.current);
  }, []);
  // Follow growth that moves no tracked state: expanding a tool row or a
  // Process-details group changes no message/stream dependency and fires no
  // scroll event — it only reaches React through the group-height
  // measurement (layoutRevision), so the hook's follow effect never re-runs
  // and many expand/collapse clicks silently lose the tail. Content growing
  // BELOW the fold keeps scrollTop and emits no scroll event, so the pinned
  // ref holds its pre-growth value: re-pin to the new bottom while pinned.
  // Content growing ABOVE the fold shifts scrollTop via scroll anchoring;
  // that scroll event re-syncs the ref, so a reader away from the bottom
  // (or one who scrolled up) keeps their place and this stays a no-op.
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || loading || !bottomFollowRef.current) return;
    const max = el.scrollHeight - el.clientHeight;
    if (max <= 0 || max - el.scrollTop <= 4) return;
    el.scrollTop = max;
    syncAtBottom(el);
  }, [layoutRevision, loading, scrollContainerRef, syncAtBottom]);
  // 取消锚定监听在 window 级：用户任何滚动/点击/触摸/键盘滚动都取消待定
  // 锚定，防止测量校正与用户意图打架。minimap 拖拽的 pointerdown 在容器
  // 之外（rail 上），必须 window 级才能覆盖；节点点击的 pointerdown 会先
  // 清掉旧锚定，随后 onMouseDown 再设新锚定，顺序安全。
  useEffect(() => {
    const cancelAnchor = () => {
      pendingAnchorRef.current = null;
      if (nodeTickTimerRef.current !== null) { clearTimeout(nodeTickTimerRef.current); nodeTickTimerRef.current = null; }
    };
    const cancelOnKey = (ev: KeyboardEvent) => {
      if ([" ", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End"].includes(ev.key)) {
        cancelAnchor();
      }
    };
    window.addEventListener("wheel", cancelAnchor, { passive: true });
    window.addEventListener("pointerdown", cancelAnchor, { passive: true });
    window.addEventListener("touchstart", cancelAnchor, { passive: true });
    window.addEventListener("keydown", cancelOnKey);
    return () => {
      window.removeEventListener("wheel", cancelAnchor);
      window.removeEventListener("pointerdown", cancelAnchor);
      window.removeEventListener("touchstart", cancelAnchor);
      window.removeEventListener("keydown", cancelOnKey);
    };
  }, []);
  // Push session stats up to AppShell for the auto-name button's message count.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Mirror the busy flag up (same pattern as the stats push): the top bar's
  // generate-title action must disable while a run is in flight, because
  // omp's `/rename` is itself a prompt run and can never execute beside one.
  useEffect(() => {
    onBusyChange?.(sessionBusy);
  }, [sessionBusy, onBusyChange]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);


  // Push the live subagent roster up for the Agents panel. The hook updates
  // the roster with fresh array references on SSE frames (progress ~10Hz),
  // so a plain reference dependency stays current without polling.
  const subagentsRef = useRef(subagents);
  subagentsRef.current = subagents;
  useEffect(() => {
    onSubagentsChange?.(subagentsRef.current);
  }, [subagents, onSubagentsChange]);
  useEffect(() => () => { onSubagentsChange?.(null); }, [onSubagentsChange]);
  // Ref keeps the link handler stable so roster updates do not re-render every
  // MarkdownBody through the context.
  const openAgentLink = useCallback((candidateIds: string[]) => {
    openSubagent(agentLinkTarget(candidateIds, subagentsRef.current));
  }, [openSubagent]);
  // Opens the Agents panel for the subagent an async-result job row names:
  // the roster entry when it is still there, else a history-synthesized one
  // carrying the job's own label/status.
  const openAsyncJobTranscript = useCallback((agentId: string, fallback?: { label?: string; status?: string }) => {
    if (!onSelectSubagent) return;
    const known = (subagentsRef.current ?? []).find((subagent) => subagent.id === agentId);
    onSelectSubagent(known ?? agentLinkTarget([agentId], subagentsRef.current ?? []));
  }, [onSelectSubagent]);

  const onDrop = useCallback((files: File[]) => {
    composerRef.current?.addFiles(files);
  }, [composerRef]);

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);
  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  const conversationMeta = useMemo(() => {
    const toolResultsMap = collectToolResults(messages);
    let lastAnchorIdx = -1;
    const visibleRefIndexByMessage = new Map<number, number>();
    let refIdx = 0;

    messages.forEach((message, index) => {
      if (isGroupAnchor(message)) lastAnchorIdx = index;
      if (message.role === "user" || message.role === "assistant") visibleRefIndexByMessage.set(index, refIdx++);
    });

    return { toolResultsMap, lastAnchorIdx, visibleRefIndexByMessage };
  }, [messages]);
  // Runtime tool results span committed messages plus the tool calls omp is
  // still executing. A committed result always wins; the live snapshot only
  // covers the window between `tool_execution_start` and the toolResult message
  // landing, which is what makes the row show a running indicator and streamed
  // output instead of a dead "no result" row.
  const toolResultsWithLive = useMemo<Map<string, ToolResultMessage>>(() => {
    if (liveToolResults.size === 0) return conversationMeta.toolResultsMap;
    const merged = new Map(liveToolResults);
    for (const [toolCallId, result] of conversationMeta.toolResultsMap) merged.set(toolCallId, result);
    return merged;
  }, [liveToolResults, conversationMeta]);
  const conversationMetaWithLive = useMemo(
    () => (toolResultsWithLive === conversationMeta.toolResultsMap
      ? conversationMeta
      : { ...conversationMeta, toolResultsMap: toolResultsWithLive }),
    [conversationMeta, toolResultsWithLive],
  );
  // The ref array is sized by the count of user/assistant messages — exactly
  // what conversationMeta's visibleRefIndexByMessage already tallies, so no
  // separate filter pass (which would re-run on every streaming frame).
  // Reuses the same array object while the count is unchanged so streaming
  // token batches do not allocate a fresh Array per render.
  const messageRefsRef = useRef<(HTMLDivElement | null)[]>([]);
  const prevRefCount = useRef(0);
  if (prevRefCount.current !== conversationMeta.visibleRefIndexByMessage.size) {
    prevRefCount.current = conversationMeta.visibleRefIndexByMessage.size;
    messageRefsRef.current = new Array<(HTMLDivElement | null)>(conversationMeta.visibleRefIndexByMessage.size).fill(null);
  }
  const messageRefs = messageRefsRef;
  // Tool-call ids already rendered by COMMITTED messages — memoized away from
  // the streaming path so a per-token update only re-scans the live bubble.
  const committedToolCallIds = useMemo(() => {
    const renderedIds = new Set<string>();
    for (const message of messages) {
      if (message?.role !== "assistant") continue;
      for (const block of (message as Partial<AssistantMessage>).content ?? []) {
        if (block.type === "toolCall") renderedIds.add(block.toolCallId);
      }
    }
    return renderedIds;
  }, [messages]);
  const pendingToolHeaders = useMemo(() => {
    if (agentPhase?.kind !== "running_tools") return [];
    const renderedIds = new Set(committedToolCallIds);
    const streaming = streamState.streamingMessage;
    if (streaming?.role === "assistant") {
      for (const block of (streaming as Partial<AssistantMessage>).content ?? []) {
        if (block.type === "toolCall") renderedIds.add(block.toolCallId);
      }
    }
    return agentPhase.tools.filter((tool) => !renderedIds.has(tool.id));
  }, [agentPhase, committedToolCallIds, streamState.streamingMessage]);

  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;
  const activeBtwRecord = btw.records.find((record) => record.id === btw.activeId);
  const btwPanel: BtwPanelProps | null = activeBtwRecord ? {
    record: activeBtwRecord,
    onCancel: () => void btw.cancel(activeBtwRecord.id),
    onFollowUp: (question) => askBtw(question, activeBtwRecord.id),
    onClose: () => btw.setActiveId(null),
    cwd: messageCwd,
    sourceSessionId: session?.id ?? sessionIdRef.current,
    onOpenFile,
  } : null;

  const availableThinkingLevels = displayModelValue
    ? resolveAvailableThinkingLevels(
        modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`],
        displayModelValue,
        liveModelMeta,
      )
    : null;

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  // Resolve the advisor role's display model + reasoning effort for the
  // composer tooltips. The raw selector is "provider/id[:effort]" from
  // ~/.omp/agent/config.yml.
  const [advisorRoleSelector, setAdvisorRoleSelector] = useState<string | null>(null);
  useEffect(() => {
    if (!advisorEnabled) {
      setAdvisorRoleSelector(null);
      return;
    }
    const controller = new AbortController();
    fetch("/api/model-roles", { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ roles?: Record<string, string> }> : null)
      .then((data) => setAdvisorRoleSelector(data?.roles?.advisor ?? null))
      .catch(() => {});
    return () => controller.abort();
  }, [advisorEnabled]);

  // GitHub repo of the session checkout, so bare `#123` in messages links to it.
  const [githubRepo, setGithubRepo] = useState<string | null>(null);
  useEffect(() => {
    setGithubRepo(null);
    if (!messageCwd) return;
    const controller = new AbortController();
    fetch(`/api/github-repo?${new URLSearchParams({ cwd: messageCwd, hostId: fileSource.hostId })}`, { signal: controller.signal })
      .then((response) => response.ok ? response.json() as Promise<{ repo?: string | null }> : null)
      .then((data) => { if (!controller.signal.aborted) setGithubRepo(data?.repo ?? null); })
      .catch(() => {});
    return () => controller.abort();
  }, [messageCwd, fileSource.hostId]);

  const advisorModelMeta = useMemo(() => {
    if (!advisorRoleSelector) return null;
    const [qualified, effort] = advisorRoleSelector.split(":");
    const separator = qualified.indexOf("/");
    const provider = separator === -1 ? "" : qualified.slice(0, separator);
    const id = separator === -1 ? qualified : qualified.slice(separator + 1);
    return {
      name: modelList.find((entry) => entry.provider === provider && entry.id === id)?.name ?? advisorRoleSelector,
      reasoning: effort || null,
    };
  }, [advisorRoleSelector, modelList]);


  // Ghost-text word completion rides the session's live omp process (the route
  // never spawns one for a keystroke); before the first send there is none.
  // NOTE: stock omp (18.3.x) does not implement the predict_word RPC — see the
  // provenance note in lib/word-prediction.ts — so these resolve to null and
  // the hook shows no ghost until omp adds the command.
  const handlePredictWord = useCallback(async (text: string, cursor: number) => {
    const sid = session?.id ?? sessionIdRef.current;
    if (!sid) return null;
    const data = await sendAgentCommand<{ suffix: string | null } | null>(sid, { type: "predict_word", text, cursor });
    return data?.suffix ?? null;
  }, [session?.id, sessionIdRef]);
  const handlePredictWordFeedback = useCallback((text: string, cursor: number, suggestion: string, accepted: boolean) => {
    const sid = session?.id ?? sessionIdRef.current;
    if (!sid) return;
    sendAgentCommand(sid, { type: "predict_word_feedback", text, cursor, suggestion, accepted }).catch(() => {});
  }, [session?.id, sessionIdRef]);

  // omp's ask tool uses formDialog whenever the UI has one; askDialog is its per-question fallback.
  // Like omp's TUI, which swaps its editor for the ask, nothing is sent while either is open:
  // a steer would interrupt the ask ("Ask interrupted by message").
  const askOpen = extensionDialog?.method === "askDialog" || extensionDialog?.method === "formDialog";
  const hiddenComposerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A hidden composer that keeps focus keeps the phone keyboard up: the
    // first tap in the ask panel would then close it, resize the panel and
    // miss its target. Let the keyboard go when the composer hides.
    const active = document.activeElement;
    if (askOpen && active instanceof HTMLElement && hiddenComposerRef.current?.contains(active)) active.blur();
  }, [askOpen]);

  // Live status (#245): the transient agent status text (the in-transcript
  // phase line). Hoisted so a hub bar header row can host it whenever one
  // exists (tasks bar preferred); the standalone line is suppressed only
  // then, so the status is never hidden.
  // Silence clock: while a run is live but no frame has arrived for
  // LIVE_STATUS_SILENCE_SECONDS (a long silent tool, a stalled model call),
  // the clock is appended — and shown even beside pending tool headers, where
  // the status line was otherwise suppressed and the run read as hung.
  const silenceNotice = agentRunning && !isCompacting && silentSeconds >= LIVE_STATUS_SILENCE_SECONDS
    ? t("chatWindow.silentFor", { time: formatSilence(silentSeconds) })
    : null;
  const liveStatusBits = (isCompacting || (agentRunning && !streamState.streamingMessage && pendingToolHeaders.length === 0))
    ? [
        phaseLabel(agentPhase),
        activeSubagentCount > 0 ? tn("chatWindow.subagentCount", activeSubagentCount) : null,
        isCompacting ? t("chatWindow.compactingContext") : null,
        currentTodoPhase
          ? t("chatWindow.todoPhaseStatus", {
              name: currentTodoPhase.name,
              done: currentTodoPhase.done,
              total: currentTodoPhase.total,
            })
          : null,
      ]
    : [];
  const liveStatusText = [...liveStatusBits, silenceNotice].filter(Boolean).join(" · ") || null;
  // Mirrors ComposerPanels' own bar gating exactly (showTodoBar /
  // showSubagentBar) so the standalone line vanishes only when a bar
  // actually hosts the text. The "inline" live-status placement setting
  // disables hosting entirely, restoring the classic bouncing-letters line.
  const statusHostExists =
    liveStatusPlacement === "bar" &&
    ((hubBarsVisible.tasks && todoPhases.some((phase) => (phase.tasks?.length ?? 0) > 0) && !activePlan) ||
      (hubBarsVisible.subagents && (subagents?.length ?? 0) > 0));

  const chatInputElement = (
      <ChatInput
      draftIdentityMove={composerIdentityMove}
      ref={composerRef}
      onSend={handleSend}
      onPredictWord={handlePredictWord}
      onPredictWordFeedback={handlePredictWordFeedback}
      onAbort={handleAbort}
      onSteer={agentRunning ? handleSteer : undefined}
      onFollowUp={agentRunning ? handleFollowUp : undefined}
      onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehavior : undefined}
      isStreaming={sessionBusy}
      submissionBlocked={editingEntryId !== null || Boolean(selectedSubagentId)}
      sendPending={turnStarting}
      modelSwitching={modelSwitching}
      model={displayModelValue}
      isAutoModelSelection={isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      modelsLoading={modelsLoading}
      modelError={modelError}
      onModelChange={handleModelChange}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactResult={compactResult}
      configuredThinkingLevel={configuredThinkingLevel}
      observedThinkingLevel={observedThinkingLevel}
      thinkingLevelDisabled={thinkingLevelDisabled}
      useDraftThinkingDefault={isNew && !sessionIdRef.current}
      onThinkingLevelChange={session || isNew ? handleThinkingLevelChange : undefined}
      toolPreset={toolPreset}
      sessionToolPreset={sessionToolPreset}
      isNewSession={isNew}
      onToolPresetChange={handleToolPresetChange}
      fastModeEnabled={fastModeEnabled}
      fastModeActive={fastModeActive}
      usageLimit={usageLimit}
      fastModeSupported={Boolean(displayModelValue && modelList.some((entry) => entry.provider === displayModelValue.provider && entry.id === displayModelValue.modelId && entry.supportsFastMode))}
      onFastModeChange={session || isNew ? handleFastModeChange : undefined}
      slowModeSupported={slowModeSupported}
      slowModeEnabled={slowModeEnabled}
      slowModeScope={slowModeScope}
      onSlowModeChange={session || isNew ? handleSlowModeChange : undefined}
      onAbortRetry={session ? handleAbortRetry : undefined}
      availableThinkingLevels={availableThinkingLevels}
      thinkingLevelMap={currentThinkingLevelMap}
      modelNameOverride={liveModelMeta?.name ?? null}
      retryInfo={retryInfo}
      activeGoal={activeGoal}
      goalInfo={goal}
      onGoalCommand={sendGoalCommand}
      onTrackGoal={trackGoal}
      showGoalTokenBudget={showGoalTokenBudget}
      activePlan={activePlan ?? (planInfo?.planFile ? { objective: (planInfo.planFile.split(/[\\/]/).pop() ?? "").replace(/\.md$/, ""), historical: true } : null)}
      onOpenPlan={onOpenPlan}
      advisorEnabled={advisorEnabled}
      contextUsage={contextUsage}
      sessionStats={sessionStats}
      modelCapacity={modelCapacity}
      generationSpeed={generationSpeed}
      sessionInfoButtonVisible={sessionInfoButtonVisible}
      sessionInfoContainer={sessionInfoContainer}
      contextRingMobile={contextRingMobile}
      composerAccentBg={composerAccentBg}
      onAdvisorChange={handleAdvisorChange}
      advisorModel={advisorModelMeta}
      queuedMessages={queuedMessages}
      inputHistory={inputHistory}
      advisorActive={advisorActive}
      onCompact={handleCompact}
      onRemoveQueuedMessage={removeQueuedMessage}
      onPromoteQueuedToSteer={promoteQueuedToSteer}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onBuiltinCommand={handleBuiltinSlashCommand}
      onAudioUnlock={unlockAudio}
      draftKey={draftKey}
      uploadHostId={session ? session.hostId : newSessionHostId}
      resolveUploadHost={!session && newSessionPoolId ? resolveUploadHost : undefined}
      // @-mentions and skill lookups read this machine's disk: not for a remote workspace yet.
      cwd={remoteWorkspace || (!session && newSessionPoolId) ? null : session?.cwd ?? newSessionCwd}
      narrowColumn={isEmptyNew}
    />
  );

  const aboveEditorWidgets = extensionWidgets.filter((widget) => widget.placement !== "belowEditor");
  const belowEditorWidgets = extensionWidgets.filter((widget) => widget.placement === "belowEditor");

  const childView = session && selectedSubagent ? (
    <SubagentTranscript
      key={`${session.id}:${selectedSubagent.id}`}
      sessionId={session.id}
      subagent={selectedSubagent}
      parentTitle={session.name || session.firstMessage || session.id}
      transcriptVersion={subagentTranscriptVersions[selectedSubagent.id] ?? 0}
      events={subagentEvents[selectedSubagent.id]}
      onBack={() => onSelectSubagent(null)}
      toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
      expandThinkingByDefault={thinkingDisplayMode === "expanded"}
      hideThinking={hideThinkingBlock}
    />
  ) : null;
  const shell = (body: ReactNode) => (
    <SpeechSynthesisProvider value={tts}>
    <GithubRepoContext.Provider value={githubRepo}>
    <AgentLinkContext.Provider value={openAgentLink}>
    <WorkspaceFileContext.Provider value={fileSource}>
    {childView}
    {body}
    </WorkspaceFileContext.Provider>
    </AgentLinkContext.Provider>
    </GithubRepoContext.Provider>
    </SpeechSynthesisProvider>
  );

  if (loading) {
    // The user's own animated letter-build + glow trail for session loading
    // (413e93c7a); the WorkspaceState "loading" card is the upstream variant.
    return shell(childView ? null : <SessionLoading label={t("chatWindow.loadingSession")} />);
  }

  // A load failure may still leave a conversation to show: held outbox
  // messages (their bubbles must survive an outage that fails the transcript
  // read) and an offline host (the banner + retry below own that case).
  if (error && heldMessages.length === 0 && !(currentHostStatus && !isLinkUp(currentHostStatus))) {
    return shell(childView ? null : (
      <WorkspaceState
        kind="error"
        title={error}
        detail={(
          <button
            className="load-retry-button"
            type="button"
            onClick={retrySession}
            style={{ justifySelf: "start", minHeight: 36, padding: "6px 14px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontWeight: 600 }}
          >
            {t("chatWindow.retry")}
          </button>
        )}
      />
    ));
  }

  return shell(
    <div
      className="relative flex h-full flex-col overflow-hidden aurora-flow-bg"
      inert={childView ? true : undefined}
      style={childView ? { visibility: "hidden", position: "absolute", inset: 0 } : undefined}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="drop-zone-overlay pointer-events-none absolute inset-0 z-50 flex items-center justify-center backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="drop-ripple-ring absolute h-180 w-180 rounded-full border-[1.5px] border-solid"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-zone-illustration"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="color-mix(in srgb, var(--accent) 8%, transparent)" stroke="color-mix(in srgb, var(--accent) 50%, transparent)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="color-mix(in srgb, var(--accent) 16%, transparent)" stroke="color-mix(in srgb, var(--accent) 40%, transparent)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="color-mix(in srgb, var(--accent) 22%, transparent)" stroke="color-mix(in srgb, var(--accent) 55%, transparent)" strokeWidth="1.6"/>
            <g stroke="color-mix(in srgb, var(--accent) 45%, transparent)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      {extensionCustomUi && (
        <ExtensionCustomPanel
          request={extensionCustomUi}
          onInput={sendExtensionCustomInput}
          shown={!childView}
        />
      )}

      {isEmptyNew ? (
        <div className="relative flex flex-1 flex-col overflow-hidden">
          <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-8" style={{ minHeight: 0 }}>
              <EmptyChatHero onSelectPrompt={handleInsertDraft} cwd={session?.cwd ?? newSessionCwd} />
              {/* The workspace picker and chat input share the hero's 720px
                  column so all three (cards, picker, input) align edge to edge.
                  CHAT_COLUMN_MAX_WIDTH (960) is too wide for the empty state. */}
              <div className="flex w-full flex-col items-center" style={{ maxWidth: 720, minWidth: 0 }}>
                {newSessionWorkspace}
                {hostBanner}
                <NoticeShelf notices={notices} onDismiss={dismissNotice} align="right" />
                <SkillDiagnosticsNotice snapshot={skillDiagnostics} onDisable={() => setSkillStartupDiagnostics(false)} />
                {chatInputElement}
              </div>
            </div>

          </div>
      ) : (
      <>
      {hostBanner}
      {/* clip, not just hidden: scrollIntoView (scroll to bottom, search jumps) also
          scrolls a hidden-overflow box, which shifted the transcript up and left a blank
          band above the composer. The class stays as the fallback where clip is unknown.
          min-height: 0 is not optional next to clip: `overflow: clip` is not a scroll
          container, so Chromium keeps the flex item's content-based automatic minimum
          size and the row grows to the whole transcript (measured 5547px at 1280x720),
          pushing the hub bars, goal bar and composer out of the column. `hidden` zeroed
          that minimum as a side effect; with clip the zero must be stated. */}
      <div className="relative flex flex-1 overflow-hidden" style={{ overflow: "clip", minHeight: 0 }}>
        <div
          style={{
            position: "absolute",
            top: 12,
            left: 0,
            right: 0,
            zIndex: 40,
            // Scrolls inside the clipped area, so a focused dismiss button below a short chat area stays reachable.
            maxHeight: "calc(100% - 12px)",
            overflowY: "auto",
            padding: chatColumnPadding,
            pointerEvents: "none",
          }}
        >
          <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto" }}>
            <NoticeShelf notices={notices} onDismiss={dismissNotice} floating align="right" />
          </div>
        </div>
        {/* Hide the native scrollbar on desktop only: ChatMinimap provides the
            position indicator + drag scrolling there, but on mobile there is
            no minimap and users need the scrollbar. `scrollbar-width:none` is
            Firefox-only; .chat-scroll-view also kills the WebKit/WKWebView
            scrollbar that otherwise overlaps the minimap. */}
        <div ref={scrollContainerRef} onScroll={handleScroll} className={`flex-1 overflow-y-auto pt-6` + (isMobile ? "" : " chat-scroll-view")} role="log" aria-live="polite" aria-relevant="additions text" aria-label={t("chatWindow.conversation")}>
          <div style={{ padding: chatColumnPadding }}>
            <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto" }}>
              <ExtensionStatusBar statuses={extensionStatuses} />
              <ExtensionWidgets widgets={aboveEditorWidgets} />
              {error && (
                <div role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12, padding: "8px 12px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", color: "var(--status-error)" }}>
                  <span>{error}</span>
                  <button type="button" className="load-retry-button" onClick={retrySession} style={{ flexShrink: 0, padding: "4px 8px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer" }}>
                    {t("chatWindow.retry")}
                  </button>
                </div>
              )}

            {hasCompaction && (
              <div
                style={{
                  display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
                  marginBottom: 8, padding: "7px 10px", border: "1px solid var(--border)",
                  borderRadius: "var(--radius-control)", background: "var(--bg-subtle)",
                }}
              >
                <span style={{ color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>
                  {showPreCompactionHistory ? t("chatWindow.fullHistoryVisible") : t("chatWindow.compactedHistoryNotice")}
                </span>
                <button
                  type="button"
                  onClick={togglePreCompactionHistory}
                  disabled={historyToggling || editingEntryId !== null}
                  style={{
                    flexShrink: 0, padding: "4px 8px", borderRadius: 6, border: "1px solid var(--border)",
                    background: "var(--bg)", color: "var(--text)", cursor: historyToggling ? "wait" : "pointer",
                    fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                    display: "inline-flex", alignItems: "center", gap: 6,
                  }}
                >
                  {historyToggling && <Loader2 size={12} strokeWidth={2} className="icon-spin" aria-hidden="true" />}
                  {showPreCompactionHistory ? t("chatWindow.returnToCompactHistory") : t("chatWindow.viewPreCompactionHistory")}
                </button>
              </div>
            )}
            {/* Hoisted tool-row expansion choices (keyed by toolCallId):
                spans the committed transcript AND the streaming bubble, so
                a row opened by hand survives remounts (virtual-window
                recycling, transcript reloads, the live-tail → process-group
                reshuffle) and stays open when its row commits. */}
            <ToolExpansionProvider>
            <CommittedTranscript
              // A session switch replaces the entire message tree. Key the
              // transcript itself (not only its virtual rows) so React cannot
              // reconcile ProcessDetails fragments from one session against
              // another session's rows; that reconciliation produced
              // insertBefore NotFoundError under rapid sidebar clicks.
              key={session?.id ?? sessionIdRef.current ?? "new-session"}
              messages={messages}
              entryIds={entryIds}
              conversationMeta={conversationMetaWithLive}
              messageRefs={messageRefs}
              isStreaming={streamState.isStreaming}
              sessionBusy={sessionBusy}
              isCompacting={isCompacting}
              isNew={isNew}
              forkingEntryId={forkingEntryId}
              editingEntryId={editingEntryId}
              handleFork={handleFork}
              handleEdit={handleEdit}
              modelNames={modelNames}
              messageCwd={messageCwd}
              onOpenFile={onOpenFile}
              onOpenSubagent={openAsyncJobTranscript}
              sessionId={session?.id ?? sessionIdRef.current ?? undefined}
              toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
              hideToolActivity={hideToolActivity}
              thinkingDisplayMode={thinkingDisplayMode}
              thinkingAutoFollow={thinkingAutoFollow}
              showToolCallsUnfolded={showToolCallsUnfolded}
              hideThinkingBlock={hideThinkingBlock}
              messageActionsVisible={messageActionsVisible}
              toolInputExpanded={toolInputExpanded}
              messageTimeFormat={messageTimeFormat}
              groups={groups}
              layout={layout}
              window={win}
              onLayoutChanged={() => setLayoutRevision((v) => v + 1)}
            />
            <ChatLiveTail
              streamingMessage={streamState.streamingMessage}
              isStreaming={streamState.isStreaming}
              liveTokensPerSecond={tokensPerSecond}
              pendingToolHeaders={pendingToolHeaders}
              liveStatusText={liveStatusText}
              statusHostExists={statusHostExists}
              bashRunning={bashRunning}
              deferredBash={deferredBash}
              pendingBash={pendingBash}
              toolResults={toolResultsWithLive}
              modelNames={modelNames}
              cwd={messageCwd}
              onOpenFile={onOpenFile}
              sessionId={session?.id ?? sessionIdRef.current ?? undefined}
              toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
              toolInputExpanded={toolInputExpanded}
              thinkingDisplayMode={thinkingDisplayMode}
              thinkingAutoFollow={thinkingAutoFollow}
              timeFormat={messageTimeFormat}
            />
            </ToolExpansionProvider>

            {/* After the live turn, in submission order: what omp does not have yet. */}
            {heldMessages.map((held) => (
              <HeldMessageView key={held.id} held={held} hostLabel={hostLabel} timeFormat={messageTimeFormat} onDelete={deleteHeldMessage} onRetry={retryHeldMessage} />
            ))}

            {/* Durable last-run-error card: the shelf notice was long gone by
                the time the reader returned, and the error text never reaches
                the JSONL — this is the only answer to "why did it stop". */}
            {lastRunError && (
              <div
                role="alert"
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 8,
                  margin: "10px 0 2px",
                  padding: "8px 8px 8px 10px",
                  borderRadius: "var(--radius-control)",
                  border: "1px solid color-mix(in srgb, var(--status-error) 35%, var(--border))",
                  background: "color-mix(in srgb, var(--status-error) 7%, var(--bg))",
                  color: "var(--text)",
                  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                  lineHeight: 1.4,
                  maxWidth: "min(100%, 640px)",
                  boxShadow: "var(--shadow-card)",
                }}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: "50%",
                    background: "var(--status-error)",
                    flexShrink: 0,
                    marginTop: 6,
                  }}
                />
                <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }} title={new Date(lastRunError.at).toLocaleString()}>
                  <strong style={{ fontWeight: 600 }}>{t("chatWindow.lastRunError")}</strong>{" "}
                  {lastRunError.message}
                </span>
                <button
                  type="button"
                  onClick={dismissLastRunError}
                  aria-label={t("chatWindow.dismissLastRunError")}
                  style={{
                    background: "none",
                    border: "none",
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    padding: 4,
                    display: "flex",
                    alignItems: "center",
                  }}
                >
                  <span aria-hidden style={{ fontSize: 12, lineHeight: 1 }}>×</span>
                </button>
              </div>
            )}

            <div ref={messagesEndRef} />
            </div>
          </div>
        </div>
      </div>

      <div className="relative" style={{ flexShrink: 0 }}>
        {showJumpToBottomButton && !atBottom && (
          <Tooltip content={t("chatWindow.scrollToBottom")}>
            <button
            type="button"
            className={"chat-jump-to-bottom" + (sessionBusy ? " chat-jump-to-bottom--streaming" : "")}
            aria-label={t("chatWindow.scrollToBottom")}
            onClick={() => scrollToBottom("smooth")}
          >
            <ArrowDown size={16} aria-hidden />
          </button>
          </Tooltip>
        )}
        <div
          style={{
            padding: chatColumnPadding,
          }}
        >
          <div style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, margin: "0 auto" }}>
            {extensionDialog && (
              <div style={{ marginBottom: 8 }}>
                <ExtensionDialog
                  key={extensionDialog.id}
                  request={extensionDialog}
                  onRespond={respondToExtensionUi}
                  attached
                />
              </div>
            )}
            {modelRestoreFailure && !restoreDismissed && (
              <ModelRestoreDialog
                failedModel={modelRestoreFailure.model}
                modelList={modelList}
                onRestore={handleModelRestore}
                onClose={() => setRestoreDismissed(true)}
              />
            )}
            <SkillDiagnosticsNotice snapshot={skillDiagnostics} onDisable={() => setSkillStartupDiagnostics(false)} />
            <ComposerPanels
              cwd={messageCwd}
              onOpenGitTab={onOpenGitTab}
              onCommitWithAgent={async (message) => {
                const result = await handleSend(
                  message
                    ? t("gitChangesBar.commitWithAgentPrompt", { message })
                    : t("gitChangesBar.commitWithAgentEmptyPrompt"),
                );
                return result.status !== "rejected";
              }}
              todoPhases={todoPhases}
              subagents={subagents ?? []}
              subagentEvents={subagentEvents}
              onSelectSubagent={openSubagent}
              sessionId={session?.id}
              btw={btwPanel}
              layout={hubBarLayout}
              showGit={hubBarsVisible.git}
              showTasks={hubBarsVisible.tasks}
              showSubagents={hubBarsVisible.subagents}
              // Hide the todo grid only while a plan is actively being
              // produced; a historical plan document (planInfo) must not
              // suppress the task list of a plain run.
              planModeActive={Boolean(activePlan)}
              liveStatus={liveStatusPlacement === "bar" ? liveStatusText : null}
            />
            <ExtensionWidgets widgets={belowEditorWidgets} />
          </div>
        </div>
        {/* An open ask is answered (or cancelled) in its panel; hiding the
            composer leaves no doubt where to type. Kept mounted so the
            draft, attachments and a recording survive. */}
        <div ref={hiddenComposerRef} style={{ display: askOpen ? "none" : "contents" }}>{chatInputElement}</div>
      </div>
        {isMobile ? null : (
          <div style={{ position: "absolute", top: 0, bottom: 0, right: 0, zIndex: 30, display: "flex" }}>
            <ChatMinimap
              messages={messages}
              scrollContainer={scrollContainerRef}
              groups={groups}
              layout={layout}
              layoutRevision={layoutRevision}
              onNavigateGroup={scrollToGroupForIndex}
            />
          </div>
        )}
      </>
      )}
      <BtwHistoryDialog
        open={btw.historyOpen}
        onOpenChange={btw.setHistoryOpen}
        records={btw.records}
        onFollowUp={(recordId) => { btw.setActiveId(recordId); btw.setHistoryOpen(false); }}
        cwd={messageCwd}
        sourceSessionId={session?.id ?? sessionIdRef.current}
        onOpenFile={onOpenFile}
      />
      </div>
  );
}

function ExtensionStatusBar({ statuses }: { statuses: Array<{ key: string; text: string }> }) {
  if (statuses.length === 0) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 }}>
      {statuses.map((status) => (
        <div
          key={status.key}
          className="ui-compact-surface"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            maxWidth: "100%",
            padding: "4px 8px",
            border: "1px solid color-mix(in srgb, var(--accent) 24%, var(--border))",
            borderRadius: "var(--radius-control)",
            background: "color-mix(in srgb, var(--accent) 7%, var(--bg))",
            color: "var(--text-muted)",
            fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
          }}
        >
          <span style={{ color: "var(--accent)", fontFamily: "var(--font-mono)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>{status.key}</span>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{renderAnsiLine(status.text, status.key)}</span>
        </div>
      ))}
    </div>
  );
}

function ExtensionWidgets({ widgets }: { widgets: Array<{ key: string; lines: string[] }> }) {
  if (widgets.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 8 }}>
      {widgets.map((widget) => (
        <Tooltip key={widget.key} content={widget.key}>
        <pre
          className="ui-compact-surface"
          role="group"
          aria-label={widget.key}
          style={{ margin: 0, padding: "8px 9px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", lineHeight: 1.5, whiteSpace: "pre-wrap", wordBreak: "break-word", fontFamily: "var(--font-mono)" }}
        >
          {widget.lines.map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `${widget.key}-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
        </Tooltip>
      ))}
    </div>
  );
}

function HostOfflineBanner({ host }: { host: string }) {
  const { t } = useI18n();
  return (
    <div
      role="status"
      style={{ flexShrink: 0, margin: `0 ${CHAT_COLUMN_GUTTER} 8px`, padding: "7px 10px", border: "1px solid color-mix(in srgb, var(--status-warning) 40%, var(--border))", borderRadius: "var(--radius-control)", background: "color-mix(in srgb, var(--status-warning) 8%, var(--bg))", color: "var(--text)", fontSize: 12, lineHeight: 1.4 }}
    >
      {t("hosts.offlineBanner", { host })}
    </div>
  );
}

function NoticeShelf({ notices, onDismiss, floating = false, align = "left" }: { notices: NoticeItem[]; onDismiss?: (id: string) => void; floating?: boolean; align?: "left" | "right" }) {
  if (notices.length === 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: align === "right" ? "flex-end" : "stretch",
        marginBottom: floating ? 0 : 10,
        pointerEvents: floating ? "auto" : undefined,
      }}
    >
      {notices.map((notice, index) => {
        const color = notice.type === "error"
          ? "var(--status-error)"
          : notice.type === "warning"
            ? "var(--status-warning)"
            : notice.type === "success"
              ? "var(--status-success)"
              : "var(--accent)";
        const isError = notice.type === "error";
        return (
          <div
            key={notice.id}
            className="notice-shelf-item"
            style={{
              display: "flex",
              alignItems: isError ? "flex-start" : "center",
              gap: 8,
              minHeight: 36,
              height: isError ? "auto" : 36,
              maxHeight: isError ? 96 : 48,
              marginBottom: index === notices.length - 1 ? 0 : 4,
              overflow: "hidden",
              borderRadius: "var(--radius-control)",
              border: `1px solid ${isError ? "color-mix(in srgb, var(--status-error) 35%, var(--border))" : "color-mix(in srgb, var(--border) 70%, transparent)"}`,
              background: isError ? "color-mix(in srgb, var(--status-error) 7%, var(--bg))" : "var(--bg)",
              color: isError ? "var(--text)" : "var(--text-muted)",
              width: "fit-content",
              maxWidth: "min(100%, 640px)",
              boxShadow: floating ? "var(--shadow-pop)" : "var(--shadow-card)",
              fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
              lineHeight: 1.4,
              transformOrigin: "top center",
              animation: notice.exiting
                ? "notice-shelf-out var(--dur-med) ease-in forwards"
                : "notice-shelf-in var(--dur-med) var(--ease-out-warm) both",
              padding: isError ? "8px 8px 8px 10px" : "0 10px",
            }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: color,
                flexShrink: 0,
                marginTop: isError ? 6 : 0,
              }}
            />
            <span
              style={{
                padding: isError ? "0" : "8px 0",
                minWidth: 0,
                maxWidth: "100%",
                overflow: "hidden",
                display: isError ? "-webkit-box" : "block",
                WebkitLineClamp: isError ? 3 : undefined,
                WebkitBoxOrient: isError ? "vertical" as const : undefined,
                overflowWrap: "anywhere",
                whiteSpace: isError ? "normal" : "nowrap",
                textOverflow: isError ? "clip" : "ellipsis",
                flex: 1,
              }}
              title={notice.message}
            >
              {notice.message}
            </span>
            {onDismiss && (
              <button
                type="button"
                onClick={() => onDismiss(notice.id)}
                aria-label="Dismiss"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 18,
                  height: 18,
                  padding: 0,
                  border: 0,
                  borderRadius: "var(--radius-control)",
                  background: "transparent",
                  color: "var(--text-dim)",
                  cursor: "pointer",
                  flexShrink: 0,
                  marginTop: isError ? 1 : 0,
                }}
              >
                <span aria-hidden style={{ fontSize: 12, lineHeight: 1 }}>×</span>
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) => (
    Object.keys(segment.style).length > 0
      ? <span key={`${keyPrefix}-${index}`} style={segment.style}>{segment.text}</span>
      : segment.text
  ));
}

function ExtensionCustomPanel({
  request,
  onInput,
  shown,
}: {
  request: UiCustomFrame;
  onInput: (request: UiCustomFrame, data: string) => void;
  shown: boolean;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const displayLines = normalizeCustomPanelLines(request.lines);

  useEffect(() => {
    if (shown) inputRef.current?.focus();
  }, [request.id, shown]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "var(--overlay-backdrop)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
        style={{
          position: "relative",
          width: "min(920px, 100%)",
          maxHeight: "min(760px, calc(100vh - 40px))",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "var(--shadow-modal)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <textarea
          ref={inputRef}
          aria-label={t("chatWindow.extensionTerminalInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            onInput(request, data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) onInput(request, text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) onInput(request, text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) onInput(request, asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ color: "var(--text)", fontSize: "calc(13px * var(--ui-font-scale-lg, 1))", fontWeight: 650 }}>{t("chatWindow.extensionPanel")}</div>
          <button
            onClick={() => onInput(request, "\x03")}
            style={{
              padding: "5px 9px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
            }}
          >
            {t("chatWindow.close")}
          </button>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 14,
            maxHeight: "calc(min(760px, 100vh - 40px) - 48px)",
            overflow: "auto",
            background: "var(--bg-panel)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: "calc(13px * var(--ui-font-scale-lg, 1))",
            lineHeight: 1.45,
            whiteSpace: "pre",
          }}
        >
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
      </div>
    </div>
  );
}

/** omp ≥ 18.6.3 fail-closes a resume when the session's saved model cannot
 * be restored (renamed, disabled, or signed out) instead of silently using
 * the default. The transcript and context stay intact; this dialog picks the
 * model the session should continue with, or retries the saved one as-is. */
function ModelRestoreDialog({ failedModel, modelList, onRestore, onClose }: {
  failedModel: string | null;
  modelList: ModelEntry[];
  onRestore: (override: { provider: string; modelId: string } | undefined, force: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [picked, setPicked] = useState("");
  const [busy, setBusy] = useState(false);
  const providers = useMemo(() => {
    const map = new Map<string, ModelEntry[]>();
    for (const entry of modelList) {
      const list = map.get(entry.provider);
      if (list) list.push(entry);
      else map.set(entry.provider, [entry]);
    }
    return [...map.entries()];
  }, [modelList]);
  const run = async (override: { provider: string; modelId: string } | undefined, force: boolean) => {
    setBusy(true);
    try {
      if (await onRestore(override, force)) onClose();
    } finally {
      setBusy(false);
    }
  };
  const pickedModel = modelList.find((entry) => `${entry.provider}/${entry.id}` === picked);
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent ariaLabel={t("modelRestore.title")}>
        <>
          <DialogTitle style={{ marginBottom: 8 }}>{t("modelRestore.title")}</DialogTitle>
          <p style={{ fontSize: "calc(13px * var(--ui-font-scale, 1))", color: "var(--text-muted)", marginBottom: 14, lineHeight: 1.5 }}>
            {failedModel
              ? t("modelRestore.body", { model: failedModel })
              : t("modelRestore.bodyUnknown")}
          </p>
          <label style={{ display: "block", fontSize: "calc(12.5px * var(--ui-font-scale, 1))", color: "var(--text-muted)", marginBottom: 6 }}>
            {t("modelRestore.pick")}
            <select
              value={picked}
              onChange={(event) => setPicked(event.target.value)}
              style={{ width: "100%", marginTop: 6 }}
            >
              <option value="">{t("modelRestore.placeholder")}</option>
              {providers.map(([provider, models]) => (
                <optgroup key={provider} label={provider}>
                  {models.map((entry) => (
                    <option key={`${entry.provider}/${entry.id}`} value={`${entry.provider}/${entry.id}`}>
                      {entry.name ?? entry.id}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
            <button
              type="button"
              className="btn"
              disabled={busy || !failedModel}
              title={!failedModel ? t("modelRestore.bodyUnknown") : undefined}
              onClick={() => void run(undefined, true)}
            >
              {t("modelRestore.force")}
            </button>
            <DialogClose className="btn">{t("modelRestore.close")}</DialogClose>
            <button
              type="button"
              className="btn primary"
              disabled={busy || !pickedModel}
              onClick={() => pickedModel && void run({ provider: pickedModel.provider, modelId: pickedModel.id }, false)}
            >
              {t("modelRestore.start")}
            </button>
          </div>
        </>
      </DialogContent>
    </Dialog>
  );
}
