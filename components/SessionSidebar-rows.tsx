"use client";

import { createContext, memo, use, useCallback, useId, useMemo, useRef, useState, useSyncExternalStore, type DragEvent as ReactDragEvent, type ReactNode } from "react";
import type { AgentMessage, ExitedRpcSession, ManagedProject, ProjectLaunchConfig, SessionInfo } from "@/lib/types";
import type { SubagentInfo } from "@/lib/subagent-types";
import { formatExitedSessionNotice, useI18n } from "@/lib/i18n";
import { ChevronDown, ChevronRight, Folder, GitBranch, MessageCircleQuestion, MoreHorizontal, Pencil, Pin, Plus } from "lucide-react";
import { Tooltip } from "./ui/primitives";
import { ConfirmDialog } from "./ui/field";
import { copyText } from "@/lib/clipboard";
import { transcriptToMarkdown } from "@/lib/transcript";
import { toast } from "./ui/toast";
import { SessionSearchMatches, type SearchMatchTarget } from "./SessionSearchMatches";
import { SubagentStatusIcon } from "./SubagentStatusIcon";
import { hasDraft, subscribeDrafts } from "@/lib/draft-store";
import { isImeConfirmEnter } from "@/lib/ime-enter";
import {
  MAX_PROJECT_SESSIONS,
  formatRelativeTime,
  projectLabel,
  type SessionTreeNode,
} from "./SessionSidebar-helpers";
import {
  CompletedUnreadIndicator,
  ExitedSessionIndicator,
  RunningSessionIndicator,
  SIDEBAR_BUTTON_TRANSITION,
  SidebarIconButton,
  SidebarPortalMenu,
} from "./SessionSidebar-chrome";

/** A row's host, named beside it where the list mixes hosts: its name, its status while not online and, while its link is down, why it cannot be used. */
export interface HostNodeLabel {
  label: string;
  statusText?: string | null;
  unavailableReason?: string | null;
}

/**
 * Shared indicator sizing; session rows keep theirs in the right-edge column.
 *
 * Keep the session indicator outside the timestamp and action controls so it
 * stays visible while the menu is open.
 */
const SIDEBAR_STATUS_SLOT = 12;
const SIDEBAR_STATUS_GAP = 2;

/** Drag payload of a session row: its id. A private type, so a dragged session
 *  never drops as text into the composer or another app. */
export const SESSION_DRAG_TYPE = "application/x-ompweb-session";

/** Whether a drag carries a session row; until the drop only its types are readable. */
export function isSessionDrag(event: ReactDragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes(SESSION_DRAG_TYPE);
}

/** A drag leaving for one of the element's own children is not a leave. */
function leftDropTarget(event: ReactDragEvent): boolean {
  return !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget));
}

const DROP_TARGET_OUTLINE = { outline: "1px solid var(--accent)", outlineOffset: -1 } as const;

/** Where a session dragged over a pinned row lands: above it or below it. */
export type PinDropSide = "before" | "after";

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

/** One host's workspaces: a collapsible header (name, status dot) around the
 *  usual project list. An unreachable host keeps its last list, dimmed, with
 *  the reason in a tooltip; adding a workspace there is disabled. */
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

/** Deadline for an archive request, error body included: a stalled answer
 *  would otherwise leave the row dimmed with no failure toast. */
const ARCHIVE_TIMEOUT_MS = 15_000;

interface ProjectRowProps {
  project: ManagedProject;
  isActive: boolean;
  isExpanded: boolean;
  activity: { running: number; unread: number; exited: number } | undefined;
  tree: SessionTreeNode[];
  /** Sessions beyond the cap (0 when a filter is active — show all matches). */
  hiddenCount: number;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  awaitingInputIds: Set<string>;
  unreadSessionIds: Set<string>;
  exitedSessions: Map<string, ExitedRpcSession>;
  relativeTimeNow: number;
  onActivate: (project: ManagedProject) => void;
  onToggleExpand: (project: ManagedProject) => void;
  onRemoveProject: (project: ManagedProject) => void;
  onEditLaunchConfig: (project: ManagedProject) => void;
  onUpdatePresentation: (project: ManagedProject, updates: { alias?: string | null; sortOrder?: number | null; launchConfig?: ProjectLaunchConfig | null }) => Promise<void>;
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
  onSessionDeleted?: (id: string) => void;
  /** The active search query; each session row can then list its hits. */
  searchQuery?: string;
  onOpenSearchMatch?: (session: SessionInfo, target: SearchMatchTarget) => void;
  /** A pinned project of a cluster member: its node's name, status text and, while its link is down, why it cannot be used. */
  node?: HostNodeLabel;
  pinnedSessionIds: Set<string>;
  onToggleSessionPin: (session: SessionInfo, pinned: boolean) => void;
  /** Ids of sessions that have forks anywhere in the list, including the Pinned group. */
  parentSessionIds: Set<string>;
  /** Session rows can be dragged to the Pinned group; off while a filter is active. */
  sessionDragEnabled?: boolean;
}

/** One project in the sidebar: a card row matching the session items' visual
 *  language, with the project's session tree (capped at MAX_PROJECT_SESSIONS
 *  roots, with a show-more toggle) nested under it when expanded. */
function ProjectRow({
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
  exitedSessions,
  relativeTimeNow,
  onActivate,
  onToggleExpand,
  onRemoveProject,
  onEditLaunchConfig,
  onUpdatePresentation,
  onDragProjectChange,
  onDropProject,
  onMoveProject,
  pinnable,
  onTogglePin,
  isDragTarget,
  removeBusy,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  searchQuery,
  onOpenSearchMatch,
  node,
  pinnedSessionIds,
  onToggleSessionPin,
  parentSessionIds,
  sessionDragEnabled = false,
}: ProjectRowProps) {
  const { t } = useI18n();
  // The title is invisible to keyboards and screen readers: say the reason in text too.
  const reasonId = useId();
  const [hovered, setHovered] = useState(false);
  const [showAllSessions, setShowAllSessions] = useState(false);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const actionButtonRef = useRef<HTMLButtonElement>(null);
  const [aliasEditing, setAliasEditing] = useState(false);
  const [aliasValue, setAliasValue] = useState("");
  const aliasInputRef = useRef<HTMLInputElement>(null);
  const aliasCancelRef = useRef(false);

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
  const label = project.alias ?? project.name ?? projectLabel(project.path);
  const pinned = pinnable && project.pinOrder !== undefined;
  const canReorder = !pinnable || pinned;
  const hasActivity = Boolean(activity && (activity.running > 0 || activity.unread > 0 || activity.exited > 0));
  const visibleRoots = hiddenCount > 0 && !showAllSessions
    ? tree.slice(0, MAX_PROJECT_SESSIONS)
    : tree;

  return (
    <section className="sidebar-project" data-active={isActive ? "true" : "false"} style={{ marginBottom: 12, opacity: node?.unavailableReason ? 0.55 : 1 }}>
      {node?.unavailableReason && <span id={reasonId} className="sr-only">{node.unavailableReason}</span>}
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={<span style={{ overflowWrap: "anywhere" }}>{t("projects.remove", { name: label })}</span>}
        description={<span style={{ overflowWrap: "anywhere" }}>{t("projects.removeTitle", { name: label })}</span>}
        confirmLabel={t("projects.removeConfirmLabel")}
        cancelLabel={t("sessionSidebar.cancel")}
        danger
        busy={removeBusy}
        onConfirm={() => {
          if (removeBusy) return;
          setConfirmRemove(false);
          onRemoveProject(project);
        }}
      />
      <div
        className="sidebar-project-header"
        draggable={!aliasEditing && canReorder}
        onDragStart={(event) => { event.dataTransfer.setData("text/plain", project.path); event.dataTransfer.effectAllowed = "move"; onDragProjectChange(project); }}
        onDragOver={(event) => { if (isDragTarget) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; } }}
        onDrop={(event) => { event.preventDefault(); onDropProject(project); }}
        onDragEnd={() => onDragProjectChange(null)}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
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
          minHeight: 30,
          margin: 0,
          padding: "0 6px 0 0",
          borderRadius: "var(--radius-control)",
          background: isActive
            ? (hovered ? "var(--bg-hover)" : "var(--bg-subtle)")
            : (hovered ? "var(--bg-hover)" : "transparent"),
          transition: SIDEBAR_BUTTON_TRANSITION,
          ...(isDragTarget ? { outline: "1px solid var(--accent)", outlineOffset: -1 } : {}),
        }}
      >
        <div style={{ flex: 1, minWidth: 0, alignSelf: "stretch", display: "flex", alignItems: "center", gap: SIDEBAR_STATUS_GAP }}>
          {aliasEditing ? (
            <div
              className="sidebar-project-identity"
              onClick={(event) => event.stopPropagation()}
              style={{
                flex: 1,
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
                    if (isImeConfirmEnter(event)) return;
                    event.preventDefault();
                    commitAliasEdit();
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    aliasCancelRef.current = true;
                    setAliasEditing(false);
                  }
                }}
                style={{ flex: 1, minWidth: 0, height: 22, padding: "2px 6px", border: "1px solid var(--accent)", borderRadius: "var(--radius-control)", outline: "none", background: "var(--bg)", color: "var(--text)", fontSize: 12, fontFamily: "var(--font-mono)", fontWeight: 600 }}
              />
            </div>
          ) : (
            <Tooltip
              content={(
                <span style={{ display: "grid", gap: 3, maxWidth: 360, whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 11 }}>
                  <strong style={{ fontFamily: "inherit", fontSize: 11 }}>{t("sessionSidebar.launchConfigDirectory")}</strong>
                  <span>{project.poolId ? project.origin : project.path}</span>
                  {project.launchConfig?.profile && <span>profile: {project.launchConfig.profile}</span>}
                  {project.launchConfig?.advisor && <span>--advisor</span>}
                  {project.launchConfig?.extraArgs?.map((arg, index) => <span key={`${arg}-${index}`}>{arg}</span>)}
                </span>
              )}
              side="right"
            >
            <button
              className="sidebar-project-identity"
              onClick={() => onActivate(project)}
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
                  fontFamily: "var(--font-mono)",
                  fontSize: 12,
                  fontWeight: 600,
                  letterSpacing: "-0.01em",
                  lineHeight: 1.25,
                }}
              >
                {label}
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
            {hasActivity && (
              <span
                aria-label={t("projects.activity", { running: activity?.running ?? 0, unread: activity?.unread ?? 0, exited: activity?.exited ?? 0 })}
                title={t("projects.activity", { running: activity?.running ?? 0, unread: activity?.unread ?? 0, exited: activity?.exited ?? 0 })}
                className="sidebar-project-activity"
                data-running={(activity?.running ?? 0) > 0 ? "true" : "false"}
                role="status"
                aria-live="polite"
                style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: SIDEBAR_STATUS_SLOT, height: SIDEBAR_STATUS_SLOT, flexShrink: 0, lineHeight: 0 }}
              >
                {(activity?.exited ?? 0) > 0 ? (
                  <ExitedSessionIndicator title={t("projects.exited", { count: activity?.exited ?? 0 })} size={11} />
                ) : (
                  <span
                    aria-hidden="true"
                    className="sidebar-project-activity-dot"
                    style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--accent)" }}
                  />
                )}
              </span>
            )}
        </div>
        <div
          className="sidebar-project-actions"
          style={{
            flexShrink: 0,
          }}
        >
          {pinnable && (
            <button
              type="button"
              className="sidebar-project-action"
              onClick={() => void onTogglePin(project)}
              aria-label={t("projects.pin", { name: label })}
              title={pinned ? t("projects.unpin", { name: label }) : t("projects.pin", { name: label })}
              aria-pressed={pinned}
              style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, border: "none", borderRadius: "var(--radius-control)", background: "transparent", color: pinned ? "var(--accent)" : "var(--text-dim)", cursor: "pointer", lineHeight: 0, transition: SIDEBAR_BUTTON_TRANSITION }}
            >
              <Pin size={13} strokeWidth={2} fill={pinned ? "currentColor" : "none"} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            ref={actionButtonRef}
            className="sidebar-project-action"
            onClick={() => setActionMenuOpen((open) => !open)}
            disabled={removeBusy}
            aria-label={t("commandPalette.actions")}
            title={t("commandPalette.actions")}
            aria-expanded={actionMenuOpen}
            aria-haspopup="menu"
            style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, border: "none", borderRadius: "var(--radius-control)", background: actionMenuOpen ? "var(--bg-selected)" : "transparent", color: "var(--text-dim)", cursor: removeBusy ? "default" : "pointer", opacity: removeBusy ? 0.5 : 1, lineHeight: 0, transition: SIDEBAR_BUTTON_TRANSITION }}
          >
            <MoreHorizontal size={13} strokeWidth={2} aria-hidden="true" />
          </button>
          <SidebarPortalMenu
            anchor={actionButtonRef}
            open={actionMenuOpen}
            onClose={() => setActionMenuOpen(false)}
            placement="below"
            minWidth={136}
          >
            <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { startAliasEdit(); setActionMenuOpen(false); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>
              {project.alias ? t("projects.editAlias") : t("projects.nameAlias")}
            </button>
            <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { onEditLaunchConfig(project); setActionMenuOpen(false); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>
              {project.launchConfig ? t("sessionSidebar.editLaunchConfig") : t("sessionSidebar.configureLaunchConfig")}
            </button>
            {canReorder && (
              <>
                <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { setActionMenuOpen(false); void onMoveProject(project, -1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>
                  {t("projects.moveUp")}
                </button>
                <button type="button" role="menuitem" className="sidebar-menu-item" onClick={() => { setActionMenuOpen(false); void onMoveProject(project, 1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>
                  {t("projects.moveDown")}
                </button>
              </>
            )}
            <button type="button" role="menuitem" className="sidebar-menu-item" disabled={removeBusy} onClick={() => { setActionMenuOpen(false); setConfirmRemove(true); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--status-error)", cursor: removeBusy ? "default" : "pointer", textAlign: "left", fontSize: 11 }}>
              {t("projects.remove", { name: label })}
            </button>
          </SidebarPortalMenu>
        </div>
        <button
          className="sidebar-project-toggle"
          onClick={() => onToggleExpand(project)}
          aria-label={isExpanded ? t("projects.collapseProject", { name: label }) : t("projects.expandProject", { name: label })}
          aria-expanded={isExpanded}
          title={isExpanded ? t("projects.collapseProjectTitle", { path: project.poolId ? label : project.path }) : t("projects.expandProjectTitle", { path: project.poolId ? label : project.path })}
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
      </div>

      {isExpanded && (
        <div className="sidebar-project-sessions" style={{ margin: "2px 0 0" }}>
          {visibleRoots.length === 0 ? (
            <div style={{ padding: "6px 12px 8px 34px", color: "var(--text-dim)", fontSize: 11 }}>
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
                  relativeTimeNow={relativeTimeNow}
                  onSelectSession={onSelectSession}
                  onRenamed={onRenamed}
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
                  onClick={() => setShowAllSessions((v) => !v)}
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
                    fontSize: 11,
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
  relativeTimeNow: number;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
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
function PinnedSessionsGroup({
  sessions,
  collapsed,
  onToggleCollapsed,
  selectedSessionId,
  runningSessionIds,
  awaitingInputIds,
  unreadSessionIds,
  exitedSessions,
  relativeTimeNow,
  onSelectSession,
  onRenamed,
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
              relativeTimeNow={relativeTimeNow}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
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

export interface SubagentRowsProps {
  subagents?: SubagentInfo[];
  selectedSubagentId?: string | null;
  onSelectSubagent?: (subagent: SubagentInfo) => void;
}

export const SubagentRowsContext = createContext<SubagentRowsProps | null>(null);

function SubagentRows({ subagents, selectedSubagentId, onSelectSubagent, depth }: SubagentRowsProps & { depth: number }) {
  const { t } = useI18n();
  const [showDone, setShowDone] = useState(false);
  if (!subagents?.length || !onSelectSubagent) return null;
  const done = subagents.length > 5 ? subagents.filter((subagent) => subagent.status !== "started" && subagent.id !== selectedSubagentId) : [];
  const rows = showDone ? subagents : subagents.filter((subagent) => !done.includes(subagent));
  return (
    <div role="group" aria-label={t("chatWindow.subagentsPanel")} style={{ marginInlineStart: 34 + depth * 14 }}>
      {rows.map((subagent) => {
        const label = `${subagent.id} · ${t("subagentTranscript.title")} · ${t(`chatWindow.subagentState.${subagent.status}`)}`;
        return (
          <button
            key={subagent.id}
            type="button"
            className="session-item-row session-item-button sidebar-subagent"
            aria-label={label}
            aria-current={subagent.id === selectedSubagentId ? "true" : undefined}
            title={subagent.task ?? subagent.description ?? label}
            onClick={() => onSelectSubagent(subagent)}
          >
            <SubagentStatusIcon status={subagent.status} live={subagent.source !== "history"} />
            <span className="truncate">{subagent.id}</span>
          </button>
        );
      })}
      {done.length > 0 && (
        <button type="button" className="session-item-row session-item-button sidebar-subagent" aria-expanded={showDone} onClick={() => setShowDone((open) => !open)}>
          {showDone ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          <span className="truncate">{t("chatWindow.completedSubagents", { count: done.length })}</span>
        </button>
      )}
    </div>
  );
}

const SessionTreeItem = memo(function SessionTreeItem({
  node,
  selectedSessionId,
  runningSessionIds,
  awaitingInputIds,
  unreadSessionIds,
  exitedSessions,
  relativeTimeNow,
  onSelectSession,
  onRenamed,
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
  relativeTimeNow: number;
  onSelectSession: (s: SessionInfo) => void;
  onRenamed?: () => void;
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
          isSelected={isSelected && !subagentRows?.selectedSubagentId}
          isRunning={isRunning}
          isAwaitingInput={isAwaitingInput}
          isUnread={isUnread}
          exited={exited}
          relativeTimeNow={relativeTimeNow}
          onClick={handleClick}
          onRenamed={onRenamed}
          onDeleted={handleDeleted}
          depth={depth}
          hasChildren={hasChildren}
          archiveBlocked={archiveBlocked}
          collapsed={collapsed}
          onToggleCollapse={handleToggleCollapse}
          matchesExpanded={matchesOpen}
          onToggleMatches={searchQuery && onOpenSearchMatch ? handleToggleMatches : undefined}
          pinned={isPinned}
          onTogglePin={handleTogglePin}
          dragEnabled={sessionDragEnabled}
          onSessionDrop={onDropSessionOnto ? handleSessionDrop : undefined}
          onMovePin={onMovePinnedSession ? handleMovePin : undefined}
          hostNode={hostNode}
        />
      </div>
      {subagentRows && <SubagentRows {...subagentRows} depth={depth} />}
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
              relativeTimeNow={relativeTimeNow}
              onSelectSession={onSelectSession}
              onRenamed={onRenamed}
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
  if (prev.exitedSessions !== next.exitedSessions) return false;
  if (prev.relativeTimeNow !== next.relativeTimeNow) return false;
  if (prev.onSelectSession !== next.onSelectSession
    || prev.onRenamed !== next.onRenamed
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
const SessionItem = memo(function SessionItem({
  session,
  isSelected,
  isRunning,
  isAwaitingInput,
  isUnread,
  exited,
  onClick,
  onRenamed,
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
  onClick: () => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  depth?: number;
  hasChildren?: boolean;
  relativeTimeNow: number;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  /** Present while a search is active: shows the session's hits below the row. */
  matchesExpanded?: boolean;
  onToggleMatches?: () => void;
  pinned?: boolean;
  onTogglePin?: (pinned: boolean) => void;
  /** Archive needs a leaf session; the server refuses parents of forks. */
  archiveBlocked?: boolean;
  /** The row can be dragged (its id is the payload, SESSION_DRAG_TYPE). */
  dragEnabled?: boolean;
  /** The row accepts a dropped session (a pinned row: above or below it, by the half it is dropped on). */
  onSessionDrop?: (draggedId: string, side: PinDropSide) => void;
  /** Move up/down menu items (pinned rows). */
  onMovePin?: (delta: -1 | 1) => void;
  /** The host the session lives on, named after its title; dims the row while that host cannot be used. */
  hostNode?: HostNodeLabel;
}) {
  const { t, locale } = useI18n();
  const exitTitle = exited ? formatExitedSessionNotice(exited) : "";
  const [hovered, setHovered] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const renameCancelRef = useRef(false);
 const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionMenuOpen, setActionMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  const [deleting, setDeleting] = useState(false);
  // This row is being dragged (dimmed, never its own drop target) / where a
  // session dragged over it would land.
  const [dragging, setDragging] = useState(false);
  const [dropSide, setDropSide] = useState<PinDropSide | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const contentButtonRef = useRef<HTMLButtonElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const title = session.name || session.firstMessage.slice(0, 50) || session.id.slice(0, 12);
  const hostReasonId = useId();
  // A session's composer draft is keyed by its id (ChatWindow's `draftKey`).
  const hasUnsentDraft = useSyncExternalStore(subscribeDrafts, () => hasDraft(session.id), () => false);
  const relativeTime = formatRelativeTime(session.modified, locale, relativeTimeNow);
  const rowBackground = isSelected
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
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) throw new Error("Session rename failed");
      onRenamed?.();
    } catch {
      // The next refresh remains authoritative if the rename fails.
    }
  }, [renameValue, session.id, session.name, onRenamed]);

  const handleArchive = useCallback(async () => {
    setDeleting(true);
    // The signal also ends the error-body read, so a stalled body fails like the request.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new DOMException("Session archive request timed out", "TimeoutError")), ARCHIVE_TIMEOUT_MS);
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
  const archiveTitle = archiveBlocked ? t("sessionSidebar.archiveLeafOnly") : t("sessionSidebar.archive");

  const handleDelete = useCallback(async () => {
    if (deleting) return;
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
  }, [session.id, onDeleted, t, deleting]);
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

 const closeConfirmation = useCallback(() => {
 setConfirmDelete(false);
 setActionMenuOpen(false);
 requestAnimationFrame(() => contentButtonRef.current?.focus());
 }, []);

  return (
    <>
    <div
      className="session-item-row"
      onContextMenu={(event) => {
        if (renaming || confirmDelete || deleting) return;
        event.preventDefault();
        event.stopPropagation();
        setMenuPoint({ x: event.clientX, y: event.clientY });
        setActionMenuOpen(true);
      }}
 onClick={confirmDelete || renaming ? undefined : onClick}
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
      onKeyDown={(event) => {
        if (!renaming && !confirmDelete && !deleting
          && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
          event.preventDefault();
          event.stopPropagation();
          setMenuPoint(null);
          setActionMenuOpen(true);
        }
        if ((confirmDelete || actionMenuOpen) && event.key === "Escape") {
          event.stopPropagation();
          closeConfirmation();
        }
      }}
      style={{
        height: 30,
        display: "flex",
        alignItems: "center",
        gap: 6,
        width: "100%",
        margin: "1px 0",
        padding: `0 8px 0 ${30 + depth * 14}px`,
        position: "relative",
        overflow: "hidden",
        background: rowBackground,
        opacity: deleting ? 0.5 : dragging ? 0.45 : hostNode?.unavailableReason ? 0.55 : 1,
        cursor: renaming ? "default" : "pointer",
        transition: "background var(--dur-fast) var(--ease-out-warm), opacity var(--dur-fast) var(--ease-out-warm)",
        ...(dropSide ? PIN_DROP_LINE[dropSide] : {}),
      }}
    >
      {isSelected && (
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
      {renaming ? (
        <input ref={inputRef} autoFocus aria-label={t("sessionSidebar.rename")} value={renameValue} onChange={(event) => setRenameValue(event.target.value)} onBlur={commitRename} onKeyDown={(event) => { if (event.key === "Enter" && !isImeConfirmEnter(event)) void commitRename(); if (event.key === "Escape") { event.preventDefault(); renameCancelRef.current = true; setRenaming(false); } }} style={{ flex: 1, height: 25, padding: "3px 7px", border: "1px solid var(--accent)", borderRadius: "var(--radius-control)", outline: "none", background: "var(--bg)", color: "var(--text)", fontSize: 12 }} />
      ) : (
        <>
          {depth > 0 && <GitBranch size={11} strokeWidth={2} style={{ flexShrink: 0, color: "var(--text-dim)" }} aria-hidden="true" />}
          {hostNode?.unavailableReason && <span id={hostReasonId} className="sr-only">{hostNode.unavailableReason}</span>}
          <button ref={contentButtonRef} type="button" className="session-item-button" aria-current={isSelected ? "true" : undefined} aria-describedby={hostNode?.unavailableReason ? hostReasonId : undefined} onKeyDown={(event) => { if (event.key === "Delete" && !deleting) { event.preventDefault(); setConfirmDelete(true); } }} style={{ display: "flex", alignItems: "center", flex: 1, minWidth: 0 }}>
            <span title={title} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)", fontSize: 12.5, fontWeight: isSelected ? 600 : 500, lineHeight: 1.35, letterSpacing: "-0.005em" }}>
              {title}
            </span>
            {hostNode && (
              <>
                <span className="sr-only">{t("hosts.onNode", { node: hostNode.label })}</span>
                <span
                  aria-hidden="true"
                  title={hostNode.unavailableReason ? `${t("hosts.onNode", { node: hostNode.label })}\n${hostNode.unavailableReason}` : t("hosts.onNode", { node: hostNode.label })}
                  style={{ flexShrink: 1, minWidth: 0, marginLeft: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 10.5, color: "var(--text-dim)" }}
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
          {session.worktreeBranch && <span title={t("sessionSidebar.worktreeTitle", { path: session.cwd })} style={{ display: "flex", alignItems: "center", gap: 3, maxWidth: 56, minWidth: 0, overflow: "hidden", color: "var(--text-dim)", fontSize: 10, flexShrink: 1 }}><GitBranch size={10} strokeWidth={2.4} aria-hidden="true" /><span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{session.worktreeBranch}</span></span>}
          {hasChildren && <button className="session-item-icon-button" onClick={(event) => { event.stopPropagation(); onToggleCollapse?.(); }} title={collapsed ? t("sessionSidebar.expandForks") : t("sessionSidebar.collapseForks")} aria-label={collapsed ? t("sessionSidebar.expandForks") : t("sessionSidebar.collapseForks")} aria-expanded={!collapsed} style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, flexShrink: 0, border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", transform: collapsed ? "rotate(-90deg)" : "none", transition: "transform var(--dur-fast) var(--ease-out-warm)" }}><ChevronDown size={12} strokeWidth={1.8} aria-hidden="true" /></button>}
          <div style={{ display: "flex", alignItems: "center", gap: SIDEBAR_STATUS_GAP, flexShrink: 0 }}>
            {(isRunning || exited || isUnread) && (
              <span style={{ display: "flex", alignItems: "center", justifyContent: "center", width: SIDEBAR_STATUS_SLOT, height: SIDEBAR_STATUS_SLOT, flexShrink: 0 }}>
                {isRunning
                  ? <RunningSessionIndicator size={12} />
                  : exited
                    ? <ExitedSessionIndicator title={exitTitle} size={12} />
                    : <CompletedUnreadIndicator size={12} />}
              </span>
            )}
            <div className="session-item-trailing" style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", flexShrink: 0 }}>
              <div className="session-item-metadata" style={{ display: "flex", alignItems: "center", justifyContent: "flex-end" }}>
                {relativeTime && <span className="session-item-time" title={new Date(session.modified).toLocaleString(locale)} style={{ flexShrink: 0, whiteSpace: "nowrap", textAlign: "right", color: isSelected ? "var(--accent)" : "var(--text-dim)", fontSize: 10, fontVariantNumeric: "tabular-nums" }}>{relativeTime}</span>}
                {/* One click, like Codex: on hover or keyboard focus the timestamp gives way to the pin toggle (globals.css). */}
                {onTogglePin && (
                  <button
                    type="button"
                    className="session-item-pin-button"
                    onClick={(event) => { event.stopPropagation(); onTogglePin(!pinned); }}
                    title={pinned ? t("sessionSidebar.unpin") : t("sessionSidebar.pin")}
                    aria-label={pinned ? t("sessionSidebar.unpin") : t("sessionSidebar.pin")}
                    aria-pressed={pinned}
                    style={{ alignItems: "center", justifyContent: "center", padding: 0, lineHeight: 0, border: "none", borderRadius: "var(--radius-control)", background: "transparent", cursor: "pointer" }}
                  >
                    <Pin size={13} strokeWidth={2} fill={pinned ? "currentColor" : "none"} aria-hidden="true" />
                  </button>
                )}
              </div>
              <div className="session-item-actions" style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 2 }}>
                <button type="button" ref={menuButtonRef} className="session-item-icon-button session-item-menu-button" onClick={(event) => { event.stopPropagation(); setMenuPoint(null); setActionMenuOpen((open) => !open); }} title={t("projects.actions")} aria-label={t("projects.actions")} aria-expanded={actionMenuOpen} style={{ display: "flex", alignItems: "center", justifyContent: "center", padding: 0, lineHeight: 0, border: "none", borderRadius: "var(--radius-control)", background: actionMenuOpen ? "var(--bg-selected)" : "transparent", color: actionMenuOpen ? "var(--text)" : "var(--text-dim)", cursor: "pointer" }}>
                  <MoreHorizontal size={14} strokeWidth={2} aria-hidden="true" />
                </button>
                <SidebarPortalMenu anchor={menuButtonRef} open={actionMenuOpen} onClose={() => setActionMenuOpen(false)} placement="below" point={menuPoint} minWidth={150}>
                  {onTogglePin && <button type="button" role="menuitem" data-menu-shortcut="p" aria-keyshortcuts="P" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); onTogglePin(!pinned); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11 }}><span>{pinned ? t("sessionSidebar.unpin") : t("sessionSidebar.pin")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>P</kbd></button>}
                  {onMovePin && (
                    <>
                      <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); onMovePin(-1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>{t("projects.moveUp")}</button>
                      <button type="button" role="menuitem" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); onMovePin(1); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11 }}>{t("projects.moveDown")}</button>
                    </>
                  )}
 <button type="button" role="menuitem" data-menu-shortcut="a" aria-keyshortcuts="A" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); void handleArchive(); }} disabled={archiveBlocked} title={archiveTitle} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: archiveBlocked ? "var(--text-dim)" : "var(--text-muted)", cursor: archiveBlocked ? "not-allowed" : "pointer", textAlign: "left", fontSize: 11, opacity: archiveBlocked ? 0.55 : 1 }}><span>{t("sessionSidebar.archive")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>A</kbd></button>
                  <button type="button" role="menuitem" data-menu-shortcut="r" aria-keyshortcuts="R" className="sidebar-menu-item" onClick={(event) => { startRename(event); setActionMenuOpen(false); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: "pointer", textAlign: "left", fontSize: 11 }}><span>{t("sessionSidebar.rename")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>R</kbd></button>
                  <button type="button" role="menuitem" data-menu-shortcut="c" aria-keyshortcuts="C" className="sidebar-menu-item" onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); void handleCopyTranscript(); }} disabled={copyingTranscript} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text-muted)", cursor: copyingTranscript ? "default" : "pointer", textAlign: "left", fontSize: 11, opacity: copyingTranscript ? 0.55 : 1 }}><span>{t("sessionSidebar.copyTranscript")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>C</kbd></button>
                  <button type="button" role="menuitem" data-menu-shortcut="d" aria-keyshortcuts="D" className="sidebar-menu-item" disabled={deleting} onClick={(event) => { event.stopPropagation(); setActionMenuOpen(false); setConfirmDelete(true); }} style={{ display: "block", width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--status-error)", cursor: "pointer", textAlign: "left", fontSize: 11 }}><span>{t("sessionSidebar.delete")}</span><kbd style={{ float: "right", marginLeft: 16, color: "var(--text-dim)", fontFamily: "inherit" }}>D</kbd></button>
                </SidebarPortalMenu>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={(open) => { if (open) setConfirmDelete(true); else closeConfirmation(); }}
        title={<span style={{ overflowWrap: "anywhere" }}>{t("sessionSidebar.deleteConfirm", { title })}</span>}
        description={t("sessionSidebar.deleteConfirmBody")}
        confirmLabel={t("sessionSidebar.delete")}
        cancelLabel={t("sessionSidebar.cancel")}
        danger
        busy={deleting}
        onConfirm={handleDelete}
      />
    </>
  );
});
export {
  HostGroup,
  PinnedSessionsGroup,
  ProjectRow,
  SessionItem,
  SessionTreeItem,
  type ProjectRowProps,
};
