"use client";
import { Tooltip } from "./ui/primitives";
import { ToggleSwitch } from "./ui/field";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useTransition, cloneElement, isValidElement, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { getSubmitDuringRunBehavior, getWordCompletionMode, setSubmitDuringRunBehavior, setWordCompletionMode, type SubmitDuringRunBehavior, type WordCompletionMode } from "@/lib/composer-prefs";
import dynamic from "@/lib/dynamic";
import { PanelLeftClose, PanelLeftOpen, RefreshCw, Search, AlertCircle, ChevronDown, ChevronUp } from "lucide-react";
import { formatAgentEnvText, parseAgentEnvText, type AgentEnvErrorLabels } from "@/lib/omp/agent-env-policy";
import { isRecord } from "@/lib/type-guards";
import { ThemedSelect } from "@/components/ui/primitives";
import { toast } from "@/components/ui/toast";
import { isAgentToolChainDepth, MAX_AGENT_TOOL_CHAIN_DEPTH, MIN_AGENT_TOOL_CHAIN_DEPTH } from "@/lib/agent-tool-limits";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMotionPrefs } from "@/hooks/useMotionPrefs";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/primitives";
import { useResizableDialog } from "@/hooks/useResizableDialog";
import { ResizeHandles } from "./panels/ResizeHandles";
import { SettingsTabs, type SettingsTab, SETTINGS_CATEGORIES, getNormalizedActive } from "./SettingsTabs";
import { BackendDiagnosticsBody } from "./BackendDiagnostics";
import { useI18n } from "@/lib/i18n";
import { useRecentRunsLimit, type RecentRunsLimitPreset } from "@/hooks/useRecentRunsLimit";
import { useSpeechSynthesis } from "@/hooks/useSpeechSynthesis";
import { useNotificationPrefs } from "@/hooks/useNotifications";
import { NOTIFICATION_TYPES, renderNotification, type NotificationType } from "@/lib/notification-events";
import {
  ensurePushSubscription,
  getNotificationDeviceId,
  getNotificationPrefs,
  getNotificationSupport,
  showSystemNotification,
  updateNotificationPrefs,
  type NotificationSupport,
} from "@/lib/notification-client";
import type { GitStatsPlacement, HubBarLayout, HubBarsVisibility, LiveStatusPlacement, ComposerAccentBg, ContextRingMobilePlacement, WorkspaceGitGraphButton, WorkspaceButtonsMode } from "./AppShell";

import { BROWSER_TRANSPORTS, type BrowserTransport } from "@/lib/event-stream-protocol";
import { setConnectionDiagnosticsEnabled, useConnectionDiagnosticsEnabled } from "@/lib/connection-diagnostics-prefs";
import type { GithubActionsOperation, GithubActionsPermission, GithubActionsPermissions } from "@/lib/web-settings";
const SettingsTabLoading = () => {
  const { t } = useI18n();
  return <div role="status" style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>{t("settingsConfig.loadingSettings")}</div>;
};
const ModelsConfig = dynamic(() => import("./ModelsConfig").then((module) => module.ModelsConfig), { loading: SettingsTabLoading });
const SkillsConfig = dynamic(() => import("./SkillsConfig").then((module) => module.SkillsConfig), { loading: SettingsTabLoading });
const PluginsConfig = dynamic(() => import("./PluginsConfig").then((module) => module.PluginsConfig), { loading: SettingsTabLoading });
const McpConfig = dynamic(() => import("./McpConfig").then((module) => module.McpConfig), { loading: SettingsTabLoading });
const AgentsConfig = dynamic(() => import("./AgentsConfig").then((module) => module.AgentsConfig), { loading: SettingsTabLoading });
const NativeSettingsPanel = dynamic(() => import("./NativeSettingsPanel").then((module) => module.NativeSettingsPanel), { loading: SettingsTabLoading });
const RemoteAccessSetting = dynamic(() => import("./RemoteAccessSetting").then((module) => module.RemoteAccessSetting), { loading: SettingsTabLoading });
const SkillHubPanel = dynamic(() => import("./skill-hub").then((module) => module.SkillHubPanel), { loading: SettingsTabLoading });
import { skillHubApi } from "./skill-hub";
import { NetworkProxyConfig } from "./NetworkProxyConfig";
import { SplashAnimationSetting } from "./SplashAnimationSetting";
import { NativeExtrasSetting } from "./NativeExtrasSetting";
import { isUpdateNoticeEnabled, setUpdateNoticeEnabled } from "@/lib/update-notice";
const HostsConfig = dynamic(() => import("./HostsConfig").then((module) => module.HostsConfig), { loading: SettingsTabLoading });

type NativeSettings = {
  defaultThinkingLevel?: "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  providers?: { cacheWarming?: "off" | "streaming" | "idle"; autoThinkingSource?: "classifier" | "vendor"; tinyModelDevice?: "default" | "gpu" | "cpu" | "mlx" | "metal" | "webgpu" | "cuda" | "dml" | "coreml" | "auto" | "wasm" | "webnn" | "webnn-gpu" | "webnn-cpu" | "webnn-npu"; tinyModelDtype?: "default" | "q4" | "q4f16" | "q8" | "fp16" | "fp32" | "int8" | "uint8" | "bnb4" | "q2" | "q2f16" | "q1" | "q1f16" | "auto" };
  hideThinkingBlock?: boolean;
  externalThinking?: boolean;
  textVerbosity?: "low" | "medium" | "high";
  personality?: "default" | "friendly" | "pragmatic" | "none";
  advisor?: { enabled?: boolean; syncBacklog?: "off" | "1" | "3" | "5"; immuneTurns?: number };
  tools?: { approvalMode?: "always-ask" | "write" | "yolo"; approval?: { bash?: "allow" | "prompt" | "deny"; extension?: "allow" | "prompt" }; artifactMaxBytes?: number };
  compaction?: {
    enabled?: boolean;
    midTurnEnabled?: boolean;
    methodOrder?: CompactionMethod[];
    thresholdPercent?: number;
    thresholdTokens?: number;
    reserveTokens?: number | null;
    keepRecentTokens?: number;
    autoContinue?: boolean;
    asyncEnabled?: boolean;
    remoteStreamingV2Enabled?: boolean;
    remoteEndpoint?: string | null;
    v2RetainedMessageBudget?: number;
    idleEnabled?: boolean;
    idleThresholdTokens?: number;
    idleTimeoutSeconds?: number;
    supersedeReads?: boolean;
    dropUseless?: boolean;
    handoffSaveToDisk?: boolean;
    experimentalContextManagement?: boolean;
  };
  branchSummary?: { enabled?: boolean; reserveTokens?: number };
  title?: { generator?: "fork" | "tiny"; icons?: "nf+emoji" | "emoji" | "boring"; refreshOnReplan?: boolean };
  memory?: { backend?: "off" | "local" | "mnemopi" | "hindsight" };
  autolearn?: { enabled?: boolean; autoContinue?: boolean; minToolCalls?: number };
  mnemopi?: { scoping?: "global" | "per-project" | "per-project-tagged"; autoRecall?: boolean; autoRetain?: boolean; noEmbeddings?: boolean };
  mcp?: { enableProjectConfig?: boolean; renderMarkdownResults?: boolean; notifications?: boolean; notificationDebounceMs?: number };
  skills?: { enableCodexUser?: boolean; enableAgentsUser?: boolean; enableClaudeUser?: boolean; enableClaudeProject?: boolean; showStartupDiagnostics?: boolean };
  retry?: { enabled?: boolean; maxRetries?: number; modelFallback?: boolean };
};

const nativeSelectStyle = {
  minHeight: "var(--control-height)",
  padding: "4px var(--control-padding-inline)",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius-control)",
  background: "var(--bg)",
  color: "var(--text)",
  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
  maxWidth: "100%",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontFamily: "inherit",
  cursor: "pointer",
} as const;

const nativeOptionStyle = {
  background: "var(--bg-panel)",
  color: "var(--text)",
  fontFamily: "inherit",
} as const;

const nativeInputStyle = {
  minHeight: 32,
  width: "100%",
  padding: "6px 10px",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius-control)",
  background: "var(--bg)",
  color: "var(--text)",
  fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
  outline: "none",
  colorScheme: "dark light",
} as const;

type CompactionMethod = "remote" | "snapcompact" | "handoff" | "soft" | "shake";

const COMPACTION_METHODS: CompactionMethod[] = ["remote", "snapcompact", "handoff", "soft", "shake"];

/**
 * Editable ordered list for compaction.methodOrder: the preferred fallback
 * order for automatic context maintenance. Every method is always visible —
 * the active ones first in sequence order, the inactive ones below — so a
 * removed method can be re-enabled. Reordering moves a method within the
 * active sequence; only the active methods are written, in display order.
 */
function MethodOrderEditor({ value, onChange }: { value?: CompactionMethod[]; onChange: (order: CompactionMethod[]) => void }) {
  const { t } = useI18n();
  const activeMethods = Array.isArray(value) && value.length ? value : [...COMPACTION_METHODS];
  const enabled = new Set<CompactionMethod>(activeMethods);
  // Active methods first (in sequence order), inactive ones below, so a
  // removed method stays reachable. The rendered list always shows all five.
  const order = [...activeMethods, ...COMPACTION_METHODS.filter((method) => !enabled.has(method))];
  const write = (list: CompactionMethod[]) => onChange(list.filter((item) => enabled.has(item)));
  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    if (!enabled.has(order[index]) || !enabled.has(order[target])) return;
    const next = [...order];
    [next[index], next[target]] = [next[target], next[index]];
    write(next);
  };
  const toggle = (method: CompactionMethod) => {
    if (enabled.has(method)) {
      if (activeMethods.length <= 1) return;
      enabled.delete(method);
      write(order.filter((item) => item !== method));
    } else {
      enabled.add(method);
      write([...order.filter((item) => item !== method), method]);
    }
  };
  const label: Record<CompactionMethod, string> = {
    remote: t("settingsConfig.methodRemote"),
    snapcompact: t("settingsConfig.methodSnapcompact"),
    handoff: t("settingsConfig.methodHandoff"),
    soft: t("settingsConfig.methodSoft"),
    shake: t("settingsConfig.methodShake"),
  };
  const desc: Record<CompactionMethod, string> = {
    remote: t("settingsConfig.methodRemoteDesc"),
    snapcompact: t("settingsConfig.methodSnapcompactDesc"),
    handoff: t("settingsConfig.methodHandoffDesc"),
    soft: t("settingsConfig.methodSoftDesc"),
    shake: t("settingsConfig.methodShakeDesc"),
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, minHeight: 32 }}>
      {order.map((method, index) => {
        const checked = enabled.has(method);
        return (
          <div key={method} style={{ display: "flex", alignItems: "center", gap: 8, padding: "5px 8px", borderRadius: "var(--radius-control)", border: "1px solid var(--border)", background: checked ? "var(--bg-subtle)" : "var(--bg)", opacity: checked ? 1 : 0.55 }}>
            <span style={{ width: 14, textAlign: "center", color: "var(--text-dim)", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", fontFamily: "var(--font-mono)" }}>{checked ? index + 1 : "·"}</span>
                        <Tooltip content={desc[method]}>
              <button
                type="button"
                role="checkbox"
                aria-checked={checked}
                aria-label={label[method]}
                onClick={() => toggle(method)}
                style={{
                  flexShrink: 0,
                  width: 30,
                  height: 18,
                  borderRadius: 999,
                  border: `1px solid ${checked ? "var(--accent)" : "var(--border)"}`,
                  background: checked ? "var(--accent)" : "var(--bg)",
                  color: checked ? "#fff" : "var(--text-dim)",
                  fontSize: "calc(10px * var(--ui-font-scale-sm, 1))",
                  lineHeight: "16px",
                  cursor: "pointer",
                }}
              >
                {checked ? "✓" : ""}
              </button>
            </Tooltip>
            <span style={{ flex: 1, minWidth: 0, fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text)", textTransform: "capitalize", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label[method]}</span>
            <span style={{ flexShrink: 0, display: "inline-flex", gap: 2 }}>
              <button type="button" onClick={() => move(index, -1)} disabled={!checked || index === 0} aria-label={`${t("settingsConfig.compactionMethodsUp")} ${label[method]}`} style={{ background: "none", border: "none", padding: 2, cursor: !checked || index === 0 ? "default" : "pointer", color: !checked || index === 0 ? "var(--text-dim)" : "var(--text-muted)", opacity: !checked || index === 0 ? 0.4 : 1, display: "inline-flex" }}>
                <ChevronUp size={13} strokeWidth={1.8} />
              </button>
              <button type="button" onClick={() => move(index, 1)} disabled={!checked || index === order.length - 1} aria-label={`${t("settingsConfig.compactionMethodsDown")} ${label[method]}`} style={{ background: "none", border: "none", padding: 2, cursor: !checked || index === order.length - 1 ? "default" : "pointer", color: !checked || index === order.length - 1 ? "var(--text-dim)" : "var(--text-muted)", opacity: !checked || index === order.length - 1 ? 0.4 : 1, display: "inline-flex" }}>
                <ChevronDown size={13} strokeWidth={1.8} />
              </button>
            </span>
          </div>
        );
      })}
      <span style={{ fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)" }}>{t("settingsConfig.compactionMethodsOrderHint")}</span>
    </div>
  );
}

const chipStyle = {
  fontSize: "calc(10px * var(--ui-font-scale-sm, 1))",
  padding: "1px 6px",
  borderRadius: 4,
  background: "var(--bg-subtle)",
  color: "var(--text-muted)",
  fontWeight: 500,
} as const;

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

const SettingsHighlightContext = createContext<string | null>(null);

type EnhancedChildProps = {
  id?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-label"?: string;
};

type SearchResult = {
  id: string;
  kind: "category" | "setting";
  tab: SettingsTab;
  label: string;
  description: string;
  scope?: string;
  section?: string;
};

type SettingIndexEntry = {
  id: string;
  tab: SettingsTab;
  sectionKey: string;
  labelKey: string;
  descKey: string;
  fallbackSection: string;
  fallbackLabel: string;
  fallbackDesc: string;
  scope?: "UI" | "Native OMP" | "Workspace";
};

const SETTING_INDEX: SettingIndexEntry[] = [
// Interface & Behavior — Messages & Transcript
  { id: "keep-tool-calls-collapsed", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.keepToolCallsCollapsed", descKey: "settingsConfig.keepToolCallsCollapsedDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Keep tool calls collapsed", fallbackDesc: "Keep every tool call folded to its compact header. Turn off to expand all tool calls — the running one and every finished one.", scope: "UI" },
  { id: "tool-input-expanded", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.toolInputExpanded", descKey: "settingsConfig.toolInputExpandedDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Show full tool input", fallbackDesc: "Show each tool call's full arguments without pressing \"Show full input\". Off by default.", scope: "UI" },
  { id: "tool-output-max-height", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.toolOutputMaxHeight", descKey: "settingsConfig.toolOutputMaxHeightDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Limit tool output height", fallbackDesc: "Cap expanded tool-call output at a fixed height with an internal scroll.", scope: "UI" },
  { id: "hide-tool-activity", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.hideToolActivity", descKey: "settingsConfig.hideToolActivityDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Hide tool activity while working", fallbackDesc: "Fold a running turn's tool calls into one Process details row, the same way a finished turn folds them. Expand the row to see each call and its result.", scope: "UI" },
  { id: "show-tool-calls-unfolded", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.showToolCallsUnfolded", descKey: "settingsConfig.showToolCallsUnfoldedDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Show tool calls outside Process details", fallbackDesc: "Keep each tool call's row visible in the transcript instead of folding it into Process details. Whether the row opens is still set by \"Keep tool calls collapsed\".", scope: "UI" },
  { id: "never-fold-activity", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.neverFoldActivity", descKey: "settingsConfig.neverFoldActivityDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Never fold tool activity", fallbackDesc: "Show thinking, tool calls and notices as their own rows in every turn instead of folding them into Process details. Overrides \"Hide tool activity while working\".", scope: "UI" },
  { id: "extended-thinking-block", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.extendedThinkingBlock", descKey: "settingsConfig.extendedThinkingBlockDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Extended thinking block", fallbackDesc: "Make thinking/tool detail rows fill the full width of the message instead of the indented card.", scope: "UI" },
  { id: "extended-detail-blocks", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.extendedDetailBlocks", descKey: "settingsConfig.extendedDetailBlocksDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Extended detail blocks", fallbackDesc: "Expanded Interrupted/Compaction blocks use the full message width instead of a 640px cap.", scope: "UI" },
  { id: "message-actions-visible", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.messageActions", descKey: "settingsConfig.messageActionsDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Message action buttons", fallbackDesc: "Show the copy, fork and edit buttons under messages.", scope: "UI" },
  { id: "message-time-format", tab: "general", sectionKey: "settingsConfig.sectionTranscript", labelKey: "settingsConfig.timeFormat", descKey: "settingsConfig.timeFormatDesc", fallbackSection: "Messages & Transcript", fallbackLabel: "Message time format", fallbackDesc: "How timestamps next to chat messages are displayed: 24 hours or AM/PM.", scope: "UI" },
  // Interface & Behavior — Thinking Blocks
  { id: "thinking-blocks", tab: "general", sectionKey: "settingsConfig.sectionThinking", labelKey: "settingsConfig.thinkingBlocks", descKey: "settingsConfig.thinkingBlocksDesc", fallbackSection: "Thinking Blocks", fallbackLabel: "Hide Thinking Blocks", fallbackDesc: "Hide model reasoning from output view.", scope: "Native OMP" },
  { id: "thinking-display-mode", tab: "general", sectionKey: "settingsConfig.sectionThinking", labelKey: "settingsConfig.thinkingDisplayMode", descKey: "settingsConfig.thinkingDisplayModeDesc", fallbackSection: "Thinking Blocks", fallbackLabel: "Thinking Display Behavior", fallbackDesc: "Configure whether model thinking blocks default to collapsed, auto-collapse, or always expanded.", scope: "UI" },
  { id: "thinking-auto-follow", tab: "general", sectionKey: "settingsConfig.sectionThinking", labelKey: "settingsConfig.thinkingAutoFollow", descKey: "settingsConfig.thinkingAutoFollowDesc", fallbackSection: "Thinking Blocks", fallbackLabel: "Thinking auto-scroll", fallbackDesc: "Keep a streaming thinking block pinned to the bottom of its scrollable output; scrolling up inside the block pauses the follow. Applies only while tool output height is limited.", scope: "UI" },
  // Interface & Behavior — Composer & Input
  { id: "message-during-active-run", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.messageDuringActiveRun", descKey: "settingsConfig.messageDuringActiveRunDesc", fallbackSection: "Composer & Input", fallbackLabel: "Message during active run", fallbackDesc: "What composer does on submit while agent runs. Steer interrupts; Queue follow-up delivers after finish.", scope: "UI" },
  { id: "word-completion", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.wordCompletion", descKey: "settingsConfig.wordCompletionDesc", fallbackSection: "Composer & Input", fallbackLabel: "Word completion", fallbackDesc: "Ghost text from omp's word prediction; Tab or → accepts. Auto enables it only with a mouse or trackpad (not on touch keyboards).", scope: "UI" },
  { id: "hub-bar-visibility", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.hubBarVisibility", descKey: "settingsConfig.hubBarVisibilityDesc", fallbackSection: "Composer & Input", fallbackLabel: "Hub bar visibility", fallbackDesc: "Show or hide each hub bar above the composer.", scope: "UI" },
  { id: "hub-bar-layout", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.hubBarLayout", descKey: "settingsConfig.hubBarLayoutDesc", fallbackSection: "Composer & Input", fallbackLabel: "Compact hub bar layout", fallbackDesc: "Show the status bars above the composer (Git changes, Tasks, Subagents) as one horizontal row instead of a stacked column. An expanded bar moves above the row.", scope: "UI" },
  { id: "live-status-placement", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.liveStatusPlacement", descKey: "settingsConfig.liveStatusPlacementDesc", fallbackSection: "Composer & Input", fallbackLabel: "Show live session status in Tasks bar", fallbackDesc: "Merge the transient session status (\"Waiting for model...\", \"Thinking...\", phase progress) into the Tasks bar header row. Turn off to keep the classic bouncing O-M-P status line in the transcript.", scope: "UI" },
  { id: "show-goal-token-budget", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.showGoalTokenBudget", descKey: "settingsConfig.showGoalTokenBudgetDesc", fallbackSection: "Composer & Input", fallbackLabel: "Show token budget in goal bar", fallbackDesc: "Display the goal's token usage (and budget, when set) in the composer goal bar.", scope: "UI" },
  { id: "session-info-button", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.sessionInfoButton", descKey: "settingsConfig.sessionInfoButtonDesc", fallbackSection: "Composer & Input", fallbackLabel: "Session Info button", fallbackDesc: "Show the session token/cost/speed row below the chat input. The context gauge is always shown.", scope: "UI" },
  { id: "context-ring-mobile", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.contextRingMobile", descKey: "settingsConfig.contextRingMobileDesc", fallbackSection: "Composer & Input", fallbackLabel: "Context ring (mobile)", fallbackDesc: "Where the context ring sits on phone screen sizes: the top bar, the composer controls, or hidden entirely. Desktop always keeps it in the composer.", scope: "UI" },
  { id: "jump-to-bottom-button", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.jumpToBottomButton", descKey: "settingsConfig.jumpToBottomButtonDesc", fallbackSection: "Composer & Input", fallbackLabel: "Jump-to-bottom button", fallbackDesc: "Show a floating button above the chat input that scrolls back to the latest message when you are scrolled up.", scope: "UI" },
  { id: "composer-accent-bg", tab: "general", sectionKey: "settingsConfig.sectionComposer", labelKey: "settingsConfig.composerAccentBg", descKey: "settingsConfig.composerAccentBgDesc", fallbackSection: "Composer & Input", fallbackLabel: "Chat input background secondary color", fallbackDesc: "Secondary color for the chat input shell: Off keeps the plain page background, Dimmed uses the panel background, Themed tints it with a subtle accent color.", scope: "UI" },
  // Interface & Behavior — Sound & Speech
  { id: "completion-sound", tab: "general", sectionKey: "settingsConfig.sectionSound", labelKey: "settingsConfig.completionSound", descKey: "settingsConfig.completionSoundDesc", fallbackSection: "Sound & Speech", fallbackLabel: "Completion sound", fallbackDesc: "Play a tone when the agent completes a run.", scope: "UI" },
  { id: "tts-autoplay", tab: "general", sectionKey: "settingsConfig.sectionSound", labelKey: "settingsConfig.ttsAutoplay", descKey: "settingsConfig.ttsAutoplayDesc", fallbackSection: "Sound & Speech", fallbackLabel: "Auto-read assistant responses", fallbackDesc: "Automatically read aloud new assistant replies when completed.", scope: "UI" },
  { id: "tts-voice", tab: "general", sectionKey: "settingsConfig.sectionSound", labelKey: "settingsConfig.ttsVoice", descKey: "settingsConfig.ttsVoiceDesc", fallbackSection: "Sound & Speech", fallbackLabel: "Speech Voice", fallbackDesc: "Select the browser voice for text-to-speech reading.", scope: "UI" },
  // Interface & Behavior — Session & Agent Behavior
  { id: "auto-session-titles", tab: "general", sectionKey: "settingsConfig.sectionSessionBehavior", labelKey: "settingsConfig.autoSessionTitles", descKey: "settingsConfig.autoSessionTitlesDesc", fallbackSection: "Session & Agent Behavior", fallbackLabel: "Auto-generate session titles", fallbackDesc: "When enabled, names a new session automatically once its first response finishes, using omp's own title generator (model roles tried in order: tiny → commit → smol). Runs once per new session; the first-message title is used otherwise, and the top-bar wand can re-generate at any later turn.", scope: "UI" },
  { id: "open-url-automatically", tab: "general", sectionKey: "settingsConfig.sectionSessionBehavior", labelKey: "settingsConfig.openUrlAutomatically", descKey: "settingsConfig.openUrlAutomaticallyDesc", fallbackSection: "Session & Agent Behavior", fallbackLabel: "Open links automatically", fallbackDesc: "Open links the agent shares directly instead of asking first.", scope: "UI" },
  { id: "browser-transport", tab: "general", sectionKey: "settingsConfig.sectionSessionBehavior", labelKey: "settingsConfig.browserTransport", descKey: "settingsConfig.browserTransportDesc", fallbackSection: "Session & Agent Behavior", fallbackLabel: "Browser connection", fallbackDesc: "How browsers receive live updates and send chat commands: one WebSocket that picks up where it left off after a dropped connection (the default), or server-sent events + HTTP. A browser whose proxy blocks WebSockets falls back to server-sent events on its own. Every open browser switches within a few seconds.", scope: "UI" },
  { id: "connection-diagnostics", tab: "general", sectionKey: "settingsConfig.sectionSessionBehavior", labelKey: "settingsConfig.connectionDiagnostics", descKey: "settingsConfig.connectionDiagnosticsDesc", fallbackSection: "Session & Agent Behavior", fallbackLabel: "Show connection diagnostics", fallbackDesc: "Adds a Connection tab to the right panel showing the connection this browser uses (WebSocket or server-sent events), its status and delivery latency statistics. Applies to this browser only.", scope: "UI" },
  { id: "skill-startup-notices", tab: "general", sectionKey: "settingsConfig.sectionSessionBehavior", labelKey: "settingsConfig.skillStartupNotices", descKey: "settingsConfig.skillStartupNoticesDesc", fallbackSection: "Session & Agent Behavior", fallbackLabel: "Skill startup notices", fallbackDesc: "Show conflicts and redundant skill copies when an OMP session starts.", scope: "Native OMP" },
  // Interface & Behavior — Sidebar & Panels
  { id: "swap-side-panels", tab: "general", sectionKey: "settingsConfig.sectionSidebarPanels", labelKey: "settingsConfig.swapSidePanels", descKey: "settingsConfig.swapSidePanelsDesc", fallbackSection: "Sidebar & Panels", fallbackLabel: "Swap side panels", fallbackDesc: "Move the session sidebar to the right and the file panel to the left, including their toggle buttons.", scope: "UI" },
  { id: "session-git-stats", tab: "general", sectionKey: "settingsConfig.sectionSidebarPanels", labelKey: "settingsConfig.sessionGitStats", descKey: "settingsConfig.sessionGitStatsDesc", fallbackSection: "Sidebar & Panels", fallbackLabel: "Workspace git stats", fallbackDesc: "Placement of git change counts in each workspace header in the sidebar. Hidden workspaces are not polled.", scope: "UI" },
  { id: "workspace-git-graph-button", tab: "general", sectionKey: "settingsConfig.sectionSidebarPanels", labelKey: "settingsConfig.workspaceGitGraphButton", descKey: "settingsConfig.workspaceGitGraphButtonDesc", fallbackSection: "Sidebar & Panels", fallbackLabel: "Workspace GitGraph button", fallbackDesc: "The GitGraph button on each workspace row in the sidebar. \"For git workspaces\" shows it while the host reports the folder is a Git repository — a folder whose host cannot be read keeps the button greyed out and names the reason. \"Always\" shows it for every workspace; \"Hidden\" removes the button and stops probing git status for the rows.", scope: "UI" },
  { id: "workspace-buttons-mode", tab: "general", sectionKey: "settingsConfig.sectionSidebarPanels", labelKey: "settingsConfig.workspaceButtonsMode", descKey: "settingsConfig.workspaceButtonsModeDesc", fallbackSection: "Sidebar & Panels", fallbackLabel: "Workspace row buttons", fallbackDesc: "The GitGraph, New session, Pin and More actions buttons on each workspace row. \"On hover\" reveals them while the pointer or keyboard is on the row (a pinned workspace keeps its Pin visible; devices without hover always show every button); \"Always\" keeps them shown without hovering.", scope: "UI" },
  { id: "recent-runs-limit", tab: "general", sectionKey: "settingsConfig.sectionSidebarPanels", labelKey: "settingsConfig.recentRunsLimit", descKey: "settingsConfig.recentRunsLimitDesc", fallbackSection: "Sidebar & Panels", fallbackLabel: "Recent Runs Filter Limit", fallbackDesc: "Maximum number of recently completed sessions retained and displayed when filtering the sidebar", scope: "UI" },
  { id: "global-animations", tab: "general", sectionKey: "settingsConfig.interfaceBehavior", labelKey: "settingsConfig.globalAnimations", descKey: "settingsConfig.globalAnimationsDesc", fallbackSection: "Interface & Behavior", fallbackLabel: "Global Animations", fallbackDesc: "Enable or disable all UI animations across the application.", scope: "UI" },
  { id: "chat-border-beam", tab: "general", sectionKey: "settingsConfig.interfaceBehavior", labelKey: "settingsConfig.chatBorderBeam", descKey: "settingsConfig.chatBorderBeamDesc", fallbackSection: "Interface & Behavior", fallbackLabel: "Chat Border Flow", fallbackDesc: "Clockwise luminous beam on input border during active conversation.", scope: "UI" },
  { id: "omp-bouncing-letters", tab: "general", sectionKey: "settingsConfig.interfaceBehavior", labelKey: "settingsConfig.ompBouncingLetters", descKey: "settingsConfig.ompBouncingLettersDesc", fallbackSection: "Interface & Behavior", fallbackLabel: "OMP Loader Jump", fallbackDesc: "Sequential jumping letters animation while waiting for response.", scope: "UI" },
  { id: "thinking-pulse", tab: "general", sectionKey: "settingsConfig.interfaceBehavior", labelKey: "settingsConfig.thinkingPulse", descKey: "settingsConfig.thinkingPulseDesc", fallbackSection: "Interface & Behavior", fallbackLabel: "Thinking Pulse", fallbackDesc: "Breathing brain pulse animation on the reasoning icon.", scope: "UI" },
  // Tool Safety & Approvals
  { id: "approval-mode", tab: "safety", sectionKey: "settingsConfig.toolSafetyApprovals", labelKey: "settingsConfig.approvalMode", descKey: "settingsConfig.approvalModeDesc", fallbackSection: "Tool Safety & Approvals", fallbackLabel: "Approval Mode", fallbackDesc: "Choose when OMP asks before tool calls.", scope: "Native OMP" },
  { id: "bash-override", tab: "safety", sectionKey: "settingsConfig.toolSafetyApprovals", labelKey: "settingsConfig.bashOverride", descKey: "settingsConfig.bashOverrideDesc", fallbackSection: "Tool Safety & Approvals", fallbackLabel: "Bash Override", fallbackDesc: "Override default approval policy specifically for terminal commands.", scope: "Native OMP" },
  { id: "extension-tool-requests", tab: "safety", sectionKey: "settingsConfig.toolSafetyApprovals", labelKey: "settingsConfig.extensionToolRequests", descKey: "settingsConfig.extensionToolRequestsDesc", fallbackSection: "Tool Safety & Approvals", fallbackLabel: "Extension Tool Requests", fallbackDesc: "Automatically approve extension tool authorization requests.", scope: "Native OMP" },
  // AI Model Defaults
  { id: "reasoning", tab: "models", sectionKey: "settingsConfig.modelDefaults", labelKey: "settingsConfig.reasoning", descKey: "settingsConfig.reasoningDesc", fallbackSection: "AI Model Defaults", fallbackLabel: "Reasoning", fallbackDesc: "Default effort level for thinking-capable models.", scope: "Native OMP" },
  { id: "auto-thinking-source", tab: "models", sectionKey: "settingsConfig.modelDefaults", labelKey: "settingsConfig.autoThinkingSource", descKey: "settingsConfig.autoThinkingSourceDesc", fallbackSection: "AI Model Defaults", fallbackLabel: "Auto Thinking Source", fallbackDesc: "Choose prompt classification or the publisher default with omp fallback.", scope: "Native OMP" },
  { id: "verbosity", tab: "models", sectionKey: "settingsConfig.modelDefaults", labelKey: "settingsConfig.verbosity", descKey: "settingsConfig.verbosityDesc", fallbackSection: "AI Model Defaults", fallbackLabel: "Verbosity", fallbackDesc: "Response detail level for supporting providers.", scope: "Native OMP" },
  { id: "personality", tab: "models", sectionKey: "settingsConfig.modelDefaults", labelKey: "settingsConfig.personality", descKey: "settingsConfig.personalityDesc", fallbackSection: "AI Model Defaults", fallbackLabel: "Personality", fallbackDesc: "Style included in OMP's system prompt.", scope: "Native OMP" },
  { id: "external-thinking", tab: "models", sectionKey: "settingsConfig.modelDefaults", labelKey: "settingsConfig.externalThinking", descKey: "settingsConfig.externalThinkingDesc", fallbackSection: "AI Model Defaults", fallbackLabel: "External Thinking", fallbackDesc: "Private scratchpad reasoning via think tool.", scope: "Native OMP" },
  // Context Compaction
  { id: "automatic-compaction", tab: "intelligence", sectionKey: "settingsConfig.contextCompaction", labelKey: "settingsConfig.automaticCompaction", descKey: "settingsConfig.automaticCompactionDesc", fallbackSection: "Context Compaction", fallbackLabel: "Automatic Compaction", fallbackDesc: "Compact context before model context limit is hit.", scope: "Native OMP" },
  { id: "continue-after-compaction", tab: "intelligence", sectionKey: "settingsConfig.contextCompaction", labelKey: "settingsConfig.continueAfterCompaction", descKey: "settingsConfig.continueAfterCompactionDesc", fallbackSection: "Context Compaction", fallbackLabel: "Continue After Compaction", fallbackDesc: "Resume task execution after compaction completes.", scope: "Native OMP" },
  { id: "compaction-methods", tab: "intelligence", sectionKey: "settingsConfig.contextCompaction", labelKey: "settingsConfig.compactionMethods", descKey: "settingsConfig.compactionMethodsDesc", fallbackSection: "Context Compaction", fallbackLabel: "Compaction Method Order", fallbackDesc: "Preferred fallback order for automatic context maintenance.", scope: "Native OMP" },
  { id: "compaction-threshold", tab: "intelligence", sectionKey: "settingsConfig.contextCompaction", labelKey: "settingsConfig.compactionThreshold", descKey: "settingsConfig.compactionThresholdDesc", fallbackSection: "Context Compaction", fallbackLabel: "Compaction Threshold", fallbackDesc: "Percent of the context window that triggers automatic compaction.", scope: "Native OMP" },
  { id: "compact-mid-turn", tab: "intelligence", sectionKey: "settingsConfig.contextCompaction", labelKey: "settingsConfig.compactMidTurn", descKey: "settingsConfig.compactMidTurnDesc", fallbackSection: "Context Compaction", fallbackLabel: "Compact Mid-Turn", fallbackDesc: "Check context limits between tool execution steps.", scope: "Native OMP" },
  // Advisor
  { id: "advisor-enabled", tab: "intelligence", sectionKey: "settingsConfig.advisor", labelKey: "settingsConfig.advisorEnabled", descKey: "settingsConfig.advisorEnabledDesc", fallbackSection: "Advisor", fallbackLabel: "Enable Advisor", fallbackDesc: "New sessions start with Advisor on. The advisor reviews the work independently without changing code.", scope: "Native OMP" },
  // Memory & Auto-Learn
  { id: "memory-backend", tab: "intelligence", sectionKey: "settingsConfig.memoryAutoLearn", labelKey: "settingsConfig.memoryBackend", descKey: "settingsConfig.memoryBackendDesc", fallbackSection: "Memory & Auto-Learn", fallbackLabel: "Memory Backend", fallbackDesc: "Where durable knowledge is stored across sessions.", scope: "Native OMP" },
  { id: "enable-auto-learn", tab: "intelligence", sectionKey: "settingsConfig.memoryAutoLearn", labelKey: "settingsConfig.enableAutoLearn", descKey: "settingsConfig.enableAutoLearnDesc", fallbackSection: "Memory & Auto-Learn", fallbackLabel: "Enable Auto-Learn", fallbackDesc: "Capture reusable lessons after completed runs.", scope: "Native OMP" },
  { id: "private-capture-turn", tab: "intelligence", sectionKey: "settingsConfig.memoryAutoLearn", labelKey: "settingsConfig.privateCaptureTurn", descKey: "settingsConfig.privateCaptureTurnDesc", fallbackSection: "Memory & Auto-Learn", fallbackLabel: "Private Capture Turn", fallbackDesc: "Run private lesson-capture turn at completion.", scope: "Native OMP" },
  { id: "memory-scope", tab: "intelligence", sectionKey: "settingsConfig.memoryAutoLearn", labelKey: "settingsConfig.memoryScope", descKey: "settingsConfig.memoryScopeDesc", fallbackSection: "Memory & Auto-Learn", fallbackLabel: "Memory Scope", fallbackDesc: "Scoping for Mnemopi knowledge storage.", scope: "Native OMP" },
  { id: "recall-on-session-start", tab: "intelligence", sectionKey: "settingsConfig.memoryAutoLearn", labelKey: "settingsConfig.recallOnSessionStart", descKey: "settingsConfig.recallOnSessionStartDesc", fallbackSection: "Memory & Auto-Learn", fallbackLabel: "Recall on Session Start", fallbackDesc: "Load relevant memories into first turn.", scope: "Native OMP" },
  { id: "retain-completed-turns", tab: "intelligence", sectionKey: "settingsConfig.memoryAutoLearn", labelKey: "settingsConfig.retainCompletedTurns", descKey: "settingsConfig.retainCompletedTurnsDesc", fallbackSection: "Memory & Auto-Learn", fallbackLabel: "Retain Completed Turns", fallbackDesc: "Store completed conversation turns in memory.", scope: "Native OMP" },
  // Automatic Retry
  { id: "automatic-retry", tab: "intelligence", sectionKey: "settingsConfig.automaticRetry", labelKey: "settingsConfig.retryToggle", descKey: "settingsConfig.retryToggleDesc", fallbackSection: "Automatic Retry", fallbackLabel: "Automatic Retry", fallbackDesc: "Retry failed turns automatically.", scope: "Native OMP" },
  { id: "max-attempts", tab: "intelligence", sectionKey: "settingsConfig.automaticRetry", labelKey: "settingsConfig.maxAttempts", descKey: "settingsConfig.maxAttemptsDesc", fallbackSection: "Automatic Retry", fallbackLabel: "Max Attempts", fallbackDesc: "Retry limit before giving up.", scope: "Native OMP" },
  { id: "model-fallback", tab: "intelligence", sectionKey: "settingsConfig.automaticRetry", labelKey: "settingsConfig.modelFallback", descKey: "settingsConfig.modelFallbackDesc", fallbackSection: "Automatic Retry", fallbackLabel: "Model Fallback", fallbackDesc: "Fall back to alternative model when retries exhaust.", scope: "Native OMP" },
  // Agents
  { id: "agent-roster", tab: "agents", sectionKey: "settingsConfig.agentsTitle", labelKey: "settingsTabs.agents.label", descKey: "settingsTabs.agents.description", fallbackSection: "Agents", fallbackLabel: "Agent roster", fallbackDesc: "Browse enabled agents filtered by name and source.", scope: "Native OMP" },
  { id: "agent-model", tab: "agents", sectionKey: "settingsConfig.agentsTitle", labelKey: "agentsConfig.modelRoles", descKey: "modelsConfig.modelRolesDesc", fallbackSection: "Agents", fallbackLabel: "Agent model", fallbackDesc: "Model mapping and reasoning effort per agent role.", scope: "Native OMP" },
  { id: "agent-tools", tab: "agents", sectionKey: "settingsConfig.agentsTitle", labelKey: "agentsConfig.tools", descKey: "settingsTabs.agents.description", fallbackSection: "Agents", fallbackLabel: "Agent tools", fallbackDesc: "Allowed tools and delegated task prompt per agent.", scope: "Native OMP" },
  // Extensions & Tools
  { id: "load-project-mcp-servers", tab: "mcp", sectionKey: "settingsConfig.extensionsTools", labelKey: "settingsConfig.loadProjectMcp", descKey: "settingsConfig.loadProjectMcpDesc", fallbackSection: "Extensions & Tools", fallbackLabel: "Load Project MCP Servers", fallbackDesc: "Allow project-root MCP configuration to be discovered.", scope: "Native OMP" },
  { id: "render-mcp-markdown", tab: "mcp", sectionKey: "settingsConfig.extensionsTools", labelKey: "settingsConfig.renderMcpMarkdown", descKey: "settingsConfig.renderMcpMarkdownDesc", fallbackSection: "Extensions & Tools", fallbackLabel: "Render MCP Markdown", fallbackDesc: "Render non-JSON MCP results as Markdown in transcript.", scope: "Native OMP" },
  { id: "mcp-resource-updates", tab: "mcp", sectionKey: "settingsConfig.extensionsTools", labelKey: "settingsConfig.mcpResourceUpdates", descKey: "settingsConfig.mcpResourceUpdatesDesc", fallbackSection: "Extensions & Tools", fallbackLabel: "MCP Resource Updates", fallbackDesc: "Inject server resource updates into conversation.", scope: "Native OMP" },
  // System & Updates
  { id: "auto-resume-sessions", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.autoResumeSessions", descKey: "settingsConfig.autoResumeSessionsDesc", fallbackSection: "System", fallbackLabel: "Resume running sessions after a restart", fallbackDesc: "When omp-web restarts while agents are working, restart those sessions and ask each agent to continue the same task from the persisted session context without repeating completed side effects. Work in progress at the moment of the restart, such as a running command, is lost.", scope: "UI" },
  { id: "agent-tools-cross-session", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.agentTools", descKey: "settingsConfig.agentToolsDesc", fallbackSection: "System", fallbackLabel: "Agent tools (cross-session)", fallbackDesc: "Allow cross-session tools and GitHub tools for watching and reading issues and pull requests, writing comments and threads, and managing Actions workflow runs. Requires the GitHub CLI (gh) installed and logged in on this server." },
  { id: "agent-tool-chain-depth", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.agentToolChainDepth", descKey: "settingsConfig.agentToolChainDepthDesc", fallbackSection: "System", fallbackLabel: "Agent-to-agent chain limit", fallbackDesc: "How many times sessions may pass a message on to each other with new_session or send_to_session before the chain is stopped as a loop. A message you send to a session starts its count again. 0 turns the limit off; the rate limit of 20 calls a minute per session still applies." },
  { id: "github-writes-unasked", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.githubWritesUnasked", descKey: "settingsConfig.githubWritesUnaskedDesc", fallbackSection: "System", fallbackLabel: "Allow agent GitHub writes without asking", fallbackDesc: "Let agents post comments, reply in review threads and resolve threads through this server's gh login without a confirmation each time. Off: each of those comment and thread writes asks in the session first." },
  { id: "github-actions-dispatch", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.githubActionsDispatch", descKey: "settingsConfig.githubActionsDispatchDesc", fallbackSection: "System", fallbackLabel: "Dispatch workflows", fallbackDesc: "Choose whether agents may start GitHub Actions workflows." },
  { id: "github-actions-cancel", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.githubActionsCancel", descKey: "settingsConfig.githubActionsCancelDesc", fallbackSection: "System", fallbackLabel: "Cancel workflow runs", fallbackDesc: "Choose whether agents may cancel running GitHub Actions workflows." },
  { id: "github-actions-rerun", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.githubActionsRerun", descKey: "settingsConfig.githubActionsRerunDesc", fallbackSection: "System", fallbackLabel: "Rerun workflow runs", fallbackDesc: "Choose whether agents may rerun GitHub Actions workflow runs." },
  { id: "upload-retention", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.uploadRetention", descKey: "settingsConfig.uploadRetentionDesc", fallbackSection: "System", fallbackLabel: "Delete sent uploads after", fallbackDesc: "Files attached As file are deleted from each session's local://uploads folder on every host, archived sessions included, once they are this old. Never keeps them for ever." },
  { id: "agent-env", tab: "system", sectionKey: "settingsConfig.systemUpdates", labelKey: "settingsConfig.agentEnv", descKey: "settingsConfig.agentEnvDesc", fallbackSection: "System", fallbackLabel: "Agent environment variables", fallbackDesc: "Extra environment variables passed to the omp process, one KEY=VALUE per line. Applied to sessions started after saving.", scope: "UI" },
  // Notifications
  { id: "notifications-enable", tab: "notifications", sectionKey: "notifications.title", labelKey: "notifications.enable", descKey: "notifications.enableDesc", fallbackSection: "Notifications", fallbackLabel: "Enable notifications", fallbackDesc: "Asks the browser for permission to show notifications.", scope: "UI" },
  { id: "notifications-completed", tab: "notifications", sectionKey: "notifications.title", labelKey: "notifications.typeCompleted", descKey: "notifications.typeCompletedDesc", fallbackSection: "Notifications", fallbackLabel: "Task finished", fallbackDesc: "A prompt and the background work it started are done. Subagents never notify.", scope: "UI" },
  { id: "notifications-input", tab: "notifications", sectionKey: "notifications.title", labelKey: "notifications.typeInput", descKey: "notifications.typeInputDesc", fallbackSection: "Notifications", fallbackLabel: "Waiting for input", fallbackDesc: "The agent asks a question or needs an approval.", scope: "UI" },
  { id: "notifications-error", tab: "notifications", sectionKey: "notifications.title", labelKey: "notifications.typeError", descKey: "notifications.typeErrorDesc", fallbackSection: "Notifications", fallbackLabel: "Run failed", fallbackDesc: "A run stops with an error after retries and fallbacks, or the omp process exits.", scope: "UI" },
  { id: "notifications-modelSwitch", tab: "notifications", sectionKey: "notifications.title", labelKey: "notifications.typeModelSwitch", descKey: "notifications.typeModelSwitchDesc", fallbackSection: "Notifications", fallbackLabel: "Model switched automatically", fallbackDesc: "omp switches models on its own: a fallback after a refusal, rate limit, or usage limit, or a prewalk / plan hand-off.", scope: "UI" },
  { id: "notifications-when-active", tab: "notifications", sectionKey: "notifications.title", labelKey: "notifications.whenActive", descKey: "notifications.whenActiveDesc", fallbackSection: "Notifications", fallbackLabel: "When I'm using omp-web in another tab", fallbackDesc: "Nothing is shown for the session you are viewing.", scope: "UI" },
];

function SearchResultsList({ results, query, onSelect }: { results: SearchResult[]; query: string; onSelect: (result: SearchResult) => void }) {
  const { t, tn } = useI18n();
  const formatScope = (s?: string) => {
    if (s === "UI") return t("settingsConfig.chipUI");
    if (s === "Native OMP") return t("settingsConfig.chipNativeOMP");
    if (s === "Workspace") return t("settingsConfig.chipWorkspace");
    return s;
  };

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: "auto", background: "var(--bg)", padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>
        {results.length === 0 ? t("settingsConfig.noSettingsMatch", { query }) : tn("settingsConfig.searchResults", results.length, { count: results.length, query })}
      </div>
      {results.map((result) => (
        <button
          key={result.id}
          type="button"
          onClick={() => onSelect(result)}
          style={{
            textAlign: "left",
            display: "flex",
            flexDirection: "column",
            gap: 4,
            padding: "10px 12px",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-card)",
            background: "var(--bg-panel)",
            color: "var(--text)",
            cursor: "pointer",
            transition: "border-color var(--dur-fast), background var(--dur-fast)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))", fontWeight: 600 }}>{result.label}</span>
            {result.kind === "category" && (
              <span style={chipStyle}>{t("settingsConfig.chipSection")}</span>
            )}
            {result.scope && (
              <span style={chipStyle}>{formatScope(result.scope)}</span>
            )}
          </div>
          <div style={{ fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", color: "var(--text-muted)", lineHeight: 1.45 }}>{result.description}</div>
          {result.section && <div style={{ fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)" }}>{result.section}</div>}
        </button>
      ))}
    </div>
  );
}

/** A named subsection inside a settings tab: heading + description + the same
 *  two-column card grid the sections used before. `first` drops the divider
 *  above the heading — the tab's own header already ends that visual group. */
function SettingsSubsection({ title, description, isMobile, first = false, children }: {
  title: string;
  description: string;
  isMobile: boolean;
  first?: boolean;
  children: ReactNode;
}) {
  return (
    <div style={first ? undefined : { marginTop: 12, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
      <h4 style={{ fontSize: "calc(13px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: "0 0 4px", color: "var(--text)" }}>{title}</h4>
      <p style={{ margin: "0 0 10px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{description}</p>
      <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
        {children}
      </div>
    </div>
  );
}

/** Server-side omp-web setting (lib/web-settings.ts), loaded on mount. */
function AutoResumeSessionsSetting() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  // While a save is in flight the toggle is disabled, like the notification
  // toggles below: two overlapping PUTs can resolve out of order and leave
  // the UI showing the opposite of the server value.
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch("/api/web-settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { autoResumeSessions?: boolean } | null) => { if (alive) setEnabled(data?.autoResumeSessions === true); })
      .catch(() => { if (alive) setEnabled(false); });
    return () => { alive = false; };
  }, []);
  const change = async (next: boolean) => {
    if (saving) return;
    const previous = enabled;
    setEnabled(next);
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoResumeSessions: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      setEnabled(previous);
      toast.error(t("settingsConfig.autoResumeSessionsSaveFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <NativeSetting searchId="auto-resume-sessions" label={t("settingsConfig.autoResumeSessions")} description={t("settingsConfig.autoResumeSessionsDesc")}>
      <ToggleSwitch checked={enabled === true} disabled={enabled === null || saving} onChange={(next) => void change(next)} />
    </NativeSetting>
  );
}

/** Server-side omp-web setting (issue #275): cross-session agent tools.
 * Off by default; mirrors AutoResumeSessionsSetting above. */
function AgentToolsSetting() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  // While a save is in flight the toggle is disabled, like the notification
  // toggles below: two overlapping PUTs can resolve out of order and leave
  // the UI showing the opposite of the server value. This one is a security
  // boundary — a user who believes they turned cross-session agent tools off
  // while the server left them on has silently granted agents those tools —
  // so a second click must wait for the first save to settle.
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch("/api/web-settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { agentToolsEnabled?: boolean } | null) => { if (alive) setEnabled(data?.agentToolsEnabled === true); })
      .catch(() => { if (alive) setEnabled(false); });
    return () => { alive = false; };
  }, []);
  const change = async (next: boolean) => {
    if (saving) return;
    const previous = enabled;
    setEnabled(next);
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentToolsEnabled: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      setEnabled(previous);
      toast.error(t("settingsConfig.agentToolsSaveFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <NativeSetting searchId="agent-tools-cross-session" label={t("settingsConfig.agentTools")} description={t("settingsConfig.agentToolsDesc")}>
      <ToggleSwitch checked={enabled === true} disabled={enabled === null || saving} onChange={(next) => void change(next)} />
    </NativeSetting>
  );
}

/** Server-side omp-web setting (lib/web-settings.ts): generate a title with
 *  omp's own generator when a brand-new session's first run completes. */
function AutoSessionTitlesSetting() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/web-settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { autoGenerateSessionTitles?: boolean } | null) => { if (alive) setEnabled(data?.autoGenerateSessionTitles === true); })
      .catch(() => { if (alive) setEnabled(false); });
    return () => { alive = false; };
  }, []);
  const change = async (next: boolean) => {
    const previous = enabled;
    setEnabled(next);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoGenerateSessionTitles: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      setEnabled(previous);
      toast.error(t("settingsConfig.autoSessionTitlesSaveFailed"), error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <NativeSetting searchId="auto-session-titles" label={t("settingsConfig.autoSessionTitles")} description={t("settingsConfig.autoSessionTitlesDesc")} scope="UI">
      <ToggleSwitch checked={enabled === true} disabled={enabled === null} onChange={(next) => void change(next)} />
    </NativeSetting>
  );
}

function GithubWritesSetting() {
  const { t } = useI18n();
  // null until loaded, and after a failed load: showing "off" there could hide writes the server allows.
  const [enabled, setEnabled] = useState<boolean | null>(null);
  // Blocks a second change until the save and any uncertain-result reload finish.
  const [saving, setSaving] = useState(false);
  const load = useCallback(async (): Promise<boolean | null> => {
    try {
      const res = await fetch("/api/web-settings");
      if (!res.ok) return null;
      const data: { githubWritesUnasked?: boolean } = await res.json();
      return typeof data.githubWritesUnasked === "boolean" ? data.githubWritesUnasked : null;
    } catch {
      return null;
    }
  }, []);
  useEffect(() => {
    let alive = true;
    void load().then((value) => { if (alive) setEnabled(value); });
    return () => { alive = false; };
  }, [load]);
  const change = async (next: boolean) => {
    setEnabled(next);
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ githubWritesUnasked: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      setEnabled(null);
      toast.error(t("settingsConfig.githubWritesUnaskedSaveFailed"), error instanceof Error ? error.message : String(error));
      setEnabled(await load());
    } finally {
      setSaving(false);
    }
  };
  return (
    <NativeSetting searchId="github-writes-unasked" label={t("settingsConfig.githubWritesUnasked")} description={t("settingsConfig.githubWritesUnaskedDesc")}>
      <ToggleSwitch checked={enabled === true} disabled={enabled === null || saving} onChange={(next) => void change(next)} />
    </NativeSetting>
  );
}

const GITHUB_ACTIONS_OPERATIONS: readonly GithubActionsOperation[] = ["dispatch", "cancel", "rerun"];

function GithubActionsPermissionsSetting() {
  const { t } = useI18n();
  const [permissions, setPermissions] = useState<GithubActionsPermissions | null>(null);
  const [saving, setSaving] = useState(false);
  const load = useCallback(async (response?: Response): Promise<GithubActionsPermissions | null> => {
    try {
      const res = response ?? await fetch("/api/web-settings");
      if (!res.ok) return null;
      const data: { githubActionsPermissions?: unknown } = await res.json();
      if (!isRecord(data.githubActionsPermissions)) return null;
      const values = data.githubActionsPermissions;
      if (!GITHUB_ACTIONS_OPERATIONS.every((operation) => values[operation] === "deny" || values[operation] === "ask" || values[operation] === "allow")) return null;
      return {
        dispatch: values.dispatch as GithubActionsPermission,
        cancel: values.cancel as GithubActionsPermission,
        rerun: values.rerun as GithubActionsPermission,
      };
    } catch {
      return null;
    }
  }, []);
  useEffect(() => {
    let alive = true;
    void load().then((value) => { if (alive) setPermissions(value); });
    return () => { alive = false; };
  }, [load]);
  const change = async (operation: GithubActionsOperation, next: GithubActionsPermission) => {
    if (!permissions) return;
    setPermissions({ ...permissions, [operation]: next });
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ githubActionsPermissions: { [operation]: next } }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const saved = await load(res);
      if (!saved) throw new Error("Invalid GitHub Actions permissions response");
      setPermissions(saved);
    } catch (error) {
      setPermissions(null);
      toast.error(t("settingsConfig.githubActionsSaveFailed"), error instanceof Error ? error.message : String(error));
      setPermissions(await load());
    } finally {
      setSaving(false);
    }
  };
  const options = [
    { value: "deny", label: t("settingsConfig.githubActionsPermissionDeny") },
    { value: "ask", label: t("settingsConfig.githubActionsPermissionAsk") },
    { value: "allow", label: t("settingsConfig.githubActionsPermissionAllow") },
  ];
  const rows: Array<{ operation: GithubActionsOperation; label: string; description: string }> = [
    { operation: "dispatch", label: t("settingsConfig.githubActionsDispatch"), description: t("settingsConfig.githubActionsDispatchDesc") },
    { operation: "cancel", label: t("settingsConfig.githubActionsCancel"), description: t("settingsConfig.githubActionsCancelDesc") },
    { operation: "rerun", label: t("settingsConfig.githubActionsRerun"), description: t("settingsConfig.githubActionsRerunDesc") },
  ];
  return rows.map(({ operation, label, description }) => (
    <NativeSetting key={operation} searchId={`github-actions-${operation}`} label={label} description={description}>
      <ThemedSelect
        style={nativeSelectStyle}
        value={permissions?.[operation] ?? "ask"}
        disabled={permissions === null || saving}
        options={options}
        onChange={(next) => void change(operation, next as GithubActionsPermission)}
      />
    </NativeSetting>
  ));
}

/** Server-side omp-web setting (lib/web-settings.ts agentToolChainDepth): the cross-session loop cap (#591), 0 for none. */
function AgentToolChainDepthSetting() {
  const { t } = useI18n();
  // The saved value; undefined until loaded.
  const [saved, setSaved] = useState<number | undefined>(undefined);
  // What the field shows while it is being edited; saved on blur or Enter.
  const [draft, setDraft] = useState("");
  // Blocks a second change until the save lands: two PUTs in flight could finish out of order.
  const [saving, setSaving] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // The server's value, or undefined (the field stays disabled) when it cannot be read.
  const load = async (): Promise<number | undefined> => {
    try {
      const res = await fetch("/api/web-settings");
      const data = res.ok ? (await res.json()) as { agentToolChainDepth?: number } : null;
      return typeof data?.agentToolChainDepth === "number" ? data.agentToolChainDepth : undefined;
    } catch {
      return undefined;
    }
  };
  const show = (value: number | undefined) => {
    if (!mounted.current) return;
    setSaved(value);
    setDraft(value === undefined ? "" : String(value));
  };
  useEffect(() => {
    void load().then((value) => { if (value !== undefined) show(value); });
  }, []);
  const commit = async () => {
    if (saved === undefined || saving) return;
    const next = draft.trim() === "" ? Number.NaN : Number(draft);
    // An out-of-range or fractional entry goes back to the saved value rather than reaching the server.
    if (!isAgentToolChainDepth(next)) {
      setDraft(String(saved));
      return;
    }
    if (next === saved) {
      setDraft(String(saved));
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentToolChainDepth: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setSaved(next);
      setDraft(String(next));
    } catch (error) {
      toast.error(t("settingsConfig.agentToolChainDepthSaveFailed"), error instanceof Error ? error.message : String(error));
      // The PUT may have been saved before its answer was lost: show what the server holds, not the old value.
      show(await load());
    } finally {
      if (mounted.current) setSaving(false);
    }
  };
  return (
    <NativeSetting searchId="agent-tool-chain-depth" label={t("settingsConfig.agentToolChainDepth")} description={t("settingsConfig.agentToolChainDepthDesc")}>
      <input
        type="number"
        inputMode="numeric"
        min={MIN_AGENT_TOOL_CHAIN_DEPTH}
        max={MAX_AGENT_TOOL_CHAIN_DEPTH}
        step={1}
        aria-label={t("settingsConfig.agentToolChainDepth")}
        value={draft}
        disabled={saved === undefined || saving}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape" && saved !== undefined) setDraft(String(saved));
        }}
        style={{
          width: 80,
          height: "var(--control-height)",
          padding: "0 10px",
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-control)",
          background: "var(--bg)",
          color: "var(--text)",
          fontSize: "var(--text-sm)",
        }}
      />
    </NativeSetting>
  );
}

const UPLOAD_RETENTION_CHOICES: readonly (number | null)[] = [null, 7, 30, 90];

/** Server-side omp-web setting (lib/web-settings.ts): every host's daemon applies it to its own sessions' uploads. */
function UploadRetentionSetting() {
  const { t, tn } = useI18n();
  // undefined until loaded; null is "Never".
  const [days, setDays] = useState<number | null | undefined>(undefined);
  // Blocks a second change until the save lands: two PUTs in flight could finish out of order and leave the older one saved.
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch("/api/web-settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { uploadRetentionDays?: number | null } | null) => { if (alive && data && data.uploadRetentionDays !== undefined) setDays(data.uploadRetentionDays); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const change = async (next: number | null) => {
    const previous = days;
    setDays(next);
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadRetentionDays: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      setDays(previous);
      toast.error(t("settingsConfig.uploadRetentionSaveFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  // A value set through the API (14 days) stays visible as its own choice.
  const choices = days === undefined || UPLOAD_RETENTION_CHOICES.includes(days) ? UPLOAD_RETENTION_CHOICES : [...UPLOAD_RETENTION_CHOICES, days];
  return (
    <NativeSetting searchId="upload-retention" label={t("settingsConfig.uploadRetention")} description={t("settingsConfig.uploadRetentionDesc")}>
      <ThemedSelect
        style={nativeSelectStyle}
        value={days === undefined ? "30" : String(days)}
        disabled={days === undefined || saving}
        onChange={(nextValue) => void change(nextValue === "null" ? null : Number(nextValue))}
        options={choices.map((choice) => (({ value: String(choice), label: choice === null ? t("settingsConfig.uploadRetentionNever") : tn("settingsConfig.uploadRetentionDays", choice, { count: choice }) })))}
      />
    </NativeSetting>
  );
}

const BROWSER_TRANSPORT_LABELS: Record<BrowserTransport, string> = {
  sse: "settingsConfig.browserTransportSse",
  ws: "settingsConfig.browserTransportWs",
};

/** Server-side omp-web setting (lib/web-settings.ts): every open browser follows a save within a few seconds. */
function BrowserTransportSetting() {
  const { t } = useI18n();
  const [transport, setTransport] = useState<BrowserTransport | null>(null);
  // Blocks a second change until the save lands: two PUTs in flight could finish out of order and leave the older one saved.
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    fetch("/api/web-settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { browserTransport?: BrowserTransport } | null) => {
        if (alive) setTransport(data?.browserTransport ?? "ws");
      })
      .catch(() => { if (alive) setTransport("ws"); });
    return () => { alive = false; };
  }, []);
  const change = async (next: BrowserTransport) => {
    if (!transport) return;
    const previous = transport;
    setTransport(next);
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ browserTransport: next }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (error) {
      setTransport(previous);
      toast.error(t("settingsConfig.browserTransportSaveFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };
  return (
    <NativeSetting searchId="browser-transport" label={t("settingsConfig.browserTransport")} description={t("settingsConfig.browserTransportDesc")} scope="UI">
      <ThemedSelect
        style={nativeSelectStyle}
        value={transport ?? "ws"}
        disabled={transport === null || saving}
        onChange={(nextValue) => {
          const next = BROWSER_TRANSPORTS.find((mode) => mode === nextValue);
          if (next) void change(next);
        }}
        options={BROWSER_TRANSPORTS.map((mode) => (({ value: mode, label: t(BROWSER_TRANSPORT_LABELS[mode]) })))}
      />
    </NativeSetting>
  );
}

/** Server-side omp-web setting (issue #104): KEY=VALUE text injected into the
 * `omp` child process. Parsing/validation lives in lib/omp/agent-env-policy.ts;
 * this only feeds it localized messages and renders the result. `cluster`: the members run it too (spec K1). */
function AgentEnvSetting({ cluster }: { cluster: boolean }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  const errorLabels = useMemo<AgentEnvErrorLabels>(
    () => ({
      missingSeparator: (line) => t("settingsConfig.agentEnvErrMissingSeparator", { line }),
      emptyName: (line) => t("settingsConfig.agentEnvErrEmptyName", { line }),
      invalidName: (line, name) => t("settingsConfig.agentEnvErrInvalidName", { line, name }),
      deniedName: (line, name) => t("settingsConfig.agentEnvErrDenied", { line, name }),
    }),
    [t],
  );

  useEffect(() => {
    let alive = true;
    fetch("/api/web-settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { agentEnv?: Record<string, string> } | null) => {
        if (!alive) return;
        setText(formatAgentEnvText(isRecord(data?.agentEnv) ? data.agentEnv : {}));
        setLoaded(true);
      })
      .catch(() => { if (alive) setLoaded(true); });
    return () => { alive = false; };
  }, []);

  const { errors } = useMemo(() => parseAgentEnvText(text, errorLabels), [text, errorLabels]);

  const save = async () => {
    if (errors.length > 0) return;
    setSaving(true);
    try {
      const res = await fetch("/api/web-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentEnv: text }),
      });
      const data = (await res.json().catch(() => null)) as { agentEnv?: Record<string, string>; errors?: string[] } | null;
      if (!res.ok) {
        throw new Error(
          data?.errors?.length
            ? data.errors.join("\n")
            : data && typeof data === "object" && "error" in data && typeof data.error === "string"
              ? data.error
              : `HTTP ${res.status}`,
        );
      }
      // Re-render from the server's canonical form so the textarea matches what is stored.
      setText(formatAgentEnvText(isRecord(data?.agentEnv) ? data.agentEnv : {}));
      toast.success(t("settingsConfig.agentEnvSaved"));
    } catch (error) {
      toast.error(t("settingsConfig.agentEnvSaveFailed"), error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <NativeSetting searchId="agent-env" scope="UI" label={t("settingsConfig.agentEnv")} description={t("settingsConfig.agentEnvDesc")}>
      <div className="settings-card-block" style={{ display: "flex", flexDirection: "column", gap: 8, width: "100%", minWidth: 0 }}>
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          spellCheck={false}
          rows={5}
          disabled={!loaded}
          placeholder={t("settingsConfig.agentEnvPlaceholder")}
          aria-label={t("settingsConfig.agentEnv")}
          aria-invalid={errors.length > 0 || undefined}
          aria-describedby="agent-env-note"
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "7px 9px",
            border: `1px solid ${errors.length > 0 ? "var(--status-error)" : "var(--border)"}`,
            borderRadius: "var(--radius-control)",
            background: "var(--bg)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 12,
            lineHeight: 1.45,
            minHeight: 96,
            fieldSizing: "content",
            resize: "vertical",
            outline: "none",
          }}
        />
        {errors.length > 0 && (
          <ul role="alert" aria-label={t("settingsConfig.agentEnvErrors")} style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 2 }}>
            {errors.map((error) => (
              <li key={error} style={{ fontSize: 11, color: "var(--status-error)", lineHeight: 1.4, overflowWrap: "anywhere" }}>{error}</li>
            ))}
          </ul>
        )}
        <p id="agent-env-note" style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.45 }}>{t("settingsConfig.agentEnvNote")}</p>
        {cluster && <p style={{ margin: 0, fontSize: 11, color: "var(--text-muted)", lineHeight: 1.45 }}>{t("settings.clusterConfigNotice")}</p>}
        <div>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || !loaded || errors.length > 0}
            style={{
              padding: "6px 14px",
              border: "1px solid var(--accent-strong)",
              borderRadius: "var(--radius-control)",
              background: "var(--accent-strong)",
              color: "var(--on-accent)",
              cursor: saving || errors.length > 0 ? "not-allowed" : "pointer",
              fontSize: 12,
              fontWeight: 600,
              opacity: saving || !loaded || errors.length > 0 ? 0.6 : 1,
            }}
          >
            {saving ? t("settingsConfig.agentEnvSaving") : t("settingsConfig.agentEnvSave")}
          </button>
        </div>
      </div>
    </NativeSetting>
  );
}

const NOTIFICATION_TYPE_LABELS: Record<NotificationType, { label: string; desc: string }> = {
  completed: { label: "notifications.typeCompleted", desc: "notifications.typeCompletedDesc" },
  input: { label: "notifications.typeInput", desc: "notifications.typeInputDesc" },
  error: { label: "notifications.typeError", desc: "notifications.typeErrorDesc" },
  modelSwitch: { label: "notifications.typeModelSwitch", desc: "notifications.typeModelSwitchDesc" },
};

const NOTIFICATION_STATUS_KEYS: Record<Exclude<NotificationSupport, "push" | "no-push">, string> = {
  insecure: "notifications.statusInsecure",
  "ios-install": "notifications.statusIosInstall",
  unsupported: "notifications.statusUnsupported",
  denied: "notifications.statusDenied",
};

/** Per-device notification prefs (lib/notification-client.ts), mirrored to the server. */
function NotificationSettingsPanel() {
  const { t, locale } = useI18n();
  const prefs = useNotificationPrefs();
  const isMobile = useIsMobile();
  const [support, setSupport] = useState<NotificationSupport | null>(null);
  const [pushActive, setPushActive] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setSupport(getNotificationSupport());
    // Enabled: join (or redo) the app's startup repair, which is single-flight,
    // so the status reflects the subscription after any repair, not before it.
    const pushState: Promise<boolean> = getNotificationPrefs().enabled
      ? ensurePushSubscription()
      : fetch(`/api/notifications/devices?deviceId=${encodeURIComponent(getNotificationDeviceId())}`)
          .then((res) => (res.ok ? res.json() : null))
          .then((data: { subscribed?: boolean } | null) => data?.subscribed === true);
    pushState.then((active) => { if (alive) setPushActive(active); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

  const save = (patch: Parameters<typeof updateNotificationPrefs>[0]) => {
    void updateNotificationPrefs(patch).catch((error: unknown) => toast.error(t("notifications.saveFailed"), errorText(error)));
  };

  const setEnabled = async (enabled: boolean) => {
    setBusy(true);
    try {
      // First await inside the click: Safari only prompts during the user gesture.
      if (enabled && "Notification" in window && Notification.permission === "default") await Notification.requestPermission();
      await updateNotificationPrefs({ enabled, locale });
      if (enabled) setPushActive(await ensurePushSubscription());
    } catch (error) {
      toast.error(t("notifications.enableFailed", { error: errorText(error) }));
    } finally {
      setSupport(getNotificationSupport());
      setBusy(false);
    }
  };

  // With push, the server sends a real push; otherwise this tab shows one itself.
  const sendTest = async () => {
    const testNotification = renderNotification({ type: "test", sessionId: "", sessionName: "omp web" }, t);
    try {
      if (pushActive) {
        const res = await fetch("/api/notifications/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceId: getNotificationDeviceId() }),
        });
        if (!res.ok) {
          const body: unknown = await res.json().catch(() => null);
          // The server drops a subscription the push service reports gone;
          // resubscribe so the next test (and real pushes) can reach this device.
          setPushActive(await ensurePushSubscription().catch(() => false));
          throw new Error(isRecord(body) && typeof body.error === "string" ? body.error : `HTTP ${res.status}`);
        }
      } else if (!(await showSystemNotification(testNotification))) {
        // No system notifications here (plain HTTP, permission missing): in-app toasts are what this browser gets.
        toast.info(testNotification.title, testNotification.body);
        return;
      }
      toast.success(t("notifications.testSent"));
    } catch (error) {
      toast.error(t("notifications.testFailed"), errorText(error));
    }
  };

  let status: string | null = null;
  if (support && support !== "push" && support !== "no-push") status = t(NOTIFICATION_STATUS_KEYS[support]);
  else if (support && prefs.enabled) {
    if (Notification.permission !== "granted") status = t("notifications.statusPermission");
    else status = t(pushActive ? "notifications.statusPush" : "notifications.statusInPage");
  }

  return (
    <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10, width: "100%" }}>
      <NativeSetting searchId="notifications-enable" scope="UI" label={t("notifications.enable")} description={t("notifications.enableDesc")} containerStyle={{ gridColumn: "1 / -1" }}>
        <ToggleSwitch checked={prefs.enabled} disabled={busy} onChange={(next) => void setEnabled(next)} />
      </NativeSetting>
      {status && (
        <div
          role="status"
          style={{
            gridColumn: "1 / -1",
            padding: "8px 12px",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-card)",
            background: "var(--bg-panel)",
            color: support === "push" || support === "no-push" ? "var(--text-muted)" : "var(--accent-strong)",
            fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))",
            lineHeight: 1.45,
          }}
        >
          {status}
        </div>
      )}
      {NOTIFICATION_TYPES.map((type) => (
        <NativeSetting key={type} searchId={`notifications-${type}`} scope="UI" disabled={!prefs.enabled} label={t(NOTIFICATION_TYPE_LABELS[type].label)} description={t(NOTIFICATION_TYPE_LABELS[type].desc)}>
          <ToggleSwitch checked={prefs.types[type]} disabled={!prefs.enabled} onChange={(next) => save({ types: { ...prefs.types, [type]: next } })} />
        </NativeSetting>
      ))}
      <NativeSetting searchId="notifications-when-active" scope="UI" disabled={!prefs.enabled} label={t("notifications.whenActive")} description={t("notifications.whenActiveDesc")}>
        <ThemedSelect
          style={nativeSelectStyle}
          value={prefs.whenActive}
          disabled={!prefs.enabled}
          onChange={(nextValue) => save({ whenActive: nextValue === "system" ? "system" : "toast" })}
          options={[
            { value: "toast", label: t("notifications.whenActiveToast") },
            { value: "system", label: t("notifications.whenActiveSystem") },
          ]}
        />
      </NativeSetting>
      <NativeSetting searchId="notifications-log-to-tab" scope="UI" label={t("notifications.logToTab")} description={t("notifications.logToTabDesc")}>
        <ToggleSwitch checked={prefs.logToTab} onChange={(next) => save({ logToTab: next })} />
      </NativeSetting>
      <NativeSetting searchId="notifications-test" scope="UI" disabled={!prefs.enabled} label={t("notifications.test")} description={t("notifications.testDesc")}>
        <button
          type="button"
          onClick={() => void sendTest()}
          disabled={!prefs.enabled}
          style={{
            padding: "6px 14px",
            border: "1px solid var(--accent-strong)",
            borderRadius: "var(--radius-control)",
            background: "var(--accent-strong)",
            color: "var(--on-accent)",
            cursor: prefs.enabled ? "pointer" : "not-allowed",
            fontSize: 12,
            fontWeight: 600,
            opacity: prefs.enabled ? 1 : 0.6,
          }}
        >
          {t("notifications.test")}
        </button>
      </NativeSetting>
    </div>
  );
}

/** `disabled` only dims the row; the child control must be disabled itself. */
function NativeSetting({ label, description, scope, searchId, children, controlStyle, containerStyle, disabled }: { label: string; description: string; scope?: "UI" | "Native OMP" | "Workspace"; searchId?: string; children: ReactNode; controlStyle?: CSSProperties; containerStyle?: CSSProperties; disabled?: boolean }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const highlightId = useContext(SettingsHighlightContext);
  const settingSlug = searchId || slugify(label);
  const highlighted = highlightId !== null && (highlightId === settingSlug || highlightId === slugify(label));
  const settingId = 'setting-' + settingSlug;
  const labelId = 'setting-label-' + settingSlug;
  const descId = 'setting-desc-' + settingSlug;

  const formatScope = (s?: string) => {
    if (s === "UI") return t("settingsConfig.chipUI");
    if (s === "Native OMP") return t("settingsConfig.chipNativeOMP");
    if (s === "Workspace") return t("settingsConfig.chipWorkspace");
    return s;
  };

  useEffect(() => {
    if (highlighted && ref.current) {
      ref.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [highlighted]);

  let enhancedChild = children;
  if (isValidElement(children)) {
    const childProps = children.props as EnhancedChildProps;
    enhancedChild = cloneElement(children as ReactElement<EnhancedChildProps>, {
      id: childProps.id || settingId,
      "aria-labelledby": childProps["aria-labelledby"] || labelId,
      "aria-describedby": childProps["aria-describedby"] || descId,
      "aria-label": childProps["aria-label"] || label,
    });
  }

  return (
    <div
      ref={ref}
      data-search-id={settingSlug}
      style={{
        minWidth: 0,
        padding: "12px 14px",
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-card)",
        background: "var(--bg-panel)",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        opacity: disabled ? 0.5 : 1,
        transition: "box-shadow var(--dur-fast), border-color var(--dur-fast), opacity var(--dur-fast)",
        ...(highlighted ? { borderColor: "var(--accent)", boxShadow: "0 0 0 2px var(--accent)" } : {}),
        ...containerStyle,
      }}
    >
      <div className="settings-card" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: "1 1 auto" }}>
          {/* flexShrink 0 keeps CJK labels from collapsing to one glyph per
              line ("vertical text"); flexWrap above moves the control below
              the label on narrow cards instead of squeezing it. */}
          <label id={labelId} htmlFor={settingId} style={{ fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))", fontWeight: 600, color: "var(--text)", cursor: disabled ? "default" : "pointer", flexShrink: 0 }}>{label}</label>
          {scope && (
            <span style={{ ...chipStyle, flexShrink: 0 }}>
              {formatScope(scope)}
            </span>
          )}
        </div>
        <span className="settings-card-control" style={controlStyle}>{enhancedChild}</span>
      </div>
      <span id={descId} style={{ color: "var(--text-muted)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", lineHeight: 1.45, overflowWrap: "anywhere" }}>{description}</span>
    </div>
  );
}

/** Tabs that edit the mirrored configuration (spec K1): `config.yml`, `models.yml`, MCP servers, skills, plugins and
 * agents. Interface, System, usage, hosts and notifications belong to this browser or this server only. */
const CLUSTER_CONFIG_TABS: readonly SettingsTab[] = ["safety", "models", "providers", "intelligence", "agents", "mcp", "skills", "plugins"];

export function SettingsConfig({ activeTab, toolCallsDefaultCollapsed, onToolCallsDefaultCollapsedChange, hideToolActivity = true, onHideToolActivityChange, neverFoldActivity = false, onNeverFoldActivityChange, showToolCallsUnfolded = false, onShowToolCallsUnfoldedChange, showGoalTokenBudget = false, onShowGoalTokenBudgetChange, thinkingDisplayMode = "auto", onThinkingDisplayModeChange, extendedThinkingBlock = false, onExtendedThinkingBlockChange, extendedBlocks = false, onExtendedBlocksChange, onHideThinkingBlockChange, sessionInfoButtonVisible = true, onSessionInfoButtonChange, showJumpToBottomButton = true, onShowJumpToBottomButtonChange, gitStatsPlacement = "inline", onGitStatsPlacementChange, workspaceGitGraphButton = "auto", onWorkspaceGitGraphButtonChange, workspaceButtonsMode = "hover", onWorkspaceButtonsModeChange, contextRingMobile = "topbar", onContextRingMobileChange, hubBarLayout = "stack", onHubBarLayoutChange, liveStatusPlacement = "bar", onLiveStatusPlacementChange, hubBarsVisible = { git: true, tasks: true, subagents: true }, onHubBarsVisibleChange, composerAccentBg = "off", onComposerAccentBgChange, toolOutputCapEnabled = true, onToolOutputCapChange, thinkingAutoFollowEnabled = true, onThinkingAutoFollowChange, messageActionsVisible = true, onMessageActionsVisibleChange, toolInputExpanded = false, onToolInputExpandedChange, messageTimeFormat = "24h", onMessageTimeFormatChange, panelsSwapped = false, onPanelsSwappedChange, openUrlAutomatically = false, onOpenUrlAutomaticallyChange, cwd, remoteHost, cluster = false, sessionId, onModelsSaved, onPluginsReloaded, onSelectTab, onClose }: {
  activeTab: SettingsTab;
  toolCallsDefaultCollapsed: boolean;
  onToolCallsDefaultCollapsedChange: (collapsed: boolean) => void;
  /** "Hide tool activity while working": fold a running turn's tool calls
   *  into one Process details row, like a finished turn folds them. */
  hideToolActivity?: boolean;
  onHideToolActivityChange?: (hide: boolean) => void;
  /** "Never fold tool activity": every turn renders flat, no Process details. */
  neverFoldActivity?: boolean;
  onNeverFoldActivityChange?: (never: boolean) => void;
  /** "Show tool calls outside Process details": tool rows stay in the transcript. */
  showToolCallsUnfolded?: boolean;
  onShowToolCallsUnfoldedChange?: (show: boolean) => void;
  /** Show the goal token budget in the composer goal bar (default off). */
  showGoalTokenBudget?: boolean;
  onShowGoalTokenBudgetChange?: (show: boolean) => void;
  /** Show the Session Info button below the composer (Interface & Behavior). */
  sessionInfoButtonVisible?: boolean;
  onSessionInfoButtonChange?: (visible: boolean) => void;
  /** Show the jump-to-bottom button above the composer (Interface & Behavior). */
  showJumpToBottomButton?: boolean;
  onShowJumpToBottomButtonChange?: (visible: boolean) => void;
  /** Placement of git change stats in the sidebar workspace name row
   *  (Interface & Behavior): inline, second line, or hidden. */
  gitStatsPlacement?: GitStatsPlacement;
  onGitStatsPlacementChange?: (placement: GitStatsPlacement) => void;
  /** The GitGraph button on a sidebar workspace row (Interface & Behavior):
   *  probe-driven (default), always shown, or hidden. */
  workspaceGitGraphButton?: WorkspaceGitGraphButton;
  onWorkspaceGitGraphButtonChange?: (mode: WorkspaceGitGraphButton) => void;
  workspaceButtonsMode?: WorkspaceButtonsMode;
  onWorkspaceButtonsModeChange?: (mode: WorkspaceButtonsMode) => void;
  contextRingMobile?: ContextRingMobilePlacement;
  onContextRingMobileChange?: (placement: ContextRingMobilePlacement) => void;
  /** Composer hub bar stacking: vertical column or horizontal row. */
  hubBarLayout?: HubBarLayout;
  onHubBarLayoutChange?: (layout: HubBarLayout) => void;
  /** Where the transient live session status renders (Interface & Behavior). */
  liveStatusPlacement?: LiveStatusPlacement;
  onLiveStatusPlacementChange?: (placement: LiveStatusPlacement) => void;
  /** Per-bar visibility for the composer hub bars. */
  hubBarsVisible?: HubBarsVisibility;
  onHubBarsVisibleChange?: (visible: HubBarsVisibility) => void;
  /** Composer shell background secondary color (Interface & Behavior select):
   *  off = plain page bg, dimmed = panel bg, themed = accent tint. */
  composerAccentBg?: ComposerAccentBg;
  onComposerAccentBgChange?: (mode: ComposerAccentBg) => void;
  /** Cap expanded tool-call output height (Interface & Behavior). */
  toolOutputCapEnabled?: boolean;
  onToolOutputCapChange?: (enabled: boolean) => void;
  /** Follow the bottom of streaming thinking blocks (Interface & Behavior). */
  thinkingAutoFollowEnabled?: boolean;
  onThinkingAutoFollowChange?: (enabled: boolean) => void;
  /** Show the copy/fork/edit buttons under messages (Interface & Behavior). */
  messageActionsVisible?: boolean;
  onMessageActionsVisibleChange?: (visible: boolean) => void;
  /** Show every tool call's full input without the "Show full input" press (Interface & Behavior). */
  toolInputExpanded?: boolean;
  onToolInputExpandedChange?: (enabled: boolean) => void;
  /** Timestamp format for chat messages: 24h (default) or 12h AM/PM (Interface & Behavior). */
  messageTimeFormat?: "24h" | "ampm";
  onMessageTimeFormatChange?: (format: "24h" | "ampm") => void;
  /** Swap the docked side panels: sidebar right, file panel left (desktop only). */
  panelsSwapped?: boolean;
  onPanelsSwappedChange?: (swapped: boolean) => void;
  /** Open links the agent shares without asking (UI-only preference). */
  openUrlAutomatically?: boolean;
  onOpenUrlAutomaticallyChange?: (enabled: boolean) => void;
  thinkingDisplayMode?: "auto" | "collapsed" | "expanded";
  onThinkingDisplayModeChange?: (mode: "auto" | "collapsed" | "expanded") => void;
  /** Full-width thinking/tool details rows (Interface & Behavior switch). */
  extendedThinkingBlock?: boolean;
  onExtendedThinkingBlockChange?: (enabled: boolean) => void;
  /** Lifts the 640px cap on expanded Interrupted/Compaction blocks. */
  extendedBlocks?: boolean;
  onExtendedBlocksChange?: (enabled: boolean) => void;
  onHideThinkingBlockChange?: (hide: boolean) => void;
  cwd: string | null;
  /** `cwd` lives on a remote host: its MCP settings are not available yet, unless it is a cluster member (`cluster`). */
  remoteHost: boolean;
  /** `cwd` or `sessionId` is a session or project of the cluster: its settings are the master's, this machine's (spec K7). */
  cluster: boolean;
  sessionId: string | null;
  onModelsSaved: () => void;
  onPluginsReloaded: () => void;
  onSelectTab: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  const { t } = useI18n();
  const { size: dialogSize, isResizing: isDialogResizing, onPointerDown: onDialogResize, onPointerMove: onDialogResizeMove, onPointerUp: onDialogResizeEnd } = useResizableDialog();
  // Settings nav (left rail): collapse to icon-only + drag to resize width.
  // Settings opens with the compact icon rail; labels remain discoverable via
  // the native title tooltip while preserving room for the active panel.
  const [navCollapsed, setNavCollapsed] = useState(true);
  const [nativeWindowOpen, setNativeWindowOpen] = useState(false);
  const [navWidth, setNavWidth] = useState<number>(() => {
    if (typeof window === "undefined") return 230;
    try {
      const raw = localStorage.getItem("omp-settings-nav-width");
      return raw ? Math.min(360, Math.max(170, Number(raw))) : 230;
    } catch {
      return 230;
    }
  });
  const navDragRef = useRef<{ startX: number; startW: number } | null>(null);
  const navWidthRef = useRef(navWidth);
  navWidthRef.current = navWidth;
  const onNavResizeStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    navDragRef.current = { startX: e.clientX, startW: navWidth };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }, [navWidth]);
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const drag = navDragRef.current;
      if (!drag) return;
      const w = drag.startW + (e.clientX - drag.startX);
      setNavWidth(Math.min(360, Math.max(170, w)));
    };
    // Write once on drag end instead of per pointermove (sync localStorage on
    // every move stalls low-end drags); visibilitychange catches alt-tab.
    const persist = () => {
      try { localStorage.setItem("omp-settings-nav-width", String(navWidthRef.current)); } catch { /* best effort */ }
    };
    const onUp = () => {
      navDragRef.current = null;
      persist();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    document.addEventListener("visibilitychange", persist);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.removeEventListener("visibilitychange", persist);
    };
  }, []);
  const workspaceReady = cwd !== null;
  // Workspace-scoped panels read this machine's disk: not for a remote workspace yet.
  const remoteUnavailable = <p role="status" style={{ margin: 0, color: "var(--text-muted)", fontSize: 12 }}>{t("hosts.notAvailableRemote")}</p>;
  // On another member the panels act on this machine's user level, which every member runs; that member's workspace
  // and session are not this machine's, so they are left out with the project-level parts they would show. MCP alone
  // keeps the session, to read its live status from the process running there (spec K7).
  const panelsUnavailable = remoteHost && !cluster;
  const panelCwd = remoteHost ? null : cwd;
  const panelSessionId = remoteHost ? null : sessionId;
  const {
    preset: recentRunsPreset,
    customValue: recentRunsCustomValue,
    setPreset: setRecentRunsPreset,
    setCustomValue: setRecentRunsCustomValue,
  } = useRecentRunsLimit();
  const {
    isSupported: ttsSupported,
    autoPlayEnabled: ttsAutoPlay,
    setAutoPlay: setTtsAutoPlay,
    voices: ttsVoices,
    selectedVoiceURI: ttsVoiceURI,
    setSelectedVoiceURI: setTtsVoiceURI,
  } = useSpeechSynthesis();
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [submitBehavior, setSubmitBehavior] = useState<SubmitDuringRunBehavior>(() => getSubmitDuringRunBehavior());
  const [wordCompletion, setWordCompletion] = useState<WordCompletionMode>(() => getWordCompletionMode());
  const connectionDiagnostics = useConnectionDiagnosticsEnabled();
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      const value = window.localStorage.getItem("omp-sound-enabled");
      return value === null ? true : value === "true";
    } catch {
      return true;
    }
  });
  const { motionPrefs, setMotionPrefs } = useMotionPrefs();
  const [nativeSettings, setNativeSettings] = useState<NativeSettings | null>(null);
  const [nativeSettingsError, setNativeSettingsError] = useState<string | null>(null);
  const [nativeSettingsLoading, setNativeSettingsLoading] = useState(true);
  const [nativeSavesInFlight, setNativeSavesInFlight] = useState(0);
  const [isPending, startTransition] = useTransition();
  const latestNativeSettingsRef = useRef<NativeSettings | null>(null);
  const nativeSaveDrainingRef = useRef(false);
  const nativeSettingsMutatedRef = useRef(false);

  useEffect(() => {
    fetch("/api/omp-settings")
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((data: { settings?: NativeSettings }) => {
        if (!nativeSettingsMutatedRef.current) setNativeSettings(data.settings ?? {});
      })
      .catch((error) => setNativeSettingsError(error instanceof Error ? error.message : String(error)))
      .finally(() => setNativeSettingsLoading(false));
  }, []);

  const saveNativeSettings = useCallback((next: NativeSettings) => {
    nativeSettingsMutatedRef.current = true;
    setNativeSettings(next);
    setNativeSettingsError(null);
    latestNativeSettingsRef.current = next;
    if (nativeSaveDrainingRef.current) return;
    nativeSaveDrainingRef.current = true;
    setNativeSavesInFlight((count) => count + 1);

    void (async () => {
      try {
        while (latestNativeSettingsRef.current !== null) {
          const snapshot = latestNativeSettingsRef.current;
          latestNativeSettingsRef.current = null;
          try {
            const response = await fetch("/api/omp-settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: snapshot }) });
            const data = (await response.json()) as { settings?: NativeSettings; error?: string };
            if (!response.ok || data.error) throw new Error(data.error || `HTTP ${response.status}`);
            if (latestNativeSettingsRef.current === null) setNativeSettings(data.settings ?? snapshot);
          } catch (error) {
            setNativeSettingsError(error instanceof Error ? error.message : String(error));
            break;
          }
        }
      } finally {
        nativeSaveDrainingRef.current = false;
        setNativeSavesInFlight((count) => Math.max(0, count - 1));
      }
    })();
  }, []);

  const currentSettings = useCallback((): NativeSettings => latestNativeSettingsRef.current ?? nativeSettings ?? {}, [nativeSettings]);

  const patchSettings = useCallback((patch: Partial<NativeSettings>) => {
    void saveNativeSettings({ ...currentSettings(), ...patch });
  }, [currentSettings, saveNativeSettings]);

  const patchSection = useCallback(<K extends keyof NativeSettings,>(key: K, patch: Partial<NonNullable<NativeSettings[K]>>) => {
    const base = latestNativeSettingsRef.current;
    const section = (base ?? nativeSettings?.[key] ?? {}) as object;
    void saveNativeSettings({ ...currentSettings(), [key]: { ...section, ...patch } });
  }, [currentSettings, nativeSettings, saveNativeSettings]);

  const patchApproval = useCallback((patch: Partial<NonNullable<NonNullable<NativeSettings["tools"]>["approval"]>>) => {
    const base = latestNativeSettingsRef.current ?? nativeSettings ?? {};
    const tools = base.tools ?? {};
    void saveNativeSettings({ ...base, tools: { ...tools, approval: { ...(tools.approval ?? {}), ...patch } } });
  }, [nativeSettings, saveNativeSettings]);

  // Desktop app: trigger a quiet update check on mount so the global
  // DesktopUpdateBanner reflects reality without user interaction. The
  // banner subscribes to status events independently.
  useEffect(() => {
    const desktop = (window as { ompWebDesktop?: { isDesktop?: boolean; updateCheck?: () => Promise<unknown> } }).ompWebDesktop;
    if (!desktop?.isDesktop) return;
    desktop.updateCheck?.().catch(() => undefined);
  }, []);

  const currentTab = activeTab === "skills" ? activeTab : getNormalizedActive(activeTab);

  const nativeSettingsRequired = currentTab === "general" || currentTab === "safety" || currentTab === "models" || currentTab === "intelligence" || currentTab === "mcp" || currentTab === "native";


  const [noticeEnabled, setNoticeEnabled] = useState(isUpdateNoticeEnabled());

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const searchActive = trimmedQuery.length > 0;

  const searchResults = useMemo<SearchResult[]>(() => {
    if (!trimmedQuery) return [];
    const results: SearchResult[] = [];
    for (const category of SETTINGS_CATEGORIES) {
      const labelKeyCat = `settingsTabs.${category.id}.label`;
      const descKeyCat = `settingsTabs.${category.id}.description`;
      const trLabelCat = t(labelKeyCat);
      const trDescCat = t(descKeyCat);
      const localizedLabel = trLabelCat !== labelKeyCat ? trLabelCat : category.label;
      const localizedDesc = trDescCat !== descKeyCat ? trDescCat : category.description;
      const haystack = `${localizedLabel} ${localizedDesc} ${category.label} ${category.description}`.toLowerCase();
      if (haystack.includes(trimmedQuery)) {
        results.push({ id: `tab-${category.id}`, kind: "category", tab: category.id, label: localizedLabel, description: localizedDesc });
      }
    }
    for (const setting of SETTING_INDEX) {
      if (setting.id === "auto-thinking-source" && nativeSettings?.defaultThinkingLevel !== "auto") continue;
      const trLabel = t(setting.labelKey);
      const trDesc = t(setting.descKey);
      const trSection = t(setting.sectionKey);
      const localizedLabel = trLabel !== setting.labelKey ? trLabel : setting.fallbackLabel;
      const localizedDesc = trDesc !== setting.descKey ? trDesc : setting.fallbackDesc;
      const localizedSection = trSection !== setting.sectionKey ? trSection : setting.fallbackSection;
      const haystack = `${localizedLabel} ${localizedDesc} ${localizedSection} ${setting.fallbackLabel} ${setting.fallbackDesc} ${setting.fallbackSection}`.toLowerCase();
      if (haystack.includes(trimmedQuery)) {
        results.push({ id: setting.id, kind: "setting", tab: setting.tab, label: localizedLabel, description: localizedDesc, scope: setting.scope, section: localizedSection });
      }
    }
    return results;
  }, [trimmedQuery, t, nativeSettings?.defaultThinkingLevel]);

  const openSearchResult = useCallback((result: SearchResult) => {
    startTransition(() => onSelectTab(result.tab));
    setHighlightId(result.kind === "setting" ? result.id : null);
    setSearchQuery("");
  }, [onSelectTab]);

  const handleSelectTab = useCallback((tab: SettingsTab) => {
    startTransition(() => onSelectTab(tab));
  }, [onSelectTab]);

  const contentStyle = useMemo(() => ({
    flex: 1 as const,
    minHeight: 0,
    display: "flex" as const,
    flexDirection: "column" as const,
    overflowY: "auto" as const,
    background: "var(--bg)" as const,
    opacity: isPending ? 0.92 : 1,
    transition: isPending ? "opacity 80ms ease-out" : "opacity 120ms ease-out",
  }), [isPending]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        ariaLabel={t("settingsConfig.title")}
        style={{
          width: isMobile ? "calc(100vw - 16px)" : dialogSize.width,
          maxWidth: "calc(100vw - 16px)",
          height: isMobile ? "calc(100dvh - 16px)" : dialogSize.height,
          maxHeight: "calc(100dvh - 16px)",
          padding: 0,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {/* Desktop resize handles (right / bottom / corner). The DialogContent
            is a fixed containing block, so these sit inside it. */}
        {!isMobile && <ResizeHandles onPointerDown={onDialogResize} onPointerMove={onDialogResizeMove} onPointerUp={onDialogResizeEnd} isResizing={isDialogResizing} />}
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 14, padding: "12px 18px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <DialogTitle style={{ fontSize: "calc(16px * var(--ui-font-scale-lg, 1))", margin: 0, fontWeight: 600 }}>{t("settingsConfig.title")}</DialogTitle>
            {nativeSavesInFlight > 0 ? (
              <span style={{ fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", color: "var(--accent)", padding: "2px 8px", borderRadius: 10, background: "var(--bg-subtle)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                <RefreshCw size={11} className="icon-spin" aria-hidden="true" /> {t("settingsConfig.saving")}
              </span>
            ) : (
              <span style={{ fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)", padding: "2px 8px", borderRadius: 10, background: "var(--bg-subtle)" }}>
                {t("settingsConfig.autoSaved")}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, maxWidth: 360, justifyContent: "flex-end" }}>
            <div style={{ position: "relative", width: "100%", maxWidth: 260 }}>
              <Search size={13} aria-hidden="true" style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)", color: "var(--text-muted)", pointerEvents: "none" }} />
              <input
                type="text"
                aria-label={t("settingsConfig.searchPlaceholder")}
                placeholder={t("settingsConfig.searchPlaceholder")}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setSearchQuery("");
                    setHighlightId(null);
                    (e.target as HTMLInputElement).blur();
                  }
                }}
                style={{ width: "100%", height: 28, padding: "0 8px 0 28px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg)", color: "var(--text)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", outline: "none" }}
              />
            </div>
                        <Tooltip content={t("settingsConfig.closeSettings")}>
              <button type="button" onClick={onClose} aria-label={t("settingsConfig.closeSettings")} className="ui-focus-ring" style={{ background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: "calc(20px * var(--ui-font-scale-lg, 1))", lineHeight: 1, padding: "4px 8px", minWidth: 28, minHeight: 28, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: "var(--radius-control)" }}>×</button>
            </Tooltip>
          </div>
        </header>

        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: isMobile ? "column" : "row", overflow: "hidden" }}>
          {searchActive ? (
            <SearchResultsList results={searchResults} query={searchQuery.trim()} onSelect={openSearchResult} />
          ) : (
            <SettingsHighlightContext.Provider value={highlightId}>
              {isMobile ? (
                <SettingsTabs active={currentTab} onSelect={handleSelectTab} workspaceReady={workspaceReady} layout="horizontal" />
              ) : (
                <div style={{ display: "flex", minHeight: 0, flexShrink: 0 }}>
                  <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
                    {/* Collapse/expand toggle above the nav rail */}
                    <Tooltip content={navCollapsed ? "Expand settings navigation" : "Collapse settings navigation (icons only)"}>
                      <button
                        type="button"
                        onClick={() => setNavCollapsed((v) => !v)}
                        aria-label={navCollapsed ? "Expand settings navigation" : "Collapse settings navigation"}
                        style={{
                          display: "flex", alignItems: "center", justifyContent: "center",
                          height: 30, margin: "6px 6px 0", padding: 0,
                          border: "none", borderRadius: "var(--radius-control)",
                          background: "none", color: "var(--text-muted)", cursor: "pointer",
                          alignSelf: navCollapsed ? "center" : "flex-end",
                          width: navCollapsed ? 36 : 30,
                        }}
                      >
                        {navCollapsed ? <PanelLeftOpen size={14} strokeWidth={1.8} /> : <PanelLeftClose size={14} strokeWidth={1.8} />}
                      </button>
                    </Tooltip>
                    <SettingsTabs
                      active={currentTab}
                      onSelect={handleSelectTab}
                      workspaceReady={workspaceReady}
                      layout="vertical"
                      width={navWidth}
                      collapsed={navCollapsed}
                    />
                  </div>
                  {/* Drag handle: resize the nav / content split */}
                                    <Tooltip content="Drag to resize the settings navigation">
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      onPointerDown={onNavResizeStart}
                      aria-label="Drag to resize the settings navigation"
                      style={{
                        width: 5, cursor: "col-resize", touchAction: "none",
                        background: "transparent", flexShrink: 0,
                        borderRight: "1px solid var(--border)",
                      }}
                    />
                  </Tooltip>
                </div>
              )}

              <div style={contentStyle}>
            {cluster && CLUSTER_CONFIG_TABS.includes(currentTab) && (
              <p style={{ flexShrink: 0, margin: isMobile ? "16px 14px 0" : "16px 24px 0", fontSize: 13, color: "var(--text-muted)", lineHeight: 1.45 }}>{t("settings.clusterConfigNotice")}</p>
            )}
            {nativeSettingsRequired && nativeSettingsError && (
              <div role="alert" style={{ margin: 16, padding: "10px 14px", borderRadius: "var(--radius-card)", background: "var(--bg-panel)", border: "1px solid var(--status-error)", color: "var(--status-error)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", display: "flex", alignItems: "center", gap: 8 }}>
                <AlertCircle size={14} aria-hidden="true" /> {nativeSettingsError}
              </div>
            )}

            {/* GENERAL & UI TAB */}
            {currentTab === "general" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-general" aria-labelledby="settings-tab-general" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
                <div>
                  <h3 style={{ fontSize: "calc(14px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: 0 }}>{t("settingsConfig.interfaceBehavior")}</h3>
                  <p style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{t("settingsConfig.interfaceBehaviorDesc")}</p>
                </div>
                <SettingsSubsection first isMobile={isMobile} title={t("settingsConfig.sectionTranscript")} description={t("settingsConfig.sectionTranscriptDesc")}>
                  <NativeSetting searchId="keep-tool-calls-collapsed" label={t("settingsConfig.keepToolCallsCollapsed")} description={t("settingsConfig.keepToolCallsCollapsedDesc")} scope="UI">
                    <ToggleSwitch checked={toolCallsDefaultCollapsed} onChange={onToolCallsDefaultCollapsedChange} />
                  </NativeSetting>
                  <NativeSetting searchId="tool-input-expanded" label={t("settingsConfig.toolInputExpanded")} description={t("settingsConfig.toolInputExpandedDesc")} scope="UI">
                    <ToggleSwitch checked={toolInputExpanded} onChange={(next) => onToolInputExpandedChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="tool-output-max-height" label={t("settingsConfig.toolOutputMaxHeight")} description={t("settingsConfig.toolOutputMaxHeightDesc")} scope="UI">
                    <ToggleSwitch checked={toolOutputCapEnabled} onChange={(next) => onToolOutputCapChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="hide-tool-activity" label={t("settingsConfig.hideToolActivity")} description={t("settingsConfig.hideToolActivityDesc")} scope="UI">
                    <ToggleSwitch checked={hideToolActivity} onChange={(next) => onHideToolActivityChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="show-tool-calls-unfolded" label={t("settingsConfig.showToolCallsUnfolded")} description={t("settingsConfig.showToolCallsUnfoldedDesc")} scope="UI">
                    <ToggleSwitch checked={showToolCallsUnfolded} onChange={(next) => onShowToolCallsUnfoldedChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="never-fold-activity" label={t("settingsConfig.neverFoldActivity")} description={t("settingsConfig.neverFoldActivityDesc")} scope="UI">
                    <ToggleSwitch checked={neverFoldActivity} onChange={(next) => onNeverFoldActivityChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="extended-thinking-block" label={t("settingsConfig.extendedThinkingBlock")} description={t("settingsConfig.extendedThinkingBlockDesc")} scope="UI">
                    <ToggleSwitch checked={extendedThinkingBlock} onChange={(next) => onExtendedThinkingBlockChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="extended-detail-blocks" label={t("settingsConfig.extendedDetailBlocks")} description={t("settingsConfig.extendedDetailBlocksDesc")} scope="UI">
                    <ToggleSwitch checked={extendedBlocks} onChange={(next) => onExtendedBlocksChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="message-actions-visible" label={t("settingsConfig.messageActions")} description={t("settingsConfig.messageActionsDesc")} scope="UI">
                    <ToggleSwitch checked={messageActionsVisible} onChange={(next) => onMessageActionsVisibleChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="message-time-format" label={t("settingsConfig.timeFormat")} description={t("settingsConfig.timeFormatDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={messageTimeFormat}
                      onChange={(event) => onMessageTimeFormatChange?.(event.target.value as "24h" | "ampm")}
                    >
                      <option value="24h" style={nativeOptionStyle}>{t("settingsConfig.timeFormat24h")}</option>
                      <option value="ampm" style={nativeOptionStyle}>{t("settingsConfig.timeFormatAmPm")}</option>
                    </select>
                  </NativeSetting>
                </SettingsSubsection>

                <SettingsSubsection isMobile={isMobile} title={t("settingsConfig.sectionThinking")} description={t("settingsConfig.sectionThinkingDesc")}>
                  <NativeSetting searchId="thinking-blocks" label={t("settingsConfig.thinkingBlocks")} description={t("settingsConfig.thinkingBlocksDesc")} scope="Native OMP">
                    <ToggleSwitch
                      checked={nativeSettings?.hideThinkingBlock ?? false}
                      onChange={(checked) => { patchSettings({ hideThinkingBlock: checked }); onHideThinkingBlockChange?.(checked); }}
                    />
                  </NativeSetting>
                  <NativeSetting searchId="thinking-display-mode" label={t("settingsConfig.thinkingDisplayMode")} description={t("settingsConfig.thinkingDisplayModeDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={thinkingDisplayMode}
                      onChange={(event) => {
                        onThinkingDisplayModeChange?.(event.target.value as "auto" | "collapsed" | "expanded");
                      }}
                    >
                      <option value="auto" style={nativeOptionStyle}>{t("settingsConfig.thinkingModeAuto")}</option>
                      <option value="collapsed" style={nativeOptionStyle}>{t("settingsConfig.thinkingModeCollapsed")}</option>
                      <option value="expanded" style={nativeOptionStyle}>{t("settingsConfig.thinkingModeExpanded")}</option>
                    </select>
                  </NativeSetting>
                  <NativeSetting searchId="thinking-auto-follow" label={t("settingsConfig.thinkingAutoFollow")} description={t("settingsConfig.thinkingAutoFollowDesc")} scope="UI">
                    <ToggleSwitch checked={thinkingAutoFollowEnabled} onChange={(next) => onThinkingAutoFollowChange?.(next)} />
                  </NativeSetting>
                </SettingsSubsection>

                <SettingsSubsection isMobile={isMobile} title={t("settingsConfig.sectionComposer")} description={t("settingsConfig.sectionComposerDesc")}>
                  <NativeSetting searchId="message-during-active-run" label={t("settingsConfig.messageDuringActiveRun")} description={t("settingsConfig.messageDuringActiveRunDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={submitBehavior}
                      onChange={(event) => {
                        const next = event.target.value as SubmitDuringRunBehavior;
                        setSubmitDuringRunBehavior(next);
                        setSubmitBehavior(next);
                      }}
                    >
                      <option value="steer" style={nativeOptionStyle}>{t("settingsConfig.steerCurrentRun")}</option>
                      <option value="queue" style={nativeOptionStyle}>{t("settingsConfig.queueFollowUp")}</option>
                    </select>
                  </NativeSetting>
                  <NativeSetting searchId="word-completion" label={t("settingsConfig.wordCompletion")} description={t("settingsConfig.wordCompletionDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={wordCompletion}
                      onChange={(event) => {
                        const next = event.target.value as WordCompletionMode;
                        setWordCompletionMode(next);
                        setWordCompletion(next);
                      }}
                    >
                      <option value="auto" style={nativeOptionStyle}>{t("settingsConfig.wordCompletionAuto")}</option>
                      <option value="on" style={nativeOptionStyle}>{t("settingsConfig.wordCompletionOn")}</option>
                      <option value="off" style={nativeOptionStyle}>{t("settingsConfig.wordCompletionOff")}</option>
                    </select>
                  </NativeSetting>
                  <NativeSetting searchId="hub-bar-visibility" label={t("settingsConfig.hubBarVisibility")} description={t("settingsConfig.hubBarVisibilityDesc")} scope="UI">
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px" }}>
                      {([
                        ["git", "settingsConfig.hubBarGit"],
                        ["tasks", "settingsConfig.hubBarTasks"],
                        ["subagents", "settingsConfig.hubBarSubagents"],
                      ] as const).map(([key, labelKey]) => (
                        <label
                          key={key}
                          style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text)", cursor: "pointer" }}
                        >
                          <input
                            type="checkbox"
                            checked={hubBarsVisible[key]}
                            onChange={(event) => onHubBarsVisibleChange?.({ ...hubBarsVisible, [key]: event.target.checked })}
                            style={{ width: 14, height: 14, accentColor: "var(--accent)", cursor: "pointer" }}
                          />
                          {t(labelKey)}
                        </label>
                      ))}
                    </div>
                  </NativeSetting>
                  <NativeSetting searchId="hub-bar-layout" label={t("settingsConfig.hubBarLayout")} description={t("settingsConfig.hubBarLayoutDesc")} scope="UI">
                    <ToggleSwitch checked={hubBarLayout === "row"} onChange={(next) => onHubBarLayoutChange?.(next ? "row" : "stack")} />
                  </NativeSetting>
                  <NativeSetting searchId="live-status-placement" label={t("settingsConfig.liveStatusPlacement")} description={t("settingsConfig.liveStatusPlacementDesc")} scope="UI">
                    <ToggleSwitch checked={liveStatusPlacement === "bar"} onChange={(next) => onLiveStatusPlacementChange?.(next ? "bar" : "inline")} />
                  </NativeSetting>
                  <NativeSetting searchId="show-goal-token-budget" label={t("settingsConfig.showGoalTokenBudget")} description={t("settingsConfig.showGoalTokenBudgetDesc")} scope="UI">
                    <ToggleSwitch checked={showGoalTokenBudget} onChange={(v) => onShowGoalTokenBudgetChange?.(v)} />
                  </NativeSetting>
                  <NativeSetting searchId="session-info-button" label={t("settingsConfig.sessionInfoButton")} description={t("settingsConfig.sessionInfoButtonDesc")} scope="UI">
                    <ToggleSwitch checked={sessionInfoButtonVisible} onChange={(next) => onSessionInfoButtonChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="context-ring-mobile" label={t("settingsConfig.contextRingMobile")} description={t("settingsConfig.contextRingMobileDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={contextRingMobile}
                      onChange={(event) => onContextRingMobileChange?.(event.target.value as ContextRingMobilePlacement)}
                    >
                      <option value="composer" style={nativeOptionStyle}>{t("settingsConfig.contextRingComposer")}</option>
                      <option value="topbar" style={nativeOptionStyle}>{t("settingsConfig.contextRingTopbar")}</option>
                      <option value="hidden" style={nativeOptionStyle}>{t("settingsConfig.contextRingHidden")}</option>
                    </select>
                  </NativeSetting>
                  <NativeSetting searchId="jump-to-bottom-button" label={t("settingsConfig.jumpToBottomButton")} description={t("settingsConfig.jumpToBottomButtonDesc")} scope="UI">
                    <ToggleSwitch checked={showJumpToBottomButton} onChange={(next) => onShowJumpToBottomButtonChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="composer-accent-bg" label={t("settingsConfig.composerAccentBg")} description={t("settingsConfig.composerAccentBgDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={composerAccentBg}
                      onChange={(event) => onComposerAccentBgChange?.(event.target.value as ComposerAccentBg)}
                    >
                      <option value="off" style={nativeOptionStyle}>{t("settingsConfig.composerAccentBgOff")}</option>
                      <option value="dimmed" style={nativeOptionStyle}>{t("settingsConfig.composerAccentBgDimmed")}</option>
                      <option value="themed" style={nativeOptionStyle}>{t("settingsConfig.composerAccentBgThemed")}</option>
                    </select>
                  </NativeSetting>
                </SettingsSubsection>

                <SettingsSubsection isMobile={isMobile} title={t("settingsConfig.sectionSound")} description={t("settingsConfig.sectionSoundDesc")}>
                  <NativeSetting searchId="completion-sound" label={t("settingsConfig.completionSound")} description={t("settingsConfig.completionSoundDesc")} scope="UI">
                    <ToggleSwitch
                      checked={soundEnabled}
                      onChange={(next) => {
                        setSoundEnabled(next);
                        try { localStorage.setItem("omp-sound-enabled", String(next)); } catch { /* storage fallback */ }
                        window.dispatchEvent(new CustomEvent("omp-sound-pref-change", { detail: next }));
                      }}
                    />
                  </NativeSetting>
                  <NativeSetting
                    searchId="tts-autoplay"
                    label={t("settingsConfig.ttsAutoplay") || "Auto-read assistant responses"}
                    description={ttsSupported ? (t("settingsConfig.ttsAutoplayDesc") || "Automatically read aloud new assistant replies when completed.") : `${t("settingsConfig.ttsAutoplayDesc") || "Automatically read aloud new assistant replies when completed."} (${t("settingsConfig.ttsNotSupported") || "Not supported in this browser"})`}
                    scope="UI"
                  >
                    <ToggleSwitch
                      checked={ttsSupported ? ttsAutoPlay : false}
                      disabled={!ttsSupported}
                      onChange={setTtsAutoPlay}
                    />
                  </NativeSetting>
                  <NativeSetting
                    searchId="tts-voice"
                    label={t("settingsConfig.ttsVoice") || "Speech Voice"}
                    description={ttsSupported ? (t("settingsConfig.ttsVoiceDesc") || "Select the browser voice for text-to-speech reading.") : `${t("settingsConfig.ttsVoiceDesc") || "Select the browser voice for text-to-speech reading."} (${t("settingsConfig.ttsNotSupported") || "Not supported in this browser"})`}
                    scope="UI"
                  >
                    <ThemedSelect
                      style={nativeSelectStyle}
                      value={ttsVoiceURI || ""}
                      disabled={!ttsSupported || ttsVoices.length === 0}
                      onChange={(nextValue) => setTtsVoiceURI(nextValue || null)}
                      options={[
                        { value: "", label: t("settingsConfig.defaultVoice") || "Default system voice" },
                        ...ttsVoices.map((v) => (({ value: v.voiceURI, label: <> {v.name} ({v.lang}) </> }))),
                      ]}
                    />
                  </NativeSetting>
                </SettingsSubsection>

                <SettingsSubsection isMobile={isMobile} title={t("settingsConfig.sectionSessionBehavior")} description={t("settingsConfig.sectionSessionBehaviorDesc")}>
                  <AutoSessionTitlesSetting />
                  <NativeSetting searchId="open-url-automatically" label={t("settingsConfig.openUrlAutomatically")} description={t("settingsConfig.openUrlAutomaticallyDesc")} scope="UI">
                    <ToggleSwitch checked={openUrlAutomatically} onChange={(v) => onOpenUrlAutomaticallyChange?.(v)} />
                  </NativeSetting>
                  <BrowserTransportSetting />
                  <NativeSetting searchId="connection-diagnostics" label={t("settingsConfig.connectionDiagnostics")} description={t("settingsConfig.connectionDiagnosticsDesc")} scope="UI">
                    <ToggleSwitch checked={connectionDiagnostics} onChange={setConnectionDiagnosticsEnabled} />
                  </NativeSetting>
                  <NativeSetting searchId="skill-startup-notices" label={t("settingsConfig.skillStartupNotices")} description={t("settingsConfig.skillStartupNoticesDesc")} scope="Native OMP">
                    <ToggleSwitch checked={nativeSettings?.skills?.showStartupDiagnostics !== false} disabled={nativeSettingsLoading} onChange={(enabled) => patchSection("skills", { showStartupDiagnostics: enabled })} />
                  </NativeSetting>
                </SettingsSubsection>

                <SettingsSubsection isMobile={isMobile} title={t("settingsConfig.sectionSidebarPanels")} description={t("settingsConfig.sectionSidebarPanelsDesc")}>
                  <NativeSetting searchId="swap-side-panels" label={t("settingsConfig.swapSidePanels")} description={t("settingsConfig.swapSidePanelsDesc")} scope="UI">
                    <ToggleSwitch checked={panelsSwapped} onChange={(next) => onPanelsSwappedChange?.(next)} />
                  </NativeSetting>
                  <NativeSetting searchId="session-git-stats" label={t("settingsConfig.sessionGitStats")} description={t("settingsConfig.sessionGitStatsDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={gitStatsPlacement}
                      onChange={(event) => onGitStatsPlacementChange?.(event.target.value as GitStatsPlacement)}
                    >
                      <option value="inline" style={nativeOptionStyle}>{t("settingsConfig.gitStatsInline")}</option>
                      <option value="second" style={nativeOptionStyle}>{t("settingsConfig.gitStatsSecondLine")}</option>
                      <option value="hidden" style={nativeOptionStyle}>{t("settingsConfig.gitStatsHidden")}</option>
                    </select>
                  </NativeSetting>
                  <NativeSetting searchId="workspace-git-graph-button" label={t("settingsConfig.workspaceGitGraphButton")} description={t("settingsConfig.workspaceGitGraphButtonDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={workspaceGitGraphButton}
                      onChange={(event) => onWorkspaceGitGraphButtonChange?.(event.target.value as WorkspaceGitGraphButton)}
                    >
                      <option value="auto" style={nativeOptionStyle}>{t("settingsConfig.workspaceGitGraphAuto")}</option>
                      <option value="always" style={nativeOptionStyle}>{t("settingsConfig.workspaceGitGraphAlways")}</option>
                      <option value="hidden" style={nativeOptionStyle}>{t("settingsConfig.workspaceGitGraphHidden")}</option>
                    </select>
                  </NativeSetting>
                  <NativeSetting searchId="workspace-buttons-mode" label={t("settingsConfig.workspaceButtonsMode")} description={t("settingsConfig.workspaceButtonsModeDesc")} scope="UI">
                    <select
                      style={nativeSelectStyle}
                      value={workspaceButtonsMode}
                      onChange={(event) => onWorkspaceButtonsModeChange?.(event.target.value as WorkspaceButtonsMode)}
                    >
                      <option value="hover" style={nativeOptionStyle}>{t("settingsConfig.workspaceButtonsHover")}</option>
                      <option value="always" style={nativeOptionStyle}>{t("settingsConfig.workspaceButtonsAlways")}</option>
                    </select>
                  </NativeSetting>
                  <NativeSetting searchId="recent-runs-limit" label={t("settingsConfig.recentRunsLimit")} description={t("settingsConfig.recentRunsLimitDesc")} scope="UI">
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <ThemedSelect
                        style={nativeSelectStyle}
                        value={recentRunsPreset}
                        onChange={(nextValue) => setRecentRunsPreset(nextValue as RecentRunsLimitPreset)}
                        options={[
                          { value: "10", label: t("settingsConfig.recentRunsOption10") },
                          { value: "15", label: t("settingsConfig.recentRunsOption15") },
                          { value: "20", label: t("settingsConfig.recentRunsOption20") },
                          { value: "custom", label: t("settingsConfig.recentRunsOptionCustom") },
                        ]}
                      />
                      {recentRunsPreset === "custom" && (
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={recentRunsCustomValue}
                          onChange={(e) => setRecentRunsCustomValue(Number(e.target.value))}
                          style={{
                            width: 80,
                            height: "var(--control-height)",
                            padding: "0 10px",
                            border: "1px solid var(--border)",
                            borderRadius: "var(--radius-control)",
                            background: "var(--bg)",
                            color: "var(--text)",
                            fontSize: "var(--text-sm)",
                          }}
                          placeholder={t("settingsConfig.recentRunsCustomPlaceholder")}
                        />
                      )}
                    </div>
                  </NativeSetting>
                </SettingsSubsection>

                <div style={{ marginTop: 12, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
                  <h4 style={{ fontSize: "calc(13px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: "0 0 4px", color: "var(--text)" }}>Animations & Motion</h4>
                  <p style={{ margin: "0 0 10px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>Manage global interaction motion, border beam, and jump animations</p>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                    <NativeSetting searchId="global-animations" label="Global Animations" description="Enable or disable all UI animations across the app" scope="UI">
                      <ToggleSwitch checked={motionPrefs.enabled} onChange={(next) => setMotionPrefs({ enabled: next })} />
                    </NativeSetting>

                    <NativeSetting searchId="chat-border-beam" label="Chat Border Beam" description="Clockwise beam along the input border while responding" scope="UI">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        {motionPrefs.enabled && motionPrefs.chatBorderBeam && (
                          <select
                            style={nativeSelectStyle}
                            value={motionPrefs.beamSpeed}
                            onChange={(e) => setMotionPrefs({ beamSpeed: Number(e.target.value) })}
                          >
                            <option value={8} style={nativeOptionStyle}>Slow (8.0s)</option>
                            <option value={5.5} style={nativeOptionStyle}>Slower (5.5s)</option>
                            <option value={3.8} style={nativeOptionStyle}>Default (3.8s)</option>
                            <option value={2.2} style={nativeOptionStyle}>Fast (2.2s)</option>
                          </select>
                        )}
                        <ToggleSwitch
                          checked={motionPrefs.enabled && motionPrefs.chatBorderBeam}
                          disabled={!motionPrefs.enabled}
                          onChange={(next) => setMotionPrefs({ chatBorderBeam: next })}
                        />
                      </div>
                    </NativeSetting>

                    <NativeSetting searchId="omp-bouncing-letters" label="OMP Loader Jump" description="o·m·p letters jump in a loop while waiting for a response" scope="UI">
                      <ToggleSwitch
                        checked={motionPrefs.enabled && motionPrefs.ompBouncing}
                        disabled={!motionPrefs.enabled}
                        onChange={(next) => setMotionPrefs({ ompBouncing: next })}
                      />
                    </NativeSetting>

                    <NativeSetting searchId="thinking-pulse" label="Thinking Pulse" description="Pulse on the reasoning icon during deep thinking" scope="UI">
                      <ToggleSwitch
                        checked={motionPrefs.enabled && motionPrefs.thinkingPulse}
                        disabled={!motionPrefs.enabled}
                        onChange={(next) => setMotionPrefs({ thinkingPulse: next })}
                      />
                    </NativeSetting>
                  </div>
                </div>

                <NetworkProxyConfig />

                <SplashAnimationSetting />

                <div style={{ marginTop: 12, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
                  <h4 style={{ fontSize: "calc(13px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: "0 0 4px", color: "var(--text)" }}>{t("settingsConfig.updateNotice")}</h4>
                  <p style={{ margin: "0 0 10px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{t("settingsConfig.updateNoticeDesc")}</p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 520 }}>
                    <NativeSetting searchId="update-notice-enabled" label={t("settingsConfig.updateNoticeToggle")} description={t("settingsConfig.updateNoticeToggleDesc")} scope="UI">
                      <ToggleSwitch checked={noticeEnabled} onChange={(next) => { setNoticeEnabled(next); setUpdateNoticeEnabled(next); }} />
                    </NativeSetting>
                  </div>
                </div>

              </div>
            )}

            {/* SAFETY & APPROVALS TAB */}
            {currentTab === "safety" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-safety" aria-labelledby="settings-tab-safety" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
                <div>
                  <h3 style={{ fontSize: "calc(14px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: 0 }}>{t("settingsConfig.toolSafetyApprovals")}</h3>
                  <p style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{t("settingsConfig.toolSafetyApprovalsDesc")}</p>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                  <NativeSetting searchId="approval-mode" label={t("settingsConfig.approvalMode")} description={t("settingsConfig.approvalModeDesc")} scope="Native OMP">
                    <ThemedSelect
                      style={nativeSelectStyle}
                      value={nativeSettings?.tools?.approvalMode ?? "yolo"}
                      onChange={(nextValue) => patchSection("tools", { approvalMode: nextValue as "always-ask" | "write" | "yolo" })}
                      options={[
                        { value: "always-ask", label: t("settingsConfig.alwaysAsk") },
                        { value: "write", label: t("settingsConfig.allowWrites") },
                        { value: "yolo", label: t("settingsConfig.autoApproveYolo") },
                      ]}
                    />
                  </NativeSetting>
                  <NativeSetting searchId="bash-override" label={t("settingsConfig.bashOverride")} description={t("settingsConfig.bashOverrideDesc")} scope="Native OMP">
                    <ThemedSelect
                      style={nativeSelectStyle}
                      value={nativeSettings?.tools?.approval?.bash ?? "prompt"}
                      onChange={(nextValue) => patchApproval({ bash: nextValue as "allow" | "prompt" | "deny" })}
                      options={[
                        { value: "allow", label: t("settingsConfig.allow") },
                        { value: "prompt", label: t("settingsConfig.alwaysAsk") },
                        { value: "deny", label: t("settingsConfig.deny") },
                      ]}
                    />
                  </NativeSetting>
                  <NativeSetting searchId="extension-tool-requests" label={t("settingsConfig.extensionToolRequests")} description={t("settingsConfig.extensionToolRequestsDesc")} scope="Native OMP">
                    <ThemedSelect
                      style={nativeSelectStyle}
                      value={nativeSettings?.tools?.approval?.extension ?? "prompt"}
                      onChange={(nextValue) => patchApproval({ extension: nextValue as "allow" | "prompt" })}
                      options={[
                        { value: "prompt", label: t("settingsConfig.askEveryTime") },
                        { value: "allow", label: t("settingsConfig.autoApprove") },
                      ]}
                    />
                  </NativeSetting>
                </div>
              </div>
            )}

            {/* AI MODEL DEFAULTS TAB */}
            {currentTab === "models" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-models" aria-labelledby="settings-tab-models" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
                <div>
                  <h3 style={{ fontSize: "calc(14px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: 0 }}>{t("settingsConfig.modelDefaults")}</h3>
                  <p style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{t("settingsConfig.modelDefaultsDesc")}</p>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                  <NativeSetting searchId="reasoning" label={t("settingsConfig.reasoning")} description={t("settingsConfig.reasoningDesc")} scope="Native OMP">
                    <ThemedSelect
                      style={nativeSelectStyle}
                      value={nativeSettings?.defaultThinkingLevel ?? "high"}
                      onChange={(nextValue) => patchSettings({ defaultThinkingLevel: nextValue as NativeSettings["defaultThinkingLevel"] })}
                      options={["auto", "minimal", "low", "medium", "high", "xhigh", "max"].map((l) => (({ value: l, label: l })))}
                    />
                  </NativeSetting>
                  {nativeSettings?.defaultThinkingLevel === "auto" && (
                    <NativeSetting searchId="auto-thinking-source" label={t("settingsConfig.autoThinkingSource")} description={t("settingsConfig.autoThinkingSourceDesc")} scope="Native OMP">
                      <ThemedSelect
                        style={nativeSelectStyle}
                        value={nativeSettings.providers?.autoThinkingSource ?? "classifier"}
                        onChange={(nextValue) => patchSection("providers", {
                          autoThinkingSource: nextValue === "vendor" ? "vendor" : "classifier",
                        })}
                        options={[
                          { value: "classifier", label: t("settingsConfig.autoThinkingClassifier") },
                          { value: "vendor", label: t("settingsConfig.autoThinkingVendor") },
                        ]}
                      />
                    </NativeSetting>
                  )}
                  <NativeSetting searchId="verbosity" label={t("settingsConfig.verbosity")} description={t("settingsConfig.verbosityDesc")} scope="Native OMP">
                    <ThemedSelect
                      style={nativeSelectStyle}
                      value={nativeSettings?.textVerbosity ?? "medium"}
                      onChange={(nextValue) => patchSettings({ textVerbosity: nextValue as NativeSettings["textVerbosity"] })}
                      options={[
                        { value: "low", label: t("settingsConfig.verbosityLow") },
                        { value: "medium", label: t("settingsConfig.verbosityMedium") },
                        { value: "high", label: t("settingsConfig.verbosityHigh") },
                      ]}
                    />
                  </NativeSetting>
                  <NativeSetting searchId="personality" label={t("settingsConfig.personality")} description={t("settingsConfig.personalityDesc")} scope="Native OMP">
                    <ThemedSelect
                      style={nativeSelectStyle}
                      value={nativeSettings?.personality ?? "default"}
                      onChange={(nextValue) => patchSettings({ personality: nextValue as NativeSettings["personality"] })}
                      options={[
                        { value: "default", label: t("settingsConfig.personalityDefault") },
                        { value: "friendly", label: t("settingsConfig.personalityFriendly") },
                        { value: "pragmatic", label: t("settingsConfig.personalityPragmatic") },
                        { value: "none", label: t("settingsConfig.personalityNone") },
                      ]}
                    />
                  </NativeSetting>
                  <NativeSetting searchId="external-thinking" label={t("settingsConfig.externalThinking")} description={t("settingsConfig.externalThinkingDesc")} scope="Native OMP">
                    <ToggleSwitch
                      checked={nativeSettings?.externalThinking ?? false}
                      onChange={(checked) => patchSettings({ externalThinking: checked })}
                    />
                  </NativeSetting>
                </div>
              </div>
            )}

            {/* API KEYS & PROVIDERS TAB */}
            {currentTab === "providers" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-providers" aria-labelledby="settings-tab-providers" style={{ display: currentTab === "providers" ? "flex" : "none", flexDirection: "column" }}>
                <ModelsConfig embedded onClose={onClose} onSaved={onModelsSaved} />
              </div>
            )}

            {/* AGENT INTELLIGENCE TAB */}
            {currentTab === "intelligence" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-intelligence" aria-labelledby="settings-tab-intelligence" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 18 }}>
                {/* Context Compaction Section */}
                <section style={{ display: "flex", flexDirection: "column", gap: 10, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
                  <div style={{ fontSize: "calc(13px * var(--ui-font-scale-lg, 1))", fontWeight: 600 }}>{t("settingsConfig.contextCompaction")}</div>
                  <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>{t("settingsConfig.contextCompactionDesc")}</p>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gridAutoFlow: "row dense", alignItems: "start", gap: 10 }}>
                    <NativeSetting searchId="automatic-compaction" label={t("settingsConfig.automaticCompaction")} description={t("settingsConfig.automaticCompactionDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.enabled ?? true}
                        onChange={(checked) => patchSection("compaction", { enabled: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="continue-after-compaction" label={t("settingsConfig.continueAfterCompaction")} description={t("settingsConfig.continueAfterCompactionDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.autoContinue ?? true}
                        onChange={(checked) => patchSection("compaction", { autoContinue: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="compaction-methods" label={t("settingsConfig.compactionMethods")} description={t("settingsConfig.compactionMethodsDesc")} scope="Native OMP" containerStyle={isMobile ? undefined : { gridRow: "span 3", alignSelf: "start" }} controlStyle={{ flexShrink: 1, width: "100%" }}>
                      <MethodOrderEditor
                        value={nativeSettings?.compaction?.methodOrder}
                        onChange={(methodOrder) => patchSection("compaction", { methodOrder })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="compaction-threshold" label={t("settingsConfig.compactionThreshold")} description={t("settingsConfig.compactionThresholdDesc")} scope="Native OMP">
                      <select
                        style={nativeSelectStyle}
                        value={String(nativeSettings?.compaction?.thresholdPercent ?? -1)}
                        aria-label={t("settingsConfig.compactionThreshold")}
                        onChange={(e) => patchSection("compaction", { thresholdPercent: Number(e.target.value) })}
                      >
                        <option value={-1} style={nativeOptionStyle}>{t("settingsConfig.compactionThresholdDefault")}</option>
                        <option value={50} style={nativeOptionStyle}>50%</option>
                        <option value={70} style={nativeOptionStyle}>70%</option>
                        <option value={80} style={nativeOptionStyle}>80%</option>
                        <option value={85} style={nativeOptionStyle}>85%</option>
                        <option value={90} style={nativeOptionStyle}>90%</option>
                        <option value={95} style={nativeOptionStyle}>95%</option>
                        <option value={98} style={nativeOptionStyle}>98%</option>
                      </select>
                    </NativeSetting>
                    <NativeSetting searchId="compact-mid-turn" label={t("settingsConfig.compactMidTurn")} description={t("settingsConfig.compactMidTurnDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.midTurnEnabled ?? true}
                        onChange={(checked) => patchSection("compaction", { midTurnEnabled: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="async-compaction" label={t("settingsConfig.asyncCompaction")} description={t("settingsConfig.asyncCompactionDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.asyncEnabled ?? true}
                        onChange={(checked) => patchSection("compaction", { asyncEnabled: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="handoff-save-to-disk" label={t("settingsConfig.handoffSaveToDisk")} description={t("settingsConfig.handoffSaveToDiskDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.handoffSaveToDisk ?? false}
                        onChange={(checked) => patchSection("compaction", { handoffSaveToDisk: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="supersede-stale-reads" label={t("settingsConfig.supersedeStaleReads")} description={t("settingsConfig.supersedeStaleReadsDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.supersedeReads ?? true}
                        onChange={(checked) => patchSection("compaction", { supersedeReads: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="elide-uneventful-results" label={t("settingsConfig.elideUneventfulResults")} description={t("settingsConfig.elideUneventfulResultsDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.dropUseless ?? true}
                        onChange={(checked) => patchSection("compaction", { dropUseless: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="experimental-context-management" label={t("settingsConfig.experimentalContextManagement")} description={t("settingsConfig.experimentalContextManagementDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.experimentalContextManagement ?? false}
                        onChange={(checked) => patchSection("compaction", { experimentalContextManagement: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="remote-compaction-v2" label={t("settingsConfig.remoteCompactionV2")} description={t("settingsConfig.remoteCompactionV2Desc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.remoteStreamingV2Enabled ?? true}
                        onChange={(checked) => patchSection("compaction", { remoteStreamingV2Enabled: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="idle-compaction" label={t("settingsConfig.idleCompaction")} description={t("settingsConfig.idleCompactionDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.compaction?.idleEnabled ?? false}
                        onChange={(checked) => patchSection("compaction", { idleEnabled: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="idle-compaction-threshold" label={t("settingsConfig.idleCompactionThreshold")} description={t("settingsConfig.idleCompactionThresholdDesc")} scope="Native OMP">
                      <input
                        type="number"
                        style={nativeInputStyle}
                        value={nativeSettings?.compaction?.idleThresholdTokens ?? 200000}
                        min={0}
                        max={1000000}
                        step={1000}
                        aria-label={t("settingsConfig.idleCompactionThreshold")}
                        onChange={(e) => patchSection("compaction", { idleThresholdTokens: Number(e.target.value) })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="idle-compaction-delay" label={t("settingsConfig.idleCompactionDelay")} description={t("settingsConfig.idleCompactionDelayDesc")} scope="Native OMP">
                      <input
                        type="number"
                        style={nativeInputStyle}
                        value={nativeSettings?.compaction?.idleTimeoutSeconds ?? 300}
                        min={1}
                        max={86400}
                        step={1}
                        aria-label={t("settingsConfig.idleCompactionDelay")}
                        onChange={(e) => patchSection("compaction", { idleTimeoutSeconds: Number(e.target.value) })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="keep-recent-tokens" label={t("settingsConfig.keepRecentTokens")} description={t("settingsConfig.keepRecentTokensDesc")} scope="Native OMP">
                      <input
                        type="number"
                        style={nativeInputStyle}
                        value={nativeSettings?.compaction?.keepRecentTokens ?? 20000}
                        min={1000}
                        max={1000000}
                        step={1000}
                        aria-label={t("settingsConfig.keepRecentTokens")}
                        onChange={(e) => patchSection("compaction", { keepRecentTokens: Number(e.target.value) })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="reserve-tokens" label={t("settingsConfig.reserveTokens")} description={t("settingsConfig.reserveTokensDesc")} scope="Native OMP">
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 32 }}>
                        <input
                          type="number"
                          style={{ ...nativeInputStyle, maxWidth: 110 }}
                          value={nativeSettings?.compaction?.reserveTokens === null ? "" : (nativeSettings?.compaction?.reserveTokens ?? "")}
                          min={0}
                          max={1000000}
                          step={1024}
                          placeholder={t("settingsConfig.reserveTokensDefault")}
                          aria-label={t("settingsConfig.reserveTokens")}
                          onChange={(e) => {
                            const text = e.target.value;
                            if (text === "") {
                              patchSection("compaction", { reserveTokens: null });
                            } else {
                              patchSection("compaction", { reserveTokens: Number(text) });
                            }
                          }}
                        />
                      </div>
                    </NativeSetting>
                    <NativeSetting searchId="threshold-tokens" label={t("settingsConfig.thresholdTokens")} description={t("settingsConfig.thresholdTokensDesc")} scope="Native OMP">
                      <div style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 32 }}>
                        <input
                          type="number"
                          style={{ ...nativeInputStyle, maxWidth: 110 }}
                          value={nativeSettings?.compaction?.thresholdTokens === null ? "" : (nativeSettings?.compaction?.thresholdTokens ?? "")}
                          min={-1}
                          max={1000000}
                          step={1024}
                          placeholder={t("settingsConfig.thresholdTokensDefault")}
                          aria-label={t("settingsConfig.thresholdTokens")}
                          onChange={(e) => {
                            const text = e.target.value;
                            if (text === "") {
                              patchSection("compaction", { thresholdTokens: -1 });
                            } else {
                              patchSection("compaction", { thresholdTokens: Number(text) });
                            }
                          }}
                        />
                      </div>
                    </NativeSetting>
                    <NativeSetting searchId="remote-endpoint" label={t("settingsConfig.remoteEndpoint")} description={t("settingsConfig.remoteEndpointDesc")} scope="Native OMP">
                      <input
                        type="text"
                        style={nativeInputStyle}
                        value={nativeSettings?.compaction?.remoteEndpoint ?? ""}
                        placeholder="https://…"
                        aria-label={t("settingsConfig.remoteEndpoint")}
                        onChange={(e) => {
                          const text = e.target.value;
                          patchSection("compaction", { remoteEndpoint: text ? text : null });
                        }}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="v2-retained-budget" label={t("settingsConfig.v2RetainedMessageBudget")} description={t("settingsConfig.v2RetainedMessageBudgetDesc")} scope="Native OMP">
                      <input
                        type="number"
                        style={nativeInputStyle}
                        value={nativeSettings?.compaction?.v2RetainedMessageBudget ?? 64000}
                        min={0}
                        max={1000000}
                        step={1024}
                        aria-label={t("settingsConfig.v2RetainedMessageBudget")}
                        onChange={(e) => patchSection("compaction", { v2RetainedMessageBudget: Number(e.target.value) })}
                      />
                    </NativeSetting>
                  </div>
                </section>

                {/* Advisor Section */}
                <section style={{ display: "flex", flexDirection: "column", gap: 10, borderTop: "1px solid var(--border)", paddingTop: 18, width: "100%" }}>
                  <div className="settings-section-title" style={{ fontSize: 13.5, fontWeight: 600, margin: 0 }}>{t("settingsConfig.advisor")}</div>
                  <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12.5, lineHeight: 1.45 }}>{t("settingsConfig.advisorDesc")}</p>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 4, width: "100%" }}>
                    <NativeSetting searchId="advisor-enabled" label={t("settingsConfig.advisorEnabled")} description={t("settingsConfig.advisorEnabledDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.advisor?.enabled ?? false}
                        onChange={(checked) => patchSection("advisor", { enabled: checked })}
                      />
                    </NativeSetting>
                  </div>
                </section>

                {/* Memory & Auto-Learn Section */}
                <section style={{ display: "flex", flexDirection: "column", gap: 10, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
                  <div style={{ fontSize: "calc(13px * var(--ui-font-scale-lg, 1))", fontWeight: 600 }}>{t("settingsConfig.memoryAutoLearn")}</div>
                  <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>{t("settingsConfig.memoryAutoLearnDesc")}</p>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                    <NativeSetting searchId="memory-backend" label={t("settingsConfig.memoryBackend")} description={t("settingsConfig.memoryBackendDesc")} scope="Native OMP">
                      <ThemedSelect
                        style={nativeSelectStyle}
                        value={nativeSettings?.memory?.backend ?? "mnemopi"}
                        onChange={(nextValue) => patchSection("memory", { backend: nextValue as NonNullable<NativeSettings["memory"]>["backend"] })}
                        options={[
                          { value: "off", label: t("settingsConfig.memoryBackendOff") },
                          { value: "local", label: t("settingsConfig.memoryBackendLocal") },
                          { value: "mnemopi", label: t("settingsConfig.memoryBackendMnemopi") },
                          { value: "hindsight", label: t("settingsConfig.memoryBackendHindsight") },
                        ]}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="enable-auto-learn" label={t("settingsConfig.enableAutoLearn")} description={t("settingsConfig.enableAutoLearnDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.autolearn?.enabled ?? true}
                        onChange={(checked) => patchSection("autolearn", { enabled: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="private-capture-turn" label={t("settingsConfig.privateCaptureTurn")} description={t("settingsConfig.privateCaptureTurnDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.autolearn?.autoContinue ?? true}
                        onChange={(checked) => patchSection("autolearn", { autoContinue: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="memory-scope" label={t("settingsConfig.memoryScope")} description={t("settingsConfig.memoryScopeDesc")} scope="Native OMP">
                      <ThemedSelect
                        style={nativeSelectStyle}
                        value={nativeSettings?.mnemopi?.scoping ?? "per-project"}
                        onChange={(nextValue) => patchSection("mnemopi", { scoping: nextValue as NonNullable<NativeSettings["mnemopi"]>["scoping"] })}
                        options={[
                          { value: "per-project", label: t("settingsConfig.memoryScopePerProject") },
                          { value: "per-project-tagged", label: t("settingsConfig.memoryScopePerProjectTagged") },
                          { value: "global", label: t("settingsConfig.memoryScopeGlobal") },
                        ]}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="recall-on-session-start" label={t("settingsConfig.recallOnSessionStart")} description={t("settingsConfig.recallOnSessionStartDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.mnemopi?.autoRecall ?? true}
                        onChange={(checked) => patchSection("mnemopi", { autoRecall: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="retain-completed-turns" label={t("settingsConfig.retainCompletedTurns")} description={t("settingsConfig.retainCompletedTurnsDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.mnemopi?.autoRetain ?? true}
                        onChange={(checked) => patchSection("mnemopi", { autoRetain: checked })}
                      />
                    </NativeSetting>
                  </div>
                </section>

                {/* Retry Section */}
                <section style={{ display: "flex", flexDirection: "column", gap: 10, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
                  <div style={{ fontSize: "calc(13px * var(--ui-font-scale-lg, 1))", fontWeight: 600 }}>{t("settingsConfig.automaticRetry")}</div>
                  <p style={{ margin: 0, color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>{t("settingsConfig.automaticRetryDesc")}</p>
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                    <NativeSetting searchId="automatic-retry" label={t("settingsConfig.retryToggle")} description={t("settingsConfig.retryToggleDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.retry?.enabled ?? true}
                        onChange={(checked) => patchSection("retry", { enabled: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="max-attempts" label={t("settingsConfig.maxAttempts")} description={t("settingsConfig.maxAttemptsDesc")} scope="Native OMP">
                      <ThemedSelect
                        style={nativeSelectStyle}
                        value={String(nativeSettings?.retry?.maxRetries ?? 2)}
                        onChange={(nextValue) => patchSection("retry", { maxRetries: Number(nextValue) })}
                        options={[0, 1, 2, 3, 4, 5].map((n) => (({ value: n, label: n })))}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="model-fallback" label={t("settingsConfig.modelFallback")} description={t("settingsConfig.modelFallbackDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.retry?.modelFallback ?? false}
                        onChange={(checked) => patchSection("retry", { modelFallback: checked })}
                      />
                    </NativeSetting>
                  </div>
                </section>

                {/* OMP internal settings: feature toggles, goal knob, advanced */}
                <NativeExtrasSetting
                  settings={nativeSettings ?? {}}
                  loading={nativeSettingsLoading}
                  error={nativeSettingsError}
                  onPatch={(patch) => patchSettings(patch)}
                  onPatchSection={(key, patch) => patchSection(key as never, patch as never)}
                />
              </div>
            )}

            {/* EXTENSIONS & TOOLS TAB (MCP, SKILLS, PLUGINS) */}
            {currentTab === "mcp" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-mcp" aria-labelledby="settings-tab-mcp" style={{ display: currentTab === "mcp" ? "flex" : "none", flexDirection: "column", padding: 20, gap: 16 }}>
                <div>
                  <h3 style={{ fontSize: "calc(14px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: 0 }}>{t("settingsConfig.extensionsTools")}</h3>
                  <p style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{t("settingsConfig.extensionsToolsDesc")}</p>
                  {cwd && (!remoteHost || cluster) && <button type="button" className="settings-back ui-focus-ring" onClick={() => handleSelectTab("skills")}>{t("skillsConfig.title")}</button>}
                </div>
                {cwd && (!remoteHost || cluster) && (
                  <div style={{ display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                    <NativeSetting searchId="load-project-mcp-servers" label={t("settingsConfig.loadProjectMcp")} description={t("settingsConfig.loadProjectMcpDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.mcp?.enableProjectConfig ?? true}
                        onChange={(checked) => patchSection("mcp", { enableProjectConfig: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="render-mcp-markdown" label={t("settingsConfig.renderMcpMarkdown")} description={t("settingsConfig.renderMcpMarkdownDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.mcp?.renderMarkdownResults ?? true}
                        onChange={(checked) => patchSection("mcp", { renderMarkdownResults: checked })}
                      />
                    </NativeSetting>
                    <NativeSetting searchId="mcp-resource-updates" label={t("settingsConfig.mcpResourceUpdates")} description={t("settingsConfig.mcpResourceUpdatesDesc")} scope="Native OMP">
                      <ToggleSwitch
                        checked={nativeSettings?.mcp?.notifications ?? false}
                        onChange={(checked) => patchSection("mcp", { notifications: checked })}
                      />
                    </NativeSetting>
                  </div>
                )}
                {panelsUnavailable ? remoteUnavailable : <McpConfig key={panelCwd ?? ""} cwd={panelCwd} sessionId={sessionId} liveOnly={remoteHost} />}
                {!cwd && <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 12 }}>{t("settingsConfig.selectWorkspaceForMcp")}</p>}
              </div>
            )}

            {/* SKILLS SUB-PANEL CONTRACT MATCH */}
            {cwd && currentTab === "skills" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-skills" aria-labelledby="settings-tab-mcp" style={{ display: currentTab === "skills" ? "flex" : "none", flexDirection: "column" }}>
                {panelsUnavailable ? remoteUnavailable : <SkillsConfig embedded cwd={panelCwd} onClose={onClose} />}
              </div>
            )}

            {/* PLUGINS SUB-PANEL CONTRACT MATCH */}
            {cwd && currentTab === "plugins" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-plugins" aria-labelledby="settings-tab-plugins" style={{ display: currentTab === "plugins" ? "flex" : "none", flexDirection: "column" }}>
                {panelsUnavailable ? remoteUnavailable : <PluginsConfig embedded cwd={panelCwd} sessionId={panelSessionId} onClose={onClose} onReloaded={onPluginsReloaded} />}
              </div>
            )}

            {/* SKILL HUB TAB */}
            {currentTab === "skill-hub" && (
              <div className="settings-panel-inner"
                role="tabpanel"
                id="settings-panel-skill-hub"
                aria-labelledby="settings-tab-skill-hub"
                style={{
                  display: currentTab === "skill-hub" ? "flex" : "none",
                  flexDirection: "column",
                  padding: 20,
                  width: "100%",
                  maxWidth: "100%",
                  boxSizing: "border-box",
                  minWidth: 0,
                  overflowX: "hidden",
                }}
              >
                <SkillHubPanel api={skillHubApi} cwd={cwd ?? undefined} />
              </div>
            )}

            {/* AGENTS TAB */}
            {currentTab === "agents" && (
              <div className="settings-panel-inner"
                role="tabpanel"
                id="settings-panel-agents"
                aria-labelledby="settings-tab-agents"
                style={{
                  display: currentTab === "agents" ? "flex" : "none",
                  flexDirection: "column",
                  padding: 20,
                  gap: 16,
                  ...(highlightId && ["agent-roster", "agent-model", "agent-tools"].includes(highlightId)
                    ? { border: "1px solid var(--accent)", boxShadow: "0 0 0 2px var(--accent)" }
                    : {}),
                }}
              >
                <div>
                  <h3 style={{ fontSize: "calc(14px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: 0 }}>{t("settingsConfig.agentsTitle")}</h3>
                  <p style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>
                    {t("settingsConfig.agentsDesc")}
                  </p>
                </div>
                {panelsUnavailable ? remoteUnavailable : <AgentsConfig cwd={panelCwd} userOnly={remoteHost} />}
              </div>
            )}

            {/* HOSTS TAB */}
            {currentTab === "hosts" && (
              <div role="tabpanel" id="settings-panel-hosts" aria-labelledby="settings-tab-hosts" className="settings-panel-inner" style={{ padding: isMobile ? "16px 14px 32px" : "32px 24px 64px", gap: 16 }}>
                <div style={{ marginBottom: 4 }}>
                  <h2 className="display-serif" style={{ fontSize: 22, fontWeight: 600, margin: 0, color: "var(--text)", letterSpacing: "-0.01em" }}>{t("hostsConfig.title")}</h2>
                </div>
                <HostsConfig />
              </div>
            )}

            {/* OMP NATIVE SETTINGS TAB (schema-driven, via omp CLI) */}
            {currentTab === "native" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-native" aria-labelledby="settings-tab-native" style={{ display: "flex", flexDirection: "column", flex: "1 1 0", minHeight: 0 }}>
                <NativeSettingsPanel onOpenStandalone={() => setNativeWindowOpen(true)} />
                {nativeWindowOpen && <NativeSettingsPanel standalone onClose={() => setNativeWindowOpen(false)} />}
              </div>
            )}

            {/* NOTIFICATIONS TAB */}
            {currentTab === "notifications" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-notifications" aria-labelledby="settings-tab-notifications" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
                <div>
                  <h3 style={{ fontSize: "calc(14px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: 0 }}>{t("notifications.title")}</h3>
                  <p style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{t("notifications.subtitle")}</p>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 10, width: "100%" }}>
                  <NotificationSettingsPanel />
                </div>
              </div>
            )}

            {/* SYSTEM TAB */}
            {currentTab === "system" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-system" aria-labelledby="settings-tab-system" style={{ padding: 20, display: "flex", flexDirection: "column", gap: 18 }}>
                <div>
                  <h3 style={{ fontSize: "calc(14px * var(--ui-font-scale-lg, 1))", fontWeight: 600, margin: 0 }}>{t("settingsConfig.systemUpdates")}</h3>
                  <p style={{ margin: "4px 0 0", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)" }}>{t("settingsConfig.systemUpdatesDescription")}</p>
                </div>


                <AutoResumeSessionsSetting />

                <AgentToolsSetting />

                <AgentToolChainDepthSetting />

                <GithubWritesSetting />

                <GithubActionsPermissionsSetting />

                <UploadRetentionSetting />

                <AgentEnvSetting cluster={cluster} />



              </div>
            )}

            {/* DIAGNOSTICS & RECOVERY TAB */}
            {currentTab === "diagnostics" && (
              <div className="settings-panel-inner"
                role="tabpanel"
                id="settings-panel-diagnostics"
                aria-labelledby="settings-tab-diagnostics"
                style={{
                  padding: 24,
                  display: "flex",
                  flexDirection: "column",
                  gap: 16,
                  width: "100%",
                }}
              >
                <div>
                  <h3 style={{ fontSize: "calc(16px * var(--ui-font-scale-lg, 1))", fontWeight: 700, margin: 0, color: "var(--text)" }}>System Diagnostics & Recovery Center</h3>
                  <p style={{ margin: "4px 0 0", color: "var(--text-muted)", fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))", lineHeight: 1.5 }}>
                    Monitor the OMP engine, session storage, network proxy, and system resources in one place, with one-click recovery and quick path location.
                  </p>
                </div>
                <BackendDiagnosticsBody variant="full" />
                <div style={{ fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)", lineHeight: 1.5, marginTop: 4 }}>
                  Diagnostics run entirely on the local loopback and never collect prompts, conversation context, or API keys; recovery actions are safe and controlled, targeting only the child processes this service manages.
                </div>
              </div>
            )}

            {/* REMOTE ACCESS TAB */}
            {currentTab === "remote" && (
              <div className="settings-panel-inner" role="tabpanel" id="settings-panel-remote" aria-labelledby="settings-tab-remote" style={{ display: currentTab === "remote" ? "flex" : "none", flexDirection: "column", padding: 20, gap: 16 }}>
                <RemoteAccessSetting />
              </div>
            )}
              </div>
            </SettingsHighlightContext.Provider>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
