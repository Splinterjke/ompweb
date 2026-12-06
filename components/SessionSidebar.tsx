"use client";

import { createContext, memo, useEffect, useId, useLayoutEffect, useState, useCallback, useRef, useMemo, use, useDeferredValue, useSyncExternalStore, type CSSProperties, type DragEvent as ReactDragEvent, type Dispatch, type ReactNode, type Ref, type RefObject, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { Popover } from "@base-ui/react/popover";
import type { AgentMessage, ExitedRpcSession, ManagedProject, ProjectLaunchConfig, RunningSessionMeta, SessionInfo } from "@/lib/types";
import type { GitStatsPlacement, WorkspaceGitGraphButton } from "./AppShell";
import { useGitWorkspace } from "@/hooks/useGitWorkspace";
import { formatExitedSessionNotice, useI18n } from "@/lib/i18n";
import { formatApiError } from "@/lib/i18n/api-error";
import { DirectoryPicker } from "./DirectoryPicker";
import { ProjectLaunchConfigDialog } from "./ProjectLaunchConfigDialog";
import { BackendStatusButton } from "./BackendDiagnostics";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer";
import type { WorkspaceFileSource } from "@/lib/workspace-types";
import { Tooltip } from "./ui/primitives";
import { ConfirmDialog } from "./ui/field";
import { toast } from "@/components/ui/toast";
import { copyText } from "@/lib/clipboard";
import { hasDraft, subscribeDrafts } from "@/lib/draft-store";
import { transcriptToMarkdown } from "@/lib/transcript";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useRunBadges } from "@/hooks/useRunBadges";
import { clearLastOpenSession, clearLastOpenSessionGlobal, getLastOpenSession, getLastOpenSessionGlobal, setLastOpenSession, setLastOpenSessionGlobal, workspaceKeyOf } from "@/lib/workspace-memory";
import { LOCAL_HOST_ID, foldedHostProjectKey, groupProjectsByHost, groupSessionsByProject, hostProjectKey, projectIdentity, projectTargetId, nextPinOrder, orderProjects, projectActivityCounts, remoteHostId, type ProjectSortMode } from "@/lib/project-ordering";
import { isLinkUp, type HostStatus } from "@/lib/hosts/host";
import { useHostRows } from "@/hooks/useHostRows";
import { HOST_STATUS_COLOR, hostName, hostStatusText } from "./host-status";
import { partitionPinnedSessions, pinBeforeForDrop, restoreSessionPin, withSessionPinned, withSessionPinPlaced } from "@/lib/session-pins";
import { comparableProjectPath } from "@/lib/comparable-path";
import { initialSessionMatches } from "@/lib/initial-navigation";
import { isImeConfirmEnter } from "@/lib/ime-enter";
import { SessionSearchMatches, type SearchMatchTarget } from "./SessionSearchMatches";
import { compileSearchQuery, scoreSearchFields, searchField, TITLE_WEIGHT } from "@/lib/session-search";
import { AlertTriangle, Archive, ArrowDownUp, ArrowLeft, ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, Clock, FileUp, Folder, FolderTree, GitBranch, Loader2, MessageCircleQuestion, MoreHorizontal, PanelsTopLeft, Pencil, Pin, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, Smartphone, Trash2, Upload, X } from "lucide-react";
import { openEventStream } from "@/lib/event-stream";
import {
  loadRecentRuns,
  recordCompletedRun,
  removeActiveFromCompleted,
  saveRecentRuns,
  seedRecentRuns,
  type RecentRunEntry,
} from "@/lib/recent-runs";
import { useRecentRunsLimit } from "@/hooks/useRecentRunsLimit";
import { ARCHIVE_OLDER_THAN_BUCKET_MS, type ArchiveOlderThanBucket } from "@/lib/archive-older-than";
import { publishSessionsChanged } from "@/lib/session-change-bus";
import { SchedulersPanel } from "./SchedulersPanel";
import { EventActionsPanel } from "./EventActionsPanel";
import { UsageSidebarPanel } from "./UsageSidebarPanel";
import { SeparatorHandle } from "./SeparatorHandle";
import { SectionChevron } from "./SectionChevron";
import { readStoredSectionHeight, useAdjacentSectionResize, SECTION_MIN_HEIGHT, SECTION_MIN_CONTENT } from "@/hooks/useSectionResize";
import { useGitStats, type CwdGitStats } from "@/hooks/useGitStatus";
import { parseTitleCard } from "@/lib/title-card";
import { TitleCardBadge } from "./TitleCardBadge";
import { loadPinnedSessionsCollapsed, savePinnedSessionsCollapsed } from "./SessionSidebar-helpers";
import type { SubagentInfo } from "@/lib/subagent-types";
import { SubagentStatusIcon } from "./SubagentStatusIcon";

declare global {
  interface Window {
    ompWebDesktop?: {
      openSessionWindow?: (sessionId: string) => Promise<{ ok: boolean; reason?: string }>;
    };
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
    };
  }
}

interface Props extends SubagentRowsProps {
  selectedSessionId: string | null;
  /** The active session can exist in memory before its JSONL file is flushed. */
  optimisticSession?: SessionInfo | null;
  /** A title generated OUTSIDE the sidebar (the chat generate-title wand).
   *  Mirrored into the optimistic-rename overlay so the row updates at once,
   *  even while the server list still races omp's on-disk title write; the
   *  existing settle effect drops it once the fetched name matches. */
  optimisticRename?: { id: string; name: string; nonce: number } | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string | null, hostId?: string, project?: ManagedProject) => void;
  initialSessionId?: string | null;
  initialSessionHostId?: string;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  /** Host `selectedCwd` lives on (this machine when absent). */
  selectedHostId?: string | null;
  selectedLogicalProjectKey?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot: string | null, hostId: string, project?: ManagedProject) => void;
  onOpenFile?: (filePath: string, fileName: string, source: WorkspaceFileSource) => void;
  explorerRefreshKey?: number;
  onExplorerRefresh?: () => void;
  explorerRefreshing?: boolean;
  onExplorerRefreshDone?: () => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  onAtMentions?: (relativePaths: string[]) => void;
  /** Opens the app settings (pinned sidebar footer row). */
  onOpenSettings?: () => void;
  onOpenRemote?: () => void;
  /** True when an omp/ompweb update is available — shows a badge on the gear. */
  updateAvailable?: boolean;
  /** Opens the archived sessions browser. */
  onOpenArchive?: () => void;
  /** In-app back/forward over visited chat views (sidebar header buttons). */
  navigation?: {
    canBack: boolean;
    canForward: boolean;
    onBack: () => void;
    onForward: () => void;
    /** Platform shortcut label for the tooltip, e.g. "⌘[" / "Alt+←". */
    backShortcut: string;
    forwardShortcut: string;
  };
  /** Fired when the server restarts under us (SSE boot-epoch mismatch) so the
   *  parent can surface the "OmpWeb started" notice with a Refresh button. */
  onServerRestarted?: () => void;
  /** Fired when the rebuild reaper verifies the fresh bundle is served and
   *  broadcasts a UI refresh over SSE — the authoritative "this boot is a
   *  rebuild" signal. The server_boot path misses it (it reads the flag before
   *  the reaper's refresh POST lands), so the parent uses this to show the
   *  "Refresh page" button. */
  onUiUpdated?: () => void;
  /** Fired when a chat event action of the notification type fires (SSE
   *  `chat_event_action` frame from the running stream) so the parent can
   *  render the browser notification. */
  onChatEventAction?: (frame: { sessionId: string; title: string; message: string }) => void;
  /** Open the GitGraph for the given workspace (path). */
  onOpenGitGraph?: (path: string) => void;
  /** Reports the workspace list + current selection so the new-session composer
   *  can offer the destination workspace (kept in sync with the sidebar). */
  onWorkspaceOptionsChange?: (projects: ManagedProject[], selectedProject: string | null, cwd: string | null, hostId: string) => void;
  /** The active Git workspace's worktrees and actions (null when the active
   *  workspace is not a Git top-level repo); rendered by the right workbench's
   *  Worktrees view. */
  onWorktreeContextChange?: (ctx: WorktreeContext | null) => void;
  /** Opens the Add-workspace dialog (owned by the parent so the composer's
   *  "+ Add workspace" option can trigger it). */
  addProjectOpen: boolean;
  /** Host the open add-workspace picker is for (this machine when absent). */
  addProjectHostId?: string;
  setAddProjectOpen: (open: boolean, hostId?: string) => void;
  /** True while the Settings modal is open — drives the footer row's
   *  collapse chevron (right when closed, down when open). */
  settingsOpen?: boolean;
  /** Placement of git change stats in the workspace name row (Interface
   *  & Behavior setting): inline (same row), second (line below the name),
   *  or hidden. */
  gitStatsPlacement?: GitStatsPlacement;
  /** The GitGraph button on a workspace row (Interface & Behavior setting):
   *  "auto" shows it while the host answers that the folder is a Git
   *  repository, "always" shows it regardless of the probe, "hidden" removes
   *  the button and its probe. */
  workspaceGitGraphButton?: WorkspaceGitGraphButton;
  /** Closes the mobile sidebar drawer when the brand button is tapped. */
  onBrandClick?: () => void;
  /** Mobile full-screen drawer only: shows a top-left close control. */
  onClose?: () => void;
  /** The trimmed search query ("" while no search runs): the chat highlights its hits. */
  onSearchQueryChange?: (query: string) => void;
  /** A hit picked from a session's match list; the session is opened too. */
  onOpenSearchMatch?: (target: SearchMatchTarget) => void;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
  /** Under omp's agent-managed worktree base (~/.omp/wt by default). */
  agentManaged?: boolean;
}

interface WorktreeState {
  hostId: string;
  /** The cwd this data was fetched for — guards against stale responses */
  forCwd: string;
  projectRoot: string;
  isGit: boolean;
  /** False when forCwd is a repo subdirectory — the switcher is hidden there
   *  because subdir sessions keep their own project identity */
  isTopLevel: boolean;
  worktrees: WorktreeEntry[];
  error?: string;
}

/** The active Git workspace's worktrees plus the actions that change them
 *  (owned by SessionSidebar, rendered by the right workbench's Worktrees view). */
export interface WorktreeContext {
  hostId: string;
  projectRoot: string;
  worktrees: WorktreeEntry[];
  /** Set when the worktree lookup failed for this Git workspace. */
  error?: string;
  /** Path of the worktree the workspace currently points at. */
  currentPath: string;
  select(path: string): void;
  /** Creates the branch's worktree and selects it; rejects with an Error whose message is user-facing. */
  create(branch: string): Promise<void>;
  /** Resolves "dirty" when the worktree has uncommitted changes and force was false; rejects with a user-facing Error otherwise. */
  remove(path: string, force: boolean): Promise<"removed" | "dirty">;
}

/** Normalize a repository/project path for use as a Git-state map key. The
 *  same physical repo may be reached via different path spellings (forward /
 *  back slashes, drive-letter casing); folding them makes distinct spellings
 *  resolve to one shared Git context, while genuinely different repos stay
 *  separate. */
function normalizeProjectKey(value: string): string {
  // Clip trailing separators and unify separators. Fold case when the path is
  // Windows-style (drive-letter rooted or backslash-y) so Drive:\ vs C:\ and
  // path casing variants map to the same repository, while preserving
  // case-sensitivity for POSIX paths (client has no process.platform).
  const isWindowsPath = /^[a-zA-Z]:/.test(value) || value.includes("\\");
  const normalized = value.replace(/[\/]+$/, "").replace(/\\/g, "/");
  return isWindowsPath ? normalized.toLowerCase() : normalized;
}

// Bounded retry window for restoring a brand-new session from its URL before
// omp flushes the JSONL (typically appears within a second or two of the
// first prompt, so 8 × 1s covers it without hanging a dead link forever).
// A just-created URL session may need a brief moment before its JSONL appears,
// but keeping the whole desktop shell behind the boot overlay for eight
// seconds makes a stale URL look like a hung frontend. Four short retries
// still cover the flush race without turning normal startup into a long wait.
const INITIAL_RESTORE_RETRY_MS = 350;
const INITIAL_RESTORE_MAX_ATTEMPTS = 4;

const UNREAD_SESSIONS_STORAGE_KEY = "omp-web:unread-session-ids";
/** Persisted pixel height of the resizable File Explorer section. */
const EXPLORER_HEIGHT_KEY = "omp-web:explorer-section-height";
/** Stable empty list: sort modes that ignore sessions keep their memo inputs fixed. */
const NO_SESSIONS: SessionInfo[] = [];

function loadUnreadSessionIds(): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const raw = window.localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return new Set(parsed.filter((id): id is string => typeof id === "string"));
    return new Set();
  } catch {
    return new Set();
  }
}

function saveUnreadSessionIds(ids: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    if (ids.size === 0) window.localStorage.removeItem(UNREAD_SESSIONS_STORAGE_KEY);
    else window.localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

 const EXPANDED_PROJECTS_STORAGE_KEY = "omp-web:expanded-projects";

/** Per-workspace "Show N more" toggle key (normalized path so worktrees and
 *  case/casing variants share one entry). */
 function showAllStorageKey(projectPath: string): string {
   return `omp-web:show-all-sessions:${comparableProjectPath(projectPath)}`;
 }

/** Shared empty set for the no-stored-expansion default (never mutated). */
const EMPTY_PROJECT_SET: ReadonlySet<string> = new Set();

/** Persisted expanded-project paths. Returns null when nothing was stored —
 *  the sidebar then defaults to expanding only the active project. */
function loadExpandedProjects(): Set<string> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((path): path is string => typeof path === "string" && path.length > 0));
    }
    return null;
  } catch {
    return null;
  }
}

function saveExpandedProjects(paths: Set<string>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, JSON.stringify([...paths]));
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

const PROJECT_SORT_STORAGE_KEY = "omp-web:project-sort";

function loadProjectSortMode(): ProjectSortMode {
  if (typeof window === "undefined") return "none";
  try {
    const raw = window.localStorage.getItem(PROJECT_SORT_STORAGE_KEY);
    return raw === "alphabetical" || raw === "updated" ? raw : "none";
  } catch {
    return "none";
  }
}

function saveProjectSortMode(mode: ProjectSortMode): void {
  if (typeof window === "undefined") return;
  try {
    if (mode === "none") window.localStorage.removeItem(PROJECT_SORT_STORAGE_KEY);
    else window.localStorage.setItem(PROJECT_SORT_STORAGE_KEY, mode);
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}

/** Substitute the home dir prefix with ~ (no path truncation — see PathLabel) */
export function displayCwd(cwd: string, homeDir?: string): string {
  return (homeDir && cwd.startsWith(homeDir)) ? "~" + cwd.slice(homeDir.length) : cwd;
}

/** Final folder name of a project path, portable across / and \ separators. */
function projectLabel(projectPath: string): string {
  const trimmed = projectPath.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/**
 * Path label that ellipsizes on the LEFT, keeping the (most relevant) trailing
 * segments visible: "…orkspace/pi-web". Shows as much of the path as fits
 * instead of a fixed number of segments. The rtl container moves the ellipsis
 * to the left edge; the inner plaintext bidi isolation keeps the path itself
 * rendered strictly left-to-right (no punctuation reordering).
 */
export function PathLabel({ text, style }: { text: string; style?: CSSProperties }) {
  return (
    <span
      style={{
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        display: "block",
        minWidth: 0,
        lineHeight: 1.35,
        direction: "rtl",
        textAlign: "left",
        ...style,
      }}
    >
      <span style={{ unicodeBidi: "plaintext" }}>{text}</span>
    </span>
  );
}

function formatRelativeTime(value: string, _locale: string, now: number): string | null {
  const timestamp = new Date(value).getTime();
  if (!Number.isFinite(timestamp)) return null;

  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;

  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;

  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

const SIDEBAR_BUTTON_TRANSITION = "background var(--dur-fast) var(--ease-out-warm), color var(--dur-fast) var(--ease-out-warm), border-color var(--dur-fast) var(--ease-out-warm)";


/** Quiet square icon button used across the sidebar chrome (header, section
 *  headers, footer). Stays visually subdued; the accent appears on hover and
 *  when active (e.g. an applied filter). `menuExpanded` makes it a menu
 *  trigger (aria-haspopup/aria-expanded instead of aria-pressed). */
function SidebarIconButton({
  ref,
  label,
  title,
  onClick,
  active = false,
  menuExpanded,
  disabled = false,
  children,
}: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  title?: string;
  onClick: () => void;
  active?: boolean;
  menuExpanded?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  return (
    <Tooltip content={title ?? label}>
      <button
      ref={ref}
      type="button"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      {...(menuExpanded === undefined
        ? { "aria-pressed": active }
        : { "aria-haspopup": "menu" as const, "aria-expanded": menuExpanded })}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 26, height: 26, padding: 0, flexShrink: 0, lineHeight: 0,
        background: active || hovered ? "var(--bg-hover)" : "none",
        border: "none",
        borderRadius: "var(--radius-control)",
        color: active ? "var(--accent)" : hovered ? "var(--accent)" : "var(--text-dim)",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.5 : 1,
        transition: SIDEBAR_BUTTON_TRANSITION,
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {children}
    </button>
    </Tooltip>
  );
}

const MENU_MARGIN = 5;
const MENU_VIEWPORT_PAD = 8;

/**
 * Overflow menu rendered through a portal to document.body so it always
 * floats above every sidebar row: it is never clipped by the workspace list's
 * overflow and never covered by sibling stacking contexts (each workspace
 * section isolates its own context). Positioned from the anchor button's
 * viewport rect, flips to the other side of the anchor when there is no room,
 * follows the anchor while the sidebar scrolls, and closes on outside press
 * or Escape.
 */
function SidebarPortalMenu({
  anchor,
  open,
  onClose,
  placement = "below",
  align = "end",
  minWidth = 136,
  point,
  style,
  children,
}: {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  placement?: "below" | "above";
  /** "end" right-aligns to the anchor, "start" left-aligns to it. */
  align?: "start" | "end";
  minWidth?: number;
  /** Open at this viewport point (a context-menu event) instead of at the anchor. */
  point?: { x: number; y: number } | null;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // Refs are passed as arguments so the callback stays dependency-clean
  // (no ref.current access inside) for the React Compiler.
  const computePos = useCallback((el: HTMLElement | null, menu: HTMLDivElement | null) => {
    if (!el || !menu) return;
    const r = el.getBoundingClientRect();
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    // --ui-scale / zoom makes getBoundingClientRect() scaled while offsetWidth is unscaled.
    // Convert the anchor rect to unscaled CSS pixels so the fixed menu (also zoomed) lands correctly.
    // No local rule defines --ui-scale yet; the fallback to 1 keeps behavior identical until one does.
    let scale = 1;
    if (typeof document !== "undefined") {
      const raw = getComputedStyle(document.documentElement).getPropertyValue("--ui-scale");
      const v = parseFloat(raw);
      if (Number.isFinite(v) && v > 0) scale = v;
    }
    const ru = scale !== 1 ? { top: r.top / scale, right: r.right / scale, bottom: r.bottom / scale, left: r.left / scale } : r;
    // The viewport in the same unscaled CSS pixels as the menu's position.
    const vw = window.innerWidth / scale;
    const vh = window.innerHeight / scale;
    let top: number;
    if (placement === "above") {
      top = ru.top - height - MENU_MARGIN;
      if (top < MENU_VIEWPORT_PAD) {
        top = Math.min(ru.bottom + MENU_MARGIN, vh - height - MENU_VIEWPORT_PAD);
      }
    } else {
      top = ru.bottom + MENU_MARGIN;
      if (top + height > vh - MENU_VIEWPORT_PAD) {
        top = ru.top - height - MENU_MARGIN;
      }
    }
    if (top < MENU_VIEWPORT_PAD) top = MENU_VIEWPORT_PAD;
    const left = point
      ? Math.max(MENU_VIEWPORT_PAD, Math.min(point.x / scale, vw - width - MENU_VIEWPORT_PAD))
      : align === "start"
        ? Math.max(MENU_VIEWPORT_PAD, Math.min(ru.left, vw - width - MENU_VIEWPORT_PAD))
        : Math.max(MENU_VIEWPORT_PAD, Math.min(ru.right - width, vw - width - MENU_VIEWPORT_PAD));
    if (point) top = Math.max(MENU_VIEWPORT_PAD, Math.min(point.y / scale, vh - height - MENU_VIEWPORT_PAD));
    setPos({ top, left });
  }, [placement, align, point]);

  // Measure on open: the portal is mounted during commit, so the menu's own
  // size is available synchronously in the layout effect.
  useLayoutEffect(() => {
    if (!open) return;
    computePos(anchor.current, menuRef.current);
  }, [open, computePos, anchor]);

  // Reposition while open — the sidebar is resizable and the list scrolls.
  useEffect(() => {
    if (!open) return;
    const update = () => computePos(anchor.current, menuRef.current);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [open, computePos, anchor]);

  // Close on outside press / Escape and handle keyboard arrow navigation.
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => {
      // A radio menu opens on its checked item.
      const menu = menuRef.current;
      (menu?.querySelector<HTMLButtonElement>('button[aria-checked="true"]:not([disabled])')
        ?? menu?.querySelector<HTMLButtonElement>("button:not([disabled])"))?.focus();
    }, 0);
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (anchor.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing
        && e.key.length === 1 && menuRef.current?.contains(e.target as Node)) {
        const button = Array.from(menuRef.current.querySelectorAll<HTMLButtonElement>("button[data-menu-shortcut]:not([disabled])"))
          .find((item) => item.dataset.menuShortcut === e.key.toLowerCase());
        if (button) {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) button.click();
          return;
        }
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        onClose();
        anchor.current?.focus();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !(e.target as HTMLElement | null)?.closest?.("input, textarea")) {
        e.preventDefault();
        const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? []);
        if (buttons.length === 0) return;
        const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const nextIndex = e.key === "ArrowDown"
          ? (currentIndex + 1) % buttons.length
          : (currentIndex - 1 + buttons.length) % buttons.length;
        buttons[nextIndex]?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose, anchor]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{
        position: "fixed",
        top: pos ? pos.top : -9999,
        left: pos ? pos.left : -9999,
        visibility: pos ? "visible" : "hidden",
        zIndex: 1000,
        minWidth,
        // Long labels (worktree branches) ellipsize instead of pushing the menu
        // off-screen. Viewport units are not zoomed, so divide by the interface
        // scale (undefined locally → 1 keeps today's exact behavior).
        maxWidth: `calc(100vw / var(--ui-scale, 1) - ${2 * MENU_VIEWPORT_PAD}px)`,
        padding: 4,
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-control)",
        background: "var(--bg-panel)",
        boxShadow: "var(--shadow-pop)",
        ...style,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

/** The host a project or session belongs to: this machine unless it says otherwise. */
const hostOf = (item: { hostId?: string }): string => item.hostId ?? LOCAL_HOST_ID;
const projectRequestTarget = (project: ManagedProject) => project.poolId && project.projectId
  ? { poolId: project.poolId, projectId: project.projectId }
  : { cwd: project.path, hostId: remoteHostId(project.hostId) };
const THIS_MACHINE = { id: LOCAL_HOST_ID, label: "" };
const COLLAPSED_HOSTS_STORAGE_KEY = "omp-web:collapsed-hosts";

function loadCollapsedHosts(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_HOSTS_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** Where a live session runs: its cwd and, on a remote host, that host's id. */
interface LivePlace {
  cwd: string;
  hostId?: string;
  poolId?: string;
  projectId?: string;
  projectKey?: string;
  /** Running entries only: a blocking dialog waits for the user. */
  awaitingInput?: boolean;
}

/** Where a live session the session list lacks gets its placeholder row: the
 *  freshest source that knows it, host included, so a remote run is never
 *  grouped under This machine; else the selected workspace. */
function livePlace(
  id: string,
  optimistic: (LivePlace & { id: string }) | null | undefined,
  running: Readonly<Record<string, LivePlace>>,
  exited: ReadonlyMap<string, LivePlace>,
  known: ReadonlyMap<string, LivePlace>,
  selected: LivePlace,
): LivePlace {
  return (optimistic?.id === id ? optimistic : undefined) ?? running[id] ?? exited.get(id) ?? known.get(id) ?? selected;
}

/** True when a host is link-up in `next` but was not in `prev` (a host new to
 *  the list counts). On the first snapshot (`prev` null) only a linked remote
 *  host counts: the initial load already has this machine's sessions, but a
 *  remote host may have linked after that load. */
function hostsCameOnline(
  prev: ReadonlyArray<{ id: string; status: HostStatus }> | null,
  next: ReadonlyArray<{ id: string; status: HostStatus }>,
): boolean {
  if (!prev) return next.some((host) => host.id !== LOCAL_HOST_ID && isLinkUp(host.status));
  const wasUp = new Set(prev.filter((host) => isLinkUp(host.status)).map((host) => host.id));
  return next.some((host) => isLinkUp(host.status) && !wasUp.has(host.id));
}

interface SessionTreeNode {
  session: SessionInfo;
  children: SessionTreeNode[];
}

function buildSessionTree(sessions: SessionInfo[], scores?: Map<string, number>): SessionTreeNode[] {
  const byId = new Map<string, SessionTreeNode>();
  for (const s of sessions) {
    byId.set(s.id, { session: s, children: [] });
  }

  // Build a map of parentSessionId chains so we can resolve missing ancestors
  const parentOf = new Map<string, string>();
  for (const s of sessions) {
    if (s.parentSessionId) parentOf.set(s.id, s.parentSessionId);
  }

  // Walk up the parentSessionId chain to find the nearest ancestor that exists in byId
  function resolveAncestor(id: string): string | null {
    let cur = parentOf.get(id);
    const visited = new Set<string>();
    while (cur) {
      if (visited.has(cur)) return null; // cycle guard
      visited.add(cur);
      if (byId.has(cur)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  }

  const roots: SessionTreeNode[] = [];
  for (const node of byId.values()) {
    const ancestor = resolveAncestor(node.session.id);
    if (ancestor) {
      byId.get(ancestor)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort each level by search score (when searching), then modified desc
  const sort = (nodes: SessionTreeNode[]) => {
    nodes.sort((a, b) => ((scores?.get(b.session.id) ?? 0) - (scores?.get(a.session.id) ?? 0)) || b.session.modified.localeCompare(a.session.modified));
    nodes.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

function mostRecentSessionForWorkspace(sessions: SessionInfo[], workspace: string): SessionInfo | undefined {
  const comparableWorkspace = comparableProjectPath(workspace);
  return sessions
    .filter((session) => comparableProjectPath(workspaceKeyOf(session)) === comparableWorkspace)
    .sort((a, b) => b.modified.localeCompare(a.modified))[0];
}

function OmpWebTitle({ onMobileClick }: { onMobileClick?: () => void }) {
  const isMobile = useIsMobile();
  const brand = (
    <>
      <span style={{ color: "var(--accent)" }}>omp</span>
      <span style={{ color: "var(--text)" }}>web</span>
    </>
  );
  const style = {
    background: "none",
    border: "none",
    padding: 0,
    fontWeight: 700,
    fontSize: "calc(14px * var(--ui-font-scale-lg, 1))",
    letterSpacing: "-0.01em",
    fontFamily: "var(--font-mono)",
    minWidth: "6ch",
    lineHeight: 1,
    textAlign: "left",
  } as const;
  // Mobile: the brand doubles as the drawer's collapse button — the hover
  // state makes it read as a button, not a logo. On desktop it is a
  // static label (no click behavior, no animation), except for untagged
  // (source) builds: those embed their commit identity (#404), and clicking
  // the brand reveals it. Tagged releases carry a version only and stay static.
  const commitHash = process.env.OMP_WEB_PUBLIC_COMMIT_HASH;
  const commitDate = process.env.OMP_WEB_PUBLIC_COMMIT_DATE;
  const hasCommitDetails = Boolean(commitHash && commitDate);
  return isMobile && onMobileClick ? (
    <button
      type="button"
      onClick={onMobileClick}
      aria-label="Collapse sidebar"
      className="ui-focus-ring"
      style={{ ...style, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6, padding: "2px 6px", borderRadius: 6 }}
      onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
    >
      {brand}
    </button>
  ) : hasCommitDetails ? (
    <Popover.Root>
      <Popover.Trigger
        aria-label="omp web"
        className="ui-focus-ring"
        title="Show build commit"
        style={{ ...style, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6, padding: "2px 6px", borderRadius: 6 }}
      >
        {brand}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="start" sideOffset={8} collisionPadding={8} style={{ zIndex: 220 }}>
          <Popover.Popup
            className="picker-panel ui-focus-ring"
            style={{ padding: 12, width: 280, maxWidth: "calc((100vw - 16px) / var(--ui-scale, 1))", fontFamily: "var(--font-mono)", fontSize: 12 }}
          >
            <Popover.Title style={{ margin: "0 0 6px", fontSize: 12, color: "var(--text-muted)" }}>{commitDate}</Popover.Title>
            <Popover.Description style={{ margin: 0, overflowWrap: "anywhere", color: "var(--text)" }}>{commitHash}</Popover.Description>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  ) : (
    <span aria-label="omp web" style={style}>
      {brand}
    </span>
  );
}
export function SessionSidebar({ selectedSessionId, subagent, onSelectSubagent, optimisticSession, optimisticRename, onSelectSession, onNewSession, initialSessionId, initialSessionHostId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, selectedHostId: selectedHostIdProp, selectedLogicalProjectKey, onCwdChange, onWorkspaceOptionsChange, onWorktreeContextChange, addProjectOpen, addProjectHostId = LOCAL_HOST_ID, setAddProjectOpen, onOpenFile, explorerRefreshKey, onExplorerRefresh, explorerRefreshing, onExplorerRefreshDone, onAtMention, onAtMentions, onOpenSettings, onOpenRemote, onOpenArchive, navigation, onServerRestarted, onUiUpdated, onChatEventAction, onOpenGitGraph, updateAvailable, settingsOpen, onBrandClick, gitStatsPlacement = "inline", workspaceGitGraphButton = "auto", onClose, onSearchQueryChange, onOpenSearchMatch }: Props) {
  const subagentRows = useMemo(() => ({ subagent, onSelectSubagent }), [subagent, onSelectSubagent]);
  const viewedSessionId = subagent ? null : selectedSessionId;
  const { t } = useI18n();
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  // Pinned session ids in sidebar order (server-side, shared by every device).
  // The ref mirrors every write so the optimistic toggle can read the current
  // list outside a state updater; write only through commitPinnedSessionIds.
  const [pinnedSessionIds, setPinnedSessionIds] = useState<readonly string[]>([]);
  const pinnedSessionIdsRef = useRef<readonly string[]>([]);
  const commitPinnedSessionIds = useCallback((next: readonly string[]) => {
    pinnedSessionIdsRef.current = next;
    setPinnedSessionIds(next);
  }, []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string>("");
  // Host of selectedCwd: the same path can be a workspace on several hosts.
  const [selectedHostId, setSelectedHostId] = useState<string>(LOCAL_HOST_ID);
  const [selectedPoolKey, setSelectedPoolKey] = useState<string | null>(null);
  const { hosts, pools, poolsLoaded, poolsFailed } = useHostRows();
  const hostList = useMemo(() => {
    // Physical groups keep existing owner-bound work visible; only creation controls filter members.
    return [...(hosts ?? [THIS_MACHINE]), ...pools.map((pool) => ({ id: `pool:${pool.id}`, label: pool.label }))];
  }, [hosts, pools]);
  const selectedWorkspaceRef = useRef("");
  selectedWorkspaceRef.current = hostProjectKey(selectedHostId, selectedCwd ?? "");
  // Host group headers only exist once a remote host is linked.
  const showHostGroups = hostList.some((host) => host.id !== LOCAL_HOST_ID);
  // The server renders no groups; collapse state is read after mount.
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() => new Set());
  useEffect(() => setCollapsedHosts(loadCollapsedHosts()), []);
  const toggleHostCollapsed = useCallback((hostId: string) => {
    setCollapsedHosts((prev) => {
      const next = new Set(prev);
      if (!next.delete(hostId)) next.add(hostId);
      try {
        window.localStorage.setItem(COLLAPSED_HOSTS_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // Collapse state is a convenience; ignore storage errors.
      }
      return next;
    });
  }, []);
  // Why a host's sessions cannot be opened or started right now (null when they can).
  const hostUnavailableReason = useCallback((hostId: string): string | null => {
    const row = hosts?.find((host) => host.id === hostId);
    if (!row || isLinkUp(row.status)) return null;
    return t("hosts.unavailableReason", { host: hostName(t, row), status: hostStatusText(t, row) });
  }, [hosts, t]);
  // Managed + session-discovered projects (server-merged, hidden excluded).
  const [projects, setProjects] = useState<ManagedProject[]>([]);
  const selectedPoolProject = projects.find((project) => project.poolId && projectIdentity(project) === selectedPoolKey);
  const [draggedProject, setDraggedProject] = useState<ManagedProject | null>(null);
  // A session row is being dragged: an empty Pinned group shows as a drop zone.
  // Set a tick after dragstart (DOM changes inside dragstart can abort the
  // drag in Chrome); the ref lets a drag that ended first cancel it.
  const [sessionDragActive, setSessionDragActive] = useState(false);
  const sessionDragRef = useRef(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [addProjectBusy, setAddProjectBusy] = useState(false);
  const [addProjectError, setAddProjectError] = useState<string | null>(null);
  // Per-project expansion, persisted to localStorage (null = nothing stored).
  const [expandedProjects, setExpandedProjects] = useState<Set<string> | null>(() => loadExpandedProjects());
  // Project currently being removed (hide) — serializes remove requests.
  // Keyed by hostProjectKey so a remove on one host never dims another host's
  // identical path.
  const [removeProjectKey, setRemoveProjectKey] = useState<string | null>(null);
  // Worktree/branch/Git state is scoped per repository. It is cached in a
  // map keyed by the normalized repository root so switching workspaces never
  // leaks one project's branch/worktree data into another's UI (each project
  // keeps its own loaded Git state; a late async response for a previous repo
  // only updates that repo's entry, never the active one).
  const [worktreeStateByProject, setWorktreeStateByProject] = useState<Record<string, WorktreeState>>({});
  const [wtDropdownOpen, setWtDropdownOpen] = useState(false);
  const [wtNewOpen, setWtNewOpen] = useState(false);
  const [wtNewBranch, setWtNewBranch] = useState("");
  const [wtError, setWtError] = useState<string | null>(null);
  const [wtBusy, setWtBusy] = useState(false);
  const [wtConfirmRemove, setWtConfirmRemove] = useState<string | null>(null);
  const wtToggleRef = useRef<HTMLButtonElement>(null);
  const wtNewInputRef = useRef<HTMLInputElement>(null);
  const [explorerOpen, setExplorerOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("omp-web:explorer-section-open") === "1";
    } catch {
      return false;
    }
  });
  const [explorerKey, setExplorerKey] = useState(0);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [explorerHeight, setExplorerHeight] = useState<number>(() => readStoredSectionHeight(EXPLORER_HEIGHT_KEY));
  const explorerHeaderRef = useRef<HTMLDivElement>(null);
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  /** Optimistic session renames (id -> new name): shown in the list the
   *  moment the user commits a rename, before the (slow) PATCH round-trip
   *  completes. Cleared when the server-authoritative name matches, or when
   *  the rename fails. */
  const [pendingRenames, setPendingRenames] = useState<Record<string, string>>({});
  const [schedOpen, setSchedOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("omp-web:schedulers-panel-open") === "1";
    } catch {
      return false;
    }
  });
  const [schedHeight, setSchedHeight] = useState<number>(() => readStoredSectionHeight("omp-web:schedulers-section-height"));
  const [usageOpen, setUsageOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("omp-web:usage-panel-open") === "1";
    } catch {
      return false;
    }
  });
  const [usageHeight, setUsageHeight] = useState<number>(() => readStoredSectionHeight("omp-web:usage-section-height"));
  const [eventActionsOpen, setEventActionsOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem("omp-web:event-actions-panel-open") === "1";
    } catch {
      return false;
    }
  });
  const [eventActionsHeight, setEventActionsHeight] = useState<number>(() => readStoredSectionHeight("omp-web:event-actions-section-height"));
  const setSchedOpenPersist = useCallback((next: boolean) => {
    setSchedOpen(next);
    try {
      window.localStorage.setItem("omp-web:schedulers-panel-open", next ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, []);
  const setUsageOpenPersist = useCallback((next: boolean) => {
    setUsageOpen(next);
    try {
      window.localStorage.setItem("omp-web:usage-panel-open", next ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, []);
  const setEventActionsOpenPersist = useCallback((next: boolean) => {
    setEventActionsOpen(next);
    try {
      window.localStorage.setItem("omp-web:event-actions-panel-open", next ? "1" : "0");
    } catch {
      /* ignore */
    }
  }, []);

  const schedHeaderRef = useRef<HTMLDivElement>(null);
  const usageHeaderRef = useRef<HTMLDivElement>(null);
  const eventActionsHeaderRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const { runningSessionIds, applyAuthoritative: applyRunningIds, markExternallyRunning } = useRunBadges();
  /** id -> workspace/first-prompt metadata for running sessions whose file
   *  may not exist yet; keeps placeholder rows anchored to the SPAWNING
   *  workspace (not the one being viewed) and titled by the prompt. */
  const [runningMeta, setRunningMeta] = useState<Map<string, RunningSessionMeta>>(() => new Map());
  /** id -> where each live session runs (cwd + host), so a remote run's
   *  placeholder row is grouped under its own host, never This machine. */
  const [runningSessionPlaces, setRunningSessionPlaces] = useState<Record<string, LivePlace>>({});
  const awaitingInputIds = useMemo(() => new Set(Object.keys(runningSessionPlaces).filter((id) => runningSessionPlaces[id].awaitingInput)), [runningSessionPlaces]);
  const knownRunningPlacesRef = useRef<Map<string, LivePlace>>(new Map());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const { limit: recentRunsLimit } = useRecentRunsLimit();
  const [recentCompletedRuns, setRecentCompletedRuns] = useState<RecentRunEntry[]>(() => loadRecentRuns());
  const effectiveRecentCompletedSet = useMemo(() => {
    const timestampMap = new Map<string, number>();

    // 1. Live and persisted recent completed runs
    for (const r of recentCompletedRuns) {
      if (!runningSessionIds.has(r.sessionId)) {
        timestampMap.set(r.sessionId, r.completedAt);
      }
    }

    // 2. On-disk active sessions (fallback & recency backfill)
    for (const s of allSessions) {
      if (runningSessionIds.has(s.id)) continue;
      const isValid = (s.firstMessage && s.firstMessage !== "(no messages)") || s.messageCount > 0 || Boolean(s.name);
      if (!isValid) continue;
      const ts = new Date(s.modified).getTime();
      const existing = timestampMap.get(s.id);
      if (existing === undefined || ts > existing) {
        timestampMap.set(s.id, ts);
      }
    }

    // Sort by latest timestamp descending, pick top dynamic limit
    const sorted = [...timestampMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, recentRunsLimit);

    return new Set(sorted.map(([id]) => id));
  }, [recentCompletedRuns, allSessions, runningSessionIds, recentRunsLimit]);
  const [exitedSessions, setExitedSessions] = useState<Map<string, ExitedRpcSession>>(() => new Map());
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  // Relative session times must age while the sidebar stays open; one shared
  // minute clock avoids a timer per session row.
  const [relativeTimeNow, setRelativeTimeNow] = useState(() => Date.now());
  // Client-side workspace/session filtering (Workspaces header controls).
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [runningOnly, setRunningOnly] = useState(false);
  // Workspaces section collapse (chevron in the header toggles the list).
  const [workspacesOpen, setWorkspacesOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      return window.localStorage.getItem("omp-web:workspaces-open") !== "0";
    } catch {
      return true;
    }
  });
  const toggleWorkspaces = useCallback(() => {
    setWorkspacesOpen((next) => {
      const value = !next;
      try {
        window.localStorage.setItem("omp-web:workspaces-open", value ? "1" : "0");
      } catch {
        /* ignore */
      }
      return value;
    });
  }, []);

  // ---- Adjacent-transfer resize -----------------------------------------
  // Each resizable section (Explorer / Schedulers / Usage) borrows from the
  // nearest OPEN section above it (or the flex Workspaces list when nothing
  // above is open). A transfer conserves the column's total height, so the
  // bottom sections (Usage / Settings) never scroll off-screen and dragging
  // up stops when the section touches the one above (partner clamped to its
  // header + SECTION_MIN_CONTENT). The list is a flex item, so it absorbs
  // changes with no explicit set.
  const explorerRendered = Boolean(selectedCwdProp || selectedCwd) && explorerOpen;
  // The "flex partner" is the free-space item above a section: the Workspaces
  // list when it's open (sits above Explorer). When Workspaces is collapsed the
  // only flex item is the spacer, which sits BELOW the sections and cannot
  // shrink to give a section room — so no section can grow in that layout
  // (the column already fits; there's no overflow to relieve). Both are
  // `flex: 1 1 0`, so they absorb a transfer with no explicit set.
  const flexPartner = {
    getHeight: () => (workspacesOpen ? listRef.current?.getBoundingClientRect().height ?? 0 : 0),
    getMin: () => (workspacesOpen ? 80 : 0),
    set: () => {},
  };
  const explorerSectionPartner = {
    getHeight: () => explorerHeight,
    getMin: () => {
      const h = explorerHeaderRef.current?.getBoundingClientRect().height;
      return h ? Math.ceil(h) + SECTION_MIN_CONTENT : SECTION_MIN_HEIGHT;
    },
    set: (v: number) => setExplorerHeight(v),
  };
  const schedSectionPartner = {
    getHeight: () => schedHeight,
    getMin: () => {
      const h = schedHeaderRef.current?.getBoundingClientRect().height;
      return h ? Math.ceil(h) + SECTION_MIN_CONTENT : SECTION_MIN_HEIGHT;
    },
    set: (v: number) => setSchedHeight(v),
  };
  const schedPartner = explorerRendered ? explorerSectionPartner : flexPartner;
  const eventActionsSectionPartner = {
    getHeight: () => eventActionsHeight,
    getMin: () => {
      const h = eventActionsHeaderRef.current?.getBoundingClientRect().height;
      return h ? Math.ceil(h) + SECTION_MIN_CONTENT : SECTION_MIN_HEIGHT;
    },
    set: (v: number) => setEventActionsHeight(v),
  };
  const eventActionsPartner = schedOpen ? schedSectionPartner : explorerRendered ? explorerSectionPartner : flexPartner;
  const usagePartner = eventActionsOpen
    ? eventActionsSectionPartner
    : schedOpen
      ? schedSectionPartner
      : explorerRendered
        ? explorerSectionPartner
        : flexPartner;

  const explorerResize = useAdjacentSectionResize(explorerHeight, setExplorerHeight, EXPLORER_HEIGHT_KEY, explorerHeaderRef, flexPartner);
  const schedResize = useAdjacentSectionResize(schedHeight, setSchedHeight, "omp-web:schedulers-section-height", schedHeaderRef, schedPartner);
  const eventActionsResize = useAdjacentSectionResize(eventActionsHeight, setEventActionsHeight, "omp-web:event-actions-section-height", eventActionsHeaderRef, eventActionsPartner);
  const usageResize = useAdjacentSectionResize(usageHeight, setUsageHeight, "omp-web:usage-section-height", usageHeaderRef, usagePartner);
  // While any section is being dragged, suspend the height transition on every
  // resizable section so the transfer (this section grows, partner shrinks)
  // tracks the pointer instead of lagging behind a 220ms ease.
  const anyDragging = explorerResize.dragging || schedResize.dragging || eventActionsResize.dragging || usageResize.dragging;
  const searchInputRef = useRef<HTMLInputElement>(null);
  // Workspace sort (per browser). Pins apply only while a sort is active.
  // The sidebar is server-rendered: start at "none" and read storage after mount.
  const [projectSortMode, setProjectSortMode] = useState<ProjectSortMode>("none");
  useEffect(() => setProjectSortMode(loadProjectSortMode()), []);
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false);
  useEffect(() => setPinnedCollapsed(loadPinnedSessionsCollapsed()), []);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortButtonRef = useRef<HTMLButtonElement>(null);
  const closeSortMenu = useCallback(() => setSortMenuOpen(false), []);
  const pinsActive = projectSortMode !== "none";

  // Once the SSE stream has delivered a frame it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const sseAuthoritativeRef = useRef(false);
  // Boot epoch (server start time) of the instance our SSE stream is
  // connected to. The first `server_boot` frame stores it; a later frame with a
  // different epoch means the server restarted under us (rebuild/restart) — the
  // bundle this page loaded is stale, so surface the "OmpWeb started" notice
  // (with a Refresh button) instead of reloading automatically.
  const serverBootRef = useRef<number | null>(null);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);

  const sessionsEtagRef = useRef<string | null>(null);
  const sessionsAbortRef = useRef<AbortController | null>(null);
  const loadSessions = useCallback(async (showLoading = false) => {
    sessionsAbortRef.current?.abort();
    const controller = new AbortController();
    sessionsAbortRef.current = controller;
    try {
      if (showLoading) setLoading(true);
      const headers: Record<string, string> = {};
      if (sessionsEtagRef.current) headers["If-None-Match"] = sessionsEtagRef.current;
      const res = await fetch("/api/sessions", { headers, signal: controller.signal });
      if (res.status === 304) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const etag = res.headers.get("ETag");
      if (etag) sessionsEtagRef.current = etag;
      const data = await res.json() as { sessions: SessionInfo[]; runningSessionIds?: string[]; runningSessionMeta?: RunningSessionMeta[]; runningSessions?: Array<LivePlace & { id: string }>; pinnedSessionIds?: string[] };
      setAllSessions(data.sessions);
      const pins = data.pinnedSessionIds ?? [];
      const currentPins = pinnedSessionIdsRef.current;
      if (currentPins.length !== pins.length || currentPins.some((id, index) => id !== pins[index])) commitPinnedSessionIds(pins);
      if (data.runningSessions) {
        for (const rs of data.runningSessions) {
          if (rs.id && rs.cwd) knownRunningPlacesRef.current.set(rs.id, rs);
        }
      }
      // Treat the fetched running set as an initial fallback only. Once SSE is
      // live it owns this state, so a slow fetch can't revive a stale snapshot.
      if (!sseAuthoritativeRef.current) {
        applyRunningIds(data.runningSessionIds ?? []);
        setRunningMeta(new Map((data.runningSessionMeta ?? []).map((m) => [m.id, m])));
        if (data.runningSessions) {
          const nextPlaces: Record<string, LivePlace> = {};
          for (const rs of data.runningSessions) {
            if (rs.id && rs.cwd) nextPlaces[rs.id] = rs;
          }
          setRunningSessionPlaces(nextPlaces);
        }
      }
      // Drop unread markers for sessions that no longer exist (e.g. deleted).
      const existingIds = new Set(data.sessions.map((s) => s.id));
      setUnreadSessionIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set([...prev].filter((id) => existingIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setError(null);
      if (!showLoading) {
        setSessionRefreshDone(true);
        if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = setTimeout(() => setSessionRefreshDone(false), 2000);
      }
    } catch (e) {
      if ((e as Error)?.name === "AbortError") return;
      setError(t("sessionSidebar.loadFailed", { detail: e instanceof Error ? e.message : String(e) }));
    } finally {
      if (showLoading) setLoading(false);
    }
  }, [t, applyRunningIds, commitPinnedSessionIds]);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    loadSessions(isFirst);
  }, [loadSessions, refreshKey]);

  // Long-idle recovery: while the tab is hidden the live-event stream can die
  // (laptop sleep, network change, tab freeze) and its reconnect carries no
  // list invalidation. Refresh whenever the user comes back or the network
  // returns, so the list (and its pins) is never left stale. The ETag makes
  // these refreshes cheap: an unchanged list answers 304.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadSessions(false);
    };
    const onOnline = () => void loadSessions(false);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [loadSessions]);

  const loadProjects = useCallback(async () => {
    try {
      const res = await fetch("/api/projects");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { projects?: ManagedProject[] };
      setProjects(data.projects ?? []);
      setProjectsError(null);
    } catch (e) {
      setProjectsError(t("projects.loadFailed", { detail: e instanceof Error ? e.message : String(e) }));
    } finally {
      // Project discovery enriches grouping but must not be a permanent gate
      // for session restoration. On failure the sidebar can still restore a
      // session from /api/sessions (which already includes cwd/projectRoot)
      // and show the project error in its normal surface.
      projectsLoadedRef.current = true;
    }
  }, [t]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects, refreshKey]);

  useEffect(() => {
    const interval = setInterval(() => setRelativeTimeNow(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, []);

  // Persist expansion state; null means nothing was stored yet.
  useEffect(() => {
    if (expandedProjects === null) return;
    saveExpandedProjects(expandedProjects);
  }, [expandedProjects]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);
  useEffect(() => {
    saveRecentRuns(recentCompletedRuns, undefined, recentRunsLimit);
  }, [recentCompletedRuns, recentRunsLimit]);

  useEffect(() => {
    if (allSessions.length === 0) return;
    setRecentCompletedRuns((prev) => {
      const seeded = seedRecentRuns(allSessions, recentRunsLimit);
      if (prev.length === 0) return seeded;
      const newestPrev = Math.max(...prev.map((p) => p.completedAt), 0);
      const newestSeeded = Math.max(...seeded.map((s) => s.completedAt), 0);
      if (newestSeeded > newestPrev) {
        return seeded;
      }
      return prev;
    });
  }, [allSessions, recentRunsLimit]);


  // Debounce refresh bursts (agent_start + session_info_update + file-appear signal can fire within 250ms)
  const pendingRefreshRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleRefresh = useCallback(() => {
    if (pendingRefreshRef.current) return;
    pendingRefreshRef.current = setTimeout(() => {
      pendingRefreshRef.current = undefined;
      void loadSessions(false);
    }, 300);
  }, [loadSessions]);

  // Externally-running sessions (terminal `omp` / harness writing the file)
  // share the badge set with the RPC running feed — see hooks/useRunBadges.

  // A host's sessions and workspaces only exist server-side once its link is
  // up, and nothing else tells the list so: refetch both when a host comes online.
  const prevHostsRef = useRef<typeof hosts>(null);
  useEffect(() => {
    if (hosts && hostsCameOnline(prevHostsRef.current, hosts)) {
      scheduleRefresh();
      void loadProjects();
    }
    if (hosts) prevHostsRef.current = hosts;
  }, [hosts, loadProjects, scheduleRefresh]);

  // A join or leave changes which projects the server lists and which project its sessions belong to (it tags them
  // with the bindings when they are fetched), not only their grouping. Frames repeat unchanged pools, and the first
  // load fetches on its own: refetch both only when the loaded content changes.
  const loadedPoolsRef = useRef<string | null>(null);
  useEffect(() => {
    if (!poolsLoaded) return;
    const loaded = JSON.stringify(pools);
    if (loadedPoolsRef.current !== null && loadedPoolsRef.current !== loaded) {
      void loadSessions(false);
      void loadProjects();
    }
    loadedPoolsRef.current = loaded;
  }, [pools, poolsLoaded, loadProjects, loadSessions]);

  useEffect(() => {
    // Live running status and session-list invalidations arrive on the shared
    // event stream; the sidebar never has to poll while an agent is working.
    // This tab's notifications no longer ride here — they own a `notifications`
    // channel subscribed by useNotifications, so they survive the sidebar
    // unmounting for the full-page Settings view.
    const source = openEventStream({ kind: "running" });

    source.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data) as {
          type?: string;
          runningSessionIds?: string[];
          meta?: RunningSessionMeta[];
          runningSessions?: Array<LivePlace & { id: string }>;
          exitedSessions?: ExitedRpcSession[];
          refreshSessionList?: boolean;
          sessionIds?: string[];
          externallyRunning?: string[];
          startedAt?: number;
          updated?: boolean;
          actionId?: string;
          sessionId?: string;
          title?: string;
          message?: string;
        };
        if (data.type === "server_boot") {
          // The server tells us its boot epoch on (re)connect. If it differs
          // from the epoch we first saw, the server restarted while we were
          // connected — the bundle this page loaded is stale. Rather than
          // reload automatically, surface the "OmpWeb started" notice so the
          // user can choose to refresh.
          if (typeof data.startedAt === "number") {
            if (serverBootRef.current === null) {
              serverBootRef.current = data.startedAt;
            } else if (serverBootRef.current !== data.startedAt) {
              onServerRestarted?.();
            }
          }
        } else if (data.type === "refresh") {
          // Rebuild reaper verified the fresh bundle and broadcast a refresh.
          // Forward it so the parent can upgrade the notice to "updated".
          if (data.updated) onUiUpdated?.();
        } else if (data.type === "running") {
          sseAuthoritativeRef.current = true;
          applyRunningIds(data.runningSessionIds ?? []);
          setRunningMeta(new Map((data.meta ?? []).map((m) => [m.id, m])));
          if (data.runningSessions) {
            const nextPlaces: Record<string, LivePlace> = {};
            for (const rs of data.runningSessions) {
              if (rs.id && rs.cwd) {
                knownRunningPlacesRef.current.set(rs.id, rs);
                nextPlaces[rs.id] = rs;
              }
            }
            setRunningSessionPlaces(nextPlaces);
          }
          if (data.exitedSessions) setExitedSessions(new Map(data.exitedSessions.map((s) => [s.id, s])));
          if (data.refreshSessionList) scheduleRefresh();
        } else if (data.type === "sessions-changed") {
          if (data.refreshSessionList) scheduleRefresh();
          publishSessionsChanged(data.sessionIds ?? []);
          if (data.externallyRunning?.length) markExternallyRunning(data.externallyRunning);
        } else if (data.type === "externally-running") {
          if (data.externallyRunning?.length) markExternallyRunning(data.externallyRunning);
        } else if (data.type === "chat_event_action") {
          // A notification-type chat event action fired server-side; forward
          // it so the parent renders the browser notification (clicking it
          // selects the originating session).
          onChatEventAction?.({ sessionId: data.sessionId ?? "", title: data.title ?? "", message: data.message ?? "" });
        }
      } catch {
        // ignore malformed frames
      }
    };

    source.onerror = () => {
      // The stream reconnects on its own; until a fresh frame arrives, let the
      // polled /api/sessions fallback own running state again.
      sseAuthoritativeRef.current = false;
    };
    return () => {
      clearTimeout(pendingRefreshRef.current);
      source.close();
    };
  }, [loadSessions, scheduleRefresh, markExternallyRunning, applyRunningIds, onServerRestarted, onUiUpdated, onChatEventAction]);

  // The green check ("finished in the background, not opened yet") comes from
  // this running-to-idle comparison, per browser. Two known boundaries:
  // - A run that starts and finishes while every tab of this browser is closed
  //   is never seen leaving the running set, so it gets no check.
  // - When omp moves a running conversation to a new session id, the running
  //   channel lists only the new id, so (by reading the code) the old id can
  //   read as finished here and its preserved file get a check. Telling a move
  //   from a finish needs the channel to carry the move, which it does not.
  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const allCompleted = [...previous].filter((id) => !runningSessionIds.has(id));
    const completedInBackground = allCompleted.filter((id) => id !== viewedSessionId);
    const newlyRunning = [...runningSessionIds].filter((id) => !previous.has(id));

    if (allCompleted.length > 0 || newlyRunning.length > 0) {
      setRecentCompletedRuns((prev) => {
        let updated = prev;
        if (newlyRunning.length > 0) {
          updated = removeActiveFromCompleted(updated, runningSessionIds);
        }
        for (const id of allCompleted) {
          updated = recordCompletedRun(updated, id, undefined, recentRunsLimit);
        }
        return updated;
      });
    }

    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        newlyRunning.forEach((id) => next.delete(id));
        completedInBackground.forEach((id) => next.add(id));
        return next;
      });
    }
    // A brand-new session's JSONL does not exist until the first assistant
    // turn makes progress — but its running badge must show immediately
    // via the optimistic row. Once any session completes (or a new session
    // appears on disk), reload so it replaces the optimistic placeholder
    // without waiting for another refresh trigger.
    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      loadSessions(false);
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
  }, [runningSessionIds, viewedSessionId, loadSessions, recentRunsLimit]);

  useEffect(() => {
    if (!viewedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(viewedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(viewedSessionId);
      return next;
    });
  }, [viewedSessionId]);
  // Keep this browser's other tabs in step: opening a finished session in one
  // tab clears its check everywhere. The session open in this tab counts as
  // seen, so it never adopts a check (dropping it is written back).
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== UNREAD_SESSIONS_STORAGE_KEY) return;
      const stored = loadUnreadSessionIds();
      // Write the drop back here: when this tab's set already equals the rest,
      // no state change would reach the persistence effect.
      if (viewedSessionId && stored.delete(viewedSessionId)) saveUnreadSessionIds(stored);
      setUnreadSessionIds((prev) => (prev.size === stored.size && [...stored].every((id) => prev.has(id)) ? prev : stored));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [viewedSessionId]);

  useEffect(() => {
    if (explorerRefreshKey !== undefined) setExplorerKey((k) => k + 1);
  }, [explorerRefreshKey]);

  useEffect(() => {
    fetch("/api/home").then((r) => r.json()).then((d: { home?: string }) => {
      if (d.home) setHomeDir(d.home);
    }).catch(() => {});
  }, []);

  const restoredRef = useRef(false);
  /** Set once the first /api/projects fetch succeeds; guards the expansion
   *  prune against running on an empty (still-loading) project list. */
  const projectsLoadedRef = useRef(false);

  /** Resolve the project root for a cwd from the freshest data available.
   *  The worktree/branch cache is keyed per repository, so this lookup is
   *  scoped: a worktree belongs to the repository whose cached GitState lists
   *  it — never to a different repository's state. */
  const projectRootFor = useCallback((cwd: string | null, hostId: string = LOCAL_HOST_ID): string | null => {
    if (!cwd) return null;
    for (const state of Object.values(worktreeStateByProject)) {
      if (state.hostId === hostId && state.worktrees.some((w) => normalizeProjectKey(w.path) === normalizeProjectKey(cwd))) return state.projectRoot;
    }
    // A registered project path is its own canonical root. The lookup goes
    // through the case-folded comparable form (Windows/NTFS is
    // case-insensitive, so a session's cwd/projectRoot can spell the same
    // folder with different casing), and the registered path itself is
    // returned so the caller gets a canonical value. Same-path projects on
    // two hosts are two projects, so the host must match too. Pool projects
    // never own a local cwd.
    const registered = projects.find((p) => !p.poolId && hostOf(p) === hostId && comparableProjectPath(p.path) === comparableProjectPath(cwd));
    if (registered) return registered.path;
    const foldedCwd = comparableProjectPath(cwd);
    const match = allSessions.find((s) => hostOf(s) === hostId && comparableProjectPath(s.cwd) === foldedCwd);
    return match?.projectRoot ?? cwd;
  }, [worktreeStateByProject, allSessions, projects]);

  // ---- Expansion (used by the sync/notify effects below, so declared first) --
  // Keys are stored in foldedHostProjectKey form so case-variant spellings of
  // the same Windows path map to one entry (the server lowercases projectKey
  // on win32, while project.path preserves registry casing) and the same path
  // on two hosts stays two entries.
  const expandProject = useCallback((path: string, hostId: string = LOCAL_HOST_ID) => {
    const key = foldedHostProjectKey(hostId, path);
    setExpandedProjects((prev) => {
      if (prev?.has(key)) return prev;
      const next = new Set(prev ?? []);
      next.add(key);
      return next;
    });
  }, []);

  const collapseProject = useCallback((path: string, hostId: string = LOCAL_HOST_ID) => {
    const key = foldedHostProjectKey(hostId, path);
    setExpandedProjects((prev) => {
      if (!prev?.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const toggleProjectExpanded = useCallback((project: ManagedProject) => {
    const key = foldedHostProjectKey(project.hostId, workspaceKeyOf(project));
    setExpandedProjects((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  /** Activate a project (effective cwd = its root) and expand it, without
   *  opening a session. */
  const activateProject = useCallback((project: ManagedProject) => {
    provisionalSelectionRef.current = false;
    setSelectedPoolKey(project.poolId ? projectIdentity(project) : null);
    setSelectedCwd(project.poolId ? null : project.path);
    setSelectedHostId(projectTargetId(project));
    expandProject(workspaceKeyOf(project), projectTargetId(project));
  }, [expandProject]);

  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  const lastNotifiedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    const notifyKey = selectedPoolKey ?? (selectedCwd === null ? null : hostProjectKey(selectedHostId, selectedCwd));
    if (lastNotifiedCwdRef.current === notifyKey) return;
    if (selectedPoolKey && !selectedPoolProject) return;
    lastNotifiedCwdRef.current = notifyKey;
    onCwdChange?.(selectedPoolProject ? null : selectedCwd, selectedPoolProject ? selectedPoolKey : projectRootFor(selectedCwd, selectedHostId), selectedHostId, selectedPoolProject);
  }, [selectedCwd, selectedHostId, selectedPoolKey, selectedPoolProject, onCwdChange, projectRootFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back. Sessions
  // picked outside the sidebar (URL restore, command palette) also expand
  // their containing project.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedLogicalProjectKey?.startsWith("pool:")) {
      if (lastSyncedCwdPropRef.current !== selectedLogicalProjectKey) {
        lastSyncedCwdPropRef.current = selectedLogicalProjectKey;
        setSelectedPoolKey(selectedLogicalProjectKey);
        if (selectedCwdProp) setSelectedCwd(selectedCwdProp);
        setSelectedHostId(selectedHostIdProp ?? LOCAL_HOST_ID);
        expandProject(selectedLogicalProjectKey);
      }
      return;
    }
    // A withdrawn command must not swallow the next one: without this reset,
    // re-commanding a cwd the sidebar already synced (A -> sidebar B -> A)
    // stays stuck on B.
    if (!selectedCwdProp) {
      lastSyncedCwdPropRef.current = null;
      return;
    }
    const hostId = selectedHostIdProp ?? LOCAL_HOST_ID;
    const syncKey = hostProjectKey(hostId, selectedCwdProp);
    if (syncKey !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = syncKey;
      setSelectedCwd(selectedCwdProp);
      setSelectedPoolKey(null);
      setSelectedHostId(hostId);
      const project = projectRootFor(selectedCwdProp, hostId);
      if (project) expandProject(project, hostId);
    }
  }, [selectedCwdProp, selectedHostIdProp, selectedLogicalProjectKey, projectRootFor, expandProject]);

  // Load worktrees/branch data for the repository containing the current
  // effective cwd. Results are cached in worktreeStateByProject keyed by the
  // normalized repository root, so each workspace keeps its own Git context:
  //  • switching to another repo leaves this repo's cached state intact, and
  //  • a late response for the previously-selected repo writes only that
  //    repo's entry (never the active repo's, so it can't overwrite the UI).
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  const storeWorktreeState = useCallback((requestedCwd: string, hostId: string, d: { projectRoot?: string; isGit?: boolean; isTopLevel?: boolean; worktrees?: WorktreeEntry[]; error?: string; code?: string }) => {
    if (!d.projectRoot && !d.error) return;
    setWorktreeStateByProject((prev) => {
      const prior = Object.values(prev).find((state) => state.hostId === hostId && (
        normalizeProjectKey(state.forCwd) === normalizeProjectKey(requestedCwd)
        || state.worktrees.some((tree) => normalizeProjectKey(tree.path) === normalizeProjectKey(requestedCwd))));
      const projectRoot = d.projectRoot ?? prior?.projectRoot ?? requestedCwd;
      const entry: WorktreeState = {
        hostId, forCwd: requestedCwd, projectRoot,
        isGit: d.isGit ?? prior?.isGit ?? false,
        isTopLevel: d.isTopLevel ?? prior?.isTopLevel ?? false,
        worktrees: d.worktrees ?? prior?.worktrees ?? [],
        error: d.error ? formatApiError(d) : undefined,
      };
      return { ...prev, [hostProjectKey(hostId, normalizeProjectKey(projectRoot))]: entry };
    });
  }, []);
  useLayoutEffect(() => {
    if (!selectedCwd || selectedPoolKey) return;
    let cancelled = false;
    const requestedCwd = selectedCwd;
    const requestedHost = selectedHostId;
    fetch(`/api/worktrees?${new URLSearchParams({ cwd: requestedCwd, hostId: requestedHost })}`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) storeWorktreeState(requestedCwd, requestedHost, d); })
      .catch((error: unknown) => { if (!cancelled) storeWorktreeState(requestedCwd, requestedHost, { error: error instanceof Error ? error.message : String(error) }); });
    return () => { cancelled = true; };
  }, [selectedCwd, selectedHostId, selectedPoolKey, wtRefreshKey, refreshKey, storeWorktreeState]);

  // Keep a just-created session and its project visible while omp is still
  // flushing the JSONL file. The server list remains authoritative once it
  // contains the same id.
  // IMPORTANT: derive synchronously — the previous projectRootFor(cwd) needs
  // the async /api/worktrees git lookup, so the optimistic row would park in
  // cwd-bucket then jump to repo bucket. Use registered-project match first.
  const optimisticProjectRoot = (() => {
    if (!optimisticSession) return null;
    if (optimisticSession.projectRoot) return optimisticSession.projectRoot;
    if (optimisticSession.projectKey && !optimisticSession.poolId) return optimisticSession.projectKey;
    const cw = optimisticSession.cwd ?? "";
    if (!cw) return null;
    const reg = projects.find((p) => hostOf(p) === hostOf(optimisticSession) && comparableProjectPath(p.path) === comparableProjectPath(cw));
    if (reg) return reg.path;
    return cw;
  })();
  // Synchronous registered-project match for placeholder rows — the async
  // /api/worktrees lookup would park the row in the cwd bucket and then jump
  // it to the repo bucket once resolved (the optimisticProjectRoot trap).
  const placeholderRootForCwd = useCallback((cw: string, hostId: string = LOCAL_HOST_ID): string => {
    if (!cw) return "";
    const reg = projects.find((p) => hostOf(p) === hostId && comparableProjectPath(p.path) === comparableProjectPath(cw));
    return reg ? reg.path : cw;
  }, [projects]);
  // Stable placeholder timestamps: Date.now() inside the memo would churn every refresh and bust downstream memos.
  const placeholderTsRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (optimisticSession?.id && optimisticSession.cwd) {
      const { id, cwd, hostId, poolId, projectId, projectKey } = optimisticSession;
      const place = { cwd, hostId, poolId, projectId, projectKey };
      knownRunningPlacesRef.current.set(id, place);
      setRunningSessionPlaces((prev) => ({ ...prev, [id]: place }));
    }
  }, [optimisticSession]);
  const visibleSessions = useMemo(() => {
    let base = allSessions;
    if (optimisticSession && !base.some((session) => session.id === optimisticSession.id)) {
      const stableRoot = optimisticProjectRoot ?? optimisticSession.cwd;
      const stableKey = optimisticSession.poolId ? workspaceKeyOf(optimisticSession) : stableRoot ? comparableProjectPath(stableRoot) : undefined;
      base = [...base, { ...optimisticSession, projectRoot: stableRoot ?? optimisticSession.cwd, ...(stableKey ? { projectKey: stableKey } : {}) }];
    }
    // A running session's JSONL may not exist yet (first turn still
    // streaming). Keep it in the list so navigating away never hides it
    // until the file lands and the next refresh replaces the placeholder.
    const known = new Set(base.map((s) => s.id));
    const placeholders: SessionInfo[] = [];
    // Exited-but-not-yet-listed sessions get placeholder rows too: their exit
    // notice must show even before the refreshed list materializes them.
    const visibleLiveIds = new Set(runningSessionIds);
    for (const id of exitedSessions.keys()) visibleLiveIds.add(id);
    for (const id of visibleLiveIds) {
      if (known.has(id)) continue;
      let ts = placeholderTsRef.current.get(id);
      if (!ts) {
        ts = new Date().toISOString();
        placeholderTsRef.current.set(id, ts);
      }
      const meta = runningMeta.get(id);
      // Anchor to the workspace the server SPAWNED the session in — never the
      // one currently being viewed: before the JSONL landed, a running new
      // session used to get re-attributed to whichever workspace the user
      // switched to. The live-place chain carries the HOST: a remote run's
      // placeholder must group under its own host, never This machine.
      const place = livePlace(id, optimisticSession, runningSessionPlaces, exitedSessions, knownRunningPlacesRef.current, { cwd: selectedCwd ?? "", hostId: selectedHostId });
      const phCwd = meta?.cwd ?? place.cwd;
      const phHostId = remoteHostId(place.hostId);
      const phRoot = meta ? placeholderRootForCwd(meta.cwd, hostOf(place)) : optimisticProjectRoot ?? phCwd;
      const phKey = phRoot ? comparableProjectPath(phRoot) : undefined;
      placeholders.push({
        id,
        path: "",
        cwd: phCwd,
        name: undefined,
        created: ts,
        modified: ts,
        // No conversation yet — the file does not exist, so the title wand must
        // see "nothing to name"; the real entry carries the count once it lands.
        messageCount: 0,
        // The first prompt is the row's title until the file lands; without it,
        firstMessage: meta?.prompt ?? "",
        projectRoot: phRoot,
        ...(place.poolId && place.projectId ? { poolId: place.poolId, projectId: place.projectId, projectKey: workspaceKeyOf(place) } : phKey ? { projectKey: phKey } : {}),
        ...(phHostId ? { hostId: phHostId } : {}),
      });
    }
    // Prune timestamps and known places for ids that are now materialized or no longer live.
    if (placeholderTsRef.current.size > 0) {
      for (const key of [...placeholderTsRef.current.keys()]) {
        if (!visibleLiveIds.has(key) || known.has(key)) placeholderTsRef.current.delete(key);
      }
    }
    if (knownRunningPlacesRef.current.size > visibleLiveIds.size + (optimisticSession ? 1 : 0)) {
      if (optimisticSession) visibleLiveIds.add(optimisticSession.id);
      for (const key of [...knownRunningPlacesRef.current.keys()]) {
        if (!visibleLiveIds.has(key) && known.has(key)) knownRunningPlacesRef.current.delete(key);
      }
    }
    const withRenames = (list: SessionInfo[]) =>
      Object.keys(pendingRenames).length === 0
        ? list
        : list.map((s) => (s.id in pendingRenames ? { ...s, name: pendingRenames[s.id] } : s));
    const raw = placeholders.length ? [...base, ...placeholders] : base;
    return withRenames(raw);
  }, [allSessions, optimisticSession, optimisticProjectRoot, runningSessionIds, runningSessionPlaces, exitedSessions, runningMeta, placeholderRootForCwd, selectedCwd, selectedHostId, pendingRenames]);
  // Once the server-authoritative list reflects a pending rename, the
  // optimistic override is no longer needed.
  useEffect(() => {
    const settled = Object.keys(pendingRenames).filter((id) => {
      const s = allSessions.find((x) => x.id === id);
      return s?.name === pendingRenames[id];
    });
    if (settled.length === 0) return;
    setPendingRenames((prev) => {
      const next = { ...prev };
      for (const id of settled) delete next[id];
      return next;
    });
  }, [allSessions, pendingRenames]);
  /** Show a rename in the list immediately (id + new name), or clear it
   *  (id + null) when the rename request fails so the server name wins. */
  const handleOptimisticRename = useCallback((id: string, name: string | null) => {
    setPendingRenames((prev) => {
      const next = { ...prev };
      if (name === null) delete next[id];
      else next[id] = name;
      return next;
    });
  }, []);

  // Mirror a title generated outside the sidebar (the chat's generate-title
  // wand) into the same optimistic overlay the row-rename uses: the row
  // updates at once, and the settle effect above drops the override as soon
  // as the fetched list carries the same name.
  useEffect(() => {
    if (!optimisticRename) return;
    handleOptimisticRename(optimisticRename.id, optimisticRename.name);
  }, [optimisticRename, handleOptimisticRename]);
  const visibleProjects = useMemo(() => {
    let base = projects;
    const hasOpt = optimisticSession ? base.some((p) => projectIdentity(p) === hostProjectKey(optimisticSession.hostId, workspaceKeyOf(optimisticSession))) : false;
    if (optimisticProjectRoot && !hasOpt && !optimisticSession?.poolId) {
      base = [...base, { path: optimisticProjectRoot, ...(optimisticSession?.hostId ? { hostId: optimisticSession.hostId } : {}) }];
    }
    // Running placeholders may belong to a project not yet in the managed list
    // (new session's cwd wasn't registered as a project). Keep that workspace
    // visible so the placeholder row has a bucket to render in.
    const knownFolded = new Set(base.map((p) => foldedHostProjectKey(p.hostId, workspaceKeyOf(p))));
    const visibleLiveIds = new Set(runningSessionIds);
    for (const id of exitedSessions.keys()) visibleLiveIds.add(id);
    for (const id of visibleLiveIds) {
      if (allSessions.some((s) => s.id === id)) continue;
      const isOptimistic = optimisticSession?.id === id;
      const meta = runningMeta.get(id);
      const place = livePlace(id, optimisticSession, runningSessionPlaces, exitedSessions, knownRunningPlacesRef.current, { cwd: selectedCwd ?? "", hostId: selectedHostId });
      if (place.poolId) continue;
      const hostId = remoteHostId(place.hostId);
      // The fork keeps placeholder roots synchronous (registered-project match)
      // so a row never jumps buckets when the async Git lookup resolves.
      const phPath = isOptimistic
        ? (optimisticProjectRoot ?? optimisticSession.projectRoot ?? optimisticSession.cwd ?? "")
        : meta ? placeholderRootForCwd(meta.cwd, hostOf(place)) : place.cwd;
      // Only the running session's own cwd is known; it stays under its own host.
      if (phPath && !knownFolded.has(foldedHostProjectKey(hostId, phPath))) {
        base = [...base, { path: phPath, ...(hostId ? { hostId } : {}) }];
        knownFolded.add(foldedHostProjectKey(hostId, phPath));
      }
    }
    return base;
  }, [optimisticProjectRoot, projects, runningSessionIds, runningSessionPlaces, exitedSessions, runningMeta, allSessions, optimisticSession, placeholderRootForCwd, selectedCwd, selectedHostId]);

  // ---- Derived project list ---------------------------------------------------
  const selectedProject = useMemo(() => selectedPoolKey ?? projectRootFor(selectedCwd, selectedHostId), [selectedPoolKey, projectRootFor, selectedCwd, selectedHostId]);
  // While a fresh optimistic/placeholder is pending (JSONL not yet on disk),
  // freeze ordering so the new project row does not flicker optimistic ->
  // confirmed position. New projects are allowed to append at the end. A
  // user ordering action (sort mode, pin, manual order) ends the freeze, and
  // frozen rows still show the fresh project data.
  const hasPendingNewSession = Boolean(optimisticSession || [...runningSessionIds].some((id) => !allSessions.some((ss) => ss.id === id)));
  // Only "Last updated" reads sessions; other modes must not re-sort on every session refresh.
  const orderingSessions = projectSortMode === "updated" ? visibleSessions : NO_SESSIONS;
  const sortedProjectsBase = useMemo(
    () => orderProjects(visibleProjects, projectSortMode, orderingSessions, (project) => project.alias ?? project.name ?? projectLabel(project.path)),
    [visibleProjects, projectSortMode, orderingSessions],
  );
  const orderingKey = useMemo(
    () => [projectSortMode, ...projects.map((p) => `${projectIdentity(p)}\t${p.sortOrder ?? ""}\t${p.pinOrder ?? ""}`)].join("\n"),
    [projectSortMode, projects],
  );
  const sortedProjectsRef = useRef<{ key: string; list: ManagedProject[] } | null>(null);
  const sortedProjects = useMemo(() => {
    const prev = sortedProjectsRef.current;
    if (hasPendingNewSession && prev && prev.key === orderingKey) {
      const fresh = new Map(sortedProjectsBase.map((p) => [projectIdentity(p), p]));
      const next = prev.list.map((p) => fresh.get(projectIdentity(p)) ?? p);
      const prevKeys = new Set(prev.list.map(projectIdentity));
      for (const p of sortedProjectsBase) if (!prevKeys.has(projectIdentity(p))) next.push(p);
      return next;
    }
    return sortedProjectsBase;
  }, [sortedProjectsBase, hasPendingNewSession, orderingKey]);
  // Snapshot only committed orders; render work React discards must not leak into the freeze.
  useEffect(() => {
    const prev = sortedProjectsRef.current;
    if (!hasPendingNewSession || !prev || prev.key !== orderingKey) {
      sortedProjectsRef.current = { key: orderingKey, list: sortedProjectsBase };
    }
  }, [hasPendingNewSession, orderingKey, sortedProjectsBase]);
  useEffect(() => {
    onWorkspaceOptionsChange?.(sortedProjects, selectedProject, selectedCwd, selectedHostId);
  }, [onWorkspaceOptionsChange, sortedProjects, selectedProject, selectedCwd, selectedHostId]);
  // Client-side filtering (Workspaces header: search + "running only").
  // While a filter is active, workspaces with no matching sessions are hidden
  // so the list reads as a genuine result set; at rest every workspace stays.
  // Deferred search: typing stays responsive (input updates immediately) while the heavy
  // visibleProjectEntries filter runs at lower priority. Combines with the 200ms ETag loadSessions
  // debounce already in place — keystrokes never block the main thread on large session lists.
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const trimmedSearchQuery = deferredSearchQuery.trim();
  const filtersActive = searchOpen || runningOnly || trimmedSearchQuery.length > 0;
  // At rest, pinned sessions leave their workspace for the Pinned group; while
  // filtering they stay in place so results read as one ranked list.
  const pinnedSessionSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds]);
  const parentSessionIds = useMemo(
    () => new Set(visibleSessions.flatMap((session) => (session.parentSessionId ? [session.parentSessionId] : []))),
    [visibleSessions],
  );
  const { pinned: pinnedSessions, rest: workspaceSessions } = useMemo(
    () => (filtersActive ? { pinned: NO_SESSIONS, rest: visibleSessions } : partitionPinnedSessions(visibleSessions, pinnedSessionIds)),
    [filtersActive, visibleSessions, pinnedSessionIds],
  );
  // The Pinned group sits above the host groups, so with a remote host linked
  // each pinned row names the host its session lives on (and dims while that
  // host cannot be used), like a cluster member's project row.
  const pinnedHostNodes = useMemo(() => {
    const nodes = new Map<string, HostNodeLabel>();
    if (!showHostGroups) return nodes;
    for (const session of pinnedSessions) {
      const host = hosts?.find((candidate) => candidate.id === hostOf(session));
      if (!host) continue;
      const unavailable = hostUnavailableReason(host.id);
      nodes.set(session.id, { label: hostName(t, host), statusText: unavailable ? hostStatusText(t, host) : null, unavailableReason: unavailable });
    }
    return nodes;
  }, [showHostGroups, pinnedSessions, hosts, hostUnavailableReason, t]);
  const sessionsByProject = useMemo(
    () => groupSessionsByProject(sortedProjects, workspaceSessions),
    [sortedProjects, workspaceSessions],
  );
  const projectActivity = useMemo(
    () => projectActivityCounts(workspaceSessions, runningSessionIds, unreadSessionIds, exitedSessions.keys()),
    [workspaceSessions, runningSessionIds, unreadSessionIds, exitedSessions],
  );

  // Transcript matches stream from the server; title matches are scored locally
  // so results appear on the first keystroke and never wait on a full scan.
  // Stop (or a new query) aborts the stream; hits found so far stay.
  const [transcriptSearch, setTranscriptSearch] = useState<{ query: string; scores: Record<string, number>; status: "running" | "done" | "stopped" } | null>(null);
  const transcriptSearchAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!trimmedSearchQuery) return;
    const query = trimmedSearchQuery;
    const controller = new AbortController();
    transcriptSearchAbortRef.current = controller;
    // A newer query (or closing the search) aborts too, but is not a user Stop.
    let superseded = false;
    const timer = setTimeout(async () => {
      setTranscriptSearch({ query, scores: {}, status: "running" });
      let status: "done" | "stopped" = "stopped";
      // Each merge re-ranks every session; merge streamed batches at most every 200ms.
      let pending: Record<string, number> = {};
      let lastFlush = 0;
      const flush = () => {
        if (Object.keys(pending).length === 0) return;
        const batch = pending;
        pending = {};
        lastFlush = Date.now();
        setTranscriptSearch((prev) => (prev?.query === query ? { ...prev, scores: { ...prev.scores, ...batch } } : prev));
      };
      try {
        const res = await fetch(`/api/sessions/search?q=${encodeURIComponent(query)}`, { signal: controller.signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            const parsed: unknown = line ? JSON.parse(line) : null;
            if (!parsed || typeof parsed !== "object" || !("scores" in parsed) || !parsed.scores || typeof parsed.scores !== "object") continue;
            for (const [id, score] of Object.entries(parsed.scores)) if (typeof score === "number") pending[id] = score;
          }
          if (Date.now() - lastFlush >= 200) flush();
        }
        status = "done";
      } catch {
        // Stopped, superseded or failed: the title matches and hits so far stay.
      }
      if (superseded) return;
      flush();
      setTranscriptSearch((prev) => (prev?.query === query ? { ...prev, status } : prev));
    }, 250);
    return () => {
      superseded = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmedSearchQuery]);
  const currentTranscriptSearch = transcriptSearch?.query === trimmedSearchQuery ? transcriptSearch : null;
  useEffect(() => {
    onSearchQueryChange?.(trimmedSearchQuery);
  }, [trimmedSearchQuery, onSearchQueryChange]);
  const visibleProjectEntries = useMemo(() => {
    const query = compileSearchQuery(trimmedSearchQuery);
    const serverScores = currentTranscriptSearch?.scores;
    const entries: { project: ManagedProject; hostId?: string; sessions: SessionInfo[]; scores?: Map<string, number>; rank: number }[] = [];
    for (const project of sortedProjects) {
      let list = sessionsByProject.get(projectIdentity(project)) ?? [];
      if (runningOnly) list = list.filter((s) => runningSessionIds.has(s.id) || effectiveRecentCompletedSet.has(s.id));
      if (!query) {
        if (list.length === 0 && runningOnly) continue;
        entries.push({ project, hostId: projectTargetId(project), sessions: list, rank: 0 });
        continue;
      }
      const scores = new Map<string, number>();
      for (const s of list) {
        // Server scores cover the title plus the active transcript; a session
        // newer than the server's answer falls back to its title.
        const score = serverScores?.[s.id]
          ?? scoreSearchFields([searchField(s.name ?? "", TITLE_WEIGHT)], query);
        if (score !== null) scores.set(s.id, score);
      }
      list = list.filter((s) => scores.has(s.id));
      // Label/alias-only matches surface as empty workspaces; without this
      // clause a custom workspace name would be unfindable by search. Pool
      // projects carry a cluster-side name instead of a path label.
      const labelScore = scoreSearchFields([searchField(project.name ?? projectLabel(project.path), TITLE_WEIGHT), searchField(project.alias ?? "", TITLE_WEIGHT)], query);
      if (list.length === 0 && (runningOnly || labelScore === null)) continue;
      entries.push({ project, hostId: projectTargetId(project), sessions: list, scores, rank: Math.max(labelScore ?? 0, ...scores.values()) });
    }
    // Best match first; ties keep the workspace order (stable sort).
    if (query) entries.sort((a, b) => b.rank - a.rank);
    return entries;
  }, [sortedProjects, sessionsByProject, runningOnly, trimmedSearchQuery, currentTranscriptSearch, runningSessionIds, effectiveRecentCompletedSet]);

  const treesByProject = useMemo(() => {
    const m = new Map<string, ReturnType<typeof buildSessionTree>>();
    for (const { project, sessions, scores } of visibleProjectEntries) m.set(projectIdentity(project), buildSessionTree(sessions, scores));
    return m;
  }, [visibleProjectEntries]);
  // Paths of the visible workspaces for the git-stats chip in the workspace
  // header (moved here from under session names). The hook dedupes + caps,
  // so a long project list stays bounded.
  const gitStatsProjects = useMemo(() => {
    if (gitStatsPlacement === "hidden") return [] as string[];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const { project } of visibleProjectEntries) {
      if (project.path && !seen.has(project.path)) {
        seen.add(project.path);
        list.push(project.path);
      }
    }
    return list;
  }, [gitStatsPlacement, visibleProjectEntries]);
  const gitStatsByPath = useGitStats(gitStatsProjects, gitStatsPlacement !== "hidden");

  // Drop persisted expansion keys whose project no longer exists (removed or
  // vanished), so the storage stays bounded to real projects. Only runs after
  // the first project fetch — an empty list mid-load must never wipe storage.
  useEffect(() => {
    if (expandedProjects === null || !projectsLoadedRef.current) return;
    const known = new Set(sortedProjects.map((p) => foldedHostProjectKey(p.hostId, workspaceKeyOf(p))));
    const stale = [...expandedProjects].filter((path) => !known.has(path.startsWith("pool:") ? path : comparableProjectPath(path)));
    if (stale.length === 0) return;
    setExpandedProjects((prev) => {
      if (!prev) return prev;
      const next = new Set(prev);
      stale.forEach((path) => next.delete(path));
      return next;
    });
  }, [expandedProjects, sortedProjects]);

  // True while the auto-selected project was chosen before projects loaded
  // (ordering incomplete); cleared by any manual activation.
  const provisionalSelectionRef = useRef(false);

  // A just-started session's JSONL is not flushed until its first turn makes
  // progress, so a URL reopened in that window has no list entry yet. Retry
  // the list a few times before declaring the restore failed.
  const restoreRetryRef = useRef(0);
  const restoreRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (restoreRetryTimerRef.current) {
      clearTimeout(restoreRetryTimerRef.current);
      restoreRetryTimerRef.current = null;
    }
  }, []);

  // Restore URL state first, then the remembered session for the default
  // workspace. Only after that decision may the parent expose an empty chat.
  useEffect(() => {
    if (skipInitialProjectSelection) return;
    if (restoredRef.current || loading || !projectsLoadedRef.current) return;

    // Prefer a project that actually has sessions. A recently-added empty
    // project must not hide the user's existing workspace during startup.
    // Hosts are separate namespaces: the same path on two hosts is two
    // projects, so project and sessions must agree on the host.
    const defaultProject = sortedProjects.find((project) =>
      allSessions.some((session) => hostOf(session) === hostOf(project) && comparableProjectPath(workspaceKeyOf(session)) === comparableProjectPath(project.path)),
    ) ?? sortedProjects[0];
    const defaultWorkspace = defaultProject?.path ?? null;
    const defaultWorkspaceKey = defaultProject ? hostProjectKey(defaultProject.hostId, defaultProject.path) : null;
    const rememberedSessionId = initialSessionId || getLastOpenSessionGlobal() || (defaultWorkspaceKey ? getLastOpenSession(defaultWorkspaceKey) : null);
    const rememberedTargetExists = Boolean(rememberedSessionId && allSessions.some((session) => session.id === rememberedSessionId));

    if (rememberedSessionId) {
      // A URL deep-link pins its session to a host; a remembered id carries none.
      const target = allSessions.find((session) => initialSessionMatches(session, { sessionId: rememberedSessionId, hostId: initialSessionId ? initialSessionHostId : undefined }));
      if (target) {
        restoreRetryRef.current = 0;
        restoredRef.current = true;
        setSelectedCwd(target.cwd);
        setSelectedPoolKey(target.poolId ? workspaceKeyOf(target) : null);
        setSelectedHostId(hostOf(target));
        expandProject(workspaceKeyOf(target), hostOf(target));
        onSelectSession(target, true);
        return;
      }
      // A URL may identify a just-started session whose JSONL has not flushed
      // yet. A stale remembered id is discarded immediately instead.
      if (initialSessionId && restoreRetryRef.current < INITIAL_RESTORE_MAX_ATTEMPTS) {
        restoreRetryRef.current += 1;
        if (restoreRetryTimerRef.current) {
          clearTimeout(restoreRetryTimerRef.current);
          restoreRetryTimerRef.current = null;
        }
        restoreRetryTimerRef.current = setTimeout(() => {
          restoreRetryTimerRef.current = null;
          void loadSessions(false);
        }, INITIAL_RESTORE_RETRY_MS);
        return;
      }
      if (!initialSessionId) {
        clearLastOpenSessionGlobal(rememberedSessionId ?? undefined);
        if (defaultWorkspaceKey) clearLastOpenSession(defaultWorkspaceKey);
      }
      // A stale remembered id must fall through to the workspace fallback;
      // otherwise the app incorrectly exposes the empty “开始使用” state.
      restoreRetryRef.current = 0;
    }
    if (!rememberedSessionId || !rememberedTargetExists) {
      // A URL deep-link to a missing session should land on the Welcome
      // (new-session) screen, not silently open an unrelated session.
      // A stale *remembered* session (no URL param) still falls back to the
      // most-recent session in the default workspace.
      const isUrlSessionMissing = Boolean(initialSessionId && !rememberedTargetExists);
      if (!isUrlSessionMissing) {
        const fallback = defaultProject ? mostRecentSessionForWorkspace(allSessions.filter((session) => hostOf(session) === hostOf(defaultProject)), defaultWorkspace ?? "") : undefined;
        if (fallback) {
          restoredRef.current = true;
          setSelectedCwd(fallback.cwd);
          setSelectedHostId(hostOf(fallback));
          expandProject(workspaceKeyOf(fallback), hostOf(fallback));
          onSelectSession(fallback, true);
          return;
        }
      }
      restoredRef.current = true;
      onInitialRestoreDone?.();
    }
    // No restored session: activate the top project for browsing, without
    // implicitly opening a blank conversation. When projects have not loaded
    // yet the ordering is provisional — re-pick once they arrive, unless the
    // user already activated a project by hand.
    if ((selectedCwd !== null || selectedPoolKey !== null) && !provisionalSelectionRef.current) return;
    // Only this machine's projects: a remote host may be offline.
    const top = sortedProjects.find((project) => project.poolId || hostOf(project) === LOCAL_HOST_ID);
    if (!top) return;
    setSelectedPoolKey(top.poolId ? projectIdentity(top) : null);
    setSelectedCwd(top.poolId ? null : top.path);
    setSelectedHostId(projectTargetId(top));
    expandProject(workspaceKeyOf(top), projectTargetId(top));
    provisionalSelectionRef.current = allSessions.length === 0;
  }, [allSessions, selectedCwd, selectedPoolKey, initialSessionId, initialSessionHostId, skipInitialProjectSelection, loading, onSelectSession, onInitialRestoreDone, sortedProjects, expandProject, loadSessions]);

  // Default expansion: when the user has never stored an expansion choice,
  // expand only the active project.
  const defaultExpandedRef = useRef(false);
  useEffect(() => {
    if (defaultExpandedRef.current) return;
    const project = selectedProject;
    if (!project) return;
    defaultExpandedRef.current = true;
    if (expandedProjects === null) expandProject(project, selectedHostId);
  }, [selectedProject, selectedHostId, expandedProjects, expandProject]);

  /** The workspace whose OMP launch configuration (profile / advisor / extra args)
   *  the dialog edits; null while closed. */
  const [launchConfigProject, setLaunchConfigProject] = useState<ManagedProject | null>(null);

  const commitAddProject = useCallback(async (candidate?: string, launchConfig?: ProjectLaunchConfig) => {
    const path = (candidate ?? "").trim();
    if (!path || addProjectBusy) return;

    setAddProjectBusy(true);
    setAddProjectError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(addProjectHostId.startsWith("pool:")
          ? { poolId: addProjectHostId.slice(5), origin: path, launchConfig }
          : { cwd: path, launchConfig, hostId: remoteHostId(addProjectHostId) }),
      });
      const data = await res.json().catch(() => ({})) as { project?: ManagedProject; error?: string; code?: string };
      if (!res.ok || data.error || !data.project) {
        setAddProjectError(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      await loadProjects();
      // Activate + expand the newly added project and close the picker.
      activateProject(data.project);
      setAddProjectOpen(false);
    } catch (e) {
      setAddProjectError(e instanceof Error ? e.message : String(e));
    } finally {
      setAddProjectBusy(false);
    }
  }, [addProjectBusy, addProjectHostId, loadProjects, activateProject, setAddProjectOpen]);

  const handleUpdateProjectPresentation = useCallback(async (project: ManagedProject, updates: { alias?: string | null; sortOrder?: number | null; pinOrder?: number | null; launchConfig?: ProjectLaunchConfig | null }) => {
    try {
      const response = await fetch("/api/projects", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...projectRequestTarget(project), ...updates }) });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string; code?: string };
        throw new Error(body.error || body.code ? formatApiError(body) : t("projects.updateFailed"));
      }
      await loadProjects();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      // Rethrow: the launch-config dialog stays open on a failed save and
      // shows the error inline; the toast still covers fire-and-forget callers.
      throw error;
    }
  }, [loadProjects, t]);

  /** Projects of one sidebar group that Move up/down and drag can reorder: all
   *  of them in manual mode, only the pinned ones while a sort is active (the
   *  rest follow the sort). Order and pins are per group; the cluster is one
   *  group, pool projects and its members' own projects together. */
  const reorderableProjects = useCallback(
    (targetId: string) => sortedProjects.filter((project) => projectTargetId(project, pools) === targetId && (!pinsActive || project.pinOrder !== undefined)),
    [pinsActive, pools, sortedProjects],
  );

  // One ordering write (reorder or pin) at a time: each computes its payload
  // from the list on screen, which is stale until the previous write reloads it.
  const orderWriteBusyRef = useRef(false);

  /** Persist one group's whole order: one batched PATCH per store (the pool
   *  registry, or one host's registry), each project at its index in `next`. */
  const persistProjectOrder = useCallback(async (next: ManagedProject[]) => {
    if (orderWriteBusyRef.current) return;
    orderWriteBusyRef.current = true;
    // A cluster group spans the pool's registry and each member host's.
    const batches = new Map<string, { target: Record<string, string | undefined>; updates: Record<string, unknown>[] }>();
    next.forEach((project, index) => {
      // Only what moved: an unchanged store (an offline member's, say) gets no request it would have to answer.
      if ((pinsActive ? project.pinOrder : project.sortOrder) === index) return;
      const store = project.poolId ? `pool:${project.poolId}` : hostOf(project);
      const batch = batches.get(store) ?? { target: project.poolId ? { poolId: project.poolId } : { hostId: remoteHostId(project.hostId) }, updates: [] };
      batch.updates.push({
        ...(project.poolId ? { projectId: project.projectId } : { cwd: project.path }),
        ...(pinsActive ? { pinOrder: index } : { sortOrder: index }),
      });
      batches.set(store, batch);
    });
    // A move that must change an offline member's positions is refused before anything is written.
    const offline = [...batches.keys()].map((store) => (store.startsWith("pool:") ? null : hostUnavailableReason(store))).find((reason) => reason !== null);
    if (offline) {
      toast.error(offline);
      orderWriteBusyRef.current = false;
      return;
    }
    let failed = false;
    try {
      // shortcut: one request per store, not atomic across stores; a store that fails unexpectedly keeps its old indices until a later move reaches it.
      for (const { target, updates } of batches.values()) {
        // Within a store the server applies every entry in a single atomic
        // registry save, so per-project writes can't interleave and lose
        // updates. Discovered projects included here are registered server-side.
        // Every store is tried: one that cannot answer must not hold back the others.
        const response = await fetch("/api/projects", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...target, updates }),
        }).catch(() => null);
        if (!response?.ok) failed = true;
      }
      if (failed) toast.error(t("projects.reorderFailed"));
      await loadProjects();
    } finally {
      orderWriteBusyRef.current = false;
    }
  }, [hostUnavailableReason, loadProjects, pinsActive, t]);

  const handleProjectDrop = useCallback(async (target: ManagedProject) => {
    const source = draggedProject;
    setDraggedProject(null);
    // Order is per host: a drop onto another host's project means nothing.
    if (!source || projectTargetId(source, pools) !== projectTargetId(target, pools)) return;
    const next = [...reorderableProjects(projectTargetId(target, pools))];
    const from = next.findIndex((project) => projectIdentity(project) === projectIdentity(source));
    const to = next.findIndex((project) => projectIdentity(project) === projectIdentity(target));
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    await persistProjectOrder(next);
  }, [draggedProject, pools, reorderableProjects, persistProjectOrder]);

  /** Keyboard-accessible reorder: move one project up/down the list. */
  const handleMoveProject = useCallback(async (project: ManagedProject, delta: -1 | 1) => {
    const next = [...reorderableProjects(projectTargetId(project, pools))];
    const index = next.findIndex((candidate) => projectIdentity(candidate) === projectIdentity(project));
    const target = index + delta;
    if (index < 0 || target < 0 || target >= next.length) return;
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    await persistProjectOrder(next);
  }, [pools, reorderableProjects, persistProjectOrder]);

  /** Pin to the end of the pinned group, or unpin. */
  const handleTogglePin = useCallback(async (project: ManagedProject) => {
    if (orderWriteBusyRef.current) return;
    orderWriteBusyRef.current = true;
    const pinOrder = project.pinOrder !== undefined ? null : nextPinOrder(sortedProjects.filter((other) => projectTargetId(other, pools) === projectTargetId(project, pools)));
    try {
      await handleUpdateProjectPresentation(project, { pinOrder });
    } catch {
      // handleUpdateProjectPresentation already toasted the failure.
    } finally {
      orderWriteBusyRef.current = false;
    }
  }, [pools, sortedProjects, handleUpdateProjectPresentation]);

  /** Write one pin change: the list shows `next` at once and reverts if the
   *  server refuses. */
  const writeSessionPin = useCallback(async (sessionId: string, next: readonly string[], body: { pinned: boolean; pinBefore?: string | null }) => {
    const before = pinnedSessionIdsRef.current;
    commitPinnedSessionIds(next);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      // Undo this change at once (keeping any other change made meanwhile, and
      // putting a failed unpin or move back in its old place), then let the
      // server decide: another device may have changed the same pin, and a
      // refresh committed since then would answer 304 to a conditional
      // request, so this one goes without the ETag.
      commitPinnedSessionIds(restoreSessionPin(withSessionPinned(pinnedSessionIdsRef.current, sessionId, false), before, sessionId));
      toast.error(t("sessionSidebar.pinFailed"));
      sessionsEtagRef.current = null;
      void loadSessions();
      return;
    }
    void loadSessions();
  }, [commitPinnedSessionIds, loadSessions, t]);

  /** Pin a session to the end of the Pinned group, or unpin it. */
  const handleToggleSessionPin = useCallback((session: SessionInfo, pinned: boolean) => {
    void writeSessionPin(session.id, withSessionPinned(pinnedSessionIdsRef.current, session.id, pinned), { pinned });
  }, [writeSessionPin]);

  /** A session dropped on the Pinned group (or moved with Move up/down): on a
   *  pinned row it goes above or below that row, where the drop line showed;
   *  on the header or the empty drop zone (null) it goes last. */
  const handleDropSession = useCallback((draggedId: string, target: { id: string; side: "before" | "after" } | null) => {
    const pins = pinnedSessionIdsRef.current;
    if (target?.id === draggedId) return;
    const pinBefore = target === null ? null : pinBeforeForDrop(pins, draggedId, target.id, target.side);
    const next = withSessionPinPlaced(pins, draggedId, pinBefore);
    if (next === pins) return;
    void writeSessionPin(draggedId, next, { pinned: true, pinBefore });
  }, [writeSessionPin]);

  const togglePinnedCollapsed = useCallback(() => {
    setPinnedCollapsed((collapsed) => {
      savePinnedSessionsCollapsed(!collapsed);
      return !collapsed;
    });
  }, []);

  // The menu closes itself on a menu item click and returns focus to the trigger.
  const chooseProjectSortMode = useCallback((mode: ProjectSortMode) => {
    setProjectSortMode(mode);
    saveProjectSortMode(mode);
    setSortMenuOpen(false);
    sortButtonRef.current?.focus();
  }, []);

  const handleRemoveProject = useCallback(async (project: ManagedProject) => {
    if (removeProjectKey) return;
    const removedKey = projectIdentity(project);
    setRemoveProjectKey(removedKey);
    try {
      const res = await fetch("/api/projects", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(projectRequestTarget(project)),
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; error?: string; code?: string };
      if (!res.ok || !data.success) {
        toast.error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      // Hiding the active project leaves nothing selected; activate the next
      // most-relevant project so New Session and Explorer stay usable.
      // Compare case-folded — the selected cwd can spell the project path
      // with different casing than this row (Windows/NTFS).
      if (selectedProject !== null && (project.poolId ? selectedProject === removedKey : !selectedPoolKey && selectedHostId === hostOf(project) && comparableProjectPath(selectedProject) === comparableProjectPath(project.path))) {
        const next = sortedProjects.find((p) => projectIdentity(p) !== removedKey && (p.poolId || !hostUnavailableReason(hostOf(p))));
        if (next) activateProject(next);
        else { setSelectedCwd(null); setSelectedPoolKey(null); }
      }
      collapseProject(workspaceKeyOf(project), projectTargetId(project));
      await loadProjects();
    } finally {
      setRemoveProjectKey(null);
    }
  }, [removeProjectKey, selectedProject, selectedHostId, selectedPoolKey, sortedProjects, hostUnavailableReason, activateProject, collapseProject, loadProjects]);

  // Create/remove operate against the active repo's own cached Git state —
  // never a globally stored path, so the branch lands in the correct repo.
  // Failures reject with a user-facing message for the Worktrees view (or the
  // inline chip's wrapper) to show.
  const handleCreateWorktree = useCallback(async (branch: string) => {
    const activeState = selectedProject ? worktreeStateByProject[hostProjectKey(selectedHostId, normalizeProjectKey(selectedProject))] : undefined;
    if (!activeState) return;
    const root = activeState.projectRoot;
    const hostId = activeState.hostId;
    const sourceKey = hostProjectKey(selectedHostId, selectedCwd ?? "");
    if (selectedWorkspaceRef.current !== sourceKey) throw new Error(t("errors.workspace_changed"));
    const res = await fetch("/api/worktrees", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: root, branch, hostId }),
    });
    const data = await res.json().catch(() => ({})) as { path?: string; error?: string; code?: string };
    if (!res.ok || data.error || !data.path) {
      throw new Error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
    }
    const newWorktreePath: string = data.path;
    // Optimistically register the new worktree against THIS repo's cached
    // entry so projectRootFor() resolves it to the main repo before the
    // refetch lands (keeps AppShell from treating the new cwd as a different
    // project). Other repos' cached state is untouched.
    setWorktreeStateByProject((prev) => {
      const key = hostProjectKey(hostId, normalizeProjectKey(root));
      const existing = prev[key];
      if (!existing) return prev;
      const newWt: WorktreeEntry = { path: newWorktreePath, branch, isMain: false };
      return { ...prev, [key]: { ...existing, forCwd: newWorktreePath, worktrees: [...existing.worktrees, newWt] } };
    });
    if (selectedWorkspaceRef.current === sourceKey) setSelectedCwd(newWorktreePath);
    setWtRefreshKey((k) => k + 1);
    loadSessions(false);
    void loadProjects();
  }, [selectedProject, selectedCwd, selectedHostId, worktreeStateByProject, loadProjects, loadSessions, t]);

  const handleRemoveWorktree = useCallback(async (path: string, force: boolean): Promise<"removed" | "dirty"> => {
    const activeState = selectedProject ? worktreeStateByProject[hostProjectKey(selectedHostId, normalizeProjectKey(selectedProject))] : undefined;
    if (!activeState) return "removed";
    const root = activeState.projectRoot;
    const hostId = activeState.hostId;
    const sourceKey = hostProjectKey(selectedHostId, selectedCwd ?? "");
    if (selectedWorkspaceRef.current !== sourceKey) throw new Error(t("errors.workspace_changed"));
    const res = await fetch("/api/worktrees", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: root, path, force, hostId }),
    });
    const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean; code?: string };
    if (!res.ok) {
      // Dirty worktree — the caller asks the user to confirm a force removal.
      if (data.dirty && !force) return "dirty";
      throw new Error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
    }
    // Optimistically remove the deleted worktree from the active project's state
    setWorktreeStateByProject((prev) => {
      const key = hostProjectKey(hostId, normalizeProjectKey(root));
      const existing = prev[key];
      if (!existing) return prev;
      const nextWorktrees = existing.worktrees.filter((w) => comparableProjectPath(w.path) !== comparableProjectPath(path));
      return {
        ...prev,
        [key]: {
          ...existing,
          forCwd: selectedCwd !== null && comparableProjectPath(selectedCwd) === comparableProjectPath(path) ? root : existing.forCwd,
          worktrees: nextWorktrees,
        },
      };
    });
    if (selectedWorkspaceRef.current === sourceKey && selectedCwd !== null && comparableProjectPath(selectedCwd) === comparableProjectPath(path)) {
      setSelectedCwd(root);
    }
    setWtRefreshKey((k) => k + 1);
    // The removed tree's sessions and its worktree-derived project rows must
    // leave the sidebar at once, not on the next poll.
    loadSessions(false);
    void loadProjects();
    return "removed";
  }, [selectedProject, selectedHostId, worktreeStateByProject, selectedCwd, loadProjects, loadSessions, t]);

  // Inline-chip wrappers: keep the project row's transient dropdown state
  // (busy/error/confirm/dropdown close) around the shared promise actions.
  const handleCreateWorktreeFromChip = useCallback(async () => {
    const branch = wtNewBranch.trim();
    if (!branch || wtBusy) return;
    setWtBusy(true);
    setWtError(null);
    try {
      await handleCreateWorktree(branch);
      setWtNewOpen(false);
      setWtNewBranch("");
      setWtDropdownOpen(false);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [wtNewBranch, wtBusy, handleCreateWorktree]);

  const handleRemoveWorktreeFromChip = useCallback(async (path: string, force: boolean) => {
    if (wtBusy) return;
    setWtBusy(true);
    setWtError(null);
    try {
      // Dirty worktree — ask the user to confirm a force removal.
      setWtConfirmRemove(await handleRemoveWorktree(path, force) === "dirty" ? path : null);
    } catch (e) {
      setWtError(e instanceof Error ? e.message : String(e));
    } finally {
      setWtBusy(false);
    }
  }, [wtBusy, handleRemoveWorktree]);

  // Reset the worktree dropdown's transient state (used by the portaled
  // dropdown's outside-press/Escape close and by the branch toggle).
  const closeWorktreeDropdown = useCallback(() => {
    setWtDropdownOpen(false);
    setWtNewOpen(false);
    setWtNewBranch("");
    setWtError(null);
    setWtConfirmRemove(null);
  }, []);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees. Selecting a session also
  // activates and expands its containing project.
  const handleSelectSessionFromList = useCallback((s: SessionInfo) => {
    // An unreachable host's sessions stay listed, but cannot be opened.
    const unavailable = hostUnavailableReason(hostOf(s));
    if (unavailable) {
      toast.info(unavailable);
      return;
    }
    provisionalSelectionRef.current = false;
    if (s.cwd) setSelectedCwd(s.cwd);
    setSelectedPoolKey(s.poolId ? workspaceKeyOf(s) : null);
    setSelectedHostId(hostOf(s));
    expandProject(workspaceKeyOf(s), hostOf(s));
    onSelectSession(s);
  }, [onSelectSession, expandProject, hostUnavailableReason]);
  const handleOpenSearchMatch = useCallback((s: SessionInfo, target: SearchMatchTarget) => {
    handleSelectSessionFromList(s);
    // An unreachable host refused the selection (with a toast): leave no pending jump behind.
    if (!hostUnavailableReason(hostOf(s))) onOpenSearchMatch?.(target);
  }, [handleSelectSessionFromList, onOpenSearchMatch, hostUnavailableReason]);

  // Automation (prompt) runs link back to the session they created.
  const handleOpenSessionById = useCallback((id: string) => {
    const s = allSessions.find((x) => x.id === id);
    if (s) handleSelectSessionFromList(s);
  }, [allSessions, handleSelectSessionFromList]);

  const handleNewSession = useCallback(() => {
    if ((!selectedCwd && !selectedPoolProject) || (!selectedPoolProject && hostUnavailableReason(selectedHostId))) return;
    // Generate a temporary UUID client-side — no backend call needed.
    // Pi will be spawned lazily when the user sends the first message.
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    onNewSession?.(tempId, selectedPoolProject ? null : selectedCwd, selectedPoolProject ? undefined : selectedHostId, selectedPoolProject);
  }, [selectedCwd, selectedHostId, selectedPoolProject, onNewSession, hostUnavailableReason]);
  const newSessionBlockedReason = selectedPoolProject ? null : hostUnavailableReason(selectedHostId);
  const newSessionEnabled = Boolean(selectedCwd || selectedPoolProject) && newSessionBlockedReason === null;

  const handleNewSessionInProject = useCallback((project: ManagedProject) => {
    // A session starts where the workspace lives; an unreachable host cannot host it.
    const reason = hostUnavailableReason(hostOf(project));
    if (reason) {
      toast.info(reason);
      return;
    }
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    setSelectedCwd(project.path);
    setSelectedHostId(hostOf(project));
    onNewSession?.(tempId, project.path, hostOf(project));
  }, [onNewSession, hostUnavailableReason]);

  const [importing, setImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const handleImportSession = useCallback(async (file: File | null) => {
    if (!file || importing) return;
    setImporting(true);
    try {
      const content = await file.text();
      const res = await fetch("/api/sessions/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: file.name, content }),
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; error?: string; code?: string };
      if (!res.ok || !data.success) {
        toast.error(data.error ?? `HTTP ${res.status}`);
        return;
      }
      toast.success(t("sessionSidebar.imported"));
      loadSessions(false);
      void loadProjects();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }, [importing, loadSessions, loadProjects, t]);

  // Sessions of every worktree in the selected project are shown together.
  // Keys are foldedHostProjectKey values (see expandProject).
  const expandedProjectKeys = expandedProjects ?? EMPTY_PROJECT_SET;

  // The active repo's own cached Git state, selected by repository root — never
  // a single sidebar-wide variable, so it is always the state belonging to the
  // repo the user currently has active.
  const activeGitState = selectedProject && !selectedPoolKey
    ? worktreeStateByProject[hostProjectKey(selectedHostId, normalizeProjectKey(selectedProject))]
    : undefined;

  /** Branch label placed per the "Workspace git stats" setting (name row or
   *  second line), from a project's OWN cached Git
   *  state. Returns null when the project has no Git state or is not a git
   *  repo, so a non-Git / not-yet-loaded project never shows another repo's
   *  branch. */
  const worktreeBranchForProject = useCallback((project: ManagedProject): string | null => {
    // Cached Git state exists only for this machine's repositories; a remote
    // project's path could match a local repo string, so gate on the host.
    if (hostOf(project) !== LOCAL_HOST_ID) return null;
    const state = worktreeStateByProject[normalizeProjectKey(project.path)];
    if (!state || !state.isGit || !state.isTopLevel) return null;
    const current = state.worktrees.find((w) => normalizeProjectKey(w.path) === normalizeProjectKey(selectedCwd ?? ""))
      ?? state.worktrees.find((w) => w.isMain);
    if (!current) return null;
    return current.branch ?? displayCwd(current.path, homeDir);
  }, [worktreeStateByProject, selectedCwd, homeDir]);

  const showWorktreeSwitcher = Boolean(
    activeGitState?.isGit
    && activeGitState.isTopLevel
    && selectedCwd
    && selectedProject !== null
    // Case-folded: the active project may be spelled differently than the
    // server-resolved git root (Windows/NTFS), yet still be the same repo.
    && comparableProjectPath(selectedProject) === comparableProjectPath(activeGitState.projectRoot),
  );
  const toggleWorktrees = useCallback(() => {
    setWtDropdownOpen((v) => !v);
  }, []);

  // The right workbench's Worktrees view renders the ACTIVE repo's own
  // worktrees only; non-Git / subdirectory workspaces get null (no Git
  // affordance).
  const worktreeContext = useMemo<WorktreeContext | null>(() => {
    if (!activeGitState || (!showWorktreeSwitcher && !activeGitState.error)) return null;
    const foldedCwd = comparableProjectPath(selectedCwd ?? "");
    const current = activeGitState.worktrees.find((w) => comparableProjectPath(w.path) === foldedCwd)
      ?? activeGitState.worktrees.find((w) => w.isMain);
    return {
      hostId: selectedHostId,
      projectRoot: activeGitState.projectRoot,
      worktrees: activeGitState.worktrees,
      error: activeGitState.error,
      currentPath: current?.path ?? activeGitState.projectRoot,
      select: (path) => { if (selectedWorkspaceRef.current === hostProjectKey(selectedHostId, selectedCwd ?? "")) setSelectedCwd(path); },
      create: handleCreateWorktree,
      remove: handleRemoveWorktree,
    };
  }, [showWorktreeSwitcher, activeGitState, selectedCwd, selectedHostId, handleCreateWorktree, handleRemoveWorktree]);
  useEffect(() => {
    onWorktreeContextChange?.(worktreeContext);
  }, [onWorktreeContextChange, worktreeContext]);

  // Stable callbacks for the session list so memoized children don't re-render
  // on every parent state change.
  const handleSessionDeleted = useCallback((id: string) => {
    const deleted = allSessions.find((session) => session.id === id);
    if (deleted) {
      clearLastOpenSession(hostProjectKey(deleted.hostId, workspaceKeyOf(deleted)));
      clearLastOpenSessionGlobal(id);
    }
    onSessionDeleted?.(id);
    loadSessions();
  }, [allSessions, onSessionDeleted, loadSessions]);

  // Bulk "Archive older than": apply the same per-session bookkeeping the
  // single archive/delete path does for each archived id, then reload once.
  const handleBulkArchived = useCallback((ids: string[]) => {
    for (const id of ids) {
      const archived = allSessions.find((session) => session.id === id);
      if (archived) {
        clearLastOpenSession(workspaceKeyOf(archived));
        clearLastOpenSessionGlobal(id);
      }
      onSessionDeleted?.(id);
    }
    loadSessions();
  }, [allSessions, onSessionDeleted, loadSessions]);

  useEffect(() => {
    const selected = allSessions.find((session) => session.id === selectedSessionId);
    if (selected) {
      setLastOpenSession(hostProjectKey(selected.hostId, workspaceKeyOf(selected)), selected.id);
      setLastOpenSessionGlobal(selected.id);
    }
  }, [allSessions, selectedSessionId]);

  // row. Non-Git projects intentionally render no Git affordance at all. The
  // switcher shows the ACTIVE repo's own worktrees/branches only.
  const activeProjectSwitcher = showWorktreeSwitcher && activeGitState ? (
    <ProjectWorktreeSwitcher
      worktreeState={activeGitState}
      selectedCwd={selectedCwd}
      homeDir={homeDir}
      wtDropdownOpen={wtDropdownOpen}
      wtNewOpen={wtNewOpen}
      setWtNewOpen={setWtNewOpen}
      wtNewBranch={wtNewBranch}
      setWtNewBranch={setWtNewBranch}
      wtError={wtError}
      setWtError={setWtError}
      wtBusy={wtBusy}
      wtConfirmRemove={wtConfirmRemove}
      setWtConfirmRemove={setWtConfirmRemove}
      onSelectWorktree={(path) => {
        setSelectedCwd(path);
        setWtDropdownOpen(false);
        setWtError(null);
      }}
      onCreateWorktree={handleCreateWorktreeFromChip}
      onRemoveWorktree={(path, force) => void handleRemoveWorktreeFromChip(path, force)}
      anchorRef={wtToggleRef}
      newInputRef={wtNewInputRef}
      onClose={closeWorktreeDropdown}
    />
  ) : null;

  return (
    <div className="sidebar-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflowY: "auto", overflowX: "hidden" }}>
      {addProjectOpen && (
        <DirectoryPicker
          key={addProjectHostId}
          host={{ id: addProjectHostId, name: hostName(t, hostList.find((host) => host.id === addProjectHostId) ?? { id: addProjectHostId, label: addProjectHostId }) }}
          pool={pools.find((pool) => `pool:${pool.id}` === addProjectHostId)}
          busy={addProjectBusy}
          error={addProjectError}
          onCancel={() => {
            setAddProjectOpen(false);
            setAddProjectError(null);
          }}
          onSelect={(path, launchConfig) => void commitAddProject(path, launchConfig)}
        />
      )}
      {launchConfigProject && (
        <ProjectLaunchConfigDialog
          projectPath={launchConfigProject.poolId ? launchConfigProject.name ?? launchConfigProject.origin ?? "" : launchConfigProject.path}
          initialConfig={launchConfigProject.launchConfig}
          onClose={() => setLaunchConfigProject(null)}
          onSave={async (launchConfig) => {
            await handleUpdateProjectPresentation(launchConfigProject, { launchConfig });
            setLaunchConfigProject(null);
            toast.info(t("sessionSidebar.launchConfigSaved"));
          }}
        />
      )}
      {/* Header: branding + quiet utilities + New Session */}
      <div
        style={{
          padding: "5px 10px 8px",
          borderBottom: "1px solid var(--border)",
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 2, minWidth: 0 }}>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                title={t("appShell.hideSidebar")}
                aria-label={t("appShell.hideSidebar")}
                className="shell-toolbar-btn ui-focus-ring"
              >
                <X size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            <OmpWebTitle onMobileClick={onBrandClick} />
            <BackendStatusButton />
          </div>
          <div style={{ display: "flex", gap: 2 }}>
            {navigation && (
              <span className="sidebar-nav-buttons">
                <Tooltip content={`${t("sessionSidebar.navigateBack")} (${navigation.backShortcut})`} side="bottom">
                  <SidebarIconButton
                    label={t("sessionSidebar.navigateBack")}
                    onClick={navigation.onBack}
                    disabled={!navigation.canBack}
                  >
                    <ArrowLeft size={14} strokeWidth={1.9} aria-hidden="true" />
                  </SidebarIconButton>
                </Tooltip>
                <Tooltip content={`${t("sessionSidebar.navigateForward")} (${navigation.forwardShortcut})`} side="bottom">
                  <SidebarIconButton
                    label={t("sessionSidebar.navigateForward")}
                    onClick={navigation.onForward}
                    disabled={!navigation.canForward}
                  >
                    <ArrowRight size={14} strokeWidth={1.9} aria-hidden="true" />
                  </SidebarIconButton>
                </Tooltip>
              </span>
            )}
            {onOpenArchive && (
              <Tooltip content={t("sessionSidebar.archiveBrowserTitle")} side="bottom">
                <SidebarIconButton
                  label={t("sessionSidebar.archiveBrowser")}
                  onClick={onOpenArchive}
                >
                  <Archive size={14} strokeWidth={1.9} aria-hidden="true" />
                </SidebarIconButton>
              </Tooltip>
            )}
            <Tooltip content={t("sessionSidebar.importTitle")} side="bottom">
              <SidebarIconButton
                label={t("sessionSidebar.import")}
                onClick={() => importInputRef.current?.click()}
                disabled={importing}
              >
                <FileUp size={14} strokeWidth={1.9} aria-hidden="true" />
              </SidebarIconButton>
            </Tooltip>
            <Tooltip content={t("sessionSidebar.refresh")} side="bottom">
              <SidebarIconButton
                label={t("sessionSidebar.refresh")}
                active={sessionRefreshDone}
                onClick={() => {
                  loadSessions(false);
                  void loadProjects();
                }}
              >
                {sessionRefreshDone ? (
                  <Check size={14} strokeWidth={2.2} aria-hidden="true" />
                ) : (
                  <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                )}
              </SidebarIconButton>
            </Tooltip>
          </div>
        </div>
        <input
          ref={importInputRef}
          type="file"
          accept=".jsonl,.json,application/json,application/jsonl"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0] ?? null;
            e.target.value = "";
            void handleImportSession(file);
          }}
        />
        <Tooltip content={newSessionBlockedReason ?? (selectedCwd ? t("sessionSidebar.newSessionIn", { cwd: selectedCwd }) : t("sessionSidebar.selectProjectFirst"))}>
          <button
          onClick={handleNewSession}
          disabled={!selectedCwd && !selectedPoolProject}
          aria-disabled={newSessionEnabled ? undefined : true}
          aria-describedby={newSessionBlockedReason ? "sidebar-new-session-reason" : undefined}
          className="sidebar-new-session"
          title={newSessionBlockedReason ?? (selectedPoolProject ? t("sessionSidebar.newSessionIn", { cwd: selectedPoolProject.alias ?? selectedPoolProject.name ?? selectedPoolProject.origin ?? "" }) : selectedCwd ? t("sessionSidebar.newSessionIn", { cwd: selectedCwd }) : t("sessionSidebar.selectProjectFirst"))}
          style={{
            width: "100%",
            height: 38,
            boxSizing: "border-box",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 7,
            background: "var(--bg-hover)",
            border: "1px solid var(--border)",
            borderRadius: 9,
            color: newSessionEnabled ? "var(--text)" : "var(--text-dim)",
            cursor: newSessionEnabled ? "pointer" : "not-allowed",
            fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))",
            fontWeight: 600,
            letterSpacing: "-0.01em",
            opacity: newSessionEnabled ? 1 : 0.65,
            transition: SIDEBAR_BUTTON_TRANSITION,
          }}
          onMouseEnter={(e) => {
            if (!newSessionEnabled) return;
            e.currentTarget.style.background = "var(--bg-selected)";
            e.currentTarget.style.borderColor = "color-mix(in srgb, var(--accent) 30%, transparent)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = "var(--bg-hover)";
            e.currentTarget.style.borderColor = "var(--border)";
          }}
        >
          <Plus size={15} strokeWidth={2.2} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />
          <span>{t("sessionSidebar.new")}</span>
          {newSessionBlockedReason && <span id="sidebar-new-session-reason" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0, 0, 0, 0)", whiteSpace: "nowrap" }}>{newSessionBlockedReason}</span>}
        </button>
        </Tooltip>
      </div>

      {/* Workspaces section header: label + search / sort / filter / add */}
      <div className="sidebar-section-header" style={{ flexShrink: 0, padding: "4px 6px 2px 8px", display: "flex", alignItems: "center", gap: 2, transition: "background var(--dur-fast) var(--ease-out-warm)" }}>
        <button
          type="button"
          className="sidebar-section-title"
          onClick={toggleWorkspaces}
          aria-expanded={workspacesOpen}
          style={{
            flex: 1,
            display: "flex",
            alignItems: "center",
            gap: 9,
            padding: "0 2px",
            background: "none",
            border: "none",
            fontSize: "calc(11px * var(--ui-font-scale-lg, 1))",
            fontWeight: 600,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            cursor: "pointer",
            textAlign: "left",
            minWidth: 0,
          }}
        >
          <PanelsTopLeft
            size={14}
            strokeWidth={2}
            style={{ color: "var(--accent)", flexShrink: 0 }}
            aria-hidden="true"
          />
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t("projects.heading")}</span>
        </button>
        <SidebarIconButton
          label={t("sessionSidebar.search")}
          title={t("sessionSidebar.searchTitle")}
          active={searchOpen}
          onClick={() => {
            const nextOpen = !searchOpen;
            setSearchOpen(nextOpen);
            if (nextOpen) setTimeout(() => searchInputRef.current?.focus(), 0);
            else setSearchQuery("");
          }}
        >
          <Search size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        <SidebarIconButton
          ref={sortButtonRef}
          label={t("projects.sort")}
          active={pinsActive || sortMenuOpen}
          menuExpanded={sortMenuOpen}
          onClick={() => setSortMenuOpen((open) => !open)}
        >
          <ArrowDownUp size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        <SidebarPortalMenu anchor={sortButtonRef} open={sortMenuOpen} onClose={closeSortMenu} placement="below" minWidth={150}>
          {([
            ["none", t("projects.sortNone")],
            ["alphabetical", t("projects.sortAlphabetical")],
            ["updated", t("projects.sortUpdated")],
          ] as const).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              role="menuitemradio"
              aria-checked={projectSortMode === mode}
              className="sidebar-menu-item"
              onClick={() => chooseProjectSortMode(mode)}
              style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}
            >
              <Check size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, visibility: projectSortMode === mode ? "visible" : "hidden" }} />
              {label}
            </button>
          ))}
        </SidebarPortalMenu>
        <SidebarIconButton
          label={t("sessionSidebar.filterRunning")}
          title={t("sessionSidebar.filterRunningTitle", { count: recentRunsLimit })}
          active={runningOnly}
          onClick={() => setRunningOnly((v) => !v)}
        >
          <SlidersHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        <SidebarIconButton
          label={t("projects.add")}
          title={t("projects.addTitle")}
          onClick={() => {
            setAddProjectOpen(true, selectedPoolProject ? projectTargetId(selectedPoolProject) : LOCAL_HOST_ID);
            setAddProjectError(null);
          }}
        >
          <Plus size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        <SectionChevron open={workspacesOpen} />
      </div>
      {searchOpen && (
        <div style={{ padding: "0 10px 6px", flexShrink: 0 }}>
          <input
            ref={searchInputRef}
            maxLength={500}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setSearchOpen(false);
                setSearchQuery("");
              }
            }}
            placeholder={t("sessionSidebar.searchPlaceholder")}
            aria-label={t("sessionSidebar.search")}
            style={{
              width: "100%",
              height: 27,
              boxSizing: "border-box",
              padding: "0 9px",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-control)",
              outline: "none",
              color: "var(--text)",
              fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
            }}
            onFocus={(e) => { e.currentTarget.style.borderColor = "var(--accent)"; }}
            onBlur={(e) => { e.currentTarget.style.borderColor = "var(--border)"; }}
          />
          {currentTranscriptSearch && currentTranscriptSearch.status !== "done" && (
            <div role="status" aria-live="polite" style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 5, color: "var(--text-dim)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", lineHeight: 1.35 }}>
              {currentTranscriptSearch.status === "running" && <Loader2 size={11} strokeWidth={2} className="animate-spin" style={{ flexShrink: 0 }} aria-hidden="true" />}
              <span style={{ flex: 1, minWidth: 0 }}>
                {t(currentTranscriptSearch.status === "running" ? "sessionSidebar.searchingTranscripts" : "sessionSidebar.searchStopped")}
              </span>
              {currentTranscriptSearch.status === "running" && (
                <button
                  type="button"
                  onClick={() => transcriptSearchAbortRef.current?.abort()}
                  style={{ flexShrink: 0, padding: "1px 6px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}
                >
                  {t("sessionSidebar.stopSearch")}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Workspaces */}
      {workspacesOpen && (
        <div
          ref={listRef}
          onDragStart={(event) => {
            if (!isSessionDrag(event)) return;
            sessionDragRef.current = true;
            window.setTimeout(() => { if (sessionDragRef.current) setSessionDragActive(true); }, 0);
          }}
          onDragEnd={() => {
            sessionDragRef.current = false;
            setSessionDragActive(false);
          }}
          style={{
            flex: "1 1 0",
            transition: "flex var(--dur-med) var(--ease-out-warm)",
            overflowY: "auto",
            padding: "2px 10px 10px",
            minHeight: 80,
          }}
        >
          {loading && (
            <div style={{ padding: "10px 4px", color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>
              {t("sessionSidebar.loading")}
            </div>
          )}
          {poolsFailed && (
            <div role="alert" style={{ padding: "10px 4px", color: "var(--status-error)", fontSize: 12 }}>
              {t("projects.poolConfigUnavailable")}
            </div>
          )}
          {projectsError && (
            <div style={{ padding: "10px 4px", color: "var(--accent)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>{projectsError}</div>
          )}
          {error && (
            <div style={{ padding: "10px 4px", color: "var(--accent)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>{error}</div>
          )}
          {!loading && !projectsError && !error && sortedProjects.length === 0 && (
            <div style={{ padding: "10px 4px", color: "var(--text-muted)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", lineHeight: 1.5 }}>
              {t("projects.noProjects")}
            </div>
          )}
          {!loading && !projectsError && !error && sortedProjects.length > 0 && visibleProjectEntries.length === 0 && (
            <div style={{ padding: "14px 4px", color: "var(--text-dim)", fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))", lineHeight: 1.5 }}>
              {t("sessionSidebar.noMatches")}
            </div>
          )}

          <SubagentRowsContext.Provider value={subagentRows}>
          {!loading && (pinnedSessions.length > 0 || (sessionDragActive && !filtersActive)) && (
            <PinnedSessionsGroup
              sessions={pinnedSessions}
              collapsed={pinnedCollapsed}
              onToggleCollapsed={togglePinnedCollapsed}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              awaitingInputIds={awaitingInputIds}
              unreadSessionIds={unreadSessionIds}
              recentlyCompletedIds={effectiveRecentCompletedSet}
              exitedSessions={exitedSessions}
              relativeTimeNow={relativeTimeNow}
              onSelectSession={handleSelectSessionFromList}
              onRenamed={loadSessions}
              onSessionDeleted={handleSessionDeleted}
              pinnedSessionIds={pinnedSessionSet}
              onToggleSessionPin={handleToggleSessionPin}
              parentSessionIds={parentSessionIds}
              onDropSession={handleDropSession}
              hostNodes={pinnedHostNodes}
            />
          )}

          {groupProjectsByHost(visibleProjectEntries, hostList, pools).map(({ host, projects: entries }) => {
            // A search or running filter hides hosts that have no match.
            if (showHostGroups && filtersActive && entries.length === 0) return null;
            const rows = entries.map(({ project, sessions }) => {
              const projectKey = projectIdentity(project);
              // A member's own project listed in the cluster group: name its node.
              const node = project.poolId || host.id === hostOf(project) ? undefined : hosts?.find((candidate) => candidate.id === hostOf(project));
              const unavailable = node ? hostUnavailableReason(node.id) : null;
              const tree = treesByProject.get(projectKey) ?? buildSessionTree(sessions);
              // Sessions group under a project through the case-folded comparable
              // form (see groupSessionsByProject), so the active highlight must
              // use the same comparison: a session whose cwd/projectRoot spells
              // the project folder with different casing (Windows/NTFS) lands in
              // this row — the row must light up for it too. The host must
              // match as well: the same path can be a workspace on two hosts.
              const isActive = selectedProject !== null && (project.poolId ? selectedProject === projectKey : !selectedPoolKey && selectedHostId === hostOf(project) && comparableProjectPath(selectedProject) === comparableProjectPath(project.path));
              // Each project's own branch comes from its own cached Git state —
              // a project never inherits another repo's branch. Only the active
              // repo's row owns the single switcher anchor so the dropdown opens
              // against the correct row. Git state only exists for this
              // machine's repositories; a remote project shows no branch.
              const projectBranch = worktreeBranchForProject(project);
              return (
                <ProjectRow
                  key={projectKey}
                  project={project}
                  node={node ? { label: hostName(t, node), statusText: unavailable ? hostStatusText(t, node) : null, unavailableReason: unavailable } : undefined}
                  isActive={isActive}
                  activity={projectActivity.get(foldedHostProjectKey(project.hostId, workspaceKeyOf(project)))}
                  tree={tree}
                  isExpanded={expandedProjectKeys.has(foldedHostProjectKey(project.hostId, workspaceKeyOf(project)))}
                  hiddenCount={filtersActive ? 0 : Math.max(0, tree.length - MAX_PROJECT_SESSIONS)}
                  selectedSessionId={selectedSessionId}
                  runningSessionIds={runningSessionIds}
                  awaitingInputIds={awaitingInputIds}
                  unreadSessionIds={unreadSessionIds}
                  recentlyCompletedIds={effectiveRecentCompletedSet}
                  exitedSessions={exitedSessions}
                  relativeTimeNow={relativeTimeNow}
                  onActivate={activateProject}
                  onToggleExpand={toggleProjectExpanded}
                  onRemoveProject={handleRemoveProject}
                  onUpdatePresentation={handleUpdateProjectPresentation}
                  onEditLaunchConfig={setLaunchConfigProject}
                  onDragProjectChange={setDraggedProject}
                  onDropProject={(target) => void handleProjectDrop(target)}
                  onMoveProject={(target, delta) => void handleMoveProject(target, delta)}
                  pinnable={pinsActive}
                  onTogglePin={handleTogglePin}
                  isDragTarget={draggedProject !== null && projectTargetId(draggedProject, pools) === projectTargetId(project, pools) && projectIdentity(draggedProject) !== projectKey && (!pinsActive || project.pinOrder !== undefined)}
                  removeBusy={removeProjectKey === projectKey}
                  onSelectSession={handleSelectSessionFromList}
                  searchQuery={trimmedSearchQuery || undefined}
                  onOpenSearchMatch={onOpenSearchMatch ? handleOpenSearchMatch : undefined}
                  onRenamed={loadSessions}
                  onOptimisticRename={handleOptimisticRename}
                  onSessionDeleted={handleSessionDeleted}
                  onBulkArchived={handleBulkArchived}
                  activeWorktreeSwitcher={isActive ? activeProjectSwitcher : null}
                  worktreeBranch={projectBranch}
                  worktreeToggleRef={isActive && projectBranch ? wtToggleRef : undefined}
                  worktreeOpen={isActive ? wtDropdownOpen : false}
                  onToggleWorktrees={isActive ? toggleWorktrees : undefined}
                  homeDir={homeDir}
                  onNewSession={handleNewSessionInProject}
                  onOpenGitGraph={onOpenGitGraph}
                  gitStats={gitStatsByPath}
                  gitStatsPlacement={gitStatsPlacement}
                  workspaceGitGraphButton={workspaceGitGraphButton}
                  pinnedSessionIds={pinnedSessionSet}
                  onToggleSessionPin={handleToggleSessionPin}
                  parentSessionIds={parentSessionIds}
                  sessionDragEnabled={!filtersActive}
                />
              );
            });
            if (!showHostGroups) return rows;
            const row = hosts?.find((candidate) => candidate.id === host.id);
            const member = pools.some((pool) => pool.members.some((member) => member.hostId === host.id));
            if (member && entries.length === 0) return null;
            const canAdd = host.id.startsWith("pool:") || (!member && (host.id === LOCAL_HOST_ID || poolsLoaded));
            return (
              <HostGroup
                key={host.id}
                name={row ? hostName(t, row) : host.label}
                color={row ? HOST_STATUS_COLOR[row.status] : undefined}
                statusText={row && row.status !== "online" ? hostStatusText(t, row) : null}
                unavailableReason={hostUnavailableReason(host.id)}
                collapsed={collapsedHosts.has(host.id)}
                onToggle={() => toggleHostCollapsed(host.id)}
                onAdd={canAdd ? () => {
                  setAddProjectOpen(true, host.id);
                  setAddProjectError(null);
                } : undefined}
                empty={entries.length === 0 ? t("projects.noProjects") : null}
              >
                {rows}
              </HostGroup>
            );
          })}
          </SubagentRowsContext.Provider>
        </div>
      )}

      {/* File Explorer section */}
      {(selectedCwdProp || selectedCwd) && (
        <div
          style={{
            borderTop: "1px solid var(--border)",
            display: "flex",
            flexDirection: "column",
            flexShrink: 0,
            height: explorerOpen ? explorerHeight : undefined,
            minHeight: 0,
            overflow: "hidden",
            transition: anyDragging ? "none" : "height var(--dur-med) var(--ease-out-warm)",
          }}
        >
          {explorerOpen && (
            <SeparatorHandle
              label={t("sessionSidebar.explorer")}
              ariaLabel={t("sessionSidebar.resizeSection", { name: t("sessionSidebar.explorer") })}
              dragging={explorerResize.dragging}
              onMouseDown={explorerResize.start}
              onDoubleClick={explorerResize.reset}
              onKeyDown={explorerResize.handleKeyDown}
            />
          )}
          <div ref={explorerHeaderRef} className="sidebar-section-header" style={{ display: "flex", alignItems: "center", flexShrink: 0, paddingRight: 6, transition: "background var(--dur-fast) var(--ease-out-warm)" }}>
            <button
              onClick={() => setExplorerOpen((v) => {
                const next = !v;
                try {
                  window.localStorage.setItem("omp-web:explorer-section-open", next ? "1" : "0");
                } catch {
                  /* ignore */
                }
                return next;
              })}
              className="sidebar-section-title"
              style={{
                display: "flex",
                alignItems: "center",
                gap: 9,
                flex: 1,
                padding: "6px 10px",
                background: "none",
                border: "none",
                cursor: "pointer",
                fontSize: "calc(11px * var(--ui-font-scale-lg, 1))",
                fontWeight: 600,
                letterSpacing: "0.05em",
                textTransform: "uppercase",
                textAlign: "left",
              }}
            >
              <FolderTree
                size={14}
                strokeWidth={2}
                style={{ color: "var(--accent)", flexShrink: 0 }}
                aria-hidden="true"
              />
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {t("sessionSidebar.explorer")}
              </span>
            </button>
            <div
              inert={!explorerOpen ? true : undefined}
              style={{
                display: explorerOpen ? "flex" : "none",
                alignItems: "center",
              }}
            >
              <Tooltip content={t("sessionSidebar.uploadFilesTitle")} side="top">
                <button
                  onClick={() => fileExplorerRef.current?.openUploadPicker()}
                  disabled={explorerUploadBusy}
                  aria-label={t("sessionSidebar.uploadFiles")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: 26, height: 26, padding: 0,
                    background: "none",
                    border: "none",
                    color: "var(--text-dim)",
                    cursor: explorerUploadBusy ? "default" : "pointer",
                    borderRadius: "var(--radius-control)",
                    flexShrink: 0,
                    opacity: explorerUploadBusy ? 0.6 : 1,
                    transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                  }}
                  onMouseEnter={(e) => { if (explorerUploadBusy) return; e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { if (explorerUploadBusy) return; e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                >
                  <Upload size={13} strokeWidth={2} aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
            <Tooltip content={t("sessionSidebar.refreshExplorer")} side="top">
              <button
                aria-label={t("sessionSidebar.refreshExplorer")}
                onClick={() => {
                  if (onExplorerRefresh) onExplorerRefresh();
                  else setExplorerKey((k) => k + 1);
                }}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 26, height: 26, padding: 0, marginRight: 6,
                  background: "none",
                  border: "none",
                  color: explorerRefreshing ? "var(--accent)" : "var(--text-dim)",
                  cursor: "pointer",
                  borderRadius: "var(--radius-control)",
                  flexShrink: 0,
                  transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                }}
                onMouseEnter={(e) => { if (explorerRefreshing) return; e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { if (explorerRefreshing) return; e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
              >
                {explorerRefreshing ? (
                  <RefreshCw size={13} strokeWidth={2} aria-hidden="true" className="icon-spin" />
                ) : (
                  <RefreshCw size={13} strokeWidth={2} aria-hidden="true" />
                )}
              </button>
            </Tooltip>
            <SectionChevron open={explorerOpen} />
          </div>
          <div
            className={"accordion-flow " + (explorerOpen ? "is-open" : "")}
            inert={!explorerOpen ? true : undefined}
            style={{
              flex: explorerOpen ? "1 1 auto" : "0 0 0px",
              minHeight: 0,
            }}
          >
            <div className="accordion-flow-inner" style={{ height: "100%", overflowY: "auto", overflowX: "hidden" }}>
              <FileExplorer
                ref={fileExplorerRef}
                cwd={selectedCwd ?? selectedCwdProp!}
                hostId={selectedHostId ?? LOCAL_HOST_ID}
                onOpenFile={onOpenFile ? (filePath, fileName) => onOpenFile(filePath, fileName, { hostId: selectedHostId ?? LOCAL_HOST_ID, cwd: selectedCwd ?? selectedCwdProp ?? null, sessionId: null }) : () => {}}
                refreshKey={explorerKey}
                onAtMention={onAtMention}
                onAtMentions={onAtMentions}
                onUploadBusyChange={setExplorerUploadBusy}
                onRefreshDone={onExplorerRefreshDone}
              />
            </div>
          </div>
        </div>
      )}

      {/* When the Workspaces list is collapsed nothing else grows, so a
          spacer absorbs the free space and keeps the pinned footer (Schedulers
          / Chat event actions / Usage / Settings) flush with the bottom. */}
      {!workspacesOpen && <div style={{ flex: "1 1 0", minHeight: 0 }} />}
      {/* Pinned footer: Schedulers / Chat event actions / Usage / Settings */}
      <SchedulersPanel
        open={schedOpen}
        onOpenChange={setSchedOpenPersist}
        height={schedHeight}
        resize={schedResize}
        headerRef={schedHeaderRef}
        anyDragging={anyDragging}
        onOpenSession={handleOpenSessionById}
      />
      <EventActionsPanel
        open={eventActionsOpen}
        onOpenChange={setEventActionsOpenPersist}
        height={eventActionsHeight}
        resize={eventActionsResize}
        headerRef={eventActionsHeaderRef}
        anyDragging={anyDragging}
      />
      <UsageSidebarPanel
        open={usageOpen}
        onOpenChange={setUsageOpenPersist}
        height={usageHeight}
        resize={usageResize}
        headerRef={usageHeaderRef}
        anyDragging={anyDragging}
      />
      <div style={{ borderTop: "1px solid var(--border)", flexShrink: 0 }}>
        <div style={{ display: "flex", alignItems: "center" }}>
        <Tooltip content={t("chatInput.settings")}>
          <button
          className="sidebar-settings-row"
          onClick={onOpenSettings}
          aria-label={t("chatInput.settings")}
          style={{
            flex: 1,
            minWidth: 0,
            height: 36,
            boxSizing: "border-box",
            display: "flex",
            alignItems: "center",
            gap: 9,
            padding: "0 12px",
            background: "none",
            border: "none",
            color: "var(--text-muted)",
            cursor: "pointer",
            textAlign: "left",
            transition: SIDEBAR_BUTTON_TRANSITION,
          }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; }}
        >
          <span style={{ position: "relative", display: "inline-flex", flexShrink: 0, color: "var(--accent)" }}>
            <Settings2 size={14} strokeWidth={2} aria-hidden="true" />
            {updateAvailable && (
              <span
                aria-label={t("skillsConfig.updateAvailable")}
                role="status"
                style={{ position: "absolute", top: -3, right: -4, width: 6, height: 6, borderRadius: "50%", background: "var(--accent)", border: "1px solid var(--bg-panel)" }}
              />
            )}
          </span>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontSize: "calc(11px * var(--ui-font-scale-lg, 1))",
              fontWeight: 600,
              letterSpacing: "0.05em",
              textTransform: "uppercase",
            }}
          >
            {t("chatInput.settings")}
          </span>
          <ChevronRight
            size={13}
            strokeWidth={2}
            aria-hidden="true"
            style={{
              flexShrink: 0,
              color: "var(--text-dim)",
              transform: settingsOpen ? "rotate(90deg)" : "none",
              transition: "transform var(--dur-med) var(--ease-out-warm)",
            }}
          />
        </button>
        </Tooltip>
        {onOpenRemote && (
          <Tooltip content={t("settingsConfig.remoteAccess")}>
            <button
            type="button"
            onClick={onOpenRemote}
            aria-label={t("settingsConfig.remoteAccess")}
            style={{
              width: 36,
              height: 36,
              flexShrink: 0,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              background: "none",
              border: "none",
              color: "var(--text-muted)",
              cursor: "pointer",
              transition: SIDEBAR_BUTTON_TRANSITION,
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; }}
          >
            <Smartphone size={14} strokeWidth={2} aria-hidden="true" />
          </button>
          </Tooltip>
        )}
        </div>
      </div>
    </div>
  );
}

const MAX_PROJECT_SESSIONS = 5;

/** Menu buckets for "Archive older than", in declaration order. */
const ARCHIVE_OLDER_THAN_BUCKETS = Object.keys(ARCHIVE_OLDER_THAN_BUCKET_MS) as ArchiveOlderThanBucket[];

/** One host's workspaces: a collapsible header (name, status dot) around the
 *  usual project list. An unreachable host keeps its last list, dimmed, with
 *  the reason in a tooltip; adding a workspace there is disabled. */
/** Drag payload of a session row: its id. A private type, so a dragged session
 *  never drops as text into the composer or another app. */
const SESSION_DRAG_TYPE = "application/x-ompweb-session";

/** Whether a drag carries a session row; until the drop only its types are readable. */
function isSessionDrag(event: ReactDragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes(SESSION_DRAG_TYPE);
}

/** A drag leaving for one of the element's own children is not a leave. */
function leftDropTarget(event: ReactDragEvent): boolean {
  return !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget));
}

const DROP_TARGET_OUTLINE = { outline: "1px solid var(--accent)", outlineOffset: -1 } as const;

/** Where a session dragged over a pinned row lands: above it or below it. */
type PinDropSide = "before" | "after";

/** The upper half of the row puts the dragged session above it, the lower half below. */
function pinDropSide(event: ReactDragEvent): PinDropSide {
  const box = event.currentTarget.getBoundingClientRect();
  return event.clientY < box.top + box.height / 2 ? "before" : "after";
}

/** The insertion line on the row's top or bottom edge, where the session will go. */
const PIN_DROP_LINE = {
  before: { boxShadow: "inset 0 2px 0 var(--accent)" },
  after: { boxShadow: "inset 0 -2px 0 var(--accent)" },
} as const;

/** A row's host, named beside it where the list mixes hosts: its name, its status while not online and, while its link is down, why it cannot be used. */
interface HostNodeLabel {
  label: string;
  statusText?: string | null;
  unavailableReason?: string | null;
}

/** Deadline for an archive request, error body included: a stalled answer
 *  would otherwise leave the row dimmed with no failure toast. */
const ARCHIVE_TIMEOUT_MS = 15_000;

interface SubagentRowsProps {
  subagent?: SubagentInfo;
  onSelectSubagent?: (subagent: SubagentInfo) => void;
}

const SubagentRowsContext = createContext<SubagentRowsProps | null>(null);

function SubagentRow({ subagent, onSelectSubagent, depth }: Required<SubagentRowsProps> & { depth: number }) {
  const { t } = useI18n();
  return (
    <div style={{ marginInlineStart: 34 + depth * 14 }}>
      <button
        type="button"
        className="session-item-row session-item-button sidebar-subagent"
        aria-label={`${subagent.id} · ${t("subagentTranscript.title")} · ${t(`chatWindow.subagentState.${subagent.status}`)}`}
        aria-current="true"
        title={subagent.task ?? subagent.description}
        onClick={() => onSelectSubagent(subagent)}
      >
        <SubagentStatusIcon status={subagent.status} live={subagent.source !== "history"} />
        <span className="truncate">{subagent.id}</span>
      </button>
    </div>
  );
}

interface PinnedSessionsGroupProps {
  /** Pinned sessions in pin order; empty only while a session drag shows the
   *  group as a drop zone. */
  sessions: SessionInfo[];
  collapsed: boolean;
  onToggleCollapsed: () => void;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  awaitingInputIds: Set<string>;
  unreadSessionIds: Set<string>;
  exitedSessions: Map<string, ExitedRpcSession>;
  recentlyCompletedIds?: Set<string>;
  relativeTimeNow: number;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onOptimisticRename?: (id: string, name: string | null) => void;
  onSessionDeleted?: (id: string) => void;
  pinnedSessionIds: Set<string>;
  onToggleSessionPin: (session: SessionInfo, pinned: boolean) => void;
  /** Ids of sessions that have forks; pinned rows list none but must not archive. */
  parentSessionIds: Set<string>;
  /** A session was dropped on a pinned row (`target`: above or below that
   *  row) or on the header or empty drop zone (null: pinned last). Move
   *  up/down in a pinned row's menu reports a drop beside its neighbour. */
  onDropSession: (draggedId: string, target: { id: string; side: PinDropSide } | null) => void;
  /** With more than one host, the host each pinned session lives on (by session id): the group mixes hosts, so a row names its own. */
  hostNodes?: ReadonlyMap<string, HostNodeLabel>;
}

/** The Pinned group above the workspaces: pinned sessions from any workspace,
 *  in pin order, as flat rows (a pinned session's forks stay in its workspace).
 *  Any session row can be dragged onto it to pin it, and pinned rows dragged
 *  among themselves to reorder. */
export function PinnedSessionsGroup({
  sessions,
  collapsed,
  onToggleCollapsed,
  selectedSessionId,
  runningSessionIds,
  awaitingInputIds,
  unreadSessionIds,
  exitedSessions,
  recentlyCompletedIds,
  relativeTimeNow,
  onSelectSession,
  onRenamed,
  onOptimisticRename,
  onSessionDeleted,
  pinnedSessionIds,
  onToggleSessionPin,
  parentSessionIds,
  onDropSession,
  hostNodes,
}: PinnedSessionsGroupProps) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [dropOver, setDropOver] = useState(false);
  const nodes = useMemo(() => sessions.map((session): SessionTreeNode => ({ session, children: [] })), [sessions]);
  const label = t("sessionSidebar.pinnedSessions");
  // The menu's Move up/down: what a drop on the neighbouring row does, for
  // keyboards and touch screens.
  const handleMove = useCallback((session: SessionInfo, delta: -1 | 1) => {
    const index = sessions.findIndex((candidate) => candidate.id === session.id);
    const neighbor = index === -1 ? undefined : sessions[index + delta];
    if (neighbor) onDropSession(session.id, { id: neighbor.id, side: delta < 0 ? "before" : "after" });
  }, [sessions, onDropSession]);
  const handleDropOnto = useCallback((draggedId: string, targetId: string, side: PinDropSide) => {
    onDropSession(draggedId, { id: targetId, side });
  }, [onDropSession]);
  const appendDropHandlers = {
    onDragOver: (event: ReactDragEvent) => {
      if (!isSessionDrag(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setDropOver(true);
    },
    onDragLeave: (event: ReactDragEvent) => { if (leftDropTarget(event)) setDropOver(false); },
    onDrop: (event: ReactDragEvent) => {
      setDropOver(false);
      const id = event.dataTransfer.getData(SESSION_DRAG_TYPE);
      if (!id) return;
      event.preventDefault();
      onDropSession(id, null);
    },
  };
  if (sessions.length === 0) {
    return (
      <section
        className="sidebar-pinned-drop-zone"
        {...appendDropHandlers}
        style={{ display: "flex", alignItems: "center", gap: 7, minHeight: 30, marginBottom: 12, padding: "0 10px", border: `1px dashed ${dropOver ? "var(--accent)" : "var(--border)"}`, borderRadius: "var(--radius-control)", color: dropOver ? "var(--text)" : "var(--text-dim)", fontSize: 11.5 }}
      >
        <Pin size={14} strokeWidth={1.9} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
        {t("sessionSidebar.pinDropZone")}
      </section>
    );
  }
  return (
    <section className="sidebar-project sidebar-pinned-sessions" style={{ marginBottom: 12 }}>
      <div
        className="sidebar-project-header"
        {...appendDropHandlers}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        style={{ display: "flex", alignItems: "center", minHeight: 30, borderRadius: "var(--radius-control)", background: hovered ? "var(--bg-hover)" : "transparent", transition: SIDEBAR_BUTTON_TRANSITION, ...(dropOver ? DROP_TARGET_OUTLINE : {}) }}
      >
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          aria-label={collapsed ? t("projects.expandProject", { name: label }) : t("projects.collapseProject", { name: label })}
          style={{ flex: 1, minWidth: 0, alignSelf: "stretch", display: "flex", alignItems: "center", gap: 7, padding: "0 6px 0 10px", border: "none", background: "none", color: hovered ? "var(--text)" : "var(--text-muted)", cursor: "pointer", textAlign: "left" }}
        >
          <Pin size={14} strokeWidth={1.9} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono)", fontSize: 12, fontWeight: 600, letterSpacing: "-0.01em", lineHeight: 1.25 }}>
            {label}
          </span>
          <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: 10.5, fontVariantNumeric: "tabular-nums" }}>{sessions.length}</span>
          <ChevronRight size={13} strokeWidth={1.8} style={{ flexShrink: 0, color: "var(--text-dim)", transform: collapsed ? "none" : "rotate(90deg)", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
        </button>
      </div>
      {!collapsed && (
        <div className="sidebar-project-sessions" style={{ margin: "2px 0 0" }}>
          {nodes.map((node) => (
            <SessionTreeItem
              key={node.session.id}
              node={node}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              awaitingInputIds={awaitingInputIds}
              unreadSessionIds={unreadSessionIds}
              exitedSessions={exitedSessions}
              recentlyCompletedIds={recentlyCompletedIds}
              relativeTimeNow={relativeTimeNow}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
              onOptimisticRename={onOptimisticRename}
              onSessionDeleted={onSessionDeleted}
              pinnedSessionIds={pinnedSessionIds}
              onToggleSessionPin={onToggleSessionPin}
              hasForksElsewhere={parentSessionIds.has(node.session.id)}
              sessionDragEnabled
              onDropSessionOnto={handleDropOnto}
              onMovePinnedSession={handleMove}
              hostNode={hostNodes?.get(node.session.id)}
              depth={0}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function HostGroup({ name, color, statusText, unavailableReason, collapsed, onToggle, onAdd, empty, children }: {
  name: string;
  color: string | undefined;
  statusText: string | null;
  unavailableReason: string | null;
  collapsed: boolean;
  onToggle: () => void;
  onAdd?: () => void;
  /** Shown instead of the list when the host has no workspaces. */
  empty: string | null;
  children: ReactNode;
}) {
  const { t } = useI18n();
  // The tooltip is invisible to keyboards and screen readers: say it in text too.
  const reasonId = useId();
  return (
    <section aria-label={name} style={{ marginBottom: 6 }}>
      {unavailableReason && <span id={reasonId} style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0, 0, 0, 0)", whiteSpace: "nowrap" }}>{unavailableReason}</span>}
      <div style={{ display: "flex", alignItems: "center", gap: 2, padding: "4px 0 2px" }} title={unavailableReason ?? undefined}>
        <button
          type="button"
          className="ui-focus-ring"
          aria-expanded={!collapsed}
          aria-describedby={unavailableReason ? reasonId : undefined}
          aria-label={t(collapsed ? "hosts.expandGroup" : "hosts.collapseGroup", { host: name })}
          onClick={onToggle}
          style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 6, padding: "3px 4px", border: "none", borderRadius: 6, background: "none", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", opacity: unavailableReason ? 0.7 : 1 }}
        >
          <ChevronRight size={12} strokeWidth={2.2} aria-hidden="true" style={{ flexShrink: 0, transform: collapsed ? undefined : "rotate(90deg)", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} />
          <span aria-hidden="true" style={{ width: 7, height: 7, borderRadius: "50%", flexShrink: 0, background: color ?? "var(--text-dim)" }} />
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11, fontWeight: 600, letterSpacing: "0.04em", textTransform: "uppercase" }}>{name}</span>
          {statusText && <span style={{ flexShrink: 0, fontSize: 10.5, color: "var(--text-dim)", textTransform: "none", letterSpacing: 0 }}>{statusText}</span>}
        </button>
        {onAdd && <SidebarIconButton label={t("hosts.addWorkspaceOn", { host: name })} onClick={onAdd} disabled={unavailableReason !== null}>
          <Plus size={14} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>}
      </div>
      {!collapsed && (
        <div
          role="group"
          aria-label={name}
          aria-describedby={unavailableReason ? reasonId : undefined}
          title={unavailableReason ?? undefined}
          style={{ opacity: unavailableReason ? 0.55 : 1 }}
        >
          {empty ? <div style={{ padding: "6px 4px", color: "var(--text-dim)", fontSize: 11.5 }}>{empty}</div> : children}
        </div>
      )}
    </section>
  );
}

interface ProjectRowProps {
  project: ManagedProject;
  isActive: boolean;
  isExpanded: boolean;
  activity: { running: number; unread: number; exited?: number } | undefined;
  tree: SessionTreeNode[];
  /** Sessions beyond the cap (0 when a filter is active — show all matches). */
  hiddenCount: number;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  awaitingInputIds: Set<string>;
  unreadSessionIds: Set<string>;
  recentlyCompletedIds?: Set<string>;
  exitedSessions: Map<string, ExitedRpcSession>;
  relativeTimeNow: number;
  onActivate: (project: ManagedProject) => void;
  onToggleExpand: (project: ManagedProject) => void;
  onRemoveProject: (project: ManagedProject) => Promise<void>;
  onUpdatePresentation: (project: ManagedProject, updates: { alias?: string | null; sortOrder?: number | null; pinOrder?: number | null; launchConfig?: ProjectLaunchConfig | null }) => Promise<void>;
  onEditLaunchConfig: (project: ManagedProject) => void;
  onDragProjectChange: (project: ManagedProject | null) => void;
  onDropProject: (project: ManagedProject) => void;
  onMoveProject: (project: ManagedProject, delta: -1 | 1) => void;
  /** A sort is active: show the pin toggle; only pinned rows reorder by hand. */
  pinnable: boolean;
  onTogglePin: (project: ManagedProject) => Promise<void>;
  isDragTarget: boolean;
  removeBusy: boolean;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onOptimisticRename?: (id: string, name: string | null) => void;
  onSessionDeleted?: (id: string) => void;
  /** The active search query; each session row can then list its hits. */
  searchQuery?: string;
  onOpenSearchMatch?: (session: SessionInfo, target: SearchMatchTarget) => void;
  /** A pinned project of a cluster member: its node's name, status text and, while its link is down, why it cannot be used. */
  node?: { label: string; statusText?: string | null; unavailableReason?: string | null };
  /** Bulk "Archive older than" finished; the ids were archived server-side. */
  onBulkArchived?: (ids: string[]) => void;
  /** Ids of the sessions pinned to the Pinned group, in pin order. */
  pinnedSessionIds: Set<string>;
  onToggleSessionPin: (session: SessionInfo, pinned: boolean) => void;
  /** Ids of sessions that have forks anywhere: a fork parent cannot archive. */
  parentSessionIds: Set<string>;
  /** Session rows can be dragged to the Pinned group (off while filtering). */
  sessionDragEnabled?: boolean;
  activeWorktreeSwitcher?: ReactNode;
  /** Active worktree/branch label shown per the "Workspace git stats"
   *  placement setting (inline on the name row, below it, or hidden). */
  worktreeBranch?: string | null;
  worktreeToggleRef?: RefObject<HTMLButtonElement | null>;
  worktreeOpen?: boolean;
  onToggleWorktrees?: () => void;
  homeDir: string;
  /** Start a new session scoped to this project (replaces Quick scripts). */
  onNewSession?: (project: ManagedProject) => void;
  /** Open the GitGraph for this workspace. */
  onOpenGitGraph?: (path: string) => void;
  /** Per-project git stats for the workspace header chip. */
  gitStats?: Record<string, CwdGitStats> | null;
  /** Placement of the git stats chip: inline, second line, or hidden. */
  gitStatsPlacement: GitStatsPlacement;
  workspaceGitGraphButton: WorkspaceGitGraphButton;
}

/** One project in the sidebar: a card row matching the session items' visual
 *  language, with the active project's worktree selector directly below and
 *  the project's session tree (capped at MAX_PROJECT_SESSIONS roots, with a
 *  show-more toggle) nested under it when expanded. */
export function ProjectRow({
  project,
  isActive,
  isExpanded,
  activity,
  tree,
  hiddenCount,
  selectedSessionId,
  runningSessionIds,
  awaitingInputIds,
  unreadSessionIds,
  recentlyCompletedIds,
  exitedSessions,
  relativeTimeNow,
  onActivate,
  onToggleExpand,
  onRemoveProject,
  onUpdatePresentation,
  onEditLaunchConfig,
  onDragProjectChange,
  onDropProject,
  onMoveProject,
  pinnable,
  onTogglePin,
  isDragTarget,
  removeBusy,
  onSelectSession,
  onRenamed,
  onOptimisticRename,
  onSessionDeleted,
  searchQuery,
  onOpenSearchMatch,
  node,
  onBulkArchived,
  pinnedSessionIds,
  onToggleSessionPin,
  parentSessionIds,
  sessionDragEnabled = false,
  activeWorktreeSwitcher,
  worktreeBranch,
  worktreeToggleRef,
  worktreeOpen,
  onToggleWorktrees,
  onNewSession,
  onOpenGitGraph,
  gitStats,
  gitStatsPlacement,
  workspaceGitGraphButton,
}: ProjectRowProps) {
  const { t, tn } = useI18n();
  // The title is invisible to keyboards and screen readers: say the reason in text too.
  const reasonId = useId();
  const [hovered, setHovered] = useState(false);
  // Workspace-level git change summary shown in the header (moved here from
  // under session names).
  const gitStatsLabel = useMemo(() => {
    const s = gitStats?.[project.path];
    if (!s || s.files === 0) return null;
    if (!s.diffAdded && !s.diffDeleted) return t("sessionSidebar.gitStatsFilesOnly", { files: s.files });
    return t("sessionSidebar.gitStats", { files: s.files, added: s.diffAdded, deleted: s.diffDeleted });
  }, [gitStats, project.path, t]);
  const [focusWithin, setFocusWithin] = useState(false);
  const [showAllSessions, setShowAllSessions] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return window.localStorage.getItem(showAllStorageKey(project.path)) === "1";
    } catch {
      return false;
    }
  });
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [archiveSubmenuOpen, setArchiveSubmenuOpen] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [confirmHideOpen, setConfirmHideOpen] = useState(false);
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const [aliasEditing, setAliasEditing] = useState(false);
  const [aliasValue, setAliasValue] = useState("");
  const aliasInputRef = useRef<HTMLInputElement>(null);
  const aliasCancelRef = useRef(false);
  // Whether this workspace is a Git repository, probed through the owning host
  // so the GitGraph button follows the truth. A FAILED probe is not an answer
  // about git — since the workspace operations moved to the host daemon, an
  // offline host, a folder it has not authorized and a deleted folder all come
  // back as errors, and treating those as "not a repository" is what made the
  // button vanish with no explanation. "hidden" skips the probe with the button.
  const gitWorkspace = useGitWorkspace(workspaceGitGraphButton === "hidden" ? null : project.path);
  const startAliasEdit = useCallback(() => {
    setAliasValue(project.alias ?? "");
    setAliasEditing(true);
    setTimeout(() => aliasInputRef.current?.select(), 0);
  }, [project.alias]);

  const commitAliasEdit = useCallback(() => {
    if (aliasCancelRef.current) {
      aliasCancelRef.current = false;
      setAliasEditing(false);
      return;
    }
    const alias = aliasValue.trim();
    setAliasEditing(false);
    if (alias === (project.alias ?? "")) return;
    // The sidebar already reports failed presentation writes in a toast.
    void onUpdatePresentation(project, { alias }).catch(() => {});
  }, [aliasValue, project, onUpdatePresentation]);
  const revealInFileManager = useCallback(async (dir: string) => {
    try {
      const res = await fetch("/api/reveal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: dir }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string };
      if (!res.ok) toast.error(data.error ?? t("fileExplorer.revealFailed"));
    } catch {
      toast.error(t("fileExplorer.revealFailed"));
    }
  }, [t]);

  const archiveOlderThan = useCallback(async (bucket: ArchiveOlderThanBucket) => {
    setActionMenuOpen(false);
    setArchiveSubmenuOpen(false);
    setArchiveBusy(true);
    try {
      const res = await fetch("/api/projects/archive-older-than", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: project.path, olderThan: bucket }),
      });
      const data = await res.json().catch(() => ({})) as { archived?: string[]; skipped?: unknown[]; error?: string };
      if (!res.ok) {
        toast.error(data.error ?? t("projects.archiveOlderThanFailed"));
        return;
      }
      const archived = data.archived ?? [];
      if (archived.length === 0) {
        toast.info(t("projects.archiveOlderThanNone"));
        return;
      }
      toast.success(tn("projects.archiveOlderThanDone", archived.length));
      const skipped = data.skipped?.length ?? 0;
      if (skipped > 0) toast.info(tn("projects.archiveOlderThanSkipped", skipped));
      onBulkArchived?.(archived);
    } catch {
      toast.error(t("projects.archiveOlderThanFailed"));
    } finally {
      setArchiveBusy(false);
    }
  }, [project.path, t, tn, onBulkArchived]);
  const label = project.alias ?? project.name ?? projectLabel(project.path);
  const pinned = pinnable && project.pinOrder !== undefined;
  const canReorder = !pinnable || pinned;
  const hasActivity = Boolean(activity && (activity.running > 0 || activity.unread > 0 || (activity.exited ?? 0) > 0));
  const visibleRoots = hiddenCount > 0 && !showAllSessions
    ? tree.slice(0, MAX_PROJECT_SESSIONS)
    : tree;
  const showActions = hovered || focusWithin || actionMenuOpen;
  // The "Workspace git stats" placement governs BOTH the change-count chip
  // and the active branch/worktree chip: "inline" keeps them on the name row
  // (fixed 30px card), "second" stacks them under the name (two-line card),
  // "hidden" renders neither (the worktree dropdown loses its trigger).
  const secondLineStats = gitStatsPlacement === "second" && Boolean(gitStatsLabel);
  const branchChipVisible = Boolean(worktreeBranch && worktreeToggleRef);
  const inlineBranch = gitStatsPlacement === "inline" && branchChipVisible;
  const secondLineBranch = gitStatsPlacement === "second" && branchChipVisible;
  const hasSecondLine = secondLineStats || secondLineBranch;
  const statsChipStyle = {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontFamily: "var(--app-font-family)",
    fontSize: "calc(10px * var(--ui-font-scale-sm, 1))",
    lineHeight: 1,
    color: "var(--text-dim)",
    fontVariantNumeric: "tabular-nums",
  } as const;

  return (
    <section className="sidebar-project" data-active={isActive ? "true" : "false"} style={{ marginBottom: 12, opacity: node?.unavailableReason ? 0.55 : 1 }}>
      {node?.unavailableReason && <span id={reasonId} className="sr-only">{node.unavailableReason}</span>}
      <div
        className="sidebar-project-header"
        draggable={!aliasEditing && canReorder}
        onDragStart={(event) => { event.dataTransfer.setData("text/plain", project.path); event.dataTransfer.effectAllowed = "move"; onDragProjectChange(project); }}
        onDragOver={(event) => { if (isDragTarget) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; } }}
        onDrop={(event) => { event.preventDefault(); onDropProject(project); }}
        onDragEnd={() => onDragProjectChange(null)}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocusWithin(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && actionMenuOpen) {
            event.stopPropagation();
            setActionMenuOpen(false);
          }
        }}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 2,
          height: hasSecondLine ? "auto" : 30,
          margin: 0,
          padding: hasSecondLine ? "2px 6px" : "0 6px 0 0",
          borderRadius: "var(--radius-control)",
          background: isActive
            ? (hovered ? "var(--bg-hover)" : "var(--bg-subtle)")
            : (hovered ? "var(--bg-hover)" : "transparent"),
          transition: SIDEBAR_BUTTON_TRANSITION,
          ...(isDragTarget ? { outline: "1px solid var(--accent)", outlineOffset: -1 } : {}),
        }}
      >
        {/* Upstream 3ecbcdff: identity + controls stack in a column so the
            active branch gets a full-width second line instead of squeezing
            the workspace name into an ellipsis. */}
        <div style={{ flex: "1 1 auto", minWidth: 0, alignSelf: "stretch", display: "flex", flexDirection: "column", justifyContent: "center" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 2, minWidth: 0 }}>
            {aliasEditing ? (
              <div
                className="sidebar-project-identity"
                onClick={(event) => event.stopPropagation()}
                style={{
                  flex: "0 1 auto",
                  minWidth: 0,
                  alignSelf: "stretch",
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  padding: "0 4px 0 10px",
                }}
              >
                <Folder
                  size={15}
                  strokeWidth={1.8}
                  style={{ flexShrink: 0, color: "var(--text-muted)" }}
                  aria-hidden="true"
                />
                <input
                  ref={aliasInputRef}
                  autoFocus
                  aria-label={t("projects.aliasPrompt")}
                  value={aliasValue}
                  onChange={(event) => setAliasValue(event.target.value)}
                  onBlur={commitAliasEdit}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitAliasEdit();
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      aliasCancelRef.current = true;
                      setAliasEditing(false);
                    }
                  }}
                  style={{ flex: 1, minWidth: 0, height: 22, padding: "2px 6px", border: "1px solid var(--accent)", borderRadius: "var(--radius-control)", outline: "none", background: "var(--bg)", color: "var(--text)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", fontFamily: "var(--app-font-family)", fontWeight: 600 }}
                />
              </div>
            ) : (
              <Tooltip content={t("sessionSidebar.newSessionIn", { cwd: project.poolId ? project.alias ?? project.origin ?? project.name ?? "" : project.path })}>
                <button
                className="sidebar-project-identity"
                onClick={() => { onActivate(project); onNewSession?.(project); }}
                aria-current={isActive ? "true" : undefined}
                title={node?.unavailableReason ? `${project.poolId ? project.origin : project.path}\n${node.unavailableReason}` : project.poolId ? project.origin : project.path}
                aria-describedby={node?.unavailableReason ? reasonId : undefined}
                style={{
                  flex: "0 1 auto",
                  minWidth: 0,
                  alignSelf: "stretch",
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  padding: "0 4px 0 10px",
                  background: "none", border: "none",
                  color: isActive ? "var(--text)" : hovered ? "var(--text)" : "var(--text-muted)",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  <Folder
                    size={15}
                    strokeWidth={1.8}
                    style={{ flexShrink: 0, color: isActive ? "var(--accent)" : hovered ? "var(--text-muted)" : "var(--text-dim)", transition: "color var(--dur-fast) var(--ease-out-warm)" }}
                    aria-hidden="true"
                  />
                  <span
                    style={{
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontFamily: "var(--app-font-family)",
                      fontSize: "calc(12px * var(--ui-font-scale-lg, 1))",
                      fontWeight: 600,
                      letterSpacing: "-0.01em",
                      lineHeight: 1.25,
                    }}
                  >
                    {label}
                  </span>
                </span>
                {node && (
                  <>
                    <span className="sr-only">{t("hosts.onNode", { node: node.label })}</span>
                    <span
                      aria-hidden="true"
                      title={t("hosts.onNode", { node: node.label })}
                      style={{ flexShrink: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10.5, color: "var(--text-dim)" }}
                    >
                      {node.statusText ? `${node.label} · ${node.statusText}` : node.label}
                    </span>
                  </>
                )}
                </button>
              </Tooltip>
            )}
            {/* Inline branch chip (the pre-stack look): shown on the name row
                when the placement setting says "inline"; the same chip moves
                to the second line under "second". */}
            {inlineBranch && worktreeBranch && (
              <Tooltip content={t("sessionSidebar.switchWorktreeTo", { path: worktreeBranch })}>
                <button
                className="sidebar-project-action"
                type="button"
                ref={worktreeToggleRef}
                onClick={onToggleWorktrees}
                aria-expanded={worktreeOpen}
                aria-haspopup="menu"
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  flex: "0 1 auto",
                  minWidth: 0,
                  height: 24,
                  padding: "0 6px",
                  border: "none",
                  borderRadius: "var(--radius-control)",
                  background: worktreeOpen ? "var(--bg-selected)" : "none",
                  color: worktreeOpen ? "var(--accent)" : hovered ? "var(--text-muted)" : "var(--text-dim)",
                  cursor: "pointer",
                  fontFamily: "var(--app-font-family)",
                  fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))",
                  lineHeight: 1,
                  transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                }}
              >
                <span aria-hidden="true" style={{ flexShrink: 0, opacity: 0.7 }}>·</span>
                <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{worktreeBranch}</span>
                </button>
              </Tooltip>
            )}
            {gitStatsPlacement === "inline" && gitStatsLabel && (
              <Tooltip content={gitStatsLabel}>
                <span
                style={{ ...statsChipStyle, flexShrink: 0, maxWidth: 128 }}
              >
                {gitStatsLabel}
              </span>
              </Tooltip>
            )}
          </div>
          {(secondLineBranch || secondLineStats) && (
            <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
              {secondLineBranch && worktreeBranch && (
                <Tooltip content={t("sessionSidebar.switchWorktreeTo", { path: worktreeBranch })}>
                  <button
                  className="sidebar-project-action"
                  type="button"
                  ref={worktreeToggleRef}
                  onClick={onToggleWorktrees}
                  aria-expanded={worktreeOpen}
                  aria-haspopup="menu"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    flexShrink: 0,
                    minWidth: 0,
                    maxWidth: "100%",
                    height: 24,
                    padding: "0 4px 0 32px",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    background: worktreeOpen ? "var(--bg-selected)" : "none",
                    color: worktreeOpen ? "var(--accent)" : hovered ? "var(--text-muted)" : "var(--text-dim)",
                    cursor: "pointer",
                    fontFamily: "var(--app-font-family)",
                    fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))",
                    lineHeight: 1,
                    transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                  }}
                >
                  <GitBranch size={10} style={{ flexShrink: 0 }} aria-hidden="true" />
                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{worktreeBranch}</span>
                  </button>
                </Tooltip>
              )}
              {secondLineStats && gitStatsLabel && (
                <Tooltip content={gitStatsLabel}>
                  <span
                  style={{ ...statsChipStyle, maxWidth: "100%", flexShrink: 1, ...(secondLineBranch ? {} : { paddingLeft: 32 }) }}
                >
                  {gitStatsLabel}
                </span>
                </Tooltip>
              )}
            </div>
          )}
        </div>
        <div style={{ flex: 1 }} />
        {/* The workspace's session activity dot leads the action cluster - it is
            a status, not a button, and it stays where it always was when the
            Interface & Behavior setting hides the buttons until hover. */}
        {hasActivity && (
          <Tooltip content={t("projects.activity", { running: activity?.running ?? 0, unread: activity?.unread ?? 0, exited: activity?.exited ?? 0 })}>
            <span
            aria-label={t("projects.activity", { running: activity?.running ?? 0, unread: activity?.unread ?? 0, exited: activity?.exited ?? 0 })}
            className="sidebar-project-activity"
            data-running={(activity?.running ?? 0) > 0 ? "true" : "false"}
            role="status"
            aria-live="polite"
            style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 11, height: 11, margin: "0 4px 0 0", flexShrink: 0, lineHeight: 0 }}
          >
            {(activity?.exited ?? 0) > 0 ? (
              <ExitedSessionIndicator title={t("projects.exited", { count: activity?.exited ?? 0 })} size={11} />
            ) : (
              <span
                aria-hidden="true"
                className="sidebar-project-activity-dot"
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  background: "var(--accent)",
                }}
              />
            )}
          </span>
          </Tooltip>
        )}
        {/* Open GitGraph for this workspace (matches the top-panel GitGraph
            button). "auto" hides it only when the host ANSWERS that the folder
            is not a Git repository; a probe that could not be answered leaves
            the button in place, disabled and naming the reason, because an
            offline host or an unauthorized folder is not a statement about Git.
            The Interface & Behavior setting can also pin it on or remove it. */}
        {workspaceGitGraphButton !== "hidden" && (workspaceGitGraphButton === "always" || gitWorkspace.isRepository === true || gitWorkspace.unavailable) && (() => {
          const blocked = workspaceGitGraphButton === "auto" && gitWorkspace.unavailable;
          return (
            <Tooltip content={blocked ? t("appShell.githubStatusUnavailable") : t("appShell.githubStatus")}>
              <button
                type="button"
                className="sidebar-project-action sidebar-project-button"
                onClick={blocked ? undefined : () => onOpenGitGraph?.(project.path)}
                aria-label={t("appShell.githubStatus")}
                aria-disabled={blocked || undefined}
                style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, border: "none", borderRadius: "var(--radius-control)", background: "transparent", color: "var(--text-dim)", cursor: blocked ? "default" : "pointer", opacity: blocked ? 0.5 : 1, lineHeight: 0, transition: SIDEBAR_BUTTON_TRANSITION }}
              >
                <GitBranch size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            </Tooltip>
          );
        })()}
        {/* Start a new session in this project (replaces Quick scripts). */}
        <Tooltip content={t("sessionSidebar.newSessionIn", { cwd: project.path })}>
          <button
            type="button"
            className="sidebar-project-action sidebar-project-button"
            onClick={() => onNewSession?.(project)}
            aria-label={t("sessionSidebar.newSessionIn", { cwd: project.path })}
            style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, border: "none", borderRadius: "var(--radius-control)", background: "transparent", color: "var(--text-dim)", cursor: "pointer", lineHeight: 0, transition: SIDEBAR_BUTTON_TRANSITION }}
          >
            <Plus size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        </Tooltip>
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: 2,
            flexShrink: 0,
          }}
        >
          {pinnable && (
            <button
              type="button"
              className="sidebar-project-action sidebar-project-button"
              onClick={() => void onTogglePin(project)}
              aria-label={t("projects.pin", { name: label })}
              title={pinned ? t("projects.unpin", { name: label }) : t("projects.pin", { name: label })}
              aria-pressed={pinned}
              style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, border: "none", borderRadius: "var(--radius-control)", background: "transparent", color: pinned ? "var(--accent)" : "var(--text-dim)", cursor: "pointer", lineHeight: 0, transition: SIDEBAR_BUTTON_TRANSITION }}
            >
              <Pin size={13} strokeWidth={2} fill={pinned ? "currentColor" : "none"} aria-hidden="true" />
            </button>
          )}
          <Tooltip content={t("commandPalette.actions")}>
            <button
            type="button"
            ref={actionButtonRef}
            className="sidebar-project-action sidebar-project-button"
            onClick={() => {
              if (actionMenuOpen) setArchiveSubmenuOpen(false);
              setActionMenuOpen((open) => !open);
            }}
            disabled={removeBusy || archiveBusy}
            aria-label={t("commandPalette.actions")}
            aria-expanded={actionMenuOpen}
            aria-haspopup="menu"
            style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, border: "none", borderRadius: "var(--radius-control)", background: actionMenuOpen ? "var(--bg-selected)" : "transparent", color: "var(--text-dim)", cursor: removeBusy || archiveBusy ? "default" : "pointer", opacity: removeBusy || archiveBusy ? 0.5 : 1, lineHeight: 0, transition: SIDEBAR_BUTTON_TRANSITION }}
          >
            <MoreHorizontal size={13} strokeWidth={2} aria-hidden="true" />
          </button>
          </Tooltip>
          <SidebarPortalMenu
            anchor={actionButtonRef}
            open={actionMenuOpen}
            onClose={() => { setActionMenuOpen(false); setArchiveSubmenuOpen(false); }}
            placement="below"
            minWidth={136}
          >
            {archiveSubmenuOpen ? (
              <>
                <button type="button" role="menuitem" onClick={() => setArchiveSubmenuOpen(false)} style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                  <ChevronLeft size={12} strokeWidth={2} aria-hidden="true" />
                  {t("projects.archiveOlderThan")}
                </button>
                {ARCHIVE_OLDER_THAN_BUCKETS.map((bucket) => (
                  <button key={bucket} type="button" role="menuitem" onClick={() => void archiveOlderThan(bucket)} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                    {t(`projects.archiveOlderThan.${bucket}`)}
                  </button>
                ))}
              </>
            ) : (
              <>
                <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { onEditLaunchConfig(project); setActionMenuOpen(false); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                  {project.launchConfig ? t("sessionSidebar.editLaunchConfig") : t("sessionSidebar.configureLaunchConfig")}
                </button>
                <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { startAliasEdit(); setActionMenuOpen(false); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                  {project.alias ? t("projects.editAlias") : t("projects.nameAlias")}
                </button>
                <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { setActionMenuOpen(false); void revealInFileManager(project.path); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                  {t("fileExplorer.revealInFileManager")}
                </button>
                {canReorder && (
                  <>
                    <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { setActionMenuOpen(false); void onMoveProject(project, -1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                      {t("projects.moveUp")}
                    </button>
                    <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { setActionMenuOpen(false); void onMoveProject(project, 1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                      {t("projects.moveDown")}
                    </button>
                  </>
                )}
                <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => setArchiveSubmenuOpen(true)} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                  <span>{t("projects.archiveOlderThan")}</span>
                  <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />
                </button>
                <button type="button" role="menuitem" className="sidebar-menu-item" disabled={removeBusy} onClick={() => { setActionMenuOpen(false); setConfirmHideOpen(true); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--status-error)", cursor: removeBusy ? "default" : "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
                  {t("projects.remove", { name: label })}
                </button>
              </>
            )}
          </SidebarPortalMenu>
          <ConfirmDialog
            open={confirmHideOpen}
            onOpenChange={setConfirmHideOpen}
            title={t("projects.remove", { name: label })}
            description={t("projects.removeTitle", { name: label })}
            confirmLabel={t("sessionSidebar.delete")}
            cancelLabel={t("sessionSidebar.cancel")}
            danger
            busy={removeBusy}
            onConfirm={async () => {
              await onRemoveProject(project);
              setConfirmHideOpen(false);
            }}
          />
        </div>
        <Tooltip content={isExpanded ? t("projects.collapseProjectTitle", { path: project.poolId ? label : project.path }) : t("projects.expandProjectTitle", { path: project.poolId ? label : project.path })}>
          <button
          className="sidebar-project-toggle"
          onClick={() => onToggleExpand(project)}
          aria-label={isExpanded ? t("projects.collapseProject", { name: label }) : t("projects.expandProject", { name: label })}
          aria-expanded={isExpanded}
          style={{
            display: "flex", alignItems: "center", justifyContent: "center",
            width: 22, height: 26, padding: 0, flexShrink: 0,
            background: "none", border: "none",
            color: "var(--text-dim)", cursor: "pointer", lineHeight: 0,
            borderRadius: "var(--radius-control)",
            transition: "color var(--dur-fast) var(--ease-out-warm)",
          }}
        >
          <ChevronRight
            size={13}
            strokeWidth={1.8}
            style={{ transform: isExpanded ? "rotate(90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}
            aria-hidden="true"
          />
        </button>
        </Tooltip>
      </div>

      {isActive && activeWorktreeSwitcher}

      {isExpanded && (
        <div className="sidebar-project-sessions" style={{ margin: "2px 0 0" }}>
          {visibleRoots.length === 0 ? (
            <div style={{ padding: "6px 12px 8px 34px", color: "var(--text-dim)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
              {t("projects.emptyProject")}
            </div>
          ) : (
            <>
              {visibleRoots.map((node) => (
                <SessionTreeItem
                  key={node.session.id}
                  node={node}
                  selectedSessionId={selectedSessionId}
                  runningSessionIds={runningSessionIds}
                  awaitingInputIds={awaitingInputIds}
                  unreadSessionIds={unreadSessionIds}
                  exitedSessions={exitedSessions}
                  recentlyCompletedIds={recentlyCompletedIds}
                  relativeTimeNow={relativeTimeNow}
                  onSelectSession={onSelectSession}
                  onRenamed={onRenamed}
                  onOptimisticRename={onOptimisticRename}
                  onSessionDeleted={onSessionDeleted}
                  searchQuery={searchQuery}
                  onOpenSearchMatch={onOpenSearchMatch}
                  pinnedSessionIds={pinnedSessionIds}
                  onToggleSessionPin={onToggleSessionPin}
                  parentSessionIds={parentSessionIds}
                  sessionDragEnabled={sessionDragEnabled}
                  depth={0}
                />
              ))}
              {hiddenCount > 0 && (
                <button
                  onClick={() => setShowAllSessions((v) => {
                    const next = !v;
                    try {
                      window.localStorage.setItem(showAllStorageKey(project.path), next ? "1" : "0");
                    } catch {
                      /* ignore storage quota / privacy-mode errors */
                    }
                    return next;
                  })}
                  aria-expanded={showAllSessions}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    width: "100%",
                    margin: "2px 0 0",
                    padding: "5px 8px 5px 34px",
                    background: "none",
                    border: "none",
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                    fontWeight: 600,
                    borderRadius: "var(--radius-control)",
                    transition: SIDEBAR_BUTTON_TRANSITION,
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "var(--bg-hover)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                >
                  <ChevronDown size={11} strokeWidth={1.8} style={{ flexShrink: 0, transform: showAllSessions ? "rotate(180deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} aria-hidden="true" />
                  {showAllSessions
                    ? t("projects.showLess")
                    : t("projects.showMoreSessions", { count: hiddenCount })}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

interface ProjectWorktreeSwitcherProps {
  worktreeState: WorktreeState;
  selectedCwd: string | null;
  homeDir: string;
  wtDropdownOpen: boolean;
  wtNewOpen: boolean;
  setWtNewOpen: Dispatch<SetStateAction<boolean>>;
  wtNewBranch: string;
  setWtNewBranch: Dispatch<SetStateAction<string>>;
  wtError: string | null;
  setWtError: Dispatch<SetStateAction<string | null>>;
  wtBusy: boolean;
  wtConfirmRemove: string | null;
  setWtConfirmRemove: Dispatch<SetStateAction<string | null>>;
  onSelectWorktree: (path: string) => void;
  onCreateWorktree: () => void;
  onRemoveWorktree: (path: string, force: boolean) => void;
  /** Anchor button — the inline branch label in the workspace row. */
  anchorRef: RefObject<HTMLButtonElement | null>;
  newInputRef: RefObject<HTMLInputElement | null>;
  /** Closes the dropdown and resets its transient state. */
  onClose: () => void;
}

/** Worktree dropdown for the active project; opening it exposes all checkouts.
 *  Rendered through the portal menu so it floats above every sidebar row. */
function ProjectWorktreeSwitcher({
  worktreeState,
  selectedCwd,
  homeDir,
  wtDropdownOpen,
  wtNewOpen,
  setWtNewOpen,
  wtNewBranch,
  setWtNewBranch,
  wtError,
  setWtError,
  wtBusy,
  wtConfirmRemove,
  setWtConfirmRemove,
  onSelectWorktree,
  onCreateWorktree,
  onRemoveWorktree,
  anchorRef,
  newInputRef,
  onClose,
}: ProjectWorktreeSwitcherProps) {
  const { t } = useI18n();
  const [confirmDeleteWorktree, setConfirmDeleteWorktree] = useState<string | null>(null);

  return (
    <SidebarPortalMenu
      anchor={anchorRef}
      open={wtDropdownOpen}
      onClose={onClose}
      placement="below"
      align="start"
      minWidth={240}
      style={{ overflow: "hidden" }}
    >
          <div style={{ maxHeight: "min(40vh, 300px)", overflowY: "auto" }}>
            {worktreeState.worktrees.map((wt) => {
              const isCurrent = wt.path === selectedCwd || (wt.isMain && !worktreeState.worktrees.some((w) => w.path === selectedCwd));
              if (wtConfirmRemove === wt.path) {
                return (
                  <div key={wt.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", borderBottom: "1px solid var(--border)", background: "color-mix(in srgb, var(--accent) 6%, transparent)" }}>
                    <span style={{ flex: 1, fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {t("sessionSidebar.uncommittedForceRemove")}
                    </span>
                    <button
                      onClick={() => onRemoveWorktree(wt.path, true)}
                      disabled={wtBusy}
                      style={{ padding: "3px 9px", background: "var(--accent-strong)", border: "none", borderRadius: "var(--radius-control)", color: "var(--on-accent)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", fontWeight: 600, cursor: "pointer", flexShrink: 0 }}
                    >
                      {t("sessionSidebar.force")}
                    </button>
                    <button
                      onClick={() => setWtConfirmRemove(null)}
                      style={{ padding: "3px 9px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", color: "var(--text-muted)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", cursor: "pointer", flexShrink: 0 }}
                    >
                      {t("sessionSidebar.cancel")}
                    </button>
                  </div>
                );
              }
              return (
                <div
                  key={wt.path}
                  className="wt-row"
                  style={{ display: "flex", alignItems: "center", borderBottom: "1px solid var(--border)" }}
                >
                  <Tooltip content={wt.path}>
                    <button
                    onClick={() => onSelectWorktree(wt.path)}
                    aria-pressed={isCurrent}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      display: "flex",
                      alignItems: "center",
                      gap: 7,
                      padding: "8px 10px",
                      background: "var(--bg)",
                      border: "none",
                      color: isCurrent ? "var(--text)" : "var(--text-muted)",
                      cursor: "pointer",
                      textAlign: "left",
                      fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                      fontFamily: "var(--app-font-family)",
                    }}
                  >
                    {isCurrent ? (
                      <Check size={10} strokeWidth={2} style={{ flexShrink: 0, color: "var(--accent)" }} aria-hidden="true" />
                    ) : (
                      <span style={{ width: 10, flexShrink: 0 }} />
                    )}
                    <PathLabel text={wt.branch ?? displayCwd(wt.path, homeDir)} style={{ flex: 1 }} />
                    {wt.isMain && <span style={{ flexShrink: 0, color: "var(--text-dim)", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))" }}>{t("sessionSidebar.mainBadge")}</span>}
                  </button>
                  </Tooltip>
                  {!wt.isMain && (
                    <Tooltip content={t("sessionSidebar.removeWorktreeTitle", { path: wt.path })}>
                      <button
                      onClick={() => setConfirmDeleteWorktree(wt.path)}
                      disabled={wtBusy}
                      style={{
                        display: "flex", alignItems: "center", justifyContent: "center",
                        width: 34, height: 28, padding: 0, marginRight: 4,
                        background: "none", border: "none",
                        color: "var(--text-dim)", cursor: "pointer",
                        borderRadius: "var(--radius-control)", flexShrink: 0,
                        transition: "color var(--dur-fast) var(--ease-out-warm), background var(--dur-fast) var(--ease-out-warm)",
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; e.currentTarget.style.background = "color-mix(in srgb, var(--accent) 8%, transparent)"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; e.currentTarget.style.background = "none"; }}
                    >
                      <Trash2 size={12} strokeWidth={2} aria-hidden="true" />
                    </button>
                    </Tooltip>
                  )}
                </div>
              );
            })}
          </div>

          {!wtNewOpen ? (
            <Tooltip content={t("sessionSidebar.newWorktreeTitle")}>
              <button
              onClick={(e) => {
                e.stopPropagation();
                setWtNewOpen(true);
                setWtError(null);
                setTimeout(() => newInputRef.current?.focus(), 0);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 7,
                width: "100%",
                padding: "8px 10px",
                background: "none",
                border: "none",
                color: "var(--text-muted)",
                cursor: "pointer",
                textAlign: "left",
                fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
              }}
            >
              <Plus size={12} strokeWidth={1.8} style={{ flexShrink: 0 }} aria-hidden="true" />
              <span>{t("sessionSidebar.newWorktree")}</span>
            </button>
            </Tooltip>
          ) : (
            <div style={{ padding: "6px 8px" }}>
              <input
                ref={newInputRef}
                value={wtNewBranch}
                onChange={(e) => {
                  setWtNewBranch(e.target.value);
                  setWtError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onCreateWorktree();
                  }
                  if (e.key === "Escape") {
                    setWtNewOpen(false);
                    setWtNewBranch("");
                    setWtError(null);
                  }
                }}
                placeholder={t("sessionSidebar.branchNamePlaceholder")}
                style={{
                  width: "100%",
                  fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                  fontFamily: "var(--app-font-family)",
                  padding: "5px 8px",
                  border: "1px solid var(--accent)",
                  borderRadius: "var(--radius-control)",
                  outline: "none",
                  background: "var(--bg)",
                  color: "var(--text)",
                  boxSizing: "border-box",
                }}
              />
              <div style={{ display: "flex", gap: 5, marginTop: 5 }}>
                <button
                  onClick={onCreateWorktree}
                  disabled={wtBusy || !wtNewBranch.trim()}
                  style={{
                    flex: 1,
                    padding: "4px 0",
                    background: "var(--accent-strong)",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    color: "var(--on-accent)",
                    fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                    fontWeight: 600,
                    cursor: wtBusy || !wtNewBranch.trim() ? "not-allowed" : "pointer",
                    opacity: wtBusy || !wtNewBranch.trim() ? 0.65 : 1,
                  }}
                >
                  {wtBusy ? t("sessionSidebar.creating") : t("sessionSidebar.create")}
                </button>
                <button
                  onClick={() => { setWtNewOpen(false); setWtNewBranch(""); setWtError(null); }}
                  style={{
                    flex: 1,
                    padding: "4px 0",
                    background: "var(--bg-hover)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-control)",
                    color: "var(--text-muted)",
                    fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
                    cursor: "pointer",
                  }}
                >
                  {t("sessionSidebar.cancel")}
                </button>
              </div>
            </div>
          )}
          {wtError && (
            <div style={{
              padding: "5px 10px 8px",
              color: "var(--accent)",
              fontSize: "calc(11px * var(--ui-font-scale-sm, 1))",
              lineHeight: 1.35,
              overflowWrap: "anywhere",
            }}>
              {wtError}
            </div>
          )}
          <ConfirmDialog
            open={Boolean(confirmDeleteWorktree)}
            onOpenChange={(open) => { if (!open) setConfirmDeleteWorktree(null); }}
            title={t("sessionSidebar.removeWorktreeConfirmTitle") || "Remove Worktree"}
            description={confirmDeleteWorktree ? t("sessionSidebar.removeWorktreeTitle", { path: confirmDeleteWorktree }) : undefined}
            confirmLabel={t("sessionSidebar.delete")}
            cancelLabel={t("sessionSidebar.cancel")}
            danger
            busy={wtBusy}
            onConfirm={async () => {
              if (confirmDeleteWorktree) {
                const target = confirmDeleteWorktree;
                setConfirmDeleteWorktree(null);
                await onRemoveWorktree(target, false);
              }
            }}
          />
    </SidebarPortalMenu>
  );
}

const SessionTreeItem = memo(function SessionTreeItem({
  node,
  selectedSessionId,
  runningSessionIds,
  awaitingInputIds,
  unreadSessionIds,
  exitedSessions,
  recentlyCompletedIds,
  relativeTimeNow,
  onSelectSession,
  onRenamed,
  onOptimisticRename,
  onSessionDeleted,
  searchQuery,
  onOpenSearchMatch,
  pinnedSessionIds,
  onToggleSessionPin,
  hasForksElsewhere = false,
  parentSessionIds,
  sessionDragEnabled = false,
  onDropSessionOnto,
  onMovePinnedSession,
  hostNode,
  depth,
}: {
  node: SessionTreeNode;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  awaitingInputIds: Set<string>;
  unreadSessionIds: Set<string>;
  exitedSessions: Map<string, ExitedRpcSession>;
  recentlyCompletedIds?: Set<string>;
  relativeTimeNow: number;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
  onOptimisticRename?: (id: string, name: string | null) => void;
  onSessionDeleted?: (id: string) => void;
  searchQuery?: string;
  onOpenSearchMatch?: (session: SessionInfo, target: SearchMatchTarget) => void;
  pinnedSessionIds: Set<string>;
  onToggleSessionPin: (session: SessionInfo, pinned: boolean) => void;
  /** The session has forks that are listed in its workspace, not under this row. */
  hasForksElsewhere?: boolean;
  /** Ids of sessions that have forks anywhere; a fork moved to Pinned still blocks archive. */
  parentSessionIds?: Set<string>;
  /** The row (and its forks) can be dragged to the Pinned group. */
  sessionDragEnabled?: boolean;
  /** The row is a pinned row: a session dropped on it goes above or below it. */
  onDropSessionOnto?: (draggedId: string, targetId: string, side: PinDropSide) => void;
  /** The row is a pinned row: its menu offers Move up/down. */
  onMovePinnedSession?: (session: SessionInfo, delta: -1 | 1) => void;
  /** A pinned row of a multi-host list: the host the session lives on. */
  hostNode?: HostNodeLabel;
  depth: number;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [matchesOpen, setMatchesOpen] = useState(false);
  if (matchesOpen && !searchQuery) setMatchesOpen(false);
  const hasChildren = node.children.length > 0;
  const sessionId = node.session.id;

  // Pre-compute the booleans so SessionItem only sees primitives — its memo
  // check then never re-renders unless this row's flags actually changed.
  const isSelected = sessionId === selectedSessionId;
  const subagentRows = isSelected ? use(SubagentRowsContext) : null;
  const isRunning = runningSessionIds.has(sessionId);
  const isAwaitingInput = awaitingInputIds.has(sessionId);
  const isUnread = unreadSessionIds.has(sessionId);
  const isRecentlyCompleted = !isRunning && (recentlyCompletedIds?.has(sessionId) ?? false);
  const exited = exitedSessions.get(sessionId);
  const isPinned = pinnedSessionIds.has(sessionId);
  const archiveBlocked = hasChildren || hasForksElsewhere || (parentSessionIds?.has(sessionId) ?? false);
  // Stable callbacks: depend only on primitives / stable parent callbacks so
  // SessionItem's React.memo stays effective across re-renders.
  const handleClick = useCallback(() => {
    onSelectSession(node.session);
  }, [onSelectSession, node.session]);
  const handleDeleted = useCallback((id: string) => {
    onSessionDeleted?.(id);
  }, [onSessionDeleted]);
  const handleToggleCollapse = useCallback(() => {
    setCollapsed((v) => !v);
  }, []);
  const handleToggleMatches = useCallback(() => {
    setMatchesOpen((v) => !v);
  }, []);
  const handleOpenMatch = useCallback((target: SearchMatchTarget) => {
    onOpenSearchMatch?.(node.session, target);
  }, [onOpenSearchMatch, node.session]);
  const handleTogglePin = useCallback((pinned: boolean) => {
    onToggleSessionPin(node.session, pinned);
  }, [onToggleSessionPin, node.session]);
  const handleSessionDrop = useCallback((draggedId: string, side: PinDropSide) => {
    onDropSessionOnto?.(draggedId, sessionId, side);
  }, [onDropSessionOnto, sessionId]);
  const handleMovePin = useCallback((delta: -1 | 1) => {
    onMovePinnedSession?.(node.session, delta);
  }, [onMovePinnedSession, node.session]);

  return (
    <div>
      <div style={{ position: "relative" }}>
        {/* Indent line for child sessions */}
        {depth > 0 && (
          <div style={{
            position: "absolute",
            left: depth * 14 + 22,
            top: 0, bottom: 0,
            width: 1,
            background: "var(--border)",
            pointerEvents: "none",
          }} />
        )}
        <SessionItem
          session={node.session}
          isSelected={isSelected && !subagentRows?.subagent}
          isRunning={isRunning}
          isAwaitingInput={isAwaitingInput}
          isUnread={isUnread}
          exited={exited}
          isRecentlyCompleted={isRecentlyCompleted}
          relativeTimeNow={relativeTimeNow}
          onClick={handleClick}
          onRenamed={onRenamed}
          onOptimisticRename={onOptimisticRename}
          onDeleted={handleDeleted}
          depth={depth}
          hasChildren={hasChildren}
          collapsed={collapsed}
          onToggleCollapse={handleToggleCollapse}
          matchesExpanded={matchesOpen}
          onToggleMatches={searchQuery && onOpenSearchMatch ? handleToggleMatches : undefined}
          pinned={isPinned}
          onTogglePin={handleTogglePin}
          archiveBlocked={archiveBlocked}
          dragEnabled={sessionDragEnabled}
          onSessionDrop={onDropSessionOnto ? handleSessionDrop : undefined}
          onMovePin={onMovePinnedSession ? handleMovePin : undefined}
          hostNode={hostNode}
        />
      </div>
      {subagentRows?.subagent && subagentRows.onSelectSubagent && <SubagentRow subagent={subagentRows.subagent} onSelectSubagent={subagentRows.onSelectSubagent} depth={depth} />}
      {matchesOpen && searchQuery && onOpenSearchMatch && (
        <SessionSearchMatches key={searchQuery} sessionId={sessionId} query={searchQuery} depth={depth} onOpen={handleOpenMatch} />
      )}
      {hasChildren && !collapsed && (
        <div>
          {node.children.map((child) => (
            <SessionTreeItem
              key={child.session.id}
              node={child}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              awaitingInputIds={awaitingInputIds}
              unreadSessionIds={unreadSessionIds}
              exitedSessions={exitedSessions}
              recentlyCompletedIds={recentlyCompletedIds}
              relativeTimeNow={relativeTimeNow}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
              onOptimisticRename={onOptimisticRename}
              onSessionDeleted={onSessionDeleted}
              searchQuery={searchQuery}
              onOpenSearchMatch={onOpenSearchMatch}
              pinnedSessionIds={pinnedSessionIds}
              onToggleSessionPin={onToggleSessionPin}
              parentSessionIds={parentSessionIds}
              sessionDragEnabled={sessionDragEnabled}
              depth={depth + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  // Deep-changed inputs warrant a re-render; otherwise skip.
  if (prev.node !== next.node) return false;
  if (prev.selectedSessionId !== next.selectedSessionId) {
    // A collapsed parent must re-render: the highlight can land on a descendant.
    if (prev.node.children.length > 0) return false;
    const id = prev.node.session.id;
    if ((id === prev.selectedSessionId) !== (id === next.selectedSessionId)) return false;
  }
  if (prev.runningSessionIds !== next.runningSessionIds) {
    const id = prev.node.session.id;
    if (prev.runningSessionIds.has(id) !== next.runningSessionIds.has(id)) return false;
  }
  if (prev.awaitingInputIds !== next.awaitingInputIds) {
    const id = prev.node.session.id;
    if (prev.awaitingInputIds.has(id) !== next.awaitingInputIds.has(id)) return false;
  }
  if (prev.recentlyCompletedIds !== next.recentlyCompletedIds) {
    const id = prev.node.session.id;
    if ((prev.recentlyCompletedIds?.has(id) ?? false) !== (next.recentlyCompletedIds?.has(id) ?? false)) return false;
  }
  if (prev.unreadSessionIds !== next.unreadSessionIds) {
    // Nested rows render inside this memo boundary, so a parent must pass a
    // changed set down even when only a descendant's unread state flipped.
    if (prev.node.children.length > 0) return false;
    const id = prev.node.session.id;
    if (prev.unreadSessionIds.has(id) !== next.unreadSessionIds.has(id)) return false;
  }
  if (prev.pinnedSessionIds !== next.pinnedSessionIds) {
    // Forks render under this node, so any pin change in the set may matter.
    if (prev.node.children.length > 0) return false;
    const id = prev.node.session.id;
    if (prev.pinnedSessionIds.has(id) !== next.pinnedSessionIds.has(id)) return false;
  }
  if (prev.parentSessionIds !== next.parentSessionIds) {
    // Descendants read the set too, so any change matters when this node has forks below.
    if (prev.node.children.length > 0) return false;
    const id = prev.node.session.id;
    if ((prev.parentSessionIds?.has(id) ?? false) !== (next.parentSessionIds?.has(id) ?? false)) return false;
  }
  if (prev.relativeTimeNow !== next.relativeTimeNow) return false;
  if (prev.exitedSessions !== next.exitedSessions) {
    const id = prev.node.session.id;
    if (prev.exitedSessions.get(id)?.at !== next.exitedSessions.get(id)?.at) return false;
  }
  if (prev.onSelectSession !== next.onSelectSession
    || prev.onRenamed !== next.onRenamed
    || prev.onOptimisticRename !== next.onOptimisticRename
    || prev.onSessionDeleted !== next.onSessionDeleted
    || prev.searchQuery !== next.searchQuery
    || prev.onOpenSearchMatch !== next.onOpenSearchMatch
    || prev.onToggleSessionPin !== next.onToggleSessionPin
    || prev.hasForksElsewhere !== next.hasForksElsewhere
    || prev.sessionDragEnabled !== next.sessionDragEnabled
    || prev.onDropSessionOnto !== next.onDropSessionOnto
    || prev.onMovePinnedSession !== next.onMovePinnedSession
    || prev.hostNode !== next.hostNode) return false;
  return true;
});
function ExitedSessionIndicator({ title, size = 14 }: { title: string; size?: number }) {
  return (
    <span
      title={title}
      aria-label={title}
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--status-error)",
      }}
    >
      <AlertTriangle size={size} strokeWidth={2.2} aria-hidden="true" />
    </span>
  );
}

function RecentlyCompletedIndicator({ size = 12 }: { size?: number }) {
  const { t } = useI18n();
  return (
    <span
      title={t("sessionSidebar.recentlyCompleted")}
      aria-label={t("sessionSidebar.recentlyCompleted")}
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--status-success)",
      }}
    >
      <Check size={size} strokeWidth={2.4} aria-hidden="true" />
    </span>
  );
}

function RunningSessionIndicator({ size = 14 }: { size?: number }) {
  const { t } = useI18n();
  const reducedMotion = usePrefersReducedMotion();
  return (
    <Tooltip content={t("sessionSidebar.agentRunning")}>
      <span
      aria-label={t("sessionSidebar.agentRunningAria")}
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <span
        aria-hidden="true"
        className="sidebar-running-spinner"
        data-reduced-motion={reducedMotion ? "true" : "false"}
        style={{ width: size - 2, height: size - 2 }}
      />
    </span>
    </Tooltip>
  );
}

function UnreadSessionIndicator({ size = 14 }: { size?: number }) {
  const { t } = useI18n();
  const reducedMotion = usePrefersReducedMotion();
  return (
    <Tooltip content={t("sessionSidebar.newActivity")}>
      <span
      aria-label={t("sessionSidebar.newSessionActivity")}
      style={{
        width: size,
        height: size,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--accent)",
      }}
    >
      <svg width={size} height={size} viewBox="0 0 14 14" fill="none" aria-hidden="true" style={{ display: "block" }}>
        <circle cx="7" cy="7" r="2.5" fill="currentColor" />
        {!reducedMotion && (
          <circle cx="7" cy="7" r="3" stroke="currentColor" strokeWidth="1.4" opacity="0.32">
            <animate attributeName="r" values="3;6;3" dur="1.6s" repeatCount="indefinite" />
            <animate attributeName="opacity" values="0.32;0;0.32" dur="1.6s" repeatCount="indefinite" />
          </circle>
        )}
      </svg>
    </span>
    </Tooltip>
  );
}

/** Exported for the SSR visual harness and row-level tests. */
export const SessionItem = memo(function SessionItem({
  session,
  isSelected,
  isRunning,
  isAwaitingInput,
  isUnread,
  exited,
  isRecentlyCompleted,
  onClick,
  onRenamed,
  onOptimisticRename,
  onDeleted,
  depth = 0,
  hasChildren = false,
  collapsed = false,
  relativeTimeNow,
  onToggleCollapse,
  matchesExpanded = false,
  onToggleMatches,
  pinned = false,
  onTogglePin,
  archiveBlocked = false,
  dragEnabled = false,
  onSessionDrop,
  onMovePin,
  hostNode,
}: {
  session: SessionInfo;
  isSelected: boolean;
  isRunning?: boolean;
  isAwaitingInput?: boolean;
  isUnread?: boolean;
  exited?: ExitedRpcSession;
  isRecentlyCompleted?: boolean;
  onClick: () => void;
  onRenamed?: () => void;
  onOptimisticRename?: (id: string, name: string | null) => void;
  onDeleted?: (id: string) => void;
  depth?: number;
  hasChildren?: boolean;
  relativeTimeNow: number;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** Present while a search is active: shows the session's hits below the row. */
  matchesExpanded?: boolean;
  onToggleMatches?: () => void;
  /** The session is in the Pinned group. */
  pinned?: boolean;
  onTogglePin?: (pinned: boolean) => void;
  /** Archive blocked outside this row: its forks are listed elsewhere. */
  archiveBlocked?: boolean;
  /** The row can be dragged to the Pinned group. */
  dragEnabled?: boolean;
  /** The row is a pinned row: a dragged session lands above or below it. */
  onSessionDrop?: (draggedId: string, side: PinDropSide) => void;
  /** The row is a pinned row: its menu offers Move up/down. */
  onMovePin?: (delta: -1 | 1) => void;
  /** A pinned row of a multi-host list: the host the session lives on. */
  hostNode?: HostNodeLabel;
}) {
  const { t, locale } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameCancelRef = useRef(false);
 const [confirmArchive, setConfirmArchive] = useState(false);
 const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const contentButtonRef = useRef<HTMLButtonElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const hostReasonId = useId();
  const [dragging, setDragging] = useState(false);
  const [dropSide, setDropSide] = useState<PinDropSide | null>(null);
  const title = session.name || session.firstMessage.slice(0, 50) || session.id.slice(0, 12);
  // A session's composer draft is keyed by its id (ChatWindow's `draftKey`).
  const hasUnsentDraft = useSyncExternalStore(subscribeDrafts, () => hasDraft(session.id), () => false);
  // omp >= 18.8.1 generated titles may carry a title card (`🧪 FLAKY: …`);
  // the card is part of the stored title string — split it out for display.
  const titleCard = parseTitleCard(session.name);
  const relativeTime = formatRelativeTime(session.modified, locale, relativeTimeNow);
 const confirming = confirmArchive || confirmDelete;
 const showActions = hovered || focusWithin || actionMenuOpen;
  const rowBackground = confirming
    ? "color-mix(in srgb, var(--accent) 6%, transparent)"
    : isSelected
      ? "color-mix(in srgb, var(--bg-selected) 70%, transparent)"
      : hovered ? "var(--bg-hover)" : "transparent";

  const startRename = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    setRenameValue(session.name ?? "");
    setRenaming(true);
    setTimeout(() => inputRef.current?.select(), 0);
  }, [session.name]);

  const commitRename = useCallback(async () => {
    if (renameCancelRef.current) {
      renameCancelRef.current = false;
      return;
    }
    const name = renameValue.trim();
    setRenaming(false);
    if (name === (session.name ?? "")) return;
    // Optimistic: the row shows the new name immediately, before the PATCH
    // round-trip completes (it can be slow right after session start — the
    // server serially awaits the omp set_session_name RPC, which queues
    // behind the first turn, plus the host rename). The sidebar overlay
    // persists across list re-fetches until the server name matches.
    onOptimisticRename?.(session.id, name);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error("Session rename failed");
      onRenamed?.();
    } catch {
      // Revert: drop the optimistic name so the server-authoritative title
      // (or the id-prefix fallback) shows again.
      onOptimisticRename?.(session.id, null);
    }
  }, [renameValue, session.id, session.name, onRenamed, onOptimisticRename]);

 const handleArchive = useCallback(async () => {
 setConfirmArchive(false);
 setDeleting(true);
 const controller = new AbortController();
 const timeout = setTimeout(() => controller.abort(), ARCHIVE_TIMEOUT_MS);
 try {
 const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/archive`, { method: "POST", signal: controller.signal });
 if (!response.ok) {
 const body = await response.json().catch(() => null) as { code?: unknown } | null;
 setDeleting(false);
 toast.error(t(body?.code === "session_has_children" ? "sessionSidebar.archiveLeafOnly" : "sessionSidebar.archiveFailed"));
 return;
 }
 onDeleted?.(session.id);
 } catch {
 setDeleting(false);
 toast.error(t("sessionSidebar.archiveFailed"));
 } finally {
 clearTimeout(timeout);
 }
 }, [session.id, onDeleted, t]);

  const archiveDisabled = hasChildren || archiveBlocked;
  const archiveTitle = archiveDisabled ? t("sessionSidebar.archiveLeafOnly") : t("sessionSidebar.archive");

  const handleDelete = useCallback(async () => {
    setConfirmDelete(false);
    setDeleting(true);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Session deletion failed");
      onDeleted?.(session.id);
    } catch {
      setDeleting(false);
      toast.error(t("sessionSidebar.deleteFailed"));
    }
  }, [session.id, onDeleted, t]);

  const [copyingTranscript, setCopyingTranscript] = useState(false);
  const handleCopyTranscript = useCallback(async () => {
    if (copyingTranscript) return;
    setCopyingTranscript(true);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`);
      if (!response.ok) throw new Error("Session transcript fetch failed");
      const data = await response.json() as { context?: { messages?: AgentMessage[] }; info?: { cwd?: string } };
      const markdown = transcriptToMarkdown(data.context?.messages ?? [], { title, cwd: data.info?.cwd ?? session.cwd });
      await copyText(markdown);
      toast.success(t("sessionSidebar.copyTranscriptCopied"));
    } catch {
      toast.error(t("sessionSidebar.copyTranscriptFailed"));
    } finally {
      setCopyingTranscript(false);
    }
  }, [copyingTranscript, session.id, session.cwd, title, t]);

  const handleOpenInNewWindow = useCallback(async (event: React.MouseEvent) => {
    event.stopPropagation();
    setActionMenuOpen(false);
    try {
      const result = await window.ompWebDesktop?.openSessionWindow?.(session.id);
      if (!result?.ok) throw new Error(result?.reason ?? "desktop bridge unavailable");
    } catch {
      toast.error(t("sessionSidebar.openInNewWindowFailed"));
    }
  }, [session.id, t]);

  const canOpenInNewWindow = typeof window !== "undefined" && typeof window.ompWebDesktop?.openSessionWindow === "function";

 const closeConfirmation = useCallback(() => {
 setConfirmArchive(false);
 setConfirmDelete(false);
 setActionMenuOpen(false);
 requestAnimationFrame(() => contentButtonRef.current?.focus());
 }, []);

  return (
    <div
 className="session-item-row"
 onClick={confirmArchive || confirmDelete || renaming || deleting ? undefined : onClick}
      onContextMenu={(event) => {
        if (renaming || confirmArchive || confirmDelete || deleting) return;
        event.preventDefault();
        event.stopPropagation();
        setMenuPoint({ x: event.clientX, y: event.clientY });
        setActionMenuOpen(true);
      }}
      draggable={dragEnabled && !renaming && !deleting}
      onDragStart={dragEnabled ? (event) => {
        event.dataTransfer.setData(SESSION_DRAG_TYPE, session.id);
        event.dataTransfer.effectAllowed = "move";
        setActionMenuOpen(false);
        setDragging(true);
      } : undefined}
      onDragEnd={dragEnabled ? () => setDragging(false) : undefined}
      onDragOver={onSessionDrop ? (event) => {
        if (dragging || !isSessionDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setDropSide(pinDropSide(event));
      } : undefined}
      onDragLeave={onSessionDrop ? (event) => { if (leftDropTarget(event)) setDropSide(null); } : undefined}
      onDrop={onSessionDrop ? (event) => {
        setDropSide(null);
        const id = event.dataTransfer.getData(SESSION_DRAG_TYPE);
        if (!id || id === session.id) return;
        event.preventDefault();
        onSessionDrop(id, pinDropSide(event));
      } : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocusWithin(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusWithin(false);
      }}
      onKeyDown={(event) => {
        if (!renaming && !confirmArchive && !confirmDelete && !deleting
          && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
          event.preventDefault();
          event.stopPropagation();
          setMenuPoint(null);
          setActionMenuOpen(true);
        }
        if ((confirmArchive || confirmDelete || actionMenuOpen) && event.key === "Escape") {
          event.stopPropagation();
          closeConfirmation();
        }
      }}
      style={{
        height: confirming ? 34 : 30,
        display: "flex",
        alignItems: "center",
        gap: 6,
        width: "100%",
        margin: "1px 0",
        borderBottom: "1px solid color-mix(in srgb, var(--border) 45%, transparent)",
        padding: `0 8px 0 ${30 + depth * 14}px`,
        position: "relative",
        overflow: "hidden",
        background: rowBackground,
        opacity: deleting ? 0.5 : dragging ? 0.45 : hostNode?.unavailableReason ? 0.55 : 1,
        cursor: confirming || renaming ? "default" : "pointer",
        transition: "background var(--dur-fast) var(--ease-out-warm), opacity var(--dur-fast) var(--ease-out-warm)",
        ...(dropSide ? PIN_DROP_LINE[dropSide] : {}),
      }}
    >
      {(isSelected || confirming) && (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            left: 20 + depth * 14,
            top: 0,
            bottom: 0,
            width: 2,
            borderRadius: 1,
            background: "var(--accent)",
            pointerEvents: "none",
          }}
        />
      )}
      {onToggleMatches && !renaming && (
        <button
          type="button"
          className="session-item-icon-button"
          onClick={(event) => { event.stopPropagation(); onToggleMatches(); }}
          title={matchesExpanded ? t("sessionSidebar.hideMatches") : t("sessionSidebar.showMatches")}
          aria-label={matchesExpanded ? t("sessionSidebar.hideMatches") : t("sessionSidebar.showMatches")}
          aria-expanded={matchesExpanded}
          style={{ position: "absolute", left: depth * 14, top: 3, display: "flex", alignItems: "center", justifyContent: "center", width: 20, height: 24, padding: 0, border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer" }}
        >
          <ChevronRight size={12} strokeWidth={1.8} aria-hidden="true" style={{ transform: matchesExpanded ? "rotate(90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }} />
        </button>
      )}
      {confirming ? (
        <>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", color: "var(--text)" }}>
            {confirmArchive
              ? t("sessionSidebar.archiveConfirm", { title: title.length > 22 ? `${title.slice(0, 22)}…` : title })
              : t("sessionSidebar.deleteConfirm", { title: title.length > 22 ? `${title.slice(0, 22)}…` : title })}
          </span>
          <button onClick={(event) => { event.stopPropagation(); if (confirmArchive) void handleArchive(); else void handleDelete(); }} style={{ height: 28, padding: "0 10px", border: "none", borderRadius: "var(--radius-control)", background: "var(--accent-strong)", color: "var(--on-accent)", cursor: "pointer", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", fontWeight: 600 }}>
            {confirmArchive ? t("sessionSidebar.archive") : t("sessionSidebar.delete")}
          </button>
          <button onClick={(event) => { event.stopPropagation(); closeConfirmation(); }} autoFocus style={{ height: 28, padding: "0 10px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg)", color: "var(--text-muted)", cursor: "pointer", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>
            {t("sessionSidebar.cancel")}
          </button>
        </>
      ) : renaming ? (
        <input ref={inputRef} autoFocus aria-label={t("sessionSidebar.rename")} value={renameValue} onChange={(event) => setRenameValue(event.target.value)} onBlur={commitRename} onKeyDown={(event) => { if (event.key === "Enter" && !isImeConfirmEnter(event)) void commitRename(); if (event.key === "Escape") { event.preventDefault(); renameCancelRef.current = true; setRenaming(false); } }} style={{ flex: 1, height: 25, padding: "3px 7px", border: "1px solid var(--accent)", borderRadius: "var(--radius-control)", outline: "none", background: "var(--bg)", color: "var(--text)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }} />
      ) : (
        <>
          {depth > 0 && <GitBranch size={11} strokeWidth={2} style={{ flexShrink: 0, color: "var(--text-dim)" }} aria-hidden="true" />}
          {session.automation && (
            <Tooltip content={t("sessionSidebar.automationSessionNamed", { name: session.automation })}>
              <Clock size={11} strokeWidth={2} style={{ flexShrink: 0, color: "var(--text-dim)" }} aria-hidden="true" />
            </Tooltip>
          )}
          {hostNode?.unavailableReason && <span id={hostReasonId} className="sr-only">{hostNode.unavailableReason}</span>}
          <button ref={contentButtonRef} type="button" className="session-item-button" aria-current={isSelected ? "true" : undefined} aria-describedby={hostNode?.unavailableReason ? hostReasonId : undefined} onKeyDown={(event) => { if (event.key === "Delete") { event.preventDefault(); setConfirmDelete(true); } }} style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", gap: titleCard ? 5 : 0, flex: 1, minWidth: 0 }}>
            {titleCard && <TitleCardBadge card={titleCard} />}
            <Tooltip content={title}>
              <span style={{ minWidth: 0, maxWidth: "100%", width: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)", fontSize: "calc(12.5px * var(--ui-font-scale-lg, 1))", fontWeight: "var(--session-name-weight, 500)", lineHeight: 1.35, letterSpacing: "-0.005em" }}>
              {titleCard ? titleCard.title : title}
            </span>
            </Tooltip>
            {hostNode && (
              <>
                <span className="sr-only">{t("hosts.onNode", { node: hostNode.label })}</span>
                <span
                  aria-hidden="true"
                  title={hostNode.unavailableReason ? `${t("hosts.onNode", { node: hostNode.label })}\n${hostNode.unavailableReason}` : t("hosts.onNode", { node: hostNode.label })}
                  style={{ flexShrink: 1, minWidth: 0, marginLeft: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))", color: "var(--text-dim)" }}
                >
                  {hostNode.statusText ? `${hostNode.label} · ${hostNode.statusText}` : hostNode.label}
                </span>
              </>
            )}
            {isAwaitingInput && (
              <span role="img" title={t("sessionSidebar.awaitingInput")} aria-label={t("sessionSidebar.awaitingInput")} style={{ display: "inline-flex", flexShrink: 0, marginLeft: 5, color: "var(--accent)" }}>
                <MessageCircleQuestion size={11} strokeWidth={2.2} aria-hidden="true" />
              </span>
            )}
            {hasUnsentDraft && (
              <span role="img" title={t("sessionSidebar.unsentDraft")} aria-label={t("sessionSidebar.unsentDraft")} style={{ display: "inline-flex", flexShrink: 0, marginLeft: 5, color: "var(--accent)" }}>
                <Pencil size={11} strokeWidth={2.2} aria-hidden="true" />
              </span>
            )}
          </button>
          {session.worktreeBranch && <Tooltip content={t("sessionSidebar.worktreeTitle", { path: session.cwd })}>
            <span style={{ display: "flex", alignItems: "center", gap: 3, maxWidth: 56, minWidth: 0, overflow: "hidden", color: "var(--text-dim)", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", flexShrink: 1 }}><GitBranch size={10} strokeWidth={2.4} aria-hidden="true" /><span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.worktreeBranch}</span></span>
          </Tooltip>}
          {hasChildren && <Tooltip content={collapsed ? t("sessionSidebar.expandForks") : t("sessionSidebar.collapseForks")}>
            <button className="session-item-icon-button" onClick={(event) => { event.stopPropagation(); onToggleCollapse?.(); }} aria-label={collapsed ? t("sessionSidebar.expandForks") : t("sessionSidebar.collapseForks")} aria-expanded={!collapsed} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, flexShrink: 0, border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", transform: collapsed ? "rotate(-90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}><ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" /></button>
          </Tooltip>}
          {onTogglePin && (
            <button type="button" className="session-item-pin-button" onClick={(event) => { event.stopPropagation(); onTogglePin(!pinned); }} title={pinned ? t("sessionSidebar.unpin") : t("sessionSidebar.pin")} aria-label={pinned ? t("sessionSidebar.unpin") : t("sessionSidebar.pin")} aria-pressed={pinned} style={{ alignItems: "center", justifyContent: "center", padding: 0, lineHeight: 0, border: "none", borderRadius: "var(--radius-control)", background: "transparent", cursor: "pointer" }}>
              <Pin size={13} strokeWidth={2} fill={pinned ? "currentColor" : "none"} aria-hidden="true" />
            </button>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
            <div className="session-item-meta-slot" style={{ position: "relative", display: "flex", alignItems: "center", justifyContent: "flex-end", height: 24, flexShrink: 0 }}>
              <div aria-hidden={showActions} style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 2, width: "100%", whiteSpace: "nowrap", opacity: showActions ? 0 : 1, visibility: showActions ? "hidden" : "visible", transition: "opacity var(--dur-fast) var(--ease-out-warm), visibility var(--dur-fast) var(--ease-out-warm)" }}>
                {/* The pinned chip leads the group, NOT after the time: a chip
                    on the time's right would push the 30px time box left, and
                    the check/running indicator would sit 13px away from where
                    it sits on every other row. */}
                {pinned && (
                  <span role="img" title={t("sessionSidebar.pinnedSessions")} aria-label={t("sessionSidebar.pinnedSessions")} style={{ display: "inline-flex", alignItems: "center", flexShrink: 0, color: "var(--accent)" }}>
                    <Pin size={11} strokeWidth={2} fill="currentColor" aria-hidden="true" />
                  </span>
                )}
                {isRunning && <RunningSessionIndicator size={12} />}
                {!isRunning && (exited ? (
                  <ExitedSessionIndicator title={formatExitedSessionNotice(exited)} size={12} />
                ) : isUnread ? <UnreadSessionIndicator size={11} /> : isRecentlyCompleted ? <RecentlyCompletedIndicator size={12} /> : null)}
                {relativeTime && <Tooltip content={new Date(session.modified).toLocaleString(locale)}>
                  <span style={{ minWidth: "calc(30px * var(--ui-font-scale-sm, 1))", whiteSpace: "nowrap", textAlign: "right", color: isSelected ? "var(--accent)" : "var(--text-dim)", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))", fontVariantNumeric: "tabular-nums" }}>{relativeTime}</span>
                </Tooltip>}
              </div>
              <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 2, opacity: showActions ? 1 : 0, visibility: showActions ? "visible" : "hidden", transition: "opacity var(--dur-fast) var(--ease-out-warm), visibility var(--dur-fast) var(--ease-out-warm)" }}>
                <Tooltip content={t("projects.actions")}>
                  <button type="button" ref={menuButtonRef} className="session-item-icon-button" onClick={(event) => { event.stopPropagation(); setMenuPoint(null); setActionMenuOpen((open) => !open); }} aria-label={t("projects.actions")} aria-expanded={actionMenuOpen} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, lineHeight: 0, border: "none", borderRadius: "var(--radius-control)", background: actionMenuOpen ? "var(--bg-selected)" : "transparent", color: actionMenuOpen ? "var(--text)" : "var(--text-dim)", cursor: "pointer" }}>
                  <MoreHorizontal size={14} strokeWidth={2} aria-hidden="true" />
                </button>
                </Tooltip>
                <SidebarPortalMenu anchor={menuButtonRef} open={actionMenuOpen} onClose={() => setActionMenuOpen(false)} placement="above" point={menuPoint} minWidth={150}>
                  {canOpenInNewWindow && <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { void handleOpenInNewWindow(event); }} style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}><PanelsTopLeft size={12} strokeWidth={1.9} aria-hidden="true" />{t("sessionSidebar.openInNewWindow")}</button>}
                  {onTogglePin && <button type="button" role="menuitem" data-menu-shortcut="p" aria-keyshortcuts="P" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); onTogglePin(!pinned); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}><span>{pinned ? t("sessionSidebar.unpin") : t("sessionSidebar.pin")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>P</kbd></button>}
                  {onMovePin && (
                    <>
                      <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); onMovePin(-1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>{t("projects.moveUp")}</button>
                      <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); onMovePin(1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>{t("projects.moveDown")}</button>
                    </>
                  )}
<button type="button" role="menuitem" data-menu-shortcut="a" aria-keyshortcuts="A" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); setConfirmArchive(true); }} disabled={archiveDisabled} title={archiveTitle} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: archiveDisabled ? "var(--text-dim)" : "var(--text-muted)", cursor: archiveDisabled ? "not-allowed" : "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", opacity: archiveDisabled ? 0.55 : 1 }}><span>{t("sessionSidebar.archive")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>A</kbd></button>
                  <button type="button" role="menuitem" data-menu-shortcut="r" aria-keyshortcuts="R" className="sidebar-menu-item" onClick={(event) => { startRename(event); setActionMenuOpen(false); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}><span>{t("sessionSidebar.rename")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>R</kbd></button>
                  <button type="button" role="menuitem" data-menu-shortcut="c" aria-keyshortcuts="C" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); void handleCopyTranscript(); }} disabled={copyingTranscript} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: copyingTranscript ? "default" : "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", opacity: copyingTranscript ? 0.55 : 1 }}><span>{t("sessionSidebar.copyTranscript")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>C</kbd></button>
                  <button type="button" role="menuitem" data-menu-shortcut="d" aria-keyshortcuts="D" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); setConfirmDelete(true); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--status-error)", cursor: "pointer", textAlign: "left", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}><span>{t("sessionSidebar.delete")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>D</kbd></button>
                </SidebarPortalMenu>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
});
