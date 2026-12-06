"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import dynamic from "@/lib/dynamic";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { useSidebarHistory } from "@/hooks/useSidebarHistory";
import { useNavigationHistory } from "@/hooks/useNavigationHistory";
import { isMacPlatform, navigateShortcutHint, NAVIGATION_HISTORY_MAX_ENTRIES } from "@/lib/navigation-history";
import { useMobileSidebarGestures } from "@/hooks/useMobileSidebarGestures";
import { ConfirmDialog } from "./ui/field";
import { SessionSidebar } from "./SessionSidebar";
import type { SearchMatchTarget } from "./SessionSearchMatches";
import { BackendHealthBanner } from "./BackendDiagnostics";
import { Tooltip, TooltipProvider } from "./ui/primitives";
import { ToastProvider } from "./ui/toast";
import { toast } from "./ui/toast";
import { notificationHistory, useUnreadNotificationCount } from "@/lib/notification-history";
import { ThemedSelect } from "./ui/primitives";
import { ChatWindow } from "./ChatWindow";
import { SessionTabs, type SessionTab } from "./SessionTabs";
import { useConnectionDiagnosticsEnabled } from "@/lib/connection-diagnostics-prefs";
import { ConnectionDiagnosticsPanel } from "./ConnectionDiagnostics";
import { NotificationBell } from "./NotificationBell";
import { TabBar, type Tab } from "./TabBar";
import { BranchNavigator } from "./BranchNavigator";
import { SessionLoading } from "./SessionLoading";
import { WorkspaceState } from "./WorkspaceState";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { Check, ChevronDown, Folder, GitBranch, GitFork, History, LocateFixed, Menu, Moon, MoreHorizontal, PanelLeft, PanelRight, Plus, ScrollText, Search, Server, Sun, TerminalSquare, Upload, Wand2, X } from "lucide-react";
import { ThemePicker } from "./ThemePicker";
import { DesktopUpdateBanner } from "./DesktopUpdateBanner";
import { OmpSetupWizard } from "./OmpSetupWizard";
import { TerminalTabs } from "./terminal/TerminalTabs";
import { RightWorkbench, type WorkbenchView } from "./panels/RightWorkbench";
import { PanelErrorBoundary } from "./panels/PanelErrorBoundary";
import { WorktreesPanel } from "./WorktreesPanel";
import type { WorktreeContext } from "./SessionSidebar";
import { AgentsPanel } from "./agents/AgentsPanel";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer";
import { SubagentDetailPanel } from "./agents/SubagentDetailPanel";
import { useTheme } from "@/hooks/useTheme";
import { translate, useI18n } from "@/lib/i18n";
import { formatApiError } from "@/lib/i18n/api-error";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useGitWorkspace } from "@/hooks/useGitWorkspace";
import { copyText } from "@/lib/clipboard";
import { getFileName, joinFilePath } from "@/lib/file-paths";
import { setFrameDragGuard } from "@/lib/drag-frames";
import { parseTitleCard } from "@/lib/title-card";
import { TitleCardBadge } from "./TitleCardBadge";
import { normalizeLocalPath } from "@/lib/file-links";
import type { WorkspaceFileSource } from "@/lib/workspace-types";
import { buildAtMentionText, buildFileAtMentionsText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import { findSessionTarget, getInitialNavigation, initialSessionMatches, sameSessionTarget, sessionNavigationUrl } from "@/lib/initial-navigation";
import type { SubagentInfo } from "@/lib/subagent-types";
import { agentLinkTarget } from "@/lib/agent-links";
import { comparableProjectPath } from "@/lib/comparable-path";
import { showBrowserNotification } from "@/lib/browser-notifications";
import { foldedHostProjectKey, hostProjectKey, LOCAL_HOST_ID, remoteHostId, projectIdentity, projectTargetId } from "@/lib/project-ordering";
import { isClusterTarget } from "@/lib/hosts/cluster";
import { useHostRows } from "@/hooks/useHostRows";
import { LocalDaemonBanner } from "./LocalDaemonBanner";
import { hostName } from "./host-status";
import { useNotifications } from "@/hooks/useNotifications";
import type { CrossSessionHostToolCall, ManagedProject, SessionInfo, SessionTreeNode } from "@/lib/types";
import type { ChatInputHandle } from "./ChatInput";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { runHostTool } from "@/hooks/useAgentSession";
import { sendAgentCommand } from "@/lib/agent-client";
import { clearDraft } from "@/lib/draft-store";
import { openEventStream } from "@/lib/event-stream";
import { randomUUID } from "@/lib/random-uuid";
import type { SettingsTab } from "./SettingsTabs";
import { SETTINGS_CATEGORIES, getNormalizedActive } from "./SettingsTabs";
import { SettingsConfig } from "./SettingsConfig";

import { ArchiveBrowser } from "./ArchiveBrowser";
import { GitGraphModal } from "./GitGraphModal";
import { UpdateNoticeDialog } from "./UpdateNoticeDialog";
import { UsageDashboardModal } from "./usage/UsageDashboardModal";
import { getSeenStartedAt, isUpdateNoticeEnabled, markSeenStartedAt } from "@/lib/update-notice";
import { publishSessionsChanged } from "@/lib/session-change-bus";
import { removeBootSkeleton } from "@/lib/boot-skeleton";
// The settings shell is part of the app bundle so opening it does not fetch or compile a modal chunk. The file viewer remains on demand.
const FileViewer = dynamic(() => import("./FileViewer").then((m) => m.FileViewer), {
  loading: () => <PanelLoadingFallback />,
});

// Resizable desktop sidebar: the width is stored on the container as the
// --sidebar-width CSS variable (globals.css) and persisted between sessions.
const SIDEBAR_WIDTH_STORAGE_KEY = "omp-web:sidebar-width";
const TOOL_CALLS_COLLAPSED_STORAGE_KEY = "omp-web:tool-calls-collapsed";
const HIDE_TOOL_ACTIVITY_STORAGE_KEY = "omp-web:hide-tool-activity";
const GOAL_TOKEN_BUDGET_STORAGE_KEY = "omp-web:goal-token-budget";
const NEVER_FOLD_ACTIVITY_STORAGE_KEY = "omp-web:never-fold-activity";
const SHOW_TOOL_CALLS_UNFOLDED_STORAGE_KEY = "omp-web:show-tool-calls-unfolded";
const OPEN_URL_AUTOMATICALLY_STORAGE_KEY = "omp-web:open-url-automatically";
const THINKING_DISPLAY_MODE_STORAGE_KEY = "omp-web:thinking-display-mode";
const EXTENDED_THINKING_BLOCK_STORAGE_KEY = "omp-web:extended-thinking-block";
const EXTENDED_BLOCKS_STORAGE_KEY = "omp-web:extended-detail-blocks";
const SESSION_INFO_BUTTON_STORAGE_KEY = "omp-web:session-info-button";
const JUMP_TO_BOTTOM_BUTTON_STORAGE_KEY = "omp-web:jump-to-bottom-button";
const TOOL_OUTPUT_CAP_STORAGE_KEY = "omp-web:tool-output-cap";
const THINKING_AUTO_FOLLOW_STORAGE_KEY = "omp-web:thinking-auto-follow";
const MESSAGE_ACTIONS_VISIBLE_STORAGE_KEY = "omp-web:message-actions-visible";
const TOOL_INPUT_EXPANDED_STORAGE_KEY = "omp-web:tool-input-expanded";
const MESSAGE_TIME_FORMAT_STORAGE_KEY = "omp-web:message-time-format";
const PANELS_SWAPPED_STORAGE_KEY = "omp-web:panels-swapped";
const GIT_STATS_PLACEMENT_STORAGE_KEY = "omp-web:git-stats-placement";
const WORKSPACE_GIT_GRAPH_STORAGE_KEY = "omp-web:workspace-git-graph-button";
const WORKSPACE_BUTTONS_MODE_STORAGE_KEY = "omp-web:workspace-buttons-mode";
const HUB_BAR_LAYOUT_STORAGE_KEY = "omp-web:hub-bar-layout";
const LIVE_STATUS_PLACEMENT_STORAGE_KEY = "omp-web:live-status-placement";
const HUB_BARS_VISIBLE_STORAGE_KEY = "omp-web:hub-bars-visible";
const COMPOSER_ACCENT_BG_STORAGE_KEY = "omp-web:composer-accent-bg";
const CONTEXT_RING_MOBILE_STORAGE_KEY = "omp-web:context-ring-mobile";
export type MessageTimeFormat = "24h" | "ampm";
export type GitStatsPlacement = "inline" | "second" | "hidden";
/** The GitGraph button on a sidebar workspace row: shown for folders that answer
 *  they are a Git repository (default), shown for every workspace, or never. */
export type WorkspaceGitGraphButton = "auto" | "always" | "hidden";
/** The action buttons on a sidebar workspace row (GitGraph, New session, Pin,
 *  More actions): revealed while the row is hovered (default, like the session
 *  rows' actions), or always visible. Devices without hover always show them. */
export type WorkspaceButtonsMode = "hover" | "always";
export type HubBarLayout = "stack" | "row";
export type LiveStatusPlacement = "bar" | "inline";
export type ComposerAccentBg = "off" | "dimmed" | "themed";
export type ContextRingMobilePlacement = "composer" | "topbar" | "hidden";
export type HubBarsVisibility = { git: boolean; tasks: boolean; subagents: boolean };
export type ThinkingDisplayMode = "auto" | "collapsed" | "expanded";
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 720;
const RIGHT_PANEL_MIN_WIDTH = 220;
/** Fallback ceiling for SSR / no-window passes. On a live desktop viewport the
 *  resizable ceiling is viewport-aware (see `clampRightPanelWidth`). */
const RIGHT_PANEL_MAX_WIDTH = 880;
/** Chat column pixels the widest workbench must leave visible — mirrors the
 *  container's CSS `max-width: calc(100vw - 220px)` backstop. */
const RIGHT_PANEL_VIEWPORT_RESERVE = 220;
const RIGHT_PANEL_DEFAULT_WIDTH = 480;
const SIDEBAR_DEFAULT_WIDTH = 260;
/** Final folder name of a project path, portable across / and \ separators. */
function projectLabel(projectPath: string): string {
  const trimmed = projectPath.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}
function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}
function clampRightPanelWidth(width: number): number {
  // Viewport-aware ceiling: the workbench may grow until only the reserve is
  // left of the chat column, mirroring the container CSS max-width backstop.
  const max = typeof window === "undefined"
    ? RIGHT_PANEL_MAX_WIDTH
    : Math.max(RIGHT_PANEL_MIN_WIDTH, window.innerWidth - RIGHT_PANEL_VIEWPORT_RESERVE);
  return Math.min(max, Math.max(RIGHT_PANEL_MIN_WIDTH, Math.round(width)));
}
function loadSidebarWidth(): number {
  if (typeof window === "undefined") return SIDEBAR_DEFAULT_WIDTH;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    const width = raw ? Number(raw) : NaN;
    return Number.isFinite(width) ? clampSidebarWidth(width) : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

const SETTINGS_TAB_STORAGE_KEY = "omp-web:settings-tab";
/** Last active Settings tab (persisted so Settings reopens on the tab the
 *  user left it on). Falls back to "general" when nothing is stored. */
function loadPersistedSettingsTab(): SettingsTab {
  if (typeof window === "undefined") return "general";
  try {
    const raw = window.localStorage.getItem(SETTINGS_TAB_STORAGE_KEY);
    if (raw && SETTINGS_CATEGORIES.some((c) => c.id === raw)) return raw as SettingsTab;
  } catch {
    /* ignore storage quota / privacy-mode errors */
  }
  return "general";
}
const CommandPalette = dynamic(() => import("./CommandPalette").then((m) => m.CommandPalette));

function PanelLoadingFallback() {
  const { t } = useI18n();
  // The same animated letter-build + glow trail the session load shows, so
  // the pre-session frame and "Loading session" read as one continuous
  // loading story (the old skeleton card preceded it as a different style).
  return <SessionLoading label={t("appShell.loading")} />;
}

function UpdateToast({ currentVersion, availableVersion, command, onOpenSettings }: {
  currentVersion: string | null | undefined;
  availableVersion: string;
  command: string;
  onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  return (
    <>
      <div>{t("appShell.updateVersion", { current: currentVersion ?? "?", available: availableVersion })}</div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label={t("appShell.updateOpenSettings")}
          style={{ padding: "3px 9px", border: "1px solid var(--accent)", borderRadius: "var(--radius-control)", background: "var(--accent)", color: "var(--bg)", cursor: "pointer", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", fontWeight: 600 }}
        >
          {command}
        </button>
      </div>
    </>
  );
}

function UpdateToastTitle() {
  const { t } = useI18n();
  return t("appShell.appUpdateAvailable");
}
const SESSION_TABS_STORAGE_KEY = "omp-web:session-tabs";

/** Tabs the user left open, restored across reloads; validated, never trusted blindly. */
function loadSessionTabs(): SessionTab[] {
  try {
    const raw = window.localStorage.getItem(SESSION_TABS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is SessionTab => typeof entry === "object" && entry !== null
      && typeof (entry as SessionTab).id === "string" && (entry as SessionTab).id.length > 0
      && ((entry as SessionTab).hostId === undefined || typeof (entry as SessionTab).hostId === "string"));
  } catch {
    return [];
  }
}


type SessionCopyField = "file" | "id";
type AutoNameStatus =
  | { kind: "idle" }
  | { kind: "naming" }
  | { kind: "success" }
  | { kind: "error"; message: string };

export function AppShell({ appName }: { appName: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [initialNavigation] = useState(() => getInitialNavigation(searchParams));
  const { isDark, preference, toggleTheme } = useTheme();
  const { t, locale } = useI18n();
  const isMobile = useIsMobile();
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  const currentNavigation = useMemo(() => getInitialNavigation(searchParams), [searchParams]);
  const childId = selectedSession && initialSessionMatches(selectedSession, currentNavigation) ? currentNavigation.subagentId : undefined;
  const [roster, setRoster] = useState<{ parent: SessionInfo; agents: SubagentInfo[]; shape: string } | null>(null);
  const onSubagentsChange = useCallback((agents: SubagentInfo[] | null) => {
    setSubagents(agents);
    // null = the chat unmounted (hook cleanup): keep the last roster, the
    // Agents panel still shows the run's children and history rehydrates it.
    if (!agents || !selectedSession) return;
    const shape = agents.map((agent) => `${agent.id}:${agent.status}:${agent.source}`).join();
    setRoster((prev) => prev?.parent === selectedSession && prev.shape === shape ? prev : { parent: selectedSession, agents, shape });
  }, [selectedSession]);
  const openChild = useMemo(() => childId
    ? agentLinkTarget([childId], roster && selectedSession && sameSessionTarget(roster.parent, selectedSession) ? roster.agents : [])
    : undefined, [childId, roster, selectedSession]);
  // Sessions opened in tabs above the chat: every visited session joins, in
  // visit order; closing a tab only forgets it here, never deletes it.
  const [openSessionTabs, setOpenSessionTabs] = useState<SessionTab[]>(() => loadSessionTabs());
  useEffect(() => {
    try {
      window.localStorage.setItem(SESSION_TABS_STORAGE_KEY, JSON.stringify(openSessionTabs));
    } catch {
      // Tabs still work for this page load without persistence.
    }
  }, [openSessionTabs]);
  useEffect(() => {
    const id = selectedSession?.id;
    if (!id) return;
    const hostId = selectedSession?.hostId;
    setOpenSessionTabs((prev) => {
      if (prev.some((tab) => tab.id === id && (tab.hostId ?? "local") === (hostId ?? "local"))) return prev;
      return [...prev, { id, ...(hostId ? { hostId } : {}) }];
    });
  }, [selectedSession?.id, selectedSession?.hostId]);
  // The transient identity belongs to one intentional new chat, not one request attempt.
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  // Host of newSessionCwd; undefined is this machine. Every host-aware state
  // here uses that form (see remoteHostId).
  const [newSessionHostId, setNewSessionHostId] = useState<string | undefined>(undefined);
  const [newSessionCreation, setNewSessionCreation] = useState<{ id?: string; initialization?: string }>({});
  const newSessionCreationId = newSessionCreation.id;
  const handleNewSessionInitialization = useCallback((initialization: string) => {
    setNewSessionCreation((current) => current.id === newSessionCreationId && current.initialization === undefined ? { ...current, initialization } : current);
  }, [newSessionCreationId]);
  const [newSessionPoolProject, setNewSessionPoolProject] = useState<ManagedProject | null>(null);
  const [workspaceOptions, setWorkspaceOptions] = useState<{ projects: ManagedProject[]; selectedProject: string | null; cwd: string | null; hostId: string }>({ projects: [], selectedProject: null, cwd: null, hostId: LOCAL_HOST_ID });
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectHostId, setAddProjectHostId] = useState<string>(LOCAL_HOST_ID);
  const openAddProject = useCallback((open: boolean, hostId: string = LOCAL_HOST_ID) => {
    setAddProjectHostId(hostId);
    setAddProjectOpen(open);
  }, []);
  const { hosts, pools, poolsLoaded } = useHostRows();
  const handleWorkspaceOptionsChange = useCallback((projects: ManagedProject[], selectedProject: string | null, cwd: string | null, hostId: string) => {
    setWorkspaceOptions({ projects, selectedProject, cwd, hostId });
  }, []);
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  const [explorerRefreshing, setExplorerRefreshing] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab | null>(null);
  // Persist the active Settings tab so Settings reopens on the tab the user
  // left it on. Only the non-null (open) value is stored.
  useEffect(() => {
    if (settingsTab === null) return;
    try {
      window.localStorage.setItem(SETTINGS_TAB_STORAGE_KEY, getNormalizedActive(settingsTab));
    } catch {
      /* ignore storage quota / privacy-mode errors */
    }
  }, [settingsTab]);
  const [archiveBrowserOpen, setArchiveBrowserOpen] = useState(false);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileSidebarReady, setMobileSidebarReady] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    if (typeof window === "undefined") return SIDEBAR_DEFAULT_WIDTH;
    return loadSidebarWidth();
  });
  // Whether the active workspace is a git repository, probed by useGitWorkspace
  // below once the cwd is known (`gitWorkspace === null` keeps the GitGraph
  // button disabled until the probe answers, so a fresh load never lights it up
  // for a non-repo workspace).
  // The git-graph bottom panel's host state: the panel is always docked,
  // so AppShell tracks only open/closed plus the layout mirror of its
  // expanded state (owned by the panel, see onExpandedChange below).
  // Layout mirrors of the docked panels' expanded states, owned here so the
  // surrounding flex column can give a maximized panel the whole workspace.
  const [gitGraphPanelExpanded, setGitGraphPanelExpanded] = useState(false);
  const [terminalMaximized, setTerminalMaximized] = useState(false);
  const [toolCallsDefaultCollapsed, setToolCallsDefaultCollapsed] = useState(true);
  // "Hide tool activity while working" — fold a running turn's tool activity
  // into Process details rows, like finished turns do (on by default).
  const [hideToolActivity, setHideToolActivity] = useState(true);
  const [showGoalTokenBudget, setShowGoalTokenBudget] = useState(false);
  const [openUrlAutomatically, setOpenUrlAutomatically] = useState(false);
  const [thinkingDisplayMode, setThinkingDisplayMode] = useState<ThinkingDisplayMode>("auto");
  const [extendedThinkingBlock, setExtendedThinkingBlock] = useState(false);
  const [neverFoldActivity, setNeverFoldActivity] = useState(false);
  const [showToolCallsUnfolded, setShowToolCallsUnfolded] = useState(false);
  const [hideThinkingBlock, setHideThinkingBlock] = useState(false);
  // Global omp `advisor.enabled`: brand-new chats start with Advisor on.
  const [advisorDefault, setAdvisorDefault] = useState(false);
  useEffect(() => {
    // omp's own setting, so the transcript hides thinking when the TUI does.
    // Re-read on focus: the TUI or another tab may have changed it.
    const load = () => {
      fetch("/api/omp-settings")
        .then((response) => (response.ok ? response.json() : null))
        .then((data: { settings?: { hideThinkingBlock?: boolean; advisor?: { enabled?: boolean } } } | null) => { if (data) { setHideThinkingBlock(data.settings?.hideThinkingBlock === true); setAdvisorDefault(data.settings?.advisor?.enabled === true); } })
        .catch(() => {});
    };
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);
  const [extendedBlocks, setExtendedBlocks] = useState(false);
  // Session Info button below the composer (Interface & Behavior switch).
  // Absent or corrupt stored values keep the button visible.
  const [sessionInfoButtonVisible, setSessionInfoButtonVisible] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      return window.localStorage.getItem(SESSION_INFO_BUTTON_STORAGE_KEY) !== "false";
    } catch {
      return true;
    }
  });
  // Jump-to-bottom button above the composer (Interface & Behavior switch).
  // Absent or corrupt stored values keep the button visible.
  const [showJumpToBottomButton, setShowJumpToBottomButton] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      return window.localStorage.getItem(JUMP_TO_BOTTOM_BUTTON_STORAGE_KEY) !== "false";
    } catch {
      return true;
    }
  });
  // Git change stats placement in the sidebar workspace name row (Interface
  // & Behavior select). The legacy boolean key maps "false" → "hidden";
  // absent or corrupt stored values keep the stats visible (inline).
  const [gitStatsPlacement, setGitStatsPlacement] = useState<GitStatsPlacement>(() => {
    if (typeof window === "undefined") return "inline";
    try {
      const raw = window.localStorage.getItem(GIT_STATS_PLACEMENT_STORAGE_KEY);
      if (raw === "inline" || raw === "second" || raw === "hidden") return raw;
      return window.localStorage.getItem("omp-web:session-git-stats") === "false" ? "hidden" : "inline";
    } catch {
      return "inline";
    }
  });
  // The GitGraph button on a sidebar workspace row (Interface & Behavior
  // select). "auto" is the historical behavior — the row probes the folder
  // through the owning host and shows the button while that answer says Git —
  // "always" ignores the answer (a folder whose host is offline keeps its
  // button) and "hidden" drops the button and the probe entirely.
  const [workspaceGitGraphButton, setWorkspaceGitGraphButton] = useState<WorkspaceGitGraphButton>(() => {
    if (typeof window === "undefined") return "auto";
    try {
      const raw = window.localStorage.getItem(WORKSPACE_GIT_GRAPH_STORAGE_KEY);
      return raw === "always" || raw === "hidden" ? raw : "auto";
    } catch {
      return "auto";
    }
  });
  // The workspace row's buttons (GitGraph / New session / Pin / More actions):
  // hidden until the row is hovered (the CSS hook on <html data-workspace-buttons-mode>),
  // or always shown - the pick for touch devices and anyone who prefers visible chrome.
  const [workspaceButtonsMode, setWorkspaceButtonsMode] = useState<WorkspaceButtonsMode>(() => {
    if (typeof window === "undefined") return "hover";
    try {
      return window.localStorage.getItem(WORKSPACE_BUTTONS_MODE_STORAGE_KEY) === "always" ? "always" : "hover";
    } catch {
      return "hover";
    }
  });
  // Context info ring placement on phone screen sizes (Interface & Behavior
  // select): the ring portals to the top bar (default, port of upstream
  // 3c1e8449), stays in the composer like desktop, or is hidden entirely.
  // Desktop always keeps the ring in the composer; the setting is inert there.
  const [contextRingMobile, setContextRingMobile] = useState<ContextRingMobilePlacement>(() => {
    if (typeof window === "undefined") return "topbar";
    try {
      const raw = window.localStorage.getItem(CONTEXT_RING_MOBILE_STORAGE_KEY);
      if (raw === "composer" || raw === "topbar" || raw === "hidden") return raw;
      return "topbar";
    } catch {
      return "topbar";
    }
  });
  // Composer hub bar stacking: "stack" (vertical column, default) or "row"
  // (compact bars in one horizontal row; an expanded bar moves above the row).
  const [hubBarLayout, setHubBarLayout] = useState<HubBarLayout>(() => {
    if (typeof window === "undefined") return "stack";
    try {
      return window.localStorage.getItem(HUB_BAR_LAYOUT_STORAGE_KEY) === "row" ? "row" : "stack";
    } catch {
      return "stack";
    }
  });
  // Live session status placement (Interface & Behavior): "bar" (default)
  // merges the transient status into the Tasks/Subagents hub bar headers;
  // "inline" keeps the classic standalone bouncing O-M-P line.
  const [liveStatusPlacement, setLiveStatusPlacement] = useState<LiveStatusPlacement>(() => {
    if (typeof window === "undefined") return "bar";
    try {
      return window.localStorage.getItem(LIVE_STATUS_PLACEMENT_STORAGE_KEY) === "inline" ? "inline" : "bar";
    } catch {
      return "bar";
    }
  });
  // Per-bar visibility for the composer hub bars (Interface & Behavior
  // checkboxes). Absent or corrupt stored values keep all bars visible.
  const [hubBarsVisible, setHubBarsVisible] = useState<HubBarsVisibility>(() => {
    if (typeof window === "undefined") return { git: true, tasks: true, subagents: true };
    try {
      const raw = window.localStorage.getItem(HUB_BARS_VISIBLE_STORAGE_KEY);
      if (!raw) return { git: true, tasks: true, subagents: true };
      const parsed = JSON.parse(raw) as Partial<HubBarsVisibility> | null;
      return {
        git: parsed?.git !== false,
        tasks: parsed?.tasks !== false,
        subagents: parsed?.subagents !== false,
      };
    } catch {
      return { git: true, tasks: true, subagents: true };
    }
  });
  // Composer shell background secondary color (Interface & Behavior select).
  // "off" = plain page background (default), "dimmed" = panel background,
  // "themed" = subtle accent tint. The legacy switch stored "true" for the
  // old on state, which maps to "themed"; absent or corrupt values keep "off".
  const [composerAccentBg, setComposerAccentBg] = useState<ComposerAccentBg>(() => {
    if (typeof window === "undefined") return "off";
    try {
      const raw = window.localStorage.getItem(COMPOSER_ACCENT_BG_STORAGE_KEY);
      if (raw === "dimmed" || raw === "themed") return raw;
      if (raw === "true") return "themed";
      return "off";
    } catch {
      return "off";
    }
  });
  // Cap expanded tool-call output at a fixed height (Interface & Behavior
  // switch). Defaults to on; an absent/corrupt stored value keeps the cap.
  const [toolOutputCapEnabled, setToolOutputCapEnabled] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      return window.localStorage.getItem(TOOL_OUTPUT_CAP_STORAGE_KEY) !== "false";
    } catch {
      return true;
    }
  });
  // Auto-follow (bottom-pinned scroll) for streaming thinking blocks (Interface
  // & Behavior switch). Only meaningful while "Limit tool output height" is on —
  // the capped body is the only scrollable thinking surface. Defaults to on; an
  // absent/corrupt stored value keeps follow enabled.
  const [thinkingAutoFollowEnabled, setThinkingAutoFollowEnabled] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      return window.localStorage.getItem(THINKING_AUTO_FOLLOW_STORAGE_KEY) !== "false";
    } catch {
      return true;
    }
  });
  // Message action buttons (copy / fork / edit) under messages (Interface &
  // Behavior switch). Absent or corrupt stored values keep the buttons visible.
  const [messageActionsVisible, setMessageActionsVisible] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      return window.localStorage.getItem(MESSAGE_ACTIONS_VISIBLE_STORAGE_KEY) !== "false";
    } catch {
      return true;
    }
  });
  // Full tool-call input (Interface & Behavior switch). Off by default: each row
  // shows its command line and the "Show full input" control, and an absent or
  // corrupt stored value keeps that collapsed default.
  const [toolInputExpanded, setToolInputExpanded] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(TOOL_INPUT_EXPANDED_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  // Message timestamp format: 24h (default) or 12h AM/PM. Absent or corrupt
  // stored values keep the 24-hour default.
  const [messageTimeFormat, setMessageTimeFormat] = useState<MessageTimeFormat>(() => {
    if (typeof window === "undefined") return "24h";
    try {
      return window.localStorage.getItem(MESSAGE_TIME_FORMAT_STORAGE_KEY) === "ampm" ? "ampm" : "24h";
    } catch {
      return "24h";
    }
  });
  // Swap the left/right docked panels: the session sidebar moves to the right,
  // the file workbench to the left (desktop only; mobile is an overlay).
  const [panelsSwapped, setPanelsSwapped] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(PANELS_SWAPPED_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  // Desktop only: on mobile the panels are overlays, so swapping is a no-op.
  const panelsSwappedActive = panelsSwapped && !isMobile;
  const [sidebarResizing, setSidebarResizing] = useState(false);
  // Right workbench rail width, user-adjustable via the drag handle on its
  // left edge (mirrors the sidebar resize). Persisted to
  // "omp-right-panel-width"; the load clamps into the min/max bounds.
  const [rightPanelWidth, setRightPanelWidth] = useState<number>(() => {
    if (typeof window === "undefined") return RIGHT_PANEL_DEFAULT_WIDTH;
    try {
      const raw = localStorage.getItem("omp-right-panel-width");
      const parsed = raw ? Number(raw) : RIGHT_PANEL_DEFAULT_WIDTH;
      return Number.isFinite(parsed) ? clampRightPanelWidth(parsed) : RIGHT_PANEL_DEFAULT_WIDTH;
    } catch {
      return RIGHT_PANEL_DEFAULT_WIDTH;
    }
  });
  // Live subagent roster lifted from the active ChatWindow (session-scoped).
  const [subagents, setSubagents] = useState<SubagentInfo[] | null>(null);
  const [selectedSubagent, setSelectedSubagent] = useState<SubagentInfo | null>(null);
  useEffect(() => {
    // A transcript belongs to one parent session. Never leave a detail view
    // pointing at the previous session while the sidebar selection changes.
    setSelectedSubagent(null);
  }, [selectedSession?.id, newSessionCwd]);

  // Active drag handlers so an unmount mid-drag can detach them.
  const sidebarResizeHandlersRef = useRef<{ onMove: (ev: MouseEvent) => void; onUp: () => void } | null>(null);
  // DOM element + live width during a drag (see handleSidebarResizeStart).
  const sidebarContainerRef = useRef<HTMLDivElement>(null);
  const pendingSidebarWidthRef = useRef<number>(SIDEBAR_DEFAULT_WIDTH);
  const rightPanelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // T1.3: first interactive frame mounted → shell_mounted stage for the
    // desktop startup timeline (no-op in plain browsers).
    (window as { ompWebDesktop?: { startupStage?: (stage: string) => void } }).ompWebDesktop?.startupStage?.("shell_mounted");
    try {
      setToolCallsDefaultCollapsed(window.localStorage.getItem(TOOL_CALLS_COLLAPSED_STORAGE_KEY) !== "false");
      setHideToolActivity(window.localStorage.getItem(HIDE_TOOL_ACTIVITY_STORAGE_KEY) !== "false");
      setShowGoalTokenBudget(window.localStorage.getItem(GOAL_TOKEN_BUDGET_STORAGE_KEY) === "true");
      setNeverFoldActivity(window.localStorage.getItem(NEVER_FOLD_ACTIVITY_STORAGE_KEY) === "true");
      setShowToolCallsUnfolded(window.localStorage.getItem(SHOW_TOOL_CALLS_UNFOLDED_STORAGE_KEY) === "true");

    } catch {
      // Keep the compact default when storage is unavailable.
    }
    try {
      setOpenUrlAutomatically(window.localStorage.getItem(OPEN_URL_AUTOMATICALLY_STORAGE_KEY) === "true");
    } catch {
      // Keep the default when storage is unavailable.
    }
    try {
      const savedThinkingMode = window.localStorage.getItem(THINKING_DISPLAY_MODE_STORAGE_KEY);
      if (savedThinkingMode === "collapsed" || savedThinkingMode === "expanded" || savedThinkingMode === "auto") {
        setThinkingDisplayMode(savedThinkingMode);
      }
    } catch {
      // Keep the auto default when storage is unavailable.
    }
    try {
      setExtendedThinkingBlock(window.localStorage.getItem(EXTENDED_THINKING_BLOCK_STORAGE_KEY) === "true");
      setExtendedBlocks(window.localStorage.getItem(EXTENDED_BLOCKS_STORAGE_KEY) === "true");
    } catch {
      // Keep the compact defaults when storage is unavailable.
    }
  }, []);
  // Interface & Behavior switches: full-width thinking/tool detail rows and
  // uncapped expanded Interrupted/Compaction blocks (CSS hooks on <html>).
  useEffect(() => {
    document.documentElement.dataset.extendedThinking = String(extendedThinkingBlock);
  }, [extendedThinkingBlock]);
  useEffect(() => {
    document.documentElement.dataset.extendedBlocks = String(extendedBlocks);
  }, [extendedBlocks]);
  useEffect(() => {
    document.documentElement.dataset.toolOutputCap = String(toolOutputCapEnabled);
  }, [toolOutputCapEnabled]);
  useEffect(() => {
    document.documentElement.dataset.workspaceButtonsMode = workspaceButtonsMode;
  }, [workspaceButtonsMode]);
  const handleToolCallsDefaultCollapsedChange = useCallback((collapsed: boolean) => {
    setToolCallsDefaultCollapsed(collapsed);
    try {
      window.localStorage.setItem(TOOL_CALLS_COLLAPSED_STORAGE_KEY, String(collapsed));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleHideToolActivityChange = useCallback((hide: boolean) => {
    setHideToolActivity(hide);
    try {
      window.localStorage.setItem(HIDE_TOOL_ACTIVITY_STORAGE_KEY, String(hide));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleNeverFoldActivityChange = useCallback((never: boolean) => {
    setNeverFoldActivity(never);
    try {
      window.localStorage.setItem(NEVER_FOLD_ACTIVITY_STORAGE_KEY, String(never));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleShowToolCallsUnfoldedChange = useCallback((show: boolean) => {
    setShowToolCallsUnfolded(show);
    try {
      window.localStorage.setItem(SHOW_TOOL_CALLS_UNFOLDED_STORAGE_KEY, String(show));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleShowGoalTokenBudgetChange = useCallback((show: boolean) => {
    setShowGoalTokenBudget(show);
    try {
      window.localStorage.setItem(GOAL_TOKEN_BUDGET_STORAGE_KEY, String(show));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleOpenUrlAutomaticallyChange = useCallback((enabled: boolean) => {
    setOpenUrlAutomatically(enabled);
    try {
      window.localStorage.setItem(OPEN_URL_AUTOMATICALLY_STORAGE_KEY, String(enabled));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleThinkingDisplayModeChange = useCallback((mode: ThinkingDisplayMode) => {
    setThinkingDisplayMode(mode);
    try {
      window.localStorage.setItem(THINKING_DISPLAY_MODE_STORAGE_KEY, mode);
    } catch {}
  }, []);
  const handleExtendedThinkingBlockChange = useCallback((enabled: boolean) => {
    setExtendedThinkingBlock(enabled);
    try {
      window.localStorage.setItem(EXTENDED_THINKING_BLOCK_STORAGE_KEY, String(enabled));
    } catch {}
  }, []);
  const handleExtendedBlocksChange = useCallback((enabled: boolean) => {
    setExtendedBlocks(enabled);
    try {
      window.localStorage.setItem(EXTENDED_BLOCKS_STORAGE_KEY, String(enabled));
    } catch {}
  }, []);
  const handleSessionInfoButtonChange = useCallback((visible: boolean) => {
    setSessionInfoButtonVisible(visible);
    try {
      window.localStorage.setItem(SESSION_INFO_BUTTON_STORAGE_KEY, String(visible));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleShowJumpToBottomButtonChange = useCallback((visible: boolean) => {
    setShowJumpToBottomButton(visible);
    try {
      window.localStorage.setItem(JUMP_TO_BOTTOM_BUTTON_STORAGE_KEY, String(visible));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleGitStatsPlacementChange = useCallback((placement: GitStatsPlacement) => {
    setGitStatsPlacement(placement);
    try {
      window.localStorage.setItem(GIT_STATS_PLACEMENT_STORAGE_KEY, placement);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleWorkspaceGitGraphButtonChange = useCallback((mode: WorkspaceGitGraphButton) => {
    setWorkspaceGitGraphButton(mode);
    try {
      window.localStorage.setItem(WORKSPACE_GIT_GRAPH_STORAGE_KEY, mode);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleWorkspaceButtonsModeChange = useCallback((mode: WorkspaceButtonsMode) => {
    setWorkspaceButtonsMode(mode);
    try {
      window.localStorage.setItem(WORKSPACE_BUTTONS_MODE_STORAGE_KEY, mode);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleContextRingMobileChange = useCallback((placement: ContextRingMobilePlacement) => {
    setContextRingMobile(placement);
    try {
      window.localStorage.setItem(CONTEXT_RING_MOBILE_STORAGE_KEY, placement);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleToolOutputCapChange = useCallback((enabled: boolean) => {
    setToolOutputCapEnabled(enabled);
    try {
      window.localStorage.setItem(TOOL_OUTPUT_CAP_STORAGE_KEY, String(enabled));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleThinkingAutoFollowChange = useCallback((enabled: boolean) => {
    setThinkingAutoFollowEnabled(enabled);
    try {
      window.localStorage.setItem(THINKING_AUTO_FOLLOW_STORAGE_KEY, String(enabled));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleMessageActionsVisibleChange = useCallback((visible: boolean) => {
    setMessageActionsVisible(visible);
    try {
      window.localStorage.setItem(MESSAGE_ACTIONS_VISIBLE_STORAGE_KEY, String(visible));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleToolInputExpandedChange = useCallback((enabled: boolean) => {
    setToolInputExpanded(enabled);
    try {
      window.localStorage.setItem(TOOL_INPUT_EXPANDED_STORAGE_KEY, String(enabled));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleMessageTimeFormatChange = useCallback((format: MessageTimeFormat) => {
    setMessageTimeFormat(format);
    try {
      window.localStorage.setItem(MESSAGE_TIME_FORMAT_STORAGE_KEY, format);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handlePanelsSwappedChange = useCallback((swapped: boolean) => {
    setPanelsSwapped(swapped);
    try {
      window.localStorage.setItem(PANELS_SWAPPED_STORAGE_KEY, String(swapped));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleHubBarLayoutChange = useCallback((layout: HubBarLayout) => {
    setHubBarLayout(layout);
    try {
      window.localStorage.setItem(HUB_BAR_LAYOUT_STORAGE_KEY, layout);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleLiveStatusPlacementChange = useCallback((placement: LiveStatusPlacement) => {
    setLiveStatusPlacement(placement);
    try {
      window.localStorage.setItem(LIVE_STATUS_PLACEMENT_STORAGE_KEY, placement);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleComposerAccentBgChange = useCallback((mode: ComposerAccentBg) => {
    setComposerAccentBg(mode);
    try {
      window.localStorage.setItem(COMPOSER_ACCENT_BG_STORAGE_KEY, mode);
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  const handleHubBarsVisibleChange = useCallback((next: HubBarsVisibility) => {
    setHubBarsVisible(next);
    try {
      window.localStorage.setItem(HUB_BARS_VISIBLE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // The preference still applies for this page load.
    }
  }, []);
  // Persist the committed width (after each change; skipped mid-drag, then
  // written once the drag ends). The first run is skipped so the mount-time
  // default cannot overwrite the stored width before it is loaded.
  const sidebarWidthMountedRef = useRef(false);
  useEffect(() => {
    if (!sidebarWidthMountedRef.current) {
      sidebarWidthMountedRef.current = true;
      return;
    }
    if (sidebarResizing) return;
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidth));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [sidebarWidth, sidebarResizing]);
  const [appUpdateAvailable, setAppUpdateAvailable] = useState(false);
  const [ompMissing, setOmpMissing] = useState(false);
  const [ompMissingDismissed, setOmpMissingDismissed] = useState(false);
  const [ompSetupOpen, setOmpSetupOpen] = useState(false);
  const [startedNoticeVisible, setStartedNoticeVisible] = useState(false);
  const [ompVersion, setOmpVersion] = useState<string | null>(null);
  // True when the current server boot was a rebuild (new bundle deployed + restarted),
  // so the start notice shows "OmpWeb updated" with a Refresh button.
  const [startedNoticeIsUpdate, setStartedNoticeIsUpdate] = useState(false);
  // On mobile the sidebar is an overlay drawer; hide it by default so the chat
  // is visible on load. Runs once the breakpoint resolves after hydration.
  useEffect(() => {
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);
  useEffect(() => {
    setMobileSidebarReady(true);
  }, []);
  // Pause continuous animations when the browser tab is hidden to conserve power
  useEffect(() => {
    if (typeof document === "undefined") return;
    const updateVisibility = () => {
      document.documentElement.setAttribute("data-hidden", document.hidden ? "true" : "false");
    };
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);
  // Chrome does not blur a focused descendant when a subtree becomes
  // aria-hidden + inert (e.g. tapping a session button closes the mobile
  // drawer), which leaves focus trapped where assistive tech cannot see it.
  // Blur synchronously in the same commit so the AX tree never observes a
  // focused element inside the hidden sidebar.
  useLayoutEffect(() => {
    if (sidebarOpen || !mobileSidebarReady) return;
    const container = sidebarContainerRef.current;
    const active = document.activeElement;
    if (container && active instanceof HTMLElement && container.contains(active)) {
      active.blur();
    }
  }, [sidebarOpen, mobileSidebarReady]);
  // Detect a missing omp runtime once at startup so the UI can prompt the
  // install command instead of failing on the first AI request.
  useEffect(() => {
    void fetch("/api/omp-version")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { version?: string | null } | null) => {
        const version = data?.version ?? null;
        setOmpVersion(version);
        const missing = !version;
        setOmpMissing(missing);
        setOmpSetupOpen(missing);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/app-update", { signal: controller.signal })
      .then((response) => response.ok ? response.json() : null)
      .then((data: { currentVersion?: string; availableVersion?: string | null; updateAvailable?: boolean; updateCommand?: string; startedAt?: number; updated?: boolean } | null) => {
        setAppUpdateAvailable(Boolean(data?.updateAvailable));
        setStartedNoticeIsUpdate(Boolean(data?.updated));
        // "OmpWeb started" notice: shown once per server boot (boot epoch from
        // /api/app-update) so a rebuild/restart always surfaces the running
        // Omp version. The latch is per browser tab; a new boot epoch
        // re-arms it.
        const startedAt = typeof data?.startedAt === "number" ? data.startedAt : 0;
        if (startedAt && isUpdateNoticeEnabled() && getSeenStartedAt() !== startedAt) {
          setStartedNoticeIsUpdate(Boolean(data?.updated));
          setStartedNoticeVisible(true);
          lastNoticeBootRef.current = startedAt;
          markSeenStartedAt(startedAt);
        }
        if (!data?.updateAvailable || !data.availableVersion) return;
        const cmd = data.updateCommand || "npm install -g @Splinterjke/ompweb";
        let toastId: string | null = null;
        toastId = toast.info(
          <UpdateToastTitle />,
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}><UpdateToast currentVersion={data.currentVersion} availableVersion={data.availableVersion} command={cmd} onOpenSettings={() => { setSettingsTab("system"); if (toastId) toast.close(toastId); }} /></div>,
          { variant: "update", id: `app-update:${data.availableVersion}` },
        );
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  const chatInputRef = useRef<ChatInputHandle | null>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  // Mobile top-bar slot the session information ring portals into (ChatInput
  // renders the control here when the chat is open on a phone).
  const [sessionInfoContainer, setSessionInfoContainer] = useState<HTMLDivElement | null>(null);

  // Branch navigator state — populated by ChatWindow via onBranchDataChange
  const [branchTree, setBranchTree] = useState<SessionTreeNode[]>([]);
  const [branchActiveLeafId, setBranchActiveLeafId] = useState<string | null>(null);
  const branchLeafChangeFnRef = useRef<((leafId: string | null) => void) | null>(null);

  const handleBranchDataChange = useCallback((tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void) => {
    setBranchTree(tree);
    setBranchActiveLeafId(activeLeafId);
    branchLeafChangeFnRef.current = onLeafChange;
  }, []);
  const handleBranchLeafChange = useCallback((leafId: string | null) => {
    branchLeafChangeFnRef.current?.(leafId);
  }, []);

  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [systemPromptLoading, setSystemPromptLoading] = useState(false);
  const systemPromptLoaderRef = useRef<(() => Promise<void>) | null>(null);
  const systemPromptLoadIdRef = useRef(0);
  const systemBtnRef = useRef<HTMLButtonElement>(null);
  const [gitGraphOpen, setGitGraphOpen] = useState(false);
  // Workspace whose GitGraph is open. Null = the active workspace (top-panel
  // button / default). Set by a per-workspace "Open GitGraph" button in the
  // sidebar so the modal shows that workspace's graph, not the active one.
  const [gitGraphCwd, setGitGraphCwd] = useState<string | null>(null);
  const handleOpenGitGraph = useCallback((cwd?: string | null) => {
    setGitGraphCwd(cwd ?? null);
    setGitGraphOpen(true);
  }, []);
  // Top-bar / mobile-menu GitGraph button: a toggle — pressing it again
  // closes the docked panel (the panel's own X still closes through
  // onOpenChange).
  const handleToggleGitGraph = useCallback(() => {
    setGitGraphOpen((open) => {
      if (open) setGitGraphCwd(null);
      return !open;
    });
  }, []);

  const handleSystemPromptChange = useCallback((prompt: string | null) => {
    setSystemPrompt(prompt);
    setSystemPromptLoading(false);
  }, []);

  const handleSystemPromptLoaderChange = useCallback((loader: (() => Promise<void>) | null) => {
    systemPromptLoadIdRef.current += 1;
    systemPromptLoaderRef.current = loader;
    setSystemPromptLoading(false);
  }, []);

  // Session stats (tokens + cost) — populated by ChatWindow, displayed in top bar
  const [sessionStats, setSessionStats] = useState<SessionStatsInfo | null>(null);
  const [autoNameStatus, setAutoNameStatus] = useState<AutoNameStatus>({ kind: "idle" });
  const autoNameTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Last title produced by the generate-title wand, handed to the sidebar's
  // optimistic-rename overlay so the row updates immediately instead of
  // racing omp's on-disk title write (the overlay drops itself once the
  // fetched list agrees). The nonce re-applies a second generate.
  const [wandTitleRename, setWandTitleRename] = useState<{ id: string; name: string; nonce: number } | null>(null);
  // The selected chat's busy flag (mirrored by ChatWindow): generating a title
  // runs omp's `/rename`, a prompt run that can never execute beside a turn in
  // flight, so the wand disables — with an explanatory tooltip — while busy.
  const [selectedSessionBusy, setSelectedSessionBusy] = useState(false);
  const handleBusyChange = useCallback((busy: boolean) => setSelectedSessionBusy(busy), []);
  const activeSelectedSessionId = selectedSession?.id ?? null;
  const activeSelectedSessionHostId = selectedSession?.hostId;
  const activeSessionIdRef = useRef<string | null>(activeSelectedSessionId);
  const activeSessionTargetRef = useRef<{ id: string; hostId?: string } | null>(
    activeSelectedSessionId ? { id: activeSelectedSessionId, hostId: activeSelectedSessionHostId } : null,
  );
  const activeSettingsTabRef = useRef(settingsTab);
  const childIdRef = useRef(childId);
  const archiveRetryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(archiveRetryTimerRef.current), []);
  useLayoutEffect(() => {
    activeSessionIdRef.current = activeSelectedSessionId;
    activeSessionTargetRef.current = activeSelectedSessionId ? { id: activeSelectedSessionId, hostId: activeSelectedSessionHostId } : null;
    activeSettingsTabRef.current = settingsTab;
    childIdRef.current = childId;
  }, [activeSelectedSessionId, activeSelectedSessionHostId, settingsTab, childId]);
  const handleSessionStatsChange = useCallback((stats: SessionStatsInfo | null) => {
    setSessionStats(stats);
  }, []);
  const [copiedSessionField, setCopiedSessionField] = useState<SessionCopyField | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopySessionField = useCallback((field: SessionCopyField, value: string) => {
    void copyText(value).then(() => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setCopiedSessionField(field);
      sessionCopyTimerRef.current = setTimeout(() => setCopiedSessionField(null), 1400);
    });
  }, []);

  useEffect(() => {
    return () => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    };
  }, []);


  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"branches" | "system" | null>(null);
  const [topPanelPos, setTopPanelPos] = useState<{ top: number; left: number; width: number } | null>(null);
  // Mobile top-bar overflow popover (⋮): the utility and session controls
  // the desktop bar shows inline live behind this menu on phone sizes.
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const toggleTopPanel = useCallback((panel: "branches" | "system") => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel((cur) => cur === panel ? null : panel);
  }, [isMobile]);

  const handleSystemPromptToggle = useCallback(() => {
    const opening = activeTopPanel !== "system";
    toggleTopPanel("system");
    if (!opening || systemPromptLoading || systemPrompt !== null) return;

    const load = systemPromptLoaderRef.current;
    if (!load) return;
    const loadId = ++systemPromptLoadIdRef.current;
    setSystemPromptLoading(true);
    void load().catch((error) => {
      console.error("Failed to load system prompt:", error);
    }).finally(() => {
      if (systemPromptLoadIdRef.current === loadId) setSystemPromptLoading(false);
    });
  }, [activeTopPanel, systemPrompt, systemPromptLoading, toggleTopPanel]);


  const handleSidebarToggle = useCallback(() => {
    if (isMobile) setActiveTopPanel(null);
    setSidebarOpen((open) => !open);
  }, [isMobile]);

  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, []);

  const changeSidebarWidth = useCallback((delta: number) => {
    setSidebarWidth((prev) => clampSidebarWidth(prev + delta));
  }, []);

  const handleSidebarResizeKey = useCallback((e: React.KeyboardEvent) => {
    // Swapped panels: the sidebar docks on the right, its inner edge is the
    // left one, so the arrows widen/narrow in opposite directions.
    const dir = panelsSwappedActive ? -1 : 1;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      changeSidebarWidth(-10 * dir);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      changeSidebarWidth(10 * dir);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      resetSidebarWidth();
    }
  }, [changeSidebarWidth, resetSidebarWidth, panelsSwappedActive]);

  const handleSidebarResizeStart = useCallback((e: React.MouseEvent) => {
    if (isMobile) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    setSidebarResizing(true);
    setFrameDragGuard(true);
    const onMove = (ev: MouseEvent) => {
      const next = clampSidebarWidth(startWidth + (panelsSwappedActive ? startX - ev.clientX : ev.clientX - startX));
      // Write the CSS variable straight to the DOM: the flex row follows the
      // pointer without re-rendering the whole AppShell on every mousemove.
      sidebarContainerRef.current?.style.setProperty("--sidebar-width", `${next}px`);
      pendingSidebarWidthRef.current = next;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      sidebarResizeHandlersRef.current = null;
      setSidebarResizing(false);
      // Commit the final width so state and the persisted value agree with
      // what the user actually dragged to.
      setSidebarWidth(pendingSidebarWidthRef.current);
      setFrameDragGuard(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    pendingSidebarWidthRef.current = startWidth;
    sidebarResizeHandlersRef.current = { onMove, onUp };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [isMobile, sidebarWidth, panelsSwappedActive]);
  // Right-panel rail resize: drag the handle on the panel's left edge. The
  // panel sits on the right, so a pointer moving LEFT widens it
  // (startWidth + (startX - clientX)).
  const rightPanelResizeHandlersRef = useRef<{ onMove: (ev: MouseEvent) => void; onUp: () => void } | null>(null);
  const pendingRightPanelWidthRef = useRef<number>(RIGHT_PANEL_DEFAULT_WIDTH);
  const [rightPanelResizing, setRightPanelResizing] = useState(false);

  const handleRightPanelResizeStart = useCallback((e: React.MouseEvent) => {
    if (isMobile) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = rightPanelWidth;
    setRightPanelResizing(true);
    setFrameDragGuard(true);
    const onMove = (ev: MouseEvent) => {
      const next = clampRightPanelWidth(startWidth + (panelsSwappedActive ? ev.clientX - startX : startX - ev.clientX));
      rightPanelRef.current?.style.setProperty("width", `${next}px`);
      pendingRightPanelWidthRef.current = next;
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      rightPanelResizeHandlersRef.current = null;
      setRightPanelResizing(false);
      setRightPanelWidth(pendingRightPanelWidthRef.current);
      setFrameDragGuard(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    pendingRightPanelWidthRef.current = startWidth;
    rightPanelResizeHandlersRef.current = { onMove, onUp };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [isMobile, rightPanelWidth, panelsSwappedActive]);
  const resetRightPanelWidth = useCallback(() => {
    setRightPanelWidth(RIGHT_PANEL_DEFAULT_WIDTH);
  }, []);

  const handleRightPanelResizeKey = useCallback((e: React.KeyboardEvent) => {
    // Swapped panels: the workbench docks on the left, so the arrow
    // directions that widen/narrow it are inverted.
    const dir = panelsSwappedActive ? -1 : 1;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setRightPanelWidth((prev) => clampRightPanelWidth(prev + 10 * dir));
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setRightPanelWidth((prev) => clampRightPanelWidth(prev - 10 * dir));
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      resetRightPanelWidth();
    }
  }, [resetRightPanelWidth, panelsSwappedActive]);
  // Persist the committed rail width (skipped mid-drag, written when the drag
  // ends). First run is skipped so the mount-time default can't overwrite a
  // stored width before it is loaded.
  const rightPanelWidthMountedRef = useRef(false);
  useEffect(() => {
    if (!rightPanelWidthMountedRef.current) {
      rightPanelWidthMountedRef.current = true;
      return;
    }
    if (rightPanelResizing) return;
    try {
      window.localStorage.setItem("omp-right-panel-width", String(rightPanelWidth));
    } catch {
      // ignore storage quota / privacy-mode errors
    }
  }, [rightPanelWidth, rightPanelResizing]);

  // If the app unmounts mid-drag, remove the window listeners and restore the
  // body cursor; otherwise the handlers leak and body stays cursor:col-resize.
  useEffect(() => () => {
    setFrameDragGuard(false);
    const handlers = sidebarResizeHandlersRef.current;
    if (!handlers) return;
    window.removeEventListener("mousemove", handlers.onMove);
    window.removeEventListener("mouseup", handlers.onUp);
    sidebarResizeHandlersRef.current = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);
  // Same mid-drag cleanup for the right-panel handle.
  useEffect(() => () => {
    const handlers = rightPanelResizeHandlersRef.current;
    if (!handlers) return;
    window.removeEventListener("mousemove", handlers.onMove);
    window.removeEventListener("mouseup", handlers.onUp);
    rightPanelResizeHandlersRef.current = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  useEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const update = () => {
      const rect = topBarRef.current!.getBoundingClientRect();
      setTopPanelPos({ top: rect.bottom, left: rect.left, width: rect.width });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(topBarRef.current);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [activeTopPanel]);

  // Dismiss the system/session dropdowns on outside click or Escape. The
  // Escape handler stops propagation so the global Esc (abort agent) does not
  // fire while a panel is open; clicks on the trigger buttons themselves are
  // ignored here — their onClick toggles the panel.
  useEffect(() => {
    // The branch panel manages its own outside-click and Escape dismissal.
    if (!activeTopPanel || activeTopPanel === "branches") return;
    const onPointerDown = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-top-panel]")) return;
      if (systemBtnRef.current?.contains(event.target as Node)) return;
      setActiveTopPanel(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setActiveTopPanel(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [activeTopPanel]);

  // Overflow popover dismissal: outside click or Escape. Clicks inside the
  // menu (including the embedded theme/language pickers, whose panels live
  // in the menu's DOM) keep it open; the opener button toggles itself.
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (event.target instanceof Element) {
        if (event.target.closest("[data-more-menu]")) return;
        if (moreBtnRef.current?.contains(event.target as Node)) return;
      }
      setMoreMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  // Right workbench owns Files, Agents, Browser and Side chat. Terminal remains
  // a dedicated bottom bar/drawer so its resize and PTY lifecycle stay clear.
  const [fileTabs, setFileTabs] = useState<Tab[]>([]);
  const [activeFileTabId, setActiveFileTabId] = useState<string | null>(null);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  // Intentional horizontal swipes open/close the mobile drawers (squashed
  // port of upstream 6e772b84…fb5f536a). The hook owns a document-level
  // touch stream and skips inputs, text selections, horizontal scrollers, and
  // open overlays ([data-top-panel]/[data-branch-panel]/dialogs).
  useMobileSidebarGestures({
    enabled: isMobile && mobileSidebarReady && !settingsTab,
    leftOpen: sidebarOpen,
    rightOpen: rightPanelOpen,
    onLeftOpenChange: setSidebarOpen,
    onRightOpenChange: setRightPanelOpen,
  });
  const [workbenchRequestedView, setWorkbenchRequestedView] = useState<{ view: WorkbenchView; nonce: number } | null>(null);
  // Notification center (port of upstream f645b6f6/f988972a, pivoted onto the
  // right workbench; upstream 351237d7): on desktop the top-bar bell's popover
  // carries the history with the unread badge; mobile keeps the workbench's
  // Notifications tab and badges the workbench toggle. Entries become read once
  // the user closes the popover or leaves the tab.
  const unreadNotifications = useUnreadNotificationCount();
  const [workbenchActiveView, setWorkbenchActiveView] = useState<WorkbenchView | null>(null);
  // Connection diagnostics opt-in (Settings → Session & Agent Behavior): off,
  // the workbench has no Connection view and drops any persisted one.
  const connectionDiagnosticsOn = useConnectionDiagnosticsEnabled();
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  // Settings replaces the top bar; the popover must not linger open there.
  useEffect(() => {
    if (settingsTab || isMobile) setNotificationsOpen(false);
  }, [settingsTab, isMobile]);
  const viewingNotifications = (notificationsOpen || (rightPanelOpen && workbenchActiveView === "notifications")) && !settingsTab;
  const wasViewingNotificationsRef = useRef(false);
  // Layout effect: marks read before a notification arriving after the close can join the list.
  useLayoutEffect(() => {
    if (wasViewingNotificationsRef.current && !viewingNotifications) notificationHistory.markAllRead();
    wasViewingNotificationsRef.current = viewingNotifications;
  }, [viewingNotifications]);
  // On desktop the bell is the unread shortcut; only mobile turns the workbench toggle into one.
  const opensNotifications = isMobile && unreadNotifications > 0 && !viewingNotifications;
  const panelOpenerLabel = opensNotifications
    ? t("appShell.showNotifications", { count: unreadNotifications })
    : rightPanelOpen ? t("appShell.hideFilePanel") : t("appShell.showFilePanel");
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalCwd, setTerminalCwd] = useState<string | null>(null);
  // A closed docked panel never carries a maximized layout into the next
  // open cycle.
  useEffect(() => {
    if (!gitGraphOpen) setGitGraphPanelExpanded(false);
  }, [gitGraphOpen]);
  useEffect(() => {
    if (!terminalOpen) setTerminalMaximized(false);
  }, [terminalOpen]);

  const toggleTerminalPanel = useCallback(() => {
    setTerminalCwd((current) => current ?? selectedSession?.cwd ?? null);
    setTerminalOpen((open) => !open);
  }, [selectedSession?.cwd]);

  // Keep the git-graph trigger on the chat side of the file viewer.  A
  // persisted width can be larger than the available viewport, so use the
  // same CSS clamp as the viewer instead of allowing the button to disappear
  // behind the preview panel.
  const rightPanelInset = rightPanelOpen && !isMobile
    ? `clamp(0px, ${rightPanelWidth}px, calc(100vw - ${RIGHT_PANEL_VIEWPORT_RESERVE}px))`
    : "0px";
  // One-shot request asking the explorer tab to expand + scroll to a file.
  const [revealTarget, setRevealTarget] = useState<{ path: string; hostId: string } | null>(null);
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [explorerGitCount, setExplorerGitCount] = useState(0);
  const [explorerIsRepo, setExplorerIsRepo] = useState(false);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);
  const handleExplorerGitStatus = useCallback((changedCount: number, isRepo: boolean) => {
    setExplorerGitCount(changedCount);
    setExplorerIsRepo(isRepo);
  }, []);

  // Same @mention format as the chat input's @ autocomplete, so the agent's
  // read tool resolves it the same way (it strips the @ prefix).
  const insertMention = useCallback((text: string) => {
    if (childId && selectedSession) router.replace(sessionNavigationUrl(selectedSession));
    chatInputRef.current?.insertText(text);
  }, [childId, selectedSession, router]);

  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    insertMention(buildAtMentionText(relativePath, isDir));
  }, [insertMention]);

  const handleAtMentions = useCallback((relativePaths: string[]) => {
    const mentions = buildFileAtMentionsText(relativePaths);
    if (mentions) insertMention(mentions);
  }, [insertMention]);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    insertMention(buildFileLineMentionText(relativePath, startLine, endLine));
  }, [insertMention]);

  const initialSessionId = initialNavigation.sessionId;
  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  const [activeHostId, setActiveHostId] = useState<string | undefined>(undefined);
  const [activePoolProject, setActivePoolProject] = useState<ManagedProject | null>(null);
  // Owned by the sidebar; rendered by the file panel's Worktrees tab.
  const [worktreeCtx, setWorktreeCtx] = useState<WorktreeContext | null>(null);
  // The boot gate stays closed until the sidebar has either restored a URL /
  // remembered session or conclusively found no session to restore.
  const [initialSessionRestored, setInitialSessionRestored] = useState(false);
  // The sidebar updates selectedCwd before invoking onSelectSession. Keep the
  // expected project as a token rather than a boolean: rapid clicks can emit
  // a stale cwd event first, and consuming a boolean there used to clear the
  // newly selected session and produce twitching/blank transcripts.
  const suppressCwdBumpRef = useRef<{ project: string; expiresAt: number } | null>(null);
  const armCwdSuppression = useCallback((project: string) => {
    suppressCwdBumpRef.current = { project: comparableProjectPath(project), expiresAt: Date.now() + 1500 };
  }, []);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd) return;

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    void fetch("/api/cwd/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd, hostId: initialNavigation.hostId }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string; code?: string };
        if (controller.signal.aborted) return;
        if (!response.ok || !data.cwd) {
          throw new Error(data.error || data.code ? formatApiError(data) : `HTTP ${response.status}`);
        }

        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        armCwdSuppression(data.cwd);
        setNewSessionCwd(data.cwd);
        setNewSessionHostId(remoteHostId(initialNavigation.hostId));
        setActiveCwd(data.cwd);
        setActiveHostId(remoteHostId(initialNavigation.hostId));
        setInitialCwdStatus("ready");
        setInitialSessionRestored(true);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setInitialCwdError(error instanceof Error ? error.message : String(error));
        setInitialCwdStatus("error");
        setInitialSessionRestored(true);
      });

    return () => controller.abort();
  }, [initialNavigation, armCwdSuppression]);

  const handleCwdChange = useCallback((cwd: string | null, projectRoot: string | null, hostId: string, project?: ManagedProject) => {
    setActivePoolProject(project?.poolId ? project : null);
    setActiveCwd(project?.poolId ? null : cwd);
    setActiveHostId(project?.poolId ? undefined : remoteHostId(hostId));
    if (project?.poolId) {
      if (selectedSession?.poolId === project.poolId && selectedSession.projectId === project.projectId) return;
      if (newSessionPoolProject?.poolId === project.poolId && newSessionPoolProject.projectId === project.projectId) return;
      setNewSessionPoolProject(project);
      setNewSessionCreation({ id: randomUUID() });
      setNewSessionCwd(null);
      setNewSessionHostId(undefined);
      setSelectedSession(null);
      setSessionKey((key) => key + 1);
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setSystemPromptLoading(false);
      setActiveTopPanel(null);
      router.replace("/");
      return;
    }
    // A standalone path is never a fallback for a pending pool placement.
    if (!cwd) return;
    // Leaving a pool project: the new chat re-targets to a plain folder.
    setNewSessionPoolProject(null);
    const newProject = projectRoot ?? cwd;
    const pendingCwd = suppressCwdBumpRef.current;
    if (pendingCwd) {
      if (Date.now() > pendingCwd.expiresAt) {
        suppressCwdBumpRef.current = null;
      } else if (pendingCwd.project === comparableProjectPath(newProject)) {
        suppressCwdBumpRef.current = null;
        return;
      } else {
        // This is an out-of-order event from the previous project. Do not
        // tear down the session selected by the user; wait for its matching
        // cwd event (or the short expiry above).
        return;
      }
    }
    // Worktrees of one repo share a project root. Moving the effective cwd
    // within the same project (e.g. switching worktree, or clicking a session
    // that lives in another worktree) must not close the open session.
    // Compare case-folded: the same folder can be spelled with different
    // casing (Windows/NTFS) between the session's projectRoot and the
    // sidebar's resolved project root.
    const sessionProject = selectedSession ? (selectedSession.projectRoot ?? selectedSession.cwd) : null;
    if (sessionProject && remoteHostId(selectedSession?.hostId) === remoteHostId(hostId) && comparableProjectPath(sessionProject) === comparableProjectPath(newProject)) {
      return;
    }
    // No session open: a workspace move (worktree switch, adding/removing a
    // project) re-targets the new-session composer to the new cwd instead of
    // tearing it down to an empty state.
    if (!selectedSession) {
      setNewSessionCwd((prev) => (prev && prev !== cwd ? cwd : prev));
      return;
    }
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    setSelectedSession(null);
    setNewSessionCwd(null);
    setNewSessionHostId(remoteHostId(hostId));
    setNewSessionCreation({ id: randomUUID() });
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setSystemPromptLoading(false);
    setActiveTopPanel(null);
    router.replace("/");
  }, [router, selectedSession, newSessionPoolProject]);

  // Fork fix: `setSelectedSession(session)` stores a SessionInfo without the
  // server-computed projectRoot, which the same-project check in
  // handleCwdChange relies on. Hydrate it from the session list so switching
  // worktrees right after creating a session doesn't close the chat.
  const hydrateSelectedSession = useCallback((sessionId: string, hostId?: string) => {
    const target = { id: sessionId, hostId };
    void fetch("/api/sessions")
      .then((r) => (r.ok ? (r.json() as Promise<{ sessions: SessionInfo[] }>) : null))
      .then((d) => {
        const full = findSessionTarget(d?.sessions ?? [], target);
        if (!full) return;
        setSelectedSession((prev) => (prev && sameSessionTarget(prev, target) && (!prev.projectRoot || prev.path === "") ? full : prev));
      })
      .catch(() => {});
  }, []);

  const handleSelectSession = useCallback((session: SessionInfo, isRestore = false, subagentId?: string) => {
    // Re-picking the already-open session (sidebar double-click, palette
    // re-select, notification click) must not bump sessionKey: that remounts
    // ChatWindow, reconnects SSE, and drops the mid-run streaming view.
    setSettingsTab(null);
    // Re-picking the current conversation still closes/rearms the drawer,
    // without remounting the chat or disturbing its draft.
    if (isMobile && !isRestore) {
      setSidebarOpen(false);
      if (!subagentId) requestAnimationFrame(() => chatInputRef.current?.focus());
    }
    if (!isRestore && selectedSession && sameSessionTarget(session, selectedSession)) {
      if (childId !== subagentId) {
        setActiveTopPanel(null);
        router.replace(sessionNavigationUrl(session, subagentId));
      }
      return;
    }
    setNewSessionCwd(null);
    setNewSessionPoolProject(null);
    setSelectedSession(session);
    setSessionKey((k) => k + 1);
    setSystemPrompt(null);
    setSystemPromptLoading(false);
    setInitialSessionRestored(true);
    // On mobile, collapse the overlay drawer so the chat is revealed after pick.
    if (isMobile && !isRestore) {
      setSidebarOpen(false);
      requestAnimationFrame(() => chatInputRef.current?.focus());
    }
    if (subagentId) setActiveTopPanel(null);
    if (isRestore) {
      // Suppress the redundant sessionKey bump that would come from the
      // onCwdChange effect firing after setSelectedCwd in the sidebar. We
      // arm the expected cwd (compared in handleCwdChange) rather than a
      // sticky flag so a missed notification can't suppress the next
      // genuine project switch.
      armCwdSuppression(session.cwd);
    }
    // The sidebar sets selectedCwd BEFORE calling onSelectSession, and its
    // change effect fires after this callback. Without suppressing it, a
    // cross-project click first selects the session, then handleCwdChange
    // clears the selection again ("clicking a session does nothing").
    armCwdSuppression(session.projectRoot ?? session.cwd);
    // Transient sessions (new/fork) lack projectRoot, which the
    // same-project check in handleCwdChange relies on — hydrate it so the
    // comparison cannot misfire and close the chat we just opened.
    hydrateSelectedSession(session.id);
    // Skip router.replace when restoring from the URL: the param is already correct.
    if (!isRestore) {
      router.replace(sessionNavigationUrl(session, subagentId));
    }
  }, [router, isMobile, selectedSession, childId, hydrateSelectedSession, armCwdSuppression]);

  const selectChild = useCallback((subagent: SubagentInfo | null) => {
    if (!selectedSession) return;
    setActiveTopPanel(null);
    setSettingsTab(null);
    if (isMobile) setSidebarOpen(false);
    router.replace(sessionNavigationUrl(selectedSession, subagent?.id));
  }, [selectedSession, isMobile, router]);

  // Close one session tab: forget it here only, never delete the session.
  // Closing the selected tab shows its neighbour (picked by SessionTabs), or
  // the empty state when it was the last tab.
  const handleCloseSessionTab = useCallback((tab: SessionTab, next: SessionInfo | null) => {
    setOpenSessionTabs((prev) => prev.filter((entry) => !(entry.id === tab.id && (entry.hostId ?? "local") === (tab.hostId ?? "local"))));
    if (next) handleSelectSession(next);
    else if (selectedSession?.id === tab.id) setSelectedSession(null);
  }, [handleSelectSession, selectedSession?.id]);

  const [usageDashboardOpen, setUsageDashboardOpen] = useState(false);
  const [usageDashboardTab, setUsageDashboardTab] = useState<"limits" | "models" | "projects" | "logs">("limits");

  const handleOpenSessionFromFile = useCallback((sessionFilePath: string) => {
    const filename = sessionFilePath.split("/").pop() ?? "";
    const match = /_([0-9a-fA-F-]+)\.jsonl$/.exec(filename);
    const sessionId = match ? match[1] : null;
    if (sessionId) {
      void fetch(`/api/sessions/${sessionId}`)
        .then((res) => (res.ok ? (res.json() as Promise<SessionInfo>) : null))
        .then((info) => {
          if (info) {
            handleSelectSession(info, false);
            setUsageDashboardOpen(false);
          }
        })
        .catch(() => {});
    }
  }, [handleSelectSession]);

  useEffect(() => {
    const handler = (e: Event) => {
      const custom = e as CustomEvent<{ tab?: "limits" | "models" | "projects" | "logs" }>;
      if (custom.detail?.tab) setUsageDashboardTab(custom.detail.tab);
      setUsageDashboardOpen(true);
    };
    window.addEventListener("omp-open-usage-dashboard", handler);
    return () => window.removeEventListener("omp-open-usage-dashboard", handler);
  }, []);

  const handleNewSession = useCallback((creationId: string, cwd: string | null, hostId?: string, project?: ManagedProject, initialization?: string) => {
    setSettingsTab(null);
    setSelectedSession(null);
    const target = project ?? (cwd === activeCwd ? activePoolProject : null);
    setNewSessionCreation({ id: creationId || randomUUID(), initialization });
    setNewSessionPoolProject(target?.poolId ? target : null);
    setNewSessionCwd(target?.poolId ? null : cwd);
    setNewSessionHostId(target?.poolId ? undefined : remoteHostId(hostId));
    setSessionKey((k) => k + 1);
    setBranchTree([]);
    setBranchActiveLeafId(null);
    setSystemPrompt(null);
    setSystemPromptLoading(false);
    setActiveTopPanel(null);
    if (isMobile) {
      setSidebarOpen(false);
      requestAnimationFrame(() => chatInputRef.current?.focus());
    }
    router.replace("/");
  }, [router, isMobile, activeCwd, activePoolProject]);

  // ---- In-app Navigate back / forward over visited chat views ----
  // Own stack, not the browser History API (that one belongs to the mobile
  // back-gesture/exit-guard machinery — see lib/navigation-history.ts).
  const navigationHistory = useNavigationHistory();
  const {
    record: recordNavigationView,
    peekBack: peekNavigationBack,
    peekForward: peekNavigationForward,
  } = navigationHistory;
  // Bumped by the recording effect on every view change. navigateInHistory
  // captures it across its await and bails if the user moved on meanwhile,
  // so a slow session-list fetch can never yank the chat out from under a
  // view the user just switched to.
  const navViewVersionRef = useRef(0);
  const navSessionId = selectedSession?.id ?? null;
  const navSessionCwd = selectedSession?.cwd ?? null;
  const navHostId = navSessionId ? remoteHostId(selectedSession?.hostId) : newSessionHostId;
  useEffect(() => {
    navViewVersionRef.current += 1;
    recordNavigationView({
      sessionId: navSessionId,
      ...(childId ? { subagentId: childId } : {}),
      cwd: navSessionId ? navSessionCwd : newSessionCwd,
      ...(navHostId ? { hostId: navHostId } : {}),
      ...(!navSessionId && newSessionPoolProject ? { poolId: newSessionPoolProject.poolId, projectId: newSessionPoolProject.projectId } : {}),
      ...(!navSessionId ? { creationId: newSessionCreationId } : {}),
      ...(!navSessionId && newSessionPoolProject && newSessionCreation.initialization ? { initialization: newSessionCreation.initialization } : {}),
    });
  }, [navSessionId, navSessionCwd, navHostId, childId, newSessionCwd, newSessionPoolProject, newSessionCreation, newSessionCreationId, recordNavigationView]);

  // Resolves a history entry's session id against the live list. `null`
  // means the id is gone (entry should be dropped); "unavailable" means the
  // list itself could not be fetched (keep the entry, abort this navigation).
  const fetchSessionForNavigation = useCallback(async (sessionId: string, hostId?: string): Promise<SessionInfo | null | "unavailable"> => {
    try {
      const res = await fetch(`/api/sessions?id=${encodeURIComponent(sessionId)}`);
      if (!res.ok) return "unavailable";
      const data = (await res.json()) as { sessions?: SessionInfo[] };
      return data.sessions?.find((session) => sameSessionTarget(session, { id: sessionId, hostId })) ?? null;
    } catch {
      return "unavailable";
    }
  }, []);

  const navigateInHistory = useCallback(async (direction: -1 | 1): Promise<void> => {
    // Dead entries (deleted sessions) are skipped, like browser history
    // skipping a dead slot; bound the loop by the stack's own cap.
    for (let attempt = 0; attempt <= NAVIGATION_HISTORY_MAX_ENTRIES; attempt++) {
      const entry = direction === -1 ? peekNavigationBack() : peekNavigationForward();
      // Nothing that way: stay put. An exhausted stack never falls through to
      // the browser's own back/forward — the keystroke is swallowed by the
      // keyboard layer, so the app can never be backed out of by accident.
      if (!entry) return;
      if (entry.sessionId === null) {
        if (direction === -1) navigationHistory.commitBack();
        else navigationHistory.commitForward();
        // Mobile: the workbench is full-width there, so a chat switch would
        // otherwise land behind it (see rightPanelOpen width in the render).
        if (isMobile) setRightPanelOpen(false);
        const project = entry.poolId ? workspaceOptions.projects.find((candidate) => candidate.poolId === entry.poolId && candidate.projectId === entry.projectId) : undefined;
        if (entry.poolId && !project) { toast.error(translate("errors.generic")); return; }
        handleNewSession(entry.creationId ?? randomUUID(), entry.cwd, entry.hostId, project, entry.initialization);
        return;
      }
      const versionAtPress = navViewVersionRef.current;
      const session = await fetchSessionForNavigation(entry.sessionId, entry.hostId);
      if (navViewVersionRef.current !== versionAtPress) return; // user moved on: do nothing
      if (session === "unavailable") return; // list fetch failed: keep the entry, try again next press
      if (session) {
        if (direction === -1) navigationHistory.commitBack();
        else navigationHistory.commitForward();
        // Mobile: the workbench is full-width there, so a chat switch would
        // otherwise land behind it (see rightPanelOpen width in the render).
        if (isMobile) setRightPanelOpen(false);
        handleSelectSession(session, false, entry.subagentId);
        return;
      }
      if (direction === -1) navigationHistory.dropPeekedBack();
      else navigationHistory.dropPeekedForward();
    }
  }, [navigationHistory, peekNavigationBack, peekNavigationForward, fetchSessionForNavigation, handleNewSession, handleSelectSession, isMobile, workspaceOptions.projects]);

  // Shared by the sidebar buttons and the global shortcuts. The keyboard
  // layer always swallows the keystroke, so both directions stop dead at the
  // ends of the stack instead of continuing into browser history.
  const handleNavigateBack = useCallback(() => {
    void navigateInHistory(-1);
  }, [navigateInHistory]);
  const handleNavigateForward = useCallback(() => {
    void navigateInHistory(1);
  }, [navigateInHistory]);

  // Tooltip shortcut labels follow the platform (⌘[ vs Alt+←). Computed from
  // navigator after mount state to keep SSR markup stable.
  const [navIsMac] = useState(() => isMacPlatform());
  const sidebarNavigation = useMemo(() => ({
    canBack: navigationHistory.canBack,
    canForward: navigationHistory.canForward,
    onBack: handleNavigateBack,
    onForward: handleNavigateForward,
    backShortcut: navigateShortcutHint(-1, navIsMac),
    forwardShortcut: navigateShortcutHint(1, navIsMac),
  }), [navigationHistory.canBack, navigationHistory.canForward, handleNavigateBack, handleNavigateForward, navIsMac]);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  useGlobalKeyboardShortcuts({
    onNewSession: (cwd: string) => handleNewSession(randomUUID(), activePoolProject ? null : cwd, activeHostId, activePoolProject ?? undefined),
    onNavigateBack: handleNavigateBack,
    onNavigateForward: handleNavigateForward,
    activeCwd: activePoolProject ? projectIdentity(activePoolProject) : activeCwd,
  });

  // Called by ChatWindow when a new session gets its real id from pi
  const handleSessionCreated = useCallback((session: SessionInfo) => {
    setNewSessionCwd(null);
    setNewSessionPoolProject(null);
    setSelectedSession(session);
    setRefreshKey((k) => k + 1);
    hydrateSelectedSession(session.id, session.hostId);
    router.replace(sessionNavigationUrl(session));
  }, [router, hydrateSelectedSession]);

  const handleSessionMoved = useCallback((oldId: string, newId: string) => {
    if (activeSessionIdRef.current !== oldId) return;
    const hostId = activeSelectedSessionHostId;
    activeSessionIdRef.current = newId;
    activeSessionTargetRef.current = { id: newId, hostId };
    setSelectedSession((current) => current && sameSessionTarget(current, { id: oldId, hostId }) ? { ...current, id: newId, path: "" } : current);
    setRefreshKey((key) => key + 1);
    hydrateSelectedSession(newId, hostId);
    // This is the same conversation. Preserve ChatWindow's run/edit fences
    // and its mounted composer, including unfinished attachments and audio.
    router.replace(sessionNavigationUrl({ id: newId, hostId }, childId));
  }, [router, hydrateSelectedSession, activeSelectedSessionHostId, childId]);

  const handleAgentEnd = useCallback(() => {
    setRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);
  }, []);

  // Session links and notification clicks name a session id; links may also
  // carry its host so copied IDs on different machines stay distinct.
  const openSessionById = useCallback((sessionId: string, hostId?: string) => {
    window.focus();
    // On narrow screens the file panel covers the chat it is about to show.
    if (isMobile) setRightPanelOpen(false);
    // A full load (not router navigation) so an expired sign-in reaches proxy.ts and the login page.
    const query = `/?session=${encodeURIComponent(sessionId)}${hostId ? `&host=${encodeURIComponent(hostId)}` : ""}`;
    const sessionUrl = new URL(query, window.location.origin).href;
    void fetch("/api/sessions")
      .then((r) => {
        if (!r.ok) {
          window.location.assign(sessionUrl);
          return;
        }
        return (r.json() as Promise<{ sessions: SessionInfo[] }>).then((d) => {
          const session = d.sessions.find((candidate) => candidate.id === sessionId
            && (!hostId || (candidate.hostId ?? "local") === hostId));
          if (session) handleSelectSession(session);
          else toast.error(translate("notifications.sessionNotFound"));
        });
      })
      .catch(() => window.location.assign(sessionUrl));
  }, [handleSelectSession, isMobile]);

  // Full-page Settings and a subagent view hide the chat, so its session counts as not viewed.
  useNotifications({ sessionId: settingsTab || childId ? null : selectedSession?.id ?? null, locale, onOpenSession: openSessionById });
  // Chat event actions of the "notification" type fire server-side (even with
  // no tab open); the running stream relays the frame here. Clicking the
  // notification selects the originating session (fetched by id, like the
  // file-mention handler above).
  const handleChatEventAction = useCallback(
    (frame: { sessionId: string; title: string; message: string }) => {
      if (!frame.sessionId || !("Notification" in window)) return;
      const notify = () => {
        showBrowserNotification(frame.title, frame.message, () => {
          window.focus();
          void fetch(`/api/sessions/${encodeURIComponent(frame.sessionId)}`)
            .then((res) => (res.ok ? (res.json() as Promise<SessionInfo>) : null))
            .then((info) => {
              if (info) handleSelectSession(info);
            })
            .catch(() => {});
        });
      };
      if (Notification.permission === "granted") notify();
      else if (Notification.permission === "default") {
        void Notification.requestPermission().then((permission) => { if (permission === "granted") notify(); });
      }
    },
    [handleSelectSession],
  );

  const handleAutoName = useCallback(async () => {
    if (!activeSelectedSessionId || autoNameStatus.kind === "naming") return;
    const sessionId = activeSelectedSessionId;
    const sessionTarget = { id: sessionId, hostId: activeSelectedSessionHostId };
    clearTimeout(autoNameTimerRef.current);
    setActiveTopPanel(null);
    setAutoNameStatus({ kind: "naming" });

    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/auto-name`, {
        method: "POST",
      });
      const body = (await response.json().catch(() => ({}))) as { title?: string; generated?: boolean; error?: string; code?: string };
      if (!response.ok || !body.title) {
        throw new Error(body.error || body.code ? formatApiError(body) : `HTTP ${response.status}`);
      }

      const title = body.title.trim();
      setRefreshKey((key) => key + 1);
      // Applies even when the user already switched chats: the overlay keys
      // on the renamed session's id, not the active one.
      setWandTitleRename({ id: sessionId, name: title, nonce: Date.now() });
      if (activeSessionIdRef.current !== sessionId) return;
      setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
      setSessionStats((current) => current?.sessionId === sessionId ? { ...current, sessionName: title } : current);
      // omp's own generator produced nothing (e.g. its title-model call answered
      // with reasoning-only content): tell the user the applied title is the
      // fallback and how to get a real generated one.
      if (body.generated === false) {
        toast.info(t("appShell.autoNameFallbackTitle"), t("appShell.autoNameFallbackBody"), { durationMs: 12000 });
      }
      setAutoNameStatus({ kind: "success" });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 1800);
    } catch (error) {
      if (!activeSessionTargetRef.current || !sameSessionTarget(activeSessionTargetRef.current, sessionTarget)) return;
      const message = error instanceof Error ? error.message : String(error);
      setAutoNameStatus({ kind: "error", message });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 5000);
    }
  }, [autoNameStatus.kind, activeSelectedSessionId, activeSelectedSessionHostId]);

  useEffect(() => {
    clearTimeout(autoNameTimerRef.current);
    setAutoNameStatus({ kind: "idle" });
    // No busy reset here: real session switches remount the ChatWindow (the
    // bump-key handlers), whose unmount cleanup pushes false and whose fresh
    // mount pushes the real state. A blind reset here used to CLOBBER the
    // push of a run that never remounted the chat — starting a brand-new
    // session (same ChatWindow, id appears mid-run) left the wand enabled
    // for the whole first run because the busy source never flipped again.
  }, [selectedSession?.id]);

  const handleExplorerRefresh = useCallback(() => {
    setExplorerRefreshing(true);
    setExplorerRefreshKey((k) => k + 1);
  }, []);

  const handleExplorerRefreshDone = useCallback(() => {
    setExplorerRefreshing(false);
  }, []);

  const handleSessionForked = useCallback((newSessionId: string) => {
    const hostId = activeSelectedSessionHostId;
    setRefreshKey((k) => k + 1);
    setSessionKey((k) => k + 1);
    setNewSessionCwd(null);
    setNewSessionPoolProject(null);
    setSelectedSession((prev) => ({
      ...(prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
      id: newSessionId,
    }));
    hydrateSelectedSession(newSessionId, hostId);
    router.replace(sessionNavigationUrl({ id: newSessionId, hostId }));
  }, [router, hydrateSelectedSession, activeSelectedSessionHostId]);

  const handleInitialRestoreDone = useCallback(() => {
    setInitialSessionRestored(true);
  }, []);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    // The composer for this session can never be reopened, so its draft would
    // otherwise keep the exit guard armed for unreachable content.
    clearDraft(sessionId);
    setOpenSessionTabs((prev) => prev.filter((tab) => tab.id !== sessionId));
    setRefreshKey((k) => k + 1);
    if (selectedSession?.id === sessionId) {
      const cwd = selectedSession.cwd;
      setSelectedSession(null);
      setNewSessionCwd(selectedSession.poolId ? null : cwd ?? null);
      setNewSessionCreation({ id: randomUUID() });
      setNewSessionPoolProject(selectedSession.poolId ? workspaceOptions.projects.find((project) => project.poolId === selectedSession.poolId && project.projectId === selectedSession.projectId) ?? null : null);
      setNewSessionHostId(remoteHostId(selectedSession.hostId));
      setSessionKey((k) => k + 1);
      setBranchTree([]);
      setBranchActiveLeafId(null);
      setSystemPrompt(null);
      setActiveTopPanel(null);
      router.replace("/");
    }
  }, [selectedSession, router]);
  const handleArchiveRestored = useCallback(async (sessionId: string) => {
    setArchiveBrowserOpen(false);
    publishSessionsChanged([sessionId]);
    setRefreshKey((k) => k + 1);

    const selectRestoredSession = async (attemptsLeft = 5): Promise<void> => {
      try {
        const res = await fetch("/api/sessions");
        if (res.ok) {
          const data = (await res.json()) as { sessions?: SessionInfo[] };
          const found = data.sessions?.find((s) => s.id === sessionId);
          if (found) {
            handleSelectSession(found, false);
            return;
          }
        }
      } catch {
        // network error / abort
      }

      if (attemptsLeft > 0) {
        setTimeout(() => void selectRestoredSession(attemptsLeft - 1), 300);
      } else {
        router.replace(`?session=${encodeURIComponent(sessionId)}`);
      }
    };

    void selectRestoredSession();
  }, [handleSelectSession, router]);

  const handleOpenFile = useCallback((filePath: string, fileName: string, source: WorkspaceFileSource) => {
    const absolute = filePath.startsWith("/") || filePath.startsWith("~/") || filePath.startsWith("\\\\") || /^[a-zA-Z]:[\\/]/.test(filePath);
    const rooted = !absolute && source.cwd ? joinFilePath(source.cwd, filePath) : filePath;
    const target = filePath.startsWith("~/") ? filePath : normalizeLocalPath(rooted);
    const tabId = `file:${source.sessionId ?? hostProjectKey(source.hostId, source.cwd ?? "")}:${target}`;
    setFileTabs((prev) => prev.some((tab) => tab.id === tabId)
      ? prev
      : [...prev, { id: tabId, label: fileName, filePath: target, hostId: source.hostId, sourceCwd: source.cwd, sourceSessionId: source.sessionId }]);
    setActiveFileTabId(tabId);
    setWorkbenchRequestedView({ view: "files", nonce: Date.now() });
    setRightPanelOpen(true);
    // On mobile the file panel is full-screen; close the drawer so it shows.
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  // Agent open requests that wait for the user. URLs always ask unless the
  // user opted into opening links from the viewed session automatically; URLs
  // and files from a session this tab is not viewing always ask, so they cannot
  // take over the current view. The click is also the user gesture that lets
  // the new tab through pop-up blockers.
  const [pendingOpens, setPendingOpens] = useState<Array<{
    target: string; name: string; sessionId: string; crossSession: boolean;
  } & ({ kind: "url" } | { kind: "file"; source: WorkspaceFileSource })>>([]);
  const pendingOpen = pendingOpens[0] ?? null;
  // Keep the last request on screen while the dialog animates closed.
  const shownOpenRef = useRef(pendingOpen);
  if (pendingOpen) shownOpenRef.current = pendingOpen;
  const shownOpen = pendingOpen ?? shownOpenRef.current;
  const dismissPendingOpen = useCallback(() => setPendingOpens((queue) => queue.slice(1)), []);
  const requestOpenUrl = useCallback((url: string, sessionId: string, crossSession: boolean): string => {
    if (!crossSession && openUrlAutomatically) {
      window.open(url, "_blank", "noopener,noreferrer")?.focus?.();
      return `Opened ${url}`;
    }
    setPendingOpens((queue) => [...queue, { kind: "url", target: url, name: url, sessionId, crossSession }]);
    return crossSession
      ? `Asked the user to confirm opening ${url}; they are viewing another omp-web session.`
      : `Asked the user to confirm opening ${url}.`;
  }, [openUrlAutomatically]);
  const handleSessionOpenUrl = useCallback((url: string) => requestOpenUrl(url, selectedSession?.id ?? "", false), [requestOpenUrl, selectedSession?.id]);
  const pendingCrossHostToolsRef = useRef(new Map<string, AbortController>());
  const handleCrossSessionHostTool = useCallback(async (call: CrossSessionHostToolCall) => {
    const key = JSON.stringify([call.sessionId, call.id]);
    if (pendingCrossHostToolsRef.current.has(key)) return;
    const controller = new AbortController();
    pendingCrossHostToolsRef.current.set(key, controller);
    // Full-page Settings and a shown subagent hide the chat, so its session counts as not viewed.
    const viewing = () => call.sessionId === activeSessionIdRef.current && !activeSettingsTabRef.current && !childIdRef.current;

    try {
      const { text, isError } = await runHostTool(call.toolName, call.arguments, {
        openUrl: (url) => requestOpenUrl(url, call.sessionId, !viewing()),
        openFile: (path, name, owner) => {
          const source = owner ? { ...call, sessionId: owner } : call;
          if (viewing()) return handleOpenFile(path, name, source);
          setPendingOpens((queue) => [...queue, { kind: "file", target: path, name, sessionId: call.sessionId, source, crossSession: true }]);
          return `Asked the user to confirm opening ${path}; they are viewing another omp-web session.`;
        },
      }, call.sessionId, controller.signal);
      if (controller.signal.aborted) return;
      await sendAgentCommand(call.sessionId, {
        type: "host_tool_result",
        id: call.id,
        isError,
        result: { content: [{ type: "text", text }] },
      });
    } catch (e) {
      console.error("Failed to send host tool result:", e);
    } finally {
      pendingCrossHostToolsRef.current.delete(key);
    }
  }, [handleOpenFile, requestOpenUrl]);
  const crossSessionHostToolRef = useRef(handleCrossSessionHostTool);
  useEffect(() => { crossSessionHostToolRef.current = handleCrossSessionHostTool; }, [handleCrossSessionHostTool]);
  useEffect(() => {
    // Mounted with the shell (not the sidebar) so it keeps listening on the
    // full-page Settings view too.
    const pending = pendingCrossHostToolsRef.current;
    const source = openEventStream({ kind: "host-tools" });
    source.onmessage = (e) => {
      try {
        const call = JSON.parse(e.data);
        if (call.type === "host_tool_cancel" && typeof call.sessionId === "string" && typeof call.targetId === "string") {
          pending.get(JSON.stringify([call.sessionId, call.targetId]))?.abort();
        } else if (call.type === "host_tool_call" && call.sessionId && call.id && call.toolName
          && typeof call.hostId === "string" && typeof call.cwd === "string") {
          void crossSessionHostToolRef.current(call);
        }
      } catch {
        // ignore malformed frames
      }
    };
    // A drop loses the server-side subscription, and with it the calls routed to this tab (rejectCrossSessionHostTools).
    source.onerror = () => { for (const controller of pending.values()) controller.abort(); };
    return () => {
      for (const controller of pending.values()) controller.abort();
      source.close();
    };
  }, []);

  const handleOpenGitTab = useCallback(() => {
    setWorkbenchRequestedView({ view: "git", nonce: Date.now() });
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const activeFileTab = fileTabs.find((tab) => tab.id === activeFileTabId) ?? null;
  // Explorer, Git, and the file viewers follow the open session's folder, then
  // the sidebar's live cwd, then the new-session cwd. Relative paths (mention,
  // copy path) resolve against the same folder so they match the Explorer.
  // A session whose worktree was removed (its repo's worktree list no longer
  // contains its folder) falls back to the sidebar's cwd, the repo root.
  const sessionCwd = selectedSession?.cwd ?? null;
  const sessionWorktreeRemoved = sessionCwd !== null && worktreeCtx !== null && (selectedSession?.hostId ?? LOCAL_HOST_ID) === worktreeCtx.hostId
    && comparableProjectPath(selectedSession?.projectRoot ?? sessionCwd) === comparableProjectPath(worktreeCtx.projectRoot)
    && !worktreeCtx.worktrees.some((wt) => {
      const root = comparableProjectPath(wt.path);
      const cwd = comparableProjectPath(sessionCwd);
      return cwd === root || cwd.startsWith(`${root}/`);
    });
  // Host of what the user is looking at: the open session's, else the new
  // chat's, else the sidebar's selection. Undefined is this machine.
  const currentHostId = selectedSession ? remoteHostId(selectedSession.hostId) : newSessionCwd !== null ? newSessionHostId : activeHostId;
  const remoteHost = currentHostId !== undefined;

  // Open the session's omp plan document as a normal file in the sidebar
  // viewer: fetch the plan artifact (which authorizes its local/ dir), then
  // open the .md through the standard file pipeline (FileViewer renders
  // markdown in preview mode automatically).
  const handleOpenPlan = useCallback(async (sessionId: string) => {
    let planFile: string | null = null;
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/plan`);
      const data = await res.json().catch(() => ({})) as { planFile?: string | null; plan?: string | null };
      planFile = typeof data.planFile === "string" ? data.planFile : null;
    } catch {
      // Fall through to the pill-less state; the chat pill only shows when a
      // plan document is known to exist, so this is a best-effort fetch.
    }
    if (planFile) {
      handleOpenFile(planFile, getFileName(planFile), {
        hostId: selectedSession?.hostId ?? currentHostId ?? LOCAL_HOST_ID,
        cwd: selectedSession?.cwd ?? activeCwd,
        sessionId,
      });
    } else {
      setWorkbenchRequestedView({ view: "files", nonce: Date.now() });
      setRightPanelOpen(true);
      toast.info(t("chatWindow.planGenerating") || "Plan file is generating, please wait...");
    }
  }, [handleOpenFile, t, selectedSession, currentHostId, activeCwd]);

  const handleCloseFileTab = useCallback((tabId: string) => {
    // Compute everything from the current list outside the updaters: no side
    // effect inside a state updater, and no stale-closure read (the callback
    // is recreated whenever fileTabs changes, but a batched double-close
    // would still have read the pre-close list from the closure).
    const next = fileTabs.filter((t) => t.id !== tabId);
    setFileTabs(next);
    setActiveFileTabId((cur) => {
      if (cur !== tabId) return cur;
      return next.length > 0 ? next[next.length - 1].id : null;
    });
  }, [fileTabs]);

  /** The Files toolbar's "Close all files": empties the tab strip and returns to the explorer view; the panel itself stays open. */
  const handleCloseAllFileTabs = useCallback(() => {
    setFileTabs([]);
    setActiveFileTabId(null);
  }, []);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    // Exports are always served as attachments (stored-XSS hardening: omp
    // embeds transcript HTML unescaped), so download the file instead of
    // opening it in a tab.
    const link = document.createElement("a");
    link.href = `/api/sessions/${encodeURIComponent(selectedSession.id)}/export`;
    link.download = "";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [selectedSession]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectivePoolProject = selectedSession ? null : newSessionPoolProject ?? activePoolProject;
  const effectiveNewSessionCwd = newSessionCwd;
  const newSessionHost = effectivePoolProject ? undefined : newSessionCwd !== null ? newSessionHostId : activeHostId;
  const newSessionHostKey = effectivePoolProject ? projectTargetId(effectivePoolProject) : newSessionHost ?? LOCAL_HOST_ID;
  const newSessionProject = effectivePoolProject ? projectIdentity(effectivePoolProject) : (workspaceOptions.cwd === effectiveNewSessionCwd && workspaceOptions.hostId === newSessionHostKey ? workspaceOptions.selectedProject : null) ?? effectiveNewSessionCwd ?? "";
  // The panel's target is the group the sidebar lists the project under: the cluster for a member's pinned project. The real host (above) is where the session runs.
  const newSessionGroupKey = projectTargetId(effectivePoolProject ?? { hostId: newSessionHostKey }, pools);
  // Pool projects first (stable), as in the sidebar's cluster group.
  const hostProjects = workspaceOptions.projects.filter((project) => projectTargetId(project, pools) === newSessionGroupKey).sort((a, b) => Number(Boolean(b.poolId)) - Number(Boolean(a.poolId)));
  // Two members' projects can share a path, so a non-pool option's value carries its host.
  const newSessionWorkspaceValue = effectivePoolProject ? projectIdentity(effectivePoolProject) : effectiveNewSessionCwd ? hostProjectKey(newSessionHost, effectiveNewSessionCwd) : "";
  const memberIds = new Set(pools.flatMap((pool) => pool.members.map((member) => member.hostId)));
  const creationTargets = [...(hosts ?? []).filter((host) => !memberIds.has(host.id) && (poolsLoaded || host.id === LOCAL_HOST_ID)).map((host) => ({ id: host.id, label: hostName(t, host) })), ...pools.map((pool) => ({ id: `pool:${pool.id}`, label: pool.label }))];
  const chatHost = remoteHost ? hosts?.find((host) => host.id === currentHostId) : undefined;
  const settingsHostId = activeCwd ? activeHostId : currentHostId;
  // What Settings act for, as settingsHostId picks it: the sidebar's project, else the open session, the new chat, the pool project.
  const settingsTarget = activeCwd ? { hostId: activeHostId } : selectedSession ?? (newSessionCwd !== null ? { hostId: newSessionHostId } : effectivePoolProject);
  const clusterSettings = isClusterTarget(settingsTarget, settingsHostId, pools);
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null || effectivePoolProject !== null;
  // While restoring initial session from URL, don't show the placeholder
  const showPlaceholder = initialSessionRestored && !showChat;

  // A workspace is available if the sidebar reports a selection, a managed
  // project, or an active cwd — the new-session draft needs one as its
  // destination.
  const hasWorkspaces = Boolean(
    workspaceOptions.cwd || workspaceOptions.selectedProject || workspaceOptions.projects.length > 0 || activeCwd,
  );

  // Empty-state landing: once the initial restore is done and no session is
  // open, land on the New session page (workspace selector + composer) —
  // the same page a "+" click opens — instead of a static hint. The
  // "no workspaces" fallback below covers installs with no projects yet.
  useEffect(() => {
    if (!showPlaceholder || initialNavigation.requestedCwd) return;
    if (initialCwdStatus === "validating" || initialCwdStatus === "error") return;
    const cwd =
      workspaceOptions.cwd ??
      workspaceOptions.selectedProject ??
      workspaceOptions.projects[0]?.path ??
      activeCwd;
    if (!cwd) return;
    handleNewSession("", cwd);
  }, [showPlaceholder, initialNavigation.requestedCwd, initialCwdStatus, workspaceOptions, activeCwd, handleNewSession]);

  // Mobile/compact: the workbench covers the chat, so the back gesture has to
  // close it before the sidebar history can take over (a6350655).
  const rightPanelIsModal = isMobile && rightPanelOpen && !settingsTab;
  const closeRightPanel = useCallback(() => setRightPanelOpen(false), []);
  const sidebarHistory = useSidebarHistory({
    active: isMobile && (showChat || Boolean(initialSessionId)),
    ready: mobileSidebarReady,
    sidebarOpen,
    setSidebarOpen,
    panelOpen: rightPanelIsModal,
    closePanel: closeRightPanel,
    url: searchParams.toString(),
  });
  useEffect(() => {
    if (sidebarHistory.exitNeedsNativeBack) {
      toast.info(t("appShell.exitNativeBackTitle"), t("appShell.exitNativeBackDescription"));
    }
  }, [sidebarHistory.exitNeedsNativeBack, t]);

  useEffect(() => {
    if (initialSessionRestored) removeBootSkeleton({ fade: true });
  }, [initialSessionRestored]);

  useEffect(() => {
    if (!initialSessionRestored) return;
    (window as { ompWebDesktop?: { startupStage?: (stage: string) => void } }).ompWebDesktop?.startupStage?.("session_interactive");
  }, [initialSessionRestored]);

  const activeCwdName = activeCwd ? getFileName(activeCwd) || activeCwd : null;
  const windowTitle = activeCwdName ? `${activeCwdName} - ${appName}` : appName;
  // Probe whether the active workspace is a git repository so the GitGraph
  // button can be disabled (with an explanatory tooltip) when it is not.
  // The probe runs whenever the resolved cwd changes; the latest result wins.
  const gitProbeCwd = activeCwd ?? selectedSession?.cwd ?? newSessionCwd;
  const { isRepository: gitWorkspace, unavailable: gitProbeFailed } = useGitWorkspace(gitProbeCwd);

  // The file explorer follows the OPEN session's repository (upstream 54d488df):
  // clicking another workspace in the sidebar no longer re-points the panel
  // while a session is open. When the session's worktree has been removed, fall
  // back to the sidebar's cwd instead of showing a deleted folder (upstream 1a498231).
  // The daemon owns the workspace folder now, so a remote workspace browses too (#391).
  const workspaceHostId = currentHostId ?? LOCAL_HOST_ID;
  const sidebarCwd = (activeHostId ?? LOCAL_HOST_ID) === workspaceHostId ? activeCwd : null;
  const explorerCwd = selectedSession ? (sessionWorktreeRemoved ? sidebarCwd : sessionCwd) : newSessionPoolProject || activePoolProject ? null : newSessionCwd ?? sidebarCwd;
  // Files opened from the explorer/git panel belong to the session being read:
  // the source session id threads through so relative paths, mentions and
  // reveals resolve against that session's folder and host.
  const sourceSessionId = selectedSession?.id ?? null;
  const openWorkspaceFile = useCallback((filePath: string, fileName: string) => {
    handleOpenFile(filePath, fileName, { hostId: currentHostId ?? LOCAL_HOST_ID, sessionId: sourceSessionId, cwd: explorerCwd });
  }, [handleOpenFile, currentHostId, sourceSessionId, explorerCwd]);
  const activeFileMatchesSource = activeFileTab !== null && activeFileTab.hostId === (currentHostId ?? LOCAL_HOST_ID) && (activeFileTab.sourceSessionId ?? null) === sourceSessionId;
  useEffect(() => {
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [windowTitle]);

  // The sidebar search drives the chat's find-in-page highlights.
  const [chatSearchQuery, setChatSearchQuery] = useState("");
  // One jump per click: dropped once the chat used it, so reopening that session later starts at the bottom.
  const [searchMatchTarget, setSearchMatchTarget] = useState<SearchMatchTarget | null>(null);
  const clearSearchMatchTarget = useCallback(() => setSearchMatchTarget(null), []);
  // The sidebar reports only changes: a pending target belongs to the query it was picked under.
  const handleSearchQueryChange = useCallback((query: string) => {
    setChatSearchQuery(query);
    setSearchMatchTarget(null);
  }, []);
  // A target still pending when another session opens must not jump when its own session reopens.
  useEffect(() => {
    setSearchMatchTarget((target) => (target && target.sessionId !== selectedSession?.id ? null : target));
  }, [selectedSession?.id]);

  // The sidebar's SSE (SessionSidebar) reports a server restart under us via
  // onServerRestarted (boot-epoch mismatch). Memoized so its identity is stable
  // across renders: the sidebar lists it as an effect dependency, so a fresh
  // identity every render would tear down and reconnect the running event
  // channel on every AppShell re-render (the "close notice -> resubscribe ->
  // GET app-update -> notice re-pops" loop). lastNoticeBootRef latches the boot
  // we already surfaced for, so a same-boot reconnect does not re-pop a
  // dismissed notice; only a genuinely new boot (new epoch) re-arms it.
  const lastNoticeBootRef = useRef<number | null>(null);
  // True when the rebuild reaper's refresh frame (the authoritative "this boot
  // is a rebuild" signal) has arrived but the boot-epoch notice has not yet
  // resolved. The server_boot path reads wasUiUpdated() before the reaper's
  // refresh POST lands, so without this latch the notice would stay plain
  // ("OmpWeb started") even though a new bundle is deployed.
  const pendingUpdatedRef = useRef(false);
  const handleServerRestarted = useCallback(() => {
    if (!isUpdateNoticeEnabled()) return;
    void fetch("/api/app-update")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { startedAt?: number; updated?: boolean } | null) => {
        const startedAt = typeof data?.startedAt === "number" ? data.startedAt : 0;
        if (startedAt && lastNoticeBootRef.current !== startedAt) {
          lastNoticeBootRef.current = startedAt;
          // OR the fetched flag with the pending refresh frame so a refresh that
          // arrived before this fetch resolves still upgrades the notice.
          const isUpdate = Boolean(data?.updated) || pendingUpdatedRef.current;
          pendingUpdatedRef.current = false;
          setStartedNoticeIsUpdate(isUpdate);
          setStartedNoticeVisible(true);
          markSeenStartedAt(startedAt);
        }
      })
      .catch(() => {
        // Restart detected but the update endpoint was unreachable. Surface a
        // plain notice only if we have not already surfaced this boot.
        if (lastNoticeBootRef.current !== null) return;
        setStartedNoticeIsUpdate(pendingUpdatedRef.current);
        pendingUpdatedRef.current = false;
        setStartedNoticeVisible(true);
      });
  }, []);
  // Fired by the sidebar when the rebuild reaper verifies the fresh bundle and
  // broadcasts a UI refresh over SSE. This is the authoritative "rebuild" signal
  // and (unlike the boot-epoch fetch) it reaches the already-reconnected tab, so
  // it guarantees the notice carries the "Refresh page" button even when the
  // fetch resolved before the reaper's refresh POST landed.
  const handleUiUpdated = useCallback(() => {
    if (!isUpdateNoticeEnabled()) return;
    if (startedNoticeVisible) {
      setStartedNoticeIsUpdate(true);
    } else if (lastNoticeBootRef.current === null) {
      // Not yet surfaced for this boot (the restart fetch is still in flight or
      // has not fired) — remember it and let the notice carry "updated" when it
      // resolves. A dismissed notice (lastNoticeBootRef set) stays dismissed.
      pendingUpdatedRef.current = true;
    }
  }, [startedNoticeVisible]);

  const sidebarContent = (
    <>
      <CommandPalette
        onSelectSession={handleSelectSession}
        onNewSession={() => {
          // An empty cwd is truthy, so showChat would render the shell while
          // useAgentSession refuses to start — every send a silent no-op.
          // Fall back to the server's default cwd (~/omp-cwd-<date>) instead.
          if (activeCwd || activePoolProject) {
            handleNewSession(randomUUID(), activeCwd, activeHostId, activePoolProject ?? undefined);
            return;
          }
          const targetHost = currentHostId ?? LOCAL_HOST_ID;
          const sourceVersion = navViewVersionRef.current;
          void fetch(`/api/default-cwd?${new URLSearchParams({ hostId: targetHost })}`, { method: "POST" })
            .then(async (response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const data = (await response.json()) as { cwd?: string };
              if (!data.cwd) throw new Error("Empty cwd returned");
              if (navViewVersionRef.current === sourceVersion) handleNewSession(`palette-${Date.now()}`, data.cwd, targetHost);
            })
            .catch(() => toast.error(translate("errors.generic")));
        }}
        currentModel={null}
      />
      <SessionSidebar
        selectedSessionId={selectedSession?.id ?? null}
        subagent={openChild}
        onSelectSubagent={selectChild}
        optimisticSession={selectedSession?.path === "" ? selectedSession : null}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        initialSessionId={initialSessionId}
        initialSessionHostId={initialNavigation.hostId}
        skipInitialProjectSelection={initialNavigation.requestedCwd !== null}
        onInitialRestoreDone={handleInitialRestoreDone}
        refreshKey={refreshKey}
        onSessionDeleted={handleSessionDeleted}
        optimisticRename={wandTitleRename}
        selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
        selectedHostId={selectedSession ? selectedSession.hostId ?? LOCAL_HOST_ID : newSessionHostId ?? LOCAL_HOST_ID}
        selectedLogicalProjectKey={selectedSession?.poolId ? selectedSession.projectKey : effectivePoolProject ? projectIdentity(effectivePoolProject) : null}
        onCwdChange={handleCwdChange}
        onWorkspaceOptionsChange={handleWorkspaceOptionsChange}
        onWorktreeContextChange={setWorktreeCtx}
        addProjectOpen={addProjectOpen}
        addProjectHostId={addProjectHostId}
        setAddProjectOpen={openAddProject}
        onOpenFile={handleOpenFile}
        explorerRefreshKey={explorerRefreshKey}
        onExplorerRefresh={handleExplorerRefresh}
        explorerRefreshing={explorerRefreshing}
        onExplorerRefreshDone={handleExplorerRefreshDone}
        onAtMention={handleAtMention}
        onAtMentions={handleAtMentions}
        onServerRestarted={handleServerRestarted}
        onUiUpdated={handleUiUpdated}
        onChatEventAction={handleChatEventAction}
        onOpenSettings={() => setSettingsTab(loadPersistedSettingsTab())}
        onOpenGitGraph={handleOpenGitGraph}
        onOpenRemote={() => setSettingsTab("remote")}
        onOpenArchive={() => setArchiveBrowserOpen(true)}
        navigation={sidebarNavigation}
        updateAvailable={appUpdateAvailable}
        settingsOpen={settingsTab !== null}
        gitStatsPlacement={gitStatsPlacement}
        workspaceGitGraphButton={workspaceGitGraphButton}
        onBrandClick={() => setSidebarOpen(false)}
        onClose={isMobile ? handleSidebarToggle : undefined}
        onSearchQueryChange={handleSearchQueryChange}
        onOpenSearchMatch={setSearchMatchTarget}
      />
    </>
  );

  // Panel toggle helpers. When the panels are swapped, the file workbench
  // docks left (toggle at the top-left of the top bar) and the session
  // sidebar docks right (toggle at the top-right edge of the top bar).
  const toggleFilePanel = () => {
    setRightPanelOpen((v) => {
      const next = !v;
      if (next && fileTabs.length > 0) {
        setWorkbenchRequestedView({ view: "files", nonce: Date.now() });
      }
      return next;
    });
  };
  const fileToggleIcon = (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1={panelsSwappedActive ? 9 : 15} y1="3" x2={panelsSwappedActive ? 9 : 15} y2="21" />
    </svg>
  );
  const sidebarToggleIcon = sidebarOpen
    ? (panelsSwappedActive
        ? <PanelRight size={16} strokeWidth={1.8} aria-hidden="true" />
        : <PanelLeft size={16} strokeWidth={1.8} aria-hidden="true" />)
    : <Menu size={16} strokeWidth={1.8} aria-hidden="true" />;

  return (
    <>
    <TooltipProvider delay={400} closeDelay={50}>
    <ToastProvider>
    <ConfirmDialog
      open={sidebarHistory.exitConfirmationOpen}
      onOpenChange={(open) => { if (!open) sidebarHistory.cancelExit(); }}
      title={t("appShell.exitTitle")}
      description={t("appShell.exitDescription")}
      confirmLabel={t("appShell.exitLeave")}
      cancelLabel={t("appShell.exitStay")}
      danger
      onConfirm={sidebarHistory.leave}
    />
    <ConfirmDialog
      open={pendingOpen !== null}
      onOpenChange={(open) => { if (!open) dismissPendingOpen(); }}
      title={t(shownOpen?.kind === "file" ? "appShell.openFileTitle" : shownOpen?.crossSession ? "appShell.openUrlTitle" : "appShell.openUrlSameSessionTitle")}
      description={t(shownOpen?.crossSession ? "appShell.openUrlDescription" : "appShell.openUrlSameSessionDescription", { url: shownOpen?.target ?? "" })}
      confirmLabel={t("appShell.openUrlConfirm")}
      cancelLabel={t("appShell.openUrlCancel")}
      onConfirm={() => {
        if (pendingOpen?.kind === "url") window.open(pendingOpen.target, "_blank", "noopener,noreferrer");
        else if (pendingOpen) {
          // The file panel is hidden behind full-page Settings.
          setSettingsTab(null);
          handleOpenFile(pendingOpen.target, pendingOpen.name, pendingOpen.source);
        }
        dismissPendingOpen();
      }}
    />
    <style>{`
      @keyframes session-info-pop {
        0% {
          opacity: 0;
          transform: translateY(-24px);
        }
        100% {
          opacity: 1;
          transform: translateY(0);
        }
      }
      @keyframes session-info-light-wash {
        0% {
          opacity: 0;
          transform: translateX(-110%) skewX(-16deg);
        }
        24% {
          opacity: 0.42;
        }
        100% {
          opacity: 0;
          transform: translateX(115%) skewX(-16deg);
        }
      }
      .session-info-popover {
        position: relative;
        overflow: visible;
        transform-origin: top right;
        animation: session-info-pop var(--dur-slow) var(--ease-out-warm) both;
        will-change: transform, opacity;
      }
      .session-info-popover::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 44%;
        pointer-events: none;
        background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 24%, transparent), transparent);
        animation: session-info-light-wash var(--dur-slow) var(--ease-out-warm) both;
      }
      @media (prefers-reduced-motion: reduce) {
        .session-info-popover,
        .session-info-popover::after {
          animation: none;
        }
      }
      @media (max-width: 640px) {
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(-100%);
          box-shadow: none;
        }
      }
    `}</style>
    <a href="#main-content" className="skip-link">{t("appShell.skipToContent")}</a>
    <div className={panelsSwappedActive ? "shell-panels-swapped" : undefined} style={{ display: "flex", height: "100dvh", overflow: "hidden", background: "var(--bg)" }}>

      {/* Left sidebar */}
      <nav
        aria-label={t("projects.heading")}
        id="workspace-sidebar"
        role={isMobile && sidebarOpen ? "dialog" : undefined}
        ref={sidebarContainerRef}
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarResizing ? " sidebar-resizing" : ""}`}
        aria-hidden={mobileSidebarReady && !sidebarOpen ? true : undefined}
        inert={mobileSidebarReady && !sidebarOpen ? true : undefined}
        style={{
          background: "var(--bg-panel)",
          borderRight: !isMobile && !panelsSwappedActive ? "1px solid var(--border)" : "none",
          borderLeft: panelsSwappedActive ? "1px solid var(--border)" : "none",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          zIndex: 200,
          // Desktop-only: the width is user-adjustable via the resize handle.
          ...(!isMobile ? { "--sidebar-width": `${sidebarWidth}px` } : {}),
        }}
      >
        {sidebarContent}
      </nav>

      {/* Resize handle — desktop only, hidden while the sidebar is closed */}
      {!isMobile && sidebarOpen && (
        <Tooltip content={t("appShell.resizeSidebarTitle")}>
          <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("appShell.resizeSidebar")}
          tabIndex={0}
          onMouseDown={handleSidebarResizeStart}
          onDoubleClick={resetSidebarWidth}
          onKeyDown={handleSidebarResizeKey}
          style={{
            width: 5,
            flexShrink: 0,
            marginLeft: panelsSwappedActive ? 0 : -5,
            marginRight: panelsSwappedActive ? -5 : 0,
            cursor: "col-resize",
            background: "transparent",
            zIndex: 205,
            outline: "none",
            transition: "background var(--dur-fast) var(--ease-out-warm)",
          }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "color-mix(in srgb, var(--accent) 35%, transparent)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          onFocus={(e) => { e.currentTarget.style.background = "color-mix(in srgb, var(--accent) 35%, transparent)"; }}
          onBlur={(e) => { e.currentTarget.style.background = "transparent"; }}
        />
        </Tooltip>
      )}

      {/* Center: chat */}
      <main id="main-content" style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0, minHeight: 0 }}>
        {ompMissing && !ompMissingDismissed && (
          <div role="alert" style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 14px", background: "color-mix(in srgb, var(--status-warning) 12%, var(--bg-panel))", borderBottom: "1px solid color-mix(in srgb, var(--status-warning) 35%, var(--border))", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text)", flexShrink: 0 }}>
            <span style={{ flex: 1, minWidth: 0 }}>
              {t("appShell.ompMissing")}
            </span>
            <Tooltip content={t("appShell.ompSetup")}>
              <button type="button" className="shell-toolbar-btn ui-focus-ring" aria-label={t("appShell.ompSetup")} onClick={() => setOmpSetupOpen(true)} style={{ height: 26, padding: "0 9px", borderRadius: 6, fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", fontWeight: 650 }}>
              {t("appShell.ompSetup")}
            </button>
            </Tooltip>
            <Tooltip content={t("appShell.dismiss")}>
              <button type="button" className="shell-toolbar-btn ui-focus-ring" aria-label={t("appShell.dismiss")} onClick={() => setOmpMissingDismissed(true)} style={{ width: 24, height: 24, borderRadius: 6 }}>
              <X size={13} strokeWidth={2} />
            </button>
            </Tooltip>
          </div>
        )}
        <OmpSetupWizard
          open={ompSetupOpen}
          onOpenChange={setOmpSetupOpen}
          onDetected={() => {
            setOmpMissing(false);
            setOmpSetupOpen(false);
          }}
        />
        {/* Top bar: compact icon-led control bar */}
        <div ref={topBarRef} className="shell-topbar" style={{ position: "relative", display: "flex", alignItems: "center", flexShrink: 0, borderBottom: "1px solid var(--border)", height: "var(--shell-topbar-height)", background: "var(--bg-panel)", ...(isMobile && showChat && contextRingMobile === "topbar" ? { "--topbar-side": "144px" } : {}) }}>
        {/* Utility group: sidebar, theme, language */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, height: "100%", paddingLeft: isMobile ? 4 : 8 }}>
          {panelsSwappedActive && (
            <Tooltip content={rightPanelOpen ? t("appShell.hideFilePanel") : t("appShell.showFilePanel")}>
              <button
              type="button"
              onClick={toggleFilePanel}
              aria-label={rightPanelOpen ? t("appShell.hideFilePanel") : t("appShell.showFilePanel")}
              className="shell-toolbar-btn ui-focus-ring"
            >
              {fileToggleIcon}
            </button>
            </Tooltip>
          )}
          {!panelsSwappedActive && (
            <Tooltip content={sidebarOpen ? t("appShell.hideSidebar") : t("appShell.showSidebar")}>
              <button
              onClick={handleSidebarToggle}
              aria-label={sidebarOpen ? t("appShell.hideSidebar") : t("appShell.showSidebar")}
              className="shell-toolbar-btn ui-focus-ring"
            >
              {sidebarToggleIcon}
            </button>
            </Tooltip>
          )}
          {/* Utility controls beyond the drawer toggle: desktop inline,
              mobile behind the top-right overflow popover. */}
          {!isMobile && (
            <>
              {/* Touch entry for the command palette (⌘K/Ctrl+K mirror). */}
              <Tooltip content={t("appShell.commandPalette")}>
                <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent("omp-open-palette"))}
                aria-label={t("appShell.commandPalette")}
                className="shell-toolbar-btn ui-focus-ring"
              >
                <Search size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
              </Tooltip>
              <ThemePicker />
              <Tooltip content={terminalOpen ? (t("appShell.hideTerminal") || "Hide Terminal") : (t("appShell.toggleTerminal") || "Open Terminal")}>
                <button
                type="button"
                onClick={toggleTerminalPanel}
                aria-label={t("appShell.toggleTerminal") || "Toggle Terminal"}
                aria-pressed={terminalOpen}
                className="shell-toolbar-btn ui-focus-ring"
                style={{
                  color: terminalOpen ? "var(--accent)" : undefined,
                  background: terminalOpen ? "var(--bg-selected)" : undefined,
                }}
              >
                <TerminalSquare size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
              </Tooltip>
              <LanguageSwitcher />
            </>
          )}
        </div>
        {showChat && !isMobile && (
          <>
            <div className="shell-toolbar-divider" aria-hidden="true" />
            {/* Session controls: history, generate title, branches, system */}
            <div style={{ display: "flex", alignItems: "center", gap: 4, height: "100%" }}>
              <Tooltip content={selectedSession ? t("appShell.fullHistory") : t("appShell.fullHistoryUnavailable")}>
                <button
                onClick={handleViewFullHistory}
                disabled={!selectedSession}
                aria-label={t("appShell.fullHistory")}
                className="shell-toolbar-btn ui-focus-ring"
              >
                <History size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
              </Tooltip>
              <Tooltip content={gitWorkspace === false ? t("appShell.githubStatusNotGit") : gitProbeFailed ? t("appShell.githubStatusUnavailable") : gitGraphOpen ? t("appShell.closeGitGraph") : t("appShell.githubStatus")} side="bottom">
                <button
                  type="button"
                  // aria-disabled (not the native disabled attribute): a natively
                  // disabled button fires no mouse events, so the Tooltip could
                  // never open. This keeps the button hoverable while still
                  // rendering the disabled (grayed, default-cursor) treatment.
                  onClick={() => { if (gitWorkspace === true) handleToggleGitGraph(); }}
                  aria-disabled={gitWorkspace !== true}
                  aria-label={t("appShell.githubStatus")}
                  aria-pressed={gitGraphOpen}
                  className="shell-toolbar-btn ui-focus-ring"
                  data-git-graph-trigger
                >
                  <GitBranch size={16} strokeWidth={1.8} aria-hidden="true" />
                </button>
              </Tooltip>
              <BranchNavigator
                tree={branchTree}
                activeLeafId={branchActiveLeafId}
                onLeafChange={handleBranchLeafChange}
                inline
                containerRef={topBarRef}
                open={activeTopPanel === "branches"}
                onToggle={() => toggleTopPanel("branches")}
                hasSession
              />
              <Tooltip content={t("appShell.system")}>
                <button
                ref={systemBtnRef}
                onClick={handleSystemPromptToggle}
                aria-label={t("appShell.system")}
                aria-pressed={activeTopPanel === "system"}
                className="shell-toolbar-btn ui-focus-ring"
              >
                <ScrollText size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
              </Tooltip>
            </div>
          </>
        )}
        {panelsSwappedActive && (
          <Tooltip content={sidebarOpen ? t("appShell.hideSidebar") : t("appShell.showSidebar")}>
            <button
            onClick={handleSidebarToggle}
            aria-label={sidebarOpen ? t("appShell.hideSidebar") : t("appShell.showSidebar")}
            className="shell-toolbar-btn ui-focus-ring"
            style={{ marginLeft: isMobile ? 0 : "auto" }}
          >
            {sidebarToggleIcon}
          </button>
          </Tooltip>
        )}
        {/* Mobile overflow opener (⋮): everything the desktop bar shows
            inline lives behind this menu; it pushes the right-edge cluster
            (⋮ + file-panel opener) to the bar's end. */}
        {isMobile && (
          <Tooltip content={t("appShell.moreActions")}>
            <button
              ref={moreBtnRef}
              type="button"
              onClick={() => setMoreMenuOpen((open) => !open)}
              aria-label={t("appShell.moreActions")}
              aria-expanded={moreMenuOpen}
              className="shell-toolbar-btn ui-focus-ring"
              style={{ marginLeft: "auto" }}
            >
              <MoreHorizontal size={16} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
        {/* Desktop bell (upstream 351237d7): the history popover, left of the
            workbench toggle; it takes the toggle's old right-edge anchor. */}
        {!isMobile && <NotificationBell open={notificationsOpen} onOpenChange={setNotificationsOpen} />}
        {/* File-panel opener (port of upstream cace6832): the opener lives in
            the header and dismissal lives inside the panel; focus returns to
            this button. Gated off in swapped mode, whose inline opener at the
            top-left already toggles the panel. */}
        {!panelsSwappedActive && (
          <button
            type="button"
            className="shell-toolbar-btn shell-panel-opener ui-focus-ring"
            style={{ marginLeft: 0, marginRight: "5px" }}
            onClick={() => {
              // Unread notifications turn the workbench toggle into their shortcut.
              if (opensNotifications) {
                setWorkbenchRequestedView({ view: "notifications", nonce: Date.now() });
                setRightPanelOpen(true);
              } else {
                toggleFilePanel();
              }
            }}
            title={panelOpenerLabel}
            aria-label={panelOpenerLabel}
            aria-expanded={rightPanelOpen}
            aria-controls="workspace-file-panel"
            aria-pressed={rightPanelOpen}
          >
            {rightPanelOpen ? <X size={16} strokeWidth={1.8} aria-hidden="true" /> : <PanelRight size={16} strokeWidth={1.8} aria-hidden="true" />}
            {isMobile && unreadNotifications > 0 && (
              <span aria-hidden="true" className="panel-opener-badge">
                {unreadNotifications > 99 ? "99+" : unreadNotifications}
              </span>
            )}
          </button>
        )}

          {/* Center Zone: Workspace & Session Breadcrumb + Auto-name action */}
          {showChat && (() => {
            const effectiveProject = selectedSession?.projectRoot ?? selectedSession?.cwd ?? activeCwd ?? "";
            const sessionTitle = selectedSession?.name || selectedSession?.firstMessage || t("sessionSidebar.new");
            const sessionCard = parseTitleCard(selectedSession?.name);
            // "Anything to name?" — ANY committed turn counts. A user-message-only
            // gate misjudged compacted sessions: the kept window can legitimately
            // start with an assistant answer, and the wand then disabled as if the
            // session were fresh ("Send a message before naming…"). Stats also only
            // count for THEIR session: the previous session's stats leaking over
            // during session start/switch must not arm this session's wand.
            const statsForSession = sessionStats && selectedSession && sessionStats.sessionId === selectedSession.id ? sessionStats : null;
            const hasConversation = Boolean(
              selectedSession
              && (statsForSession
                ? statsForSession.userMessages + statsForSession.assistantMessages > 0
                : (selectedSession.messageCount ?? 0) > 0),
            );
            const wandDisabled = !selectedSession || selectedSessionBusy || !hasConversation || autoNameStatus.kind === "naming";
            const wandIsSuccess = autoNameStatus.kind === "success";
            const wandIsError = autoNameStatus.kind === "error";
            const wandLabel = autoNameStatus.kind === "naming"
              ? t("appShell.generating")
              : wandIsSuccess
                ? t("appShell.titleUpdated")
                : wandIsError
                  ? t("appShell.generationFailed")
                  : t("appShell.generateTitle");
            const wandTooltip = !selectedSession
              ? t("appShell.titleGenUnavailable")
              : selectedSessionBusy
                ? t("appShell.titleGenSessionRunning")
                : !hasConversation
                  ? t("appShell.titleGenNeedsMessage")
                  : wandIsError
                    ? autoNameStatus.message
                    : t("appShell.generateSessionTitle");

            return (
              <div
                className="shell-topbar-center"
                style={{
                  minWidth: 0,
                  containerType: "inline-size",
                  containerName: "breadcrumb",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <div
                  className="shell-topbar-breadcrumb"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    height: 26,
                    padding: "0 8px",
                    borderRadius: "var(--radius-control)",
                    background: "var(--bg-subtle)",
                    border: "1px solid var(--border)",
                    fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                    color: "var(--text-muted)",
                    whiteSpace: "nowrap",
                    minWidth: 0,
                    width: isMobile ? "100%" : "fit-content",
                    maxWidth: "100%",
                    justifyContent: isMobile ? "flex-start" : "center",
                    flexShrink: 1,
                  }}
                >
                  {effectiveProject ? (
                    <>
                      <Folder size={12} strokeWidth={1.8} style={{ opacity: 0.6, flexShrink: 0 }} aria-hidden="true" />
                      <Tooltip content={effectiveProject}>
                        <span
                        style={{
                          fontWeight: 600,
                          color: "var(--text)",
                          flexShrink: 0,
                          maxWidth: 120,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {getFileName(effectiveProject)}
                      </span>
                      </Tooltip>
                      <span style={{ color: "var(--text-dim)", flexShrink: 0, opacity: 0.5 }}>/</span>
                    </>
                  ) : null}
                  {sessionCard && <TitleCardBadge card={sessionCard} />}
                  <Tooltip content={sessionTitle}>
                    <span
                    style={{
                      color: "var(--text)",
                      fontWeight: 500,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      minWidth: 0,
                    }}
                  >
                    {sessionCard ? sessionCard.title : sessionTitle}
                  </span>
                  </Tooltip>
                  {selectedSession && !childId && (
                    <Tooltip content={wandTooltip}>
                    <button
                    type="button"
                    // aria-disabled (not the native `disabled`): disabled buttons
                    // swallow pointer events, which would kill the hover tooltip —
                    // the very explanation of why the action is unavailable. The
                    // click guard keeps the action inert.
                    onClick={() => { if (!wandDisabled) void handleAutoName(); }}
                    aria-disabled={wandDisabled || undefined}
                    aria-label={wandLabel}
                      className="ui-focus-ring"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: 18,
                        height: 18,
                        padding: 0,
                        // On phones the pill stretches to the full bar width,
                        // so the generate-title action pins to its right edge
                        // instead of trailing a short title.
                        marginLeft: isMobile ? "auto" : 2,
                        border: "none",
                        borderRadius: 4,
                        background: "transparent",
                        color: wandIsSuccess ? "var(--accent)" : wandIsError ? "var(--status-error)" : "var(--text-dim)",
                        cursor: wandDisabled ? "default" : "pointer",
                        flexShrink: 0,
                        opacity: autoNameStatus.kind === "naming" ? 1 : wandDisabled ? 0.35 : 0.75,
                        transition: "color var(--dur-fast), opacity var(--dur-fast), background var(--dur-fast)",
                      }}
                      onMouseEnter={(e) => {
                        if (wandDisabled) return;
                        e.currentTarget.style.background = "var(--bg-hover)";
                        e.currentTarget.style.opacity = "1";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = "transparent";
                        e.currentTarget.style.opacity = String(autoNameStatus.kind === "naming" ? 1 : wandDisabled ? 0.35 : 0.75);
                      }}
                    >
                      {autoNameStatus.kind === "naming" ? (
                        <svg className="animate-spin" width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity="0.25" />
                          <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                        </svg>
                      ) : wandIsSuccess ? (
                        <Check size={12} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <Wand2 size={12} strokeWidth={1.8} aria-hidden="true" />
                      )}
                    </button>
                    </Tooltip>
                  )}
                </div>
              </div>
            );
          })()}
          {/* Session info mount (port of upstream 193047f1 chain): the
              context ring moves from the composer toolbar to the header on
              phones while the "Context ring (mobile)" setting says "topbar".
              It sits flush at the right edge against the overflow cluster
              (the `--topbar-side` inset grows while it is visible so the
              title pill never reaches under it; the bar's
              height token sizes it (44px on phones, no extra safe-area
              inset — the PWA viewport carries it). */}
          {isMobile && showChat && contextRingMobile === "topbar" && (
            <div
              ref={setSessionInfoContainer}
              className="shell-session-info"
              style={{
                position: "absolute",
                right: "calc(89px + env(safe-area-inset-right, 0px))",
                top: 0,
                height: "100%",
                display: "flex",
                alignItems: "center",
              }}
            />
          )}
          {/* Mobile overflow popover: the utility and session controls the
              desktop bar shows inline. Rows run an action and close the
              menu; the theme/language rows embed the self-managed pickers
              (their panels live inside the menu's DOM, keeping it open). */}
          {isMobile && moreMenuOpen && (
            <div
              data-more-menu
              className="picker-panel animate-scale-in"
              style={{
                position: "fixed",
                top: "calc(var(--shell-topbar-height) + 4px)",
                right: 4,
                zIndex: 70,
                width: 250,
                maxHeight: "calc(100dvh - var(--shell-topbar-height) - 16px)",
                overflowY: "auto",
                background: "var(--bg-panel)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius-card)",
                boxShadow: "var(--shadow-pop)",
                padding: 6,
              }}
            >
              <button
                type="button"
                className="mobile-overflow-row"
                onClick={() => {
                  setMoreMenuOpen(false);
                  window.dispatchEvent(new CustomEvent("omp-open-palette"));
                }}
              >
                <Search size={16} strokeWidth={1.8} aria-hidden="true" />
                {t("appShell.commandPalette")}
              </button>
              <div
                className="mobile-overflow-row"
                role="none"
                onClick={(event) => {
                  // A click on the row (not its own button) opens the picker.
                  if (event.target instanceof Element && event.target.closest("button")) return;
                  event.currentTarget.querySelector("button")?.click();
                }}
              >
                <ThemePicker />
                <span>{t("appShell.switchTheme") || "Theme & Typography"}</span>
              </div>
              <button
                type="button"
                className="mobile-overflow-row"
                onClick={() => {
                  setMoreMenuOpen(false);
                  toggleTerminalPanel();
                }}
              >
                <TerminalSquare size={16} strokeWidth={1.8} aria-hidden="true" style={{ color: terminalOpen ? "var(--accent)" : undefined }} />
                {t("appShell.toggleTerminal") || "Toggle Terminal"}
              </button>
              <div
                className="mobile-overflow-row"
                role="none"
                onClick={(event) => {
                  if (event.target instanceof Element && event.target.closest("button")) return;
                  event.currentTarget.querySelector("button")?.click();
                }}
              >
                <LanguageSwitcher />
                <span>{t("appShell.language")}</span>
              </div>
              <button
                type="button"
                className="mobile-overflow-row"
                onClick={() => {
                  setMoreMenuOpen(false);
                  handleViewFullHistory();
                }}
                disabled={!selectedSession}
              >
                <History size={16} strokeWidth={1.8} aria-hidden="true" />
                {t("appShell.fullHistory")}
              </button>
              <button
                type="button"
                className="mobile-overflow-row"
                onClick={() => {
                  if (gitWorkspace !== true) return;
                  setMoreMenuOpen(false);
                  handleToggleGitGraph();
                }}
                disabled={gitWorkspace !== true}
              >
                <GitBranch size={16} strokeWidth={1.8} aria-hidden="true" />
                {t("appShell.githubStatus")}
              </button>
              <button
                type="button"
                className="mobile-overflow-row"
                onClick={() => {
                  setMoreMenuOpen(false);
                  toggleTopPanel("branches");
                }}
              >
                <GitFork size={16} strokeWidth={1.8} aria-hidden="true" />
                {t("branchNavigator.branches")}
              </button>
              <button
                type="button"
                className="mobile-overflow-row"
                onClick={() => {
                  setMoreMenuOpen(false);
                  handleSystemPromptToggle();
                }}
              >
                <ScrollText size={16} strokeWidth={1.8} aria-hidden="true" />
                {t("appShell.system")}
              </button>
            </div>
          )}
          {/* Hidden branch-navigator host (mobile): the overflow row opens
              the branch panel, so the component must stay mounted while the
              menu itself closes. The fixed panel escapes the 0x0 clip. */}
          {isMobile && showChat && (
            <div
              ref={(el) => {
                // The off-screen trigger stays out of tab order and the
                // a11y tree — the overflow row is the real trigger on phones.
                if (!el) return;
                for (const b of el.querySelectorAll("button")) {
                  b.tabIndex = -1;
                  b.setAttribute("aria-hidden", "true");
                }
              }}
              style={{ position: "absolute", width: 0, height: 0, overflow: "hidden" }}
            >
              <BranchNavigator
                tree={branchTree}
                activeLeafId={branchActiveLeafId}
                onLeafChange={handleBranchLeafChange}
                inline
                containerRef={topBarRef}
                open={activeTopPanel === "branches"}
                onToggle={() => toggleTopPanel("branches")}
                hasSession
              />
            </div>
          )}
          {/* Top panel dropdown — shared, only one active at a time. The
              branch panel renders inside BranchNavigator itself; never mount
              an empty fixed layer for it (it would sit over the top-bar
              region and swallow clicks). */}
          {activeTopPanel === "system" && topPanelPos && (
            <div
              data-top-panel
              className="dropdown-surface top-panel-animated"
              style={{
              position: "fixed",
              top: topPanelPos.top,
              // Right-aligned, width auto based on content — prevents cut-off and lets the window resize with its content
              // Keep this surface entirely in the chat column.  The file
              // preview is a flex sibling, so the right inset must match its
              // rendered (clamped) width or the popover will cover the
              // preview on narrow windows.
              right: panelsSwappedActive ? "auto" : `calc(${rightPanelInset} + 12px)`,
              left: panelsSwappedActive ? `calc(${rightPanelInset} + 12px)` : "auto",
              minWidth: isMobile ? 0 : 360,
              width: "auto",
              maxWidth: "min(680px, calc(100vw - 24px))",
              maxHeight: `min(70vh, calc(100dvh - ${topPanelPos.top}px - 12px))`,
              overflow: "hidden",
              overflowX: "hidden",
              zIndex: 500,
              }}
            >
              {activeTopPanel === "system" && (
                <div style={{
                  background: "var(--bg-panel)",
                  borderBottom: "1px solid var(--border)",
                }}>
                  {systemPrompt ? (
                    <div style={{
                      maxHeight: "min(600px, 75vh)",
                      overflowY: "auto",
                      padding: "12px 16px",
                      color: "var(--text-muted)",
                      fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                      lineHeight: 1.6,
                      whiteSpace: "pre-wrap",
                      fontFamily: "var(--font-mono)",
                    }}>
                      {systemPrompt}
                    </div>
                  ) : systemPrompt === "" ? (
                    <div style={{ padding: "10px 16px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)", fontStyle: "italic" }}>
                      {t("appShell.systemPromptEmpty")}
                    </div>
                  ) : (
                    <div style={{ padding: "10px 16px", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)", fontStyle: "italic" }}>
                      {systemPromptLoading ? t("appShell.systemPromptLoading") : t("appShell.systemPromptLoadHint")}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

        </div>

        {/* Backend health banner: appears only when the omp backend is
            abnormal, with refresh/restart actions + inline diagnostics. */}
        <BackendHealthBanner />
        {/* Session tabs live at the <main> level, NOT inside the chat
            container: the docked Git graph panel expands with flex-basis
            100%, which starves the chat container to zero and would clip
            (and let the panel paint over) a tab strip that lives inside
            it. As a shrink-proof sibling row the strip always stays above
            the panel; with no tabs the panel starts where it always did. */}
        {openSessionTabs.length > 0 && (
          <SessionTabs
            tabs={openSessionTabs}
            selectedId={selectedSession?.id ?? null}
            onSelect={handleSelectSession}
            onClose={handleCloseSessionTab}
          />
        )}
        {/* Chat content: flex column so the chat fills only the space left
            below SessionTabs (h-full pushed the composer off-screen). */}
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden", position: "relative", display: "flex", flexDirection: "column" }}>
          {showChat ? (
            <ChatWindow
              key={sessionKey}
              session={selectedSession}
              selectedSubagentId={childId}
              onSelectSubagent={selectChild}
              onSubagentsChange={onSubagentsChange}
              newSessionCwd={effectivePoolProject ? null : effectiveNewSessionCwd}
              newSessionHostId={newSessionHost}
              newSessionCreationId={effectivePoolProject ? newSessionCreationId : undefined}
              newSessionPoolId={effectivePoolProject?.poolId}
              newSessionProjectId={effectivePoolProject?.projectId}
              newSessionInitialization={effectivePoolProject ? newSessionCreation.initialization : undefined}
              onNewSessionInitialization={handleNewSessionInitialization}
              hostStatus={chatHost?.status}
              hostLabel={chatHost ? hostName(t, chatHost) : undefined}
              newSessionWorkspace={(effectiveNewSessionCwd || effectivePoolProject) && (
                <div className="new-session-workspace">
                  {creationTargets.length > 1 && (
                    <>
                      <label htmlFor="new-session-host" className="new-session-workspace-label">
                        {t("hosts.pickerLabel")}
                      </label>
                      <div className="new-session-workspace-control">
                        <span className="new-session-workspace-icon" aria-hidden="true">
                          <Server size={17} strokeWidth={1.8} />
                        </span>
                        <ThemedSelect
                          className="workspace-select-trigger"
                          id="new-session-host"
                          value={newSessionGroupKey}
                          onChange={(key) => {
                            const matches = workspaceOptions.projects.filter((project) => projectTargetId(project, pools) === key);
                            const first = matches.find((project) => project.poolId) ?? matches[0];
                            if (!first || key === newSessionGroupKey) return;
                            armCwdSuppression(first.path);
                            setActivePoolProject(first.poolId ? first : null);
                            setActiveCwd(first.poolId ? null : first.path);
                            setActiveHostId(first.poolId ? undefined : remoteHostId(first.hostId));
                            handleNewSession(randomUUID(), first.poolId ? null : first.path, first.hostId, first);
                          }}
                          options={creationTargets.map((target) => ({
                            value: target.id,
                            label: target.label,
                            disabled: !workspaceOptions.projects.some((project) => projectTargetId(project, pools) === target.id),
                          }))}
                        />
                        <ChevronDown className="new-session-workspace-chevron" size={16} strokeWidth={1.8} aria-hidden="true" />
                      </div>
                    </>
                  )}
                  <label id="new-session-workspace-label" htmlFor="new-session-workspace" className="new-session-workspace-label">
                    {t("settingsConfig.chipWorkspace")}
                  </label>
                  <div className="new-session-workspace-control">
                    <span className="new-session-workspace-icon" aria-hidden="true">
                      <Folder size={17} strokeWidth={1.8} />
                    </span>
                    <ThemedSelect
                      className="workspace-select-trigger"
                      id="new-session-workspace"
                      aria-describedby="new-session-workspace-path"
                      value={newSessionWorkspaceValue}
                      onChange={(key) => {
                        if (!key) { openAddProject(true, newSessionGroupKey); return; }
                        const project = hostProjects.find((candidate) => projectIdentity(candidate) === key || (!candidate.poolId && hostProjectKey(candidate.hostId, candidate.path) === key));
                        if (!project) return;
                        armCwdSuppression(project.path);
                        setActivePoolProject(project.poolId ? project : null);
                        setActiveCwd(project.poolId ? null : project.path);
                        setActiveHostId(project.poolId ? undefined : remoteHostId(project.hostId));
                        handleNewSession(randomUUID(), project.poolId ? null : project.path, project.hostId, project);
                      }}
                      options={[
                        ...(!effectivePoolProject && effectiveNewSessionCwd && !hostProjects.some((project) => foldedHostProjectKey(project.hostId, project.path) === foldedHostProjectKey(newSessionHost, newSessionProject))
                          ? [{ value: newSessionWorkspaceValue, label: projectLabel(effectiveNewSessionCwd) }] : []),
                        ...hostProjects.map((project) => {
                          const name = project.alias ?? project.name ?? projectLabel(project.path);
                          // A member's pinned project: its option names the node.
                          const node = !project.poolId && projectTargetId(project, pools) !== (project.hostId ?? LOCAL_HOST_ID) ? hosts?.find((host) => host.id === (project.hostId ?? LOCAL_HOST_ID)) : undefined;
                          return {
                            value: project.poolId ? projectIdentity(project) : hostProjectKey(project.hostId, foldedHostProjectKey(project.hostId, project.path) === foldedHostProjectKey(newSessionHost, newSessionProject) ? effectiveNewSessionCwd ?? project.path : project.path),
                            label: node ? t("hosts.projectOnNode", { name, node: hostName(t, node) }) : name,
                          };
                        }),
                        { value: "", label: t("projects.add"), action: true },
                      ]}
                    />
                    <ChevronDown className="new-session-workspace-chevron" size={16} strokeWidth={1.8} aria-hidden="true" />
                  </div>
                  {/* The workspace's worktrees: picking one sets where the new
                      session starts (same switch as the file panel's Worktrees tab). */}
                  {worktreeCtx && !worktreeCtx.error && worktreeCtx.hostId === newSessionHostKey && worktreeCtx.worktrees.length > 1
                    && comparableProjectPath(worktreeCtx.projectRoot) === comparableProjectPath(newSessionProject) && (
                    <div className="new-session-workspace-control">
                      <span className="new-session-workspace-icon" aria-hidden="true">
                        <GitBranch size={17} strokeWidth={1.8} />
                      </span>
                      <ThemedSelect
                        className="workspace-select-trigger"
                        aria-label={t("sessionSidebar.switchWorktree")}
                        aria-describedby="new-session-workspace-path"
                        value={worktreeCtx.currentPath}
                        onChange={(path) => worktreeCtx.select(path)}
                        options={worktreeCtx.worktrees.map((wt) => ({ value: wt.path, label: wt.branch ?? getFileName(wt.path) }))}
                      />
                      <ChevronDown className="new-session-workspace-chevron" size={16} strokeWidth={1.8} aria-hidden="true" />
                    </div>
                  )}
                  <div id="new-session-workspace-path" className="new-session-workspace-path" title={effectivePoolProject?.origin ?? effectiveNewSessionCwd ?? undefined}>
                    {effectivePoolProject?.origin ?? effectiveNewSessionCwd}
                  </div>
                </div>
              )}
              onAgentEnd={handleAgentEnd}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              onSessionMoved={handleSessionMoved}
              modelsRefreshKey={modelsRefreshKey}
              chatInputRef={chatInputRef}
              onOpenFile={selectedSession || !effectivePoolProject ? handleOpenFile : undefined}
              onOpenUrl={handleSessionOpenUrl}
              onBranchDataChange={handleBranchDataChange}
              onSystemPromptChange={handleSystemPromptChange}
              onSystemPromptLoaderChange={handleSystemPromptLoaderChange}
              onSessionStatsChange={handleSessionStatsChange}
              onBusyChange={handleBusyChange}
              sessionInfoButtonVisible={sessionInfoButtonVisible}
              sessionInfoContainer={sessionInfoContainer}
              contextRingMobile={contextRingMobile}
              showJumpToBottomButton={showJumpToBottomButton}
              onOpenGitTab={handleOpenGitTab}
              toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
              hideToolActivity={hideToolActivity}
              showGoalTokenBudget={showGoalTokenBudget}
              thinkingDisplayMode={thinkingDisplayMode}
              thinkingAutoFollow={thinkingAutoFollowEnabled}
              neverFoldActivity={neverFoldActivity}
              showToolCallsUnfolded={showToolCallsUnfolded}
              hideThinkingBlock={hideThinkingBlock}
              messageActionsVisible={messageActionsVisible}
              toolInputExpanded={toolInputExpanded}
              messageTimeFormat={messageTimeFormat}
              hubBarLayout={hubBarLayout}
              hubBarsVisible={hubBarsVisible}
              liveStatusPlacement={liveStatusPlacement}
              composerAccentBg={composerAccentBg}
              onOpenPlan={() => selectedSession && handleOpenPlan(selectedSession.id)}
              advisorDefault={advisorDefault}
              searchQuery={chatSearchQuery}
              searchTarget={searchMatchTarget && searchMatchTarget.sessionId === selectedSession?.id ? searchMatchTarget : null}
              onSearchTargetHandled={clearSearchMatchTarget}
            />
          ) : initialCwdStatus === "validating" ? (
            <WorkspaceState
              kind="loading"
              title={t("appShell.openingWorkspace")}
              detail={<span className="workspace-state-path">{initialNavigation.requestedCwd}</span>}
            />
          ) : initialCwdStatus === "error" ? (
            <WorkspaceState
              kind="error"
              title={t("appShell.unableToOpenWorkspace")}
              detail={(
                <>
                  <span className="workspace-state-path">{initialNavigation.requestedCwd}</span>
                  <span>{initialCwdError}</span>
                </>
              )}
            />
          ) : !showPlaceholder ? (
            <PanelLoadingFallback />
          ) : hasWorkspaces ? (
            // Workspaces exist: the auto-open effect above lands on the New
            // session page; this is the brief frame before it fires.
            <PanelLoadingFallback />
          ) : (
            // No workspaces yet: the New session page needs a destination
            // project, so prompt to add one (replaces the old "Get Started" hint).
            <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, maxWidth: 380, textAlign: "center" }}>
                <Folder size={36} strokeWidth={1.2} style={{ color: "var(--text-dim)", opacity: 0.7 }} aria-hidden="true" />
                <div className="display-serif" style={{ fontSize: "calc(18px * var(--ui-font-scale-lg, 1))", color: "var(--text)" }}>{t("appShell.noWorkspacesTitle")}</div>
                <div style={{ fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text-muted)", lineHeight: 1.6 }}>{t("appShell.noWorkspacesHint")}</div>
                <button
                  type="button"
                  onClick={() => { if (isMobile) setSidebarOpen(true); openAddProject(true); }}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "7px 14px", border: "1px solid var(--accent)", borderRadius: "var(--radius-control)", background: "var(--accent)", color: "var(--bg)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", fontWeight: 600, cursor: "pointer", marginTop: 4 }}
                >
                  <Plus size={14} aria-hidden="true" />{t("appShell.addWorkspace")}
                </button>
              </div>
            </div>
          )}
        </div>
        {/* Git graph docked as a bottom panel (the terminal drawer's
            sibling). Open/close is a display toggle so the embed keeps its
            engine state (and the webview's view state) while hidden. */}
          <div
            style={{
              display: gitGraphOpen ? "flex" : "none",
              flexDirection: "column",
              // Expanded: claim the whole workspace column — the 100% flex
              // basis starves the chat area (flex-basis 0) to nothing;
              // restored: the panel drives its own dragged height.
              flex: gitGraphPanelExpanded ? "1 1 100%" : "0 0 auto",
              minHeight: 0,
              background: "var(--bg)",
            }}
          >
            <GitGraphModal
              open={gitGraphOpen}
              onOpenChange={(open) => { if (!open) setGitGraphCwd(null); setGitGraphOpen(open); }}
              cwd={gitGraphCwd ?? activeCwd ?? selectedSession?.cwd ?? newSessionCwd}
              onExpandedChange={setGitGraphPanelExpanded}
              onOpenFile={(p) => handleOpenFile(p, getFileName(p), {
                hostId: selectedSession?.hostId ?? currentHostId ?? LOCAL_HOST_ID,
                cwd: selectedSession?.cwd ?? gitGraphCwd ?? activeCwd,
                sessionId: selectedSession?.id ?? null,
              })}
            />
          </div>
        {/* Bottom terminal bar. It remains independent from the right
            workbench so the terminal always has a predictable home and its
            tab/PTY lifecycle is not tied to sidebar navigation. */}
        <div
          style={{
            display: terminalOpen ? "flex" : "none",
            flexDirection: "column",
            // Maximized: the drawer claims the whole workspace column (the
            // same 100% flex-basis trick as the graph panel); otherwise it
            // keeps its dragged height.
            flex: terminalMaximized ? "1 1 100%" : "0 0 auto",
            minHeight: 0,
            borderTop: terminalOpen ? "1px solid var(--border)" : "none",
            background: "var(--bg)",
          }}
        >
          <TerminalTabs
            open={terminalOpen}
            onClose={() => setTerminalOpen(false)}
            cwd={terminalCwd ?? activeCwd ?? null}
            maximized={terminalMaximized}
            onMaximizedChange={setTerminalMaximized}
          />
        </div>
      </main>

      {/* Native right workbench. It opens to a calm empty state and supports
          one explicit upper/lower split; terminal stays in the bottom bar. */}
        <div
          ref={rightPanelRef}
          className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}`}
          id="workspace-file-panel"
          role={isMobile && rightPanelOpen ? "dialog" : undefined}
          style={{
            display: "flex",
            flexDirection: "column",
            borderLeft: panelsSwappedActive ? "none" : (rightPanelOpen ? "1px solid var(--border)" : "none"),
            borderRight: panelsSwappedActive ? (rightPanelOpen ? "1px solid var(--border)" : "none") : "none",
            background: "var(--bg)",
            // Keep a readable chat column when the panel is resized.
            width: rightPanelOpen ? (isMobile ? "100%" : `${rightPanelWidth}px`) : 0,
            minWidth: rightPanelOpen ? (isMobile ? 0 : RIGHT_PANEL_MIN_WIDTH) : 0,
            maxWidth: rightPanelOpen && !isMobile ? `calc(100vw - ${RIGHT_PANEL_VIEWPORT_RESERVE}px)` : undefined,
            position: "relative",
          }}
        >
          {rightPanelOpen && !isMobile && (
            <Tooltip content={t("appShell.resizeSidebarTitle")}>
              <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t("rightPanel.resizeHandle") ?? "Resize workbench"}
              tabIndex={0}
              onMouseDown={handleRightPanelResizeStart}
              onDoubleClick={resetRightPanelWidth}
              onKeyDown={handleRightPanelResizeKey}
              style={{
                position: "absolute",
                left: panelsSwappedActive ? "auto" : 0,
                right: panelsSwappedActive ? 0 : "auto",
                top: 0,
                bottom: 0,
                width: 5,
                cursor: "col-resize",
                background: "transparent",
                zIndex: 205,
                outline: "none",
                transition: "background var(--dur-fast) var(--ease-out-warm)",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "color-mix(in srgb, var(--accent) 35%, transparent)"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
              onFocus={(e) => { e.currentTarget.style.background = "color-mix(in srgb, var(--accent) 35%, transparent)"; }}
              onBlur={(e) => { e.currentTarget.style.background = "transparent"; }}
            />
            </Tooltip>
          )}
          <RightWorkbench
            requestedView={workbenchRequestedView}
            onActiveViewChange={setWorkbenchActiveView}
            storageKey={selectedSession?.id ?? activeCwd ?? newSessionCwd ?? "new"}
            cwd={explorerCwd}
            hostId={currentHostId ?? LOCAL_HOST_ID}
            remoteHost={remoteHost}
            worktrees={<WorktreesPanel key={worktreeCtx?.projectRoot ?? ""} ctx={worktreeCtx} />}
            sourceSessionId={sourceSessionId}
            connectionEnabled={connectionDiagnosticsOn}
            connection={(active) => <ConnectionDiagnosticsPanel active={active && rightPanelOpen} />}
            files={(
              <PanelErrorBoundary title={t("rightPanel.files") ?? "Files"} unavailable={t("rightPanel.unavailable") ?? "is temporarily unavailable"} retryLabel={t("rightPanel.retry") ?? "Retry"}>
                <div style={{ height: "100%", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }}>
                  {/* The tab strip row exists only while file tabs are open; closed, the explorer owns the whole panel height. */}
                  {fileTabs.length > 0 && (
                    <div className="right-panel-toolbar" style={{ display: "flex", alignItems: "center", flexShrink: 0, background: "var(--bg-panel)", borderBottom: "1px solid var(--border)", minHeight: "var(--shell-topbar-height)" }}>
                      <div style={{ flex: 1, overflow: "hidden" }}>
                        <TabBar tabs={fileTabs} activeTabId={activeFileTabId ?? ""} onSelectTab={setActiveFileTabId} onCloseTab={handleCloseFileTab} />
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (!activeFileTab) return;
                          // Reveal only makes sense for the tab belonging to the read
                          // session; otherwise point the user at that session first.
                          if ((activeFileTab.sourceSessionId ?? null) === sourceSessionId) {
                            setRevealTarget({ path: activeFileTab.filePath, hostId: activeFileTab.hostId });
                          } else {
                            toast.info(t("appShell.revealSourceSession"));
                          }
                        }}
                        title={t("appShell.revealInExplorer") ?? "Reveal in explorer"}
                        aria-label={t("appShell.revealInExplorer") ?? "Reveal in explorer"}
                        className="shell-toolbar-btn ui-focus-ring"
                      >
                        <LocateFixed size={16} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={handleCloseAllFileTabs}
                        title={t("appShell.closeAllFiles")}
                        aria-label={t("appShell.closeAllFiles")}
                        className="shell-toolbar-btn ui-focus-ring"
                      >
                        <X size={16} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  {/* With no file tabs open the explorer owns the panel — give
                      it a slim toolbar so the show-ignored-files toggle has a
                      home on the Files tab in both states. */}
                  {fileTabs.length === 0 && (
                    <div className="right-panel-toolbar" style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 2, flexShrink: 0, background: "var(--bg-panel)", borderBottom: "1px solid var(--border)", minHeight: 32, padding: "0 6px" }}>
                      {explorerIsRepo && (
                        <button
                          type="button"
                          onClick={() => { setWorkbenchRequestedView({ view: "git", nonce: Date.now() }); }}
                          title={t("appShell.gitChangesCount", { count: explorerGitCount }) ?? `${explorerGitCount} changed`}
                          aria-label={t("appShell.gitChangesCount", { count: explorerGitCount }) ?? `${explorerGitCount} changed`}
                          className="shell-toolbar-btn ui-focus-ring"
                          style={{ fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", gap: 4, padding: "0 6px" }}
                        >
                          <GitBranch size={13} strokeWidth={1.8} aria-hidden="true" />
                          {explorerGitCount}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setFileSearchOpen(!fileSearchOpen)}
                        title={t("fileExplorer.searchFiles")}
                        aria-label={t("fileExplorer.searchFiles")}
                        aria-pressed={fileSearchOpen}
                        className="shell-toolbar-btn ui-focus-ring"
                        style={fileSearchOpen ? { color: "var(--accent)", background: "var(--bg-hover)" } : undefined}
                      >
                        <Search size={14} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => fileExplorerRef.current?.openUploadPicker()}
                        disabled={explorerUploadBusy}
                        title={t("sessionSidebar.uploadFilesTitle")}
                        aria-label={t("sessionSidebar.uploadFiles")}
                        className="shell-toolbar-btn ui-focus-ring"
                        style={explorerUploadBusy ? { opacity: 0.6, cursor: "default" } : undefined}
                      >
                        <Upload size={14} strokeWidth={1.8} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                  <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
                    {/* The explorer stays mounted (toggled via display) so its
                        directory-browsing state survives opening/closing file
                        tabs — unmounting it on the last tab close reset
                        expandedPaths and collapsed every folder. */}
                    <div style={{ display: fileTabs.length > 0 ? "none" : "block", height: "100%", minHeight: 0 }}>
                      {activeCwd ? (
                        <FileExplorer
                          key={`${currentHostId ?? LOCAL_HOST_ID}:${sourceSessionId ?? ""}:${activeCwd}`}
                          ref={fileExplorerRef}
                          cwd={activeCwd}
                          hostId={currentHostId ?? LOCAL_HOST_ID}
                          sourceSessionId={sourceSessionId}
                          refreshKey={explorerRefreshKey}
                          onOpenFile={openWorkspaceFile}
                          onAtMention={handleAtMention}
                          onAtMentions={handleAtMentions}
                          onRefreshDone={handleExplorerRefreshDone}
                          onUploadBusyChange={setExplorerUploadBusy}
                          fileSearchOpen={fileSearchOpen}
                          onFileSearchOpenChange={setFileSearchOpen}
                          activeFilePath={activeFileMatchesSource ? activeFileTab?.filePath ?? null : null}
                          revealPath={revealTarget && revealTarget.hostId === (currentHostId ?? LOCAL_HOST_ID) ? revealTarget.path : null}
                          onRevealDone={() => setRevealTarget(null)}
                          onGitStatusChange={handleExplorerGitStatus}
                        />
                      ) : (
                        <div style={{ padding: 20, color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center" }}>{t("appShell.noActiveSession") ?? "Open a workspace to browse files."}</div>
                      )}
                    </div>
                    <div style={{ display: fileTabs.length > 0 ? "block" : "none", height: "100%", minHeight: 0 }}>
                      {fileTabs.map((tab) => (
                        <div key={tab.id} style={{ display: tab.id === activeFileTabId ? "block" : "none", height: "100%", minHeight: 0 }}>
                          <FileViewer filePath={tab.filePath} hostId={tab.hostId} cwd={tab.sourceCwd ?? undefined} sourceSessionId={tab.sourceSessionId} gitRefreshKey={explorerRefreshKey} onMentionLines={tab.id === activeFileTabId && rightPanelOpen && (tab.sourceSessionId ?? null) === (selectedSession?.id ?? null) ? handleFileLineMention : undefined} onOpenFile={(filePath) => handleOpenFile(filePath, getFileName(filePath), { hostId: tab.hostId, cwd: tab.sourceCwd ?? activeCwd, sessionId: tab.sourceSessionId ?? null })} active={tab.id === activeFileTabId && rightPanelOpen} />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </PanelErrorBoundary>
            )}
            agents={(
              <PanelErrorBoundary title={t("rightPanel.agents") ?? "Agents"} unavailable={t("rightPanel.unavailable") ?? "is temporarily unavailable"} retryLabel={t("rightPanel.retry") ?? "Retry"}>
                {selectedSubagent ? <SubagentDetailPanel subagent={selectedSubagent} sessionId={selectedSession?.id ?? null} onBack={() => setSelectedSubagent(null)} /> : subagents ? <AgentsPanel subagents={subagents} onSelectSubagent={(subagent) => { setSelectedSubagent(subagent); setWorkbenchRequestedView({ view: "agents", nonce: Date.now() }); setRightPanelOpen(true); }} /> : <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center", padding: 24 }}>{t("appShell.noActiveSession") ?? "Open a session to see its agents."}</div>}
              </PanelErrorBoundary>
            )}
            onOpenFile={(filePath, fileName) => handleOpenFile(filePath, fileName, { hostId: workspaceHostId, cwd: explorerCwd, sessionId: selectedSession?.id ?? null })}
          />
        </div>
    {startedNoticeVisible && (
      <UpdateNoticeDialog ompVersion={ompVersion} isUpdate={startedNoticeIsUpdate} onClose={() => setStartedNoticeVisible(false)} />
    )}
    {settingsTab && (
      <SettingsConfig
        activeTab={settingsTab}
        cluster={clusterSettings}
        toolCallsDefaultCollapsed={toolCallsDefaultCollapsed}
        onToolCallsDefaultCollapsedChange={handleToolCallsDefaultCollapsedChange}
        hideToolActivity={hideToolActivity}
        onHideToolActivityChange={handleHideToolActivityChange}
        neverFoldActivity={neverFoldActivity}
        onNeverFoldActivityChange={handleNeverFoldActivityChange}
        showToolCallsUnfolded={showToolCallsUnfolded}
        onShowToolCallsUnfoldedChange={handleShowToolCallsUnfoldedChange}
        showGoalTokenBudget={showGoalTokenBudget}
        onShowGoalTokenBudgetChange={handleShowGoalTokenBudgetChange}
        thinkingDisplayMode={thinkingDisplayMode}
        onThinkingDisplayModeChange={handleThinkingDisplayModeChange}
        extendedThinkingBlock={extendedThinkingBlock}
        onExtendedThinkingBlockChange={handleExtendedThinkingBlockChange}
        onHideThinkingBlockChange={setHideThinkingBlock}
        extendedBlocks={extendedBlocks}
        onExtendedBlocksChange={handleExtendedBlocksChange}
        sessionInfoButtonVisible={sessionInfoButtonVisible}
        onSessionInfoButtonChange={handleSessionInfoButtonChange}
        showJumpToBottomButton={showJumpToBottomButton}
        onShowJumpToBottomButtonChange={handleShowJumpToBottomButtonChange}
        toolOutputCapEnabled={toolOutputCapEnabled}
        onToolOutputCapChange={handleToolOutputCapChange}
        thinkingAutoFollowEnabled={thinkingAutoFollowEnabled}
        onThinkingAutoFollowChange={handleThinkingAutoFollowChange}
        messageActionsVisible={messageActionsVisible}
        onMessageActionsVisibleChange={handleMessageActionsVisibleChange}
        toolInputExpanded={toolInputExpanded}
        onToolInputExpandedChange={handleToolInputExpandedChange}
        messageTimeFormat={messageTimeFormat}
        onMessageTimeFormatChange={handleMessageTimeFormatChange}
        panelsSwapped={panelsSwapped}
        onPanelsSwappedChange={handlePanelsSwappedChange}
        gitStatsPlacement={gitStatsPlacement}
        onGitStatsPlacementChange={handleGitStatsPlacementChange}
        workspaceGitGraphButton={workspaceGitGraphButton}
        onWorkspaceGitGraphButtonChange={handleWorkspaceGitGraphButtonChange}
        workspaceButtonsMode={workspaceButtonsMode}
        onWorkspaceButtonsModeChange={handleWorkspaceButtonsModeChange}
        contextRingMobile={contextRingMobile}
        onContextRingMobileChange={handleContextRingMobileChange}
        hubBarLayout={hubBarLayout}
        onHubBarLayoutChange={handleHubBarLayoutChange}
        liveStatusPlacement={liveStatusPlacement}
        onLiveStatusPlacementChange={handleLiveStatusPlacementChange}
        hubBarsVisible={hubBarsVisible}
        onHubBarsVisibleChange={handleHubBarsVisibleChange}
        composerAccentBg={composerAccentBg}
        onComposerAccentBgChange={handleComposerAccentBgChange}
        openUrlAutomatically={openUrlAutomatically}
        onOpenUrlAutomaticallyChange={handleOpenUrlAutomaticallyChange}
        cwd={activeCwd ?? selectedSession?.cwd ?? newSessionCwd}
        remoteHost={settingsHostId !== undefined}
        sessionId={selectedSession?.id ?? null}
        onModelsSaved={() => setModelsRefreshKey((k) => k + 1)}
        onPluginsReloaded={() => setSessionKey((k) => k + 1)}
        onSelectTab={setSettingsTab}
        onClose={() => setSettingsTab(null)}
      />
    )}
    <UsageDashboardModal
      open={usageDashboardOpen}
      onOpenChange={setUsageDashboardOpen}
      initialTab={usageDashboardTab}
      onOpenSessionFile={handleOpenSessionFromFile}
    />
    <LocalDaemonBanner />
    {archiveBrowserOpen && (
      <ArchiveBrowser
        open={archiveBrowserOpen}
        onClose={() => setArchiveBrowserOpen(false)}
        onRestored={handleArchiveRestored}
      />
    )}
    </div>
    </ToastProvider>
    </TooltipProvider>
    <DesktopUpdateBanner />
    </>
  );
}
