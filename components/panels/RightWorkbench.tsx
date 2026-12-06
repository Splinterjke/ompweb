"use client";
import { Tooltip } from "../ui/primitives";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Activity, Bell, Bot, Brain, Columns2, ExternalLink, Files, GitBranch, GitFork, Globe2, MessageCircle, Plus, Search, Split, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { sendAgentCommand } from "@/lib/agent-client";
import { createTemporarySession } from "@/lib/workbench-client";
import { openEventStream } from "@/lib/event-stream";
import { GitChangesPanel } from "../GitChangesPanel";
import { MemoryPanel } from "./MemoryPanel";
import { NotificationListView } from "../NotificationList";
import { useUnreadNotificationCount } from "@/lib/notification-history";
import { LOCAL_HOST_ID } from "@/lib/project-ordering";
import { matchMobileViewport, useIsMobile } from "@/hooks/useIsMobile";
export type WorkbenchView = "notifications" | "files" | "agents" | "git" | "worktrees" | "sidechat" | "browser" | "memory" | "connection";
// The workbench intentionally has one axis only.  A second axis (or a
// draggable dock) made the right rail feel like a nested window manager and
// was especially confusing on small screens.  The sole split is upper/lower.
type Orientation = "vertical";
type Pane = { id: string; tabs: WorkbenchView[]; active: WorkbenchView | null };
type Layout = { orientation: Orientation; split: number; panes: Pane[] };

const STORAGE_PREFIX = "omp-web:right-workbench:v1:";

const VIEW_META: Record<WorkbenchView, { icon: typeof Files; labelKey: string; fallback: string; descKey: string; descFallback: string }> = {
  notifications: { icon: Bell, labelKey: "appShell.notifications", fallback: "Notifications", descKey: "rightWorkbench.emptyDesc.notifications", descFallback: "Review recent toasts" },
  files: { icon: Files, labelKey: "rightWorkbench.files", fallback: "Files", descKey: "rightWorkbench.emptyDesc.files", descFallback: "Browse workspace files" },
  agents: { icon: Bot, labelKey: "rightWorkbench.agents", fallback: "Agents", descKey: "rightWorkbench.emptyDesc.agents", descFallback: "View task progress" },
  git: { icon: GitBranch, labelKey: "rightWorkbench.git", fallback: "Git", descKey: "rightWorkbench.emptyDesc.git", descFallback: "Working tree changes" },
  worktrees: { icon: GitFork, labelKey: "tabBar.worktrees", fallback: "Worktrees", descKey: "rightWorkbench.emptyDesc.worktrees", descFallback: "Switch or create git worktrees" },
  sidechat: { icon: MessageCircle, labelKey: "rightWorkbench.sideChat", fallback: "Side Chat", descKey: "rightWorkbench.emptyDesc.sidechat", descFallback: "Draft a follow-up question" },
  browser: { icon: Globe2, labelKey: "rightWorkbench.browser", fallback: "Browser", descKey: "rightWorkbench.emptyDesc.browser", descFallback: "Preview web pages" },
  memory: { icon: Brain, labelKey: "rightWorkbench.memory", fallback: "Memories", descKey: "rightWorkbench.emptyDesc.memory", descFallback: "Search saved memories" },
  connection: { icon: Activity, labelKey: "tabBar.connection", fallback: "Connection", descKey: "rightWorkbench.emptyDesc.connection", descFallback: "Transport and latency stats" },
};

function emptyLayout(): Layout {
  return { orientation: "vertical", split: 50, panes: [{ id: "pane-1", tabs: [], active: null }] };
}

function normalizeLayout(value: unknown): Layout {
  if (!value || typeof value !== "object") return emptyLayout();
  const candidate = value as Partial<Layout>;
  const panes = Array.isArray(candidate.panes) ? candidate.panes.slice(0, 2).map((pane, index) => {
    const source = pane as Partial<Pane>;
    const tabs = Array.isArray(source.tabs) ? source.tabs.filter((tab): tab is WorkbenchView => tab === "notifications" || tab === "files" || tab === "agents" || tab === "git" || tab === "worktrees" || tab === "sidechat" || tab === "browser" || tab === "memory" || tab === "connection") : [];
    const active = tabs.includes(source.active as WorkbenchView) ? source.active as WorkbenchView : tabs[0] ?? null;
    return { id: typeof source.id === "string" ? source.id : `pane-${index + 1}`, tabs: [...new Set(tabs)], active };
  }) : [];
  return {
    // The workbench intentionally has one predictable split direction: an
    // upper and lower pane. Older saved layouts are normalized so users never
    // encounter a second axis after the interaction was removed.
    orientation: "vertical",
    split: typeof candidate.split === "number" && Number.isFinite(candidate.split) ? Math.min(78, Math.max(22, candidate.split)) : 50,
    panes: panes.length > 0 ? panes : emptyLayout().panes,
  };
}


/** Desktop reads the history from the top-bar bell (upstream 351237d7): the
 *  persisted Notifications tabs must not survive a desktop layout load. */
function withoutNotifications(layout: Layout): Layout {
  if (!layout.panes.some((pane) => pane.tabs.includes("notifications"))) return layout;
  return {
    ...layout,
    panes: layout.panes.map((pane) => {
      if (!pane.tabs.includes("notifications")) return pane;
      const tabs = pane.tabs.filter((tab) => tab !== "notifications");
      return { ...pane, tabs, active: pane.active === "notifications" ? tabs[0] ?? null : pane.active };
    }),
  };
}

/** The Connection diagnostics setting is off in this browser: persisted
 *  Connection tabs must not survive a layout load or a setting flip. */
function withoutConnection(layout: Layout): Layout {
  if (!layout.panes.some((pane) => pane.tabs.includes("connection"))) return layout;
  return {
    ...layout,
    panes: layout.panes.map((pane) => {
      if (!pane.tabs.includes("connection")) return pane;
      const tabs = pane.tabs.filter((tab) => tab !== "connection");
      return { ...pane, tabs, active: pane.active === "connection" ? tabs[0] ?? null : pane.active };
    }),
  };
}

function labelFor(t: (key: string, vars?: Record<string, string | number>) => string, view: WorkbenchView) {
  const meta = VIEW_META[view];
  const translated = t(meta.labelKey);
  return translated === meta.labelKey ? meta.fallback : translated;
}

function descFor(t: (key: string, vars?: Record<string, string | number>) => string, view: WorkbenchView) {
  const meta = VIEW_META[view];
  const translated = t(meta.descKey);
  return translated === meta.descKey ? meta.descFallback : translated;
}

function TemporarySideChat({ cwd }: { cwd: string | null }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<Array<{ role: string; content: unknown }>>([]);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setSessionId(null); setMessages([]); setInput(""); setRunning(false); setError(null); }, [cwd]);
  const start = useCallback(async () => {
    if (!cwd || sessionId) return sessionId;
    const id = await createTemporarySession(cwd);
    setSessionId(id);
    return id;
  }, [cwd, sessionId]);
  const send = useCallback(async () => {
    const text = input.trim();
    if (!text || !cwd || running) return;
    setRunning(true); setError(null); setInput("");
    try {
      const sid = await start();
      if (!sid) throw new Error("Temporary OMP is not ready");
      await sendAgentCommand(sid, { type: "prompt", message: text });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setRunning(false);
    }
  }, [cwd, input, running, start]);
  useEffect(() => {
    if (!sessionId) return;
    const source = openEventStream({ kind: "session", sessionId });
    source.onmessage = (event) => {
      try {
        const frame = JSON.parse(event.data) as { type?: string; message?: { role?: string; content?: unknown } };
        if (frame.type === "agent_end" || frame.type === "prompt_error") setRunning(false);
        if (frame.type !== "message_update" && frame.type !== "message_end" && frame.type !== "message_start") return;
        const message = frame.message;
        if (!message?.role) return;
        const role = message.role;
        setMessages((current) => { const next = [...current]; const last = next[next.length - 1]; if (last && last.role === role && frame.type === "message_update") next[next.length - 1] = { role, content: message.content }; else next.push({ role, content: message.content }); return next.slice(-80); });
      } catch { /* ignore heartbeat / malformed frame */ }
    };
    source.onerror = () => { if (running) setError("Temporary OMP connection dropped; you can retry."); };
    return () => source.close();
  }, [running, sessionId]);
  if (!cwd) return <div style={{ height: "100%", display: "grid", placeItems: "center", padding: 20, color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center" }}>Select a workspace first, then start a temporary OMP conversation.</div>;
  return <div style={{ height: "100%", minHeight: 0, display: "flex", flexDirection: "column" }}><div style={{ padding: "6px 10px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text-dim)", fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))" }}>Temporary OMP · a separate session that does not interrupt the main conversation</div><div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 9, display: "grid", alignContent: "start", gap: 7 }}>{messages.length === 0 && !running && <div style={{ color: "var(--text-dim)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", textAlign: "center", padding: 16 }}>Type a question to start a temporary OMP.</div>}{messages.map((message, index) => <div key={index} style={{ padding: "6px 8px", borderRadius: 7, background: message.role === "user" ? "var(--user-bg)" : "var(--bg-panel)", color: "var(--text)", fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))", lineHeight: 1.5 }}>{Array.isArray(message.content) ? (message.content as Array<{ type?: string; text?: string; toolName?: string; input?: unknown }>).map((block, blockIndex) => block.type === "toolCall" ? <pre key={blockIndex} style={{ margin: 0, whiteSpace: "pre-wrap", color: "var(--accent)", font: "10.5px/1.45 var(--font-mono)" }}>→ {block.toolName ?? "tool"} {JSON.stringify(block.input ?? {})}</pre> : <span key={blockIndex}>{block.text ?? ""}</span>) : String(message.content ?? "")}</div>)}{running && <div style={{ color: "var(--text-dim)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>Temporary OMP is working…</div>}{error && <div role="alert" style={{ color: "var(--status-error)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>{error}</div>}</div><form onSubmit={(event) => { event.preventDefault(); void send(); }} style={{ display: "flex", gap: 6, padding: 7, borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}><input value={input} onChange={(event) => setInput(event.target.value)} placeholder="Ask the temporary OMP…" aria-label="Ask the temporary OMP" style={{ minWidth: 0, flex: 1, height: 28, padding: "0 8px", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", color: "var(--text)", outline: 0, fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))" }} /><Tooltip content="Send to the temporary OMP">
    <button type="submit" disabled={!input.trim() || running} aria-label="Send to the temporary OMP" style={{ width: 44, border: 0, borderRadius: 6, background: "var(--accent)", color: "var(--bg)", cursor: input.trim() && !running ? "pointer" : "not-allowed", opacity: input.trim() && !running ? 1 : 0.5, fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>Send</button>
  </Tooltip></form></div>;
}

function SideChatView({ cwd }: { cwd: string | null }) {
  return <TemporarySideChat cwd={cwd} />;
}

function BrowserView() {
  const { t } = useI18n();
  const [draft, setDraft] = useState("");
  const [url, setUrl] = useState("");
  const [navKey, setNavKey] = useState(0);
  const [loading, setLoading] = useState(false);
  const [blocked, setBlocked] = useState(false);
  // Two render modes: "proxy" (default) loads the page through
  // /api/browser-proxy, which returns the HTML with a permissive per-response
  // CSP — bypasses X-Frame-Options while letting external scripts/styles
  // load. "direct" loads the URL in a same-origin-keeping <iframe src> (full
  // JS, own origin, but blocked by X-Frame-Options on many sites).
  const [mode, setMode] = useState<"direct" | "proxy">("proxy");
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const openUrl = useCallback((value: string) => {
    const target = value.trim();
    if (!/^https?:\/\//i.test(target)) return;
    setUrl(target);
    setNavKey((k) => k + 1);
    setLoading(true);
    setBlocked(false);
  }, []);
  const handleIframeLoad = useCallback(() => {
    setLoading(false);
    if (mode !== "direct") return;
    try {
      const href = iframeRef.current?.contentWindow?.location.href;
      if (href === "about:blank") setBlocked(true);
    } catch {
      // Cross-origin page loaded fine — the location read throws.
    }
  }, [mode]);
  const switchMode = useCallback((next: "direct" | "proxy") => {
    setMode(next);
    setBlocked(false);
    if (!url) return;
    setNavKey((k) => k + 1);
    setLoading(true);
  }, [url]);
  return (
    <div style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0, background: "var(--bg)" }}>
      <form onSubmit={(event) => { event.preventDefault(); openUrl(draft); }} style={{ display: "flex", gap: 6, padding: "7px 8px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)" }}>
        <Search size={14} style={{ alignSelf: "center", color: "var(--text-dim)" }} aria-hidden="true" />
        <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder={t("rightWorkbench.browserPlaceholder") === "rightWorkbench.browserPlaceholder" ? "Enter an http(s) URL…" : t("rightWorkbench.browserPlaceholder")} aria-label={t("rightWorkbench.browserPlaceholder")} style={{ minWidth: 0, flex: 1, border: 0, outline: 0, background: "transparent", color: "var(--text)", fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))" }} />
        <button type="submit" disabled={!/^https?:\/\//i.test(draft.trim())} style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg)", color: "var(--text)", padding: "3px 8px", cursor: "pointer", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>{t("rightWorkbench.browserGo") === "rightWorkbench.browserGo" ? "Open" : t("rightWorkbench.browserGo")}</button>
        <Tooltip content={mode === "proxy" ? "Load directly in an iframe (full JS, own origin; some sites block framing)" : "Load via proxy (bypasses X-Frame-Options; external scripts and styles load)"}>
          <button type="button" onClick={() => switchMode(mode === "direct" ? "proxy" : "direct")} aria-pressed={mode === "proxy"} style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: mode === "proxy" ? "color-mix(in srgb, var(--accent) 18%, var(--bg))" : "var(--bg)", color: "var(--text)", padding: "3px 8px", cursor: "pointer", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", whiteSpace: "nowrap" }}>{mode === "direct" ? (t("rightWorkbench.browserModeProxy") === "rightWorkbench.browserModeProxy" ? "Proxy" : t("rightWorkbench.browserModeProxy")) : (t("rightWorkbench.browserModeDirect") === "rightWorkbench.browserModeDirect" ? "Direct" : t("rightWorkbench.browserModeDirect"))}</button>
        </Tooltip>
      </form>
      {url ? (
        <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
          {mode === "direct" ? (
            <iframe
              key={navKey}
              ref={iframeRef}
              aria-label={url}
              src={url}
              referrerPolicy="no-referrer"
              onLoad={handleIframeLoad}
              onError={() => setLoading(false)}
              style={{ width: "100%", height: "100%", border: 0, background: "var(--bg)" }}
            />
          ) : (
            <iframe
              key={navKey}
              ref={iframeRef}
              aria-label={url}
              src={`/api/browser-proxy?url=${encodeURIComponent(url)}`}
              sandbox="allow-forms allow-modals allow-popups allow-scripts"
              referrerPolicy="no-referrer"
              onLoad={handleIframeLoad}
              onError={() => setLoading(false)}
              style={{ width: "100%", height: "100%", border: 0, background: "var(--bg)" }}
            />
          )}
          {loading && (
            <div role="status" style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", background: "color-mix(in srgb, var(--bg) 70%, transparent)", color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))" }}>{t("appShell.loading")}</div>
          )}
          {blocked && !loading && mode === "direct" && (
            <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, background: "var(--bg)", color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center", padding: 20 }}>
              <div>{t("rightWorkbench.browserBlocked") === "rightWorkbench.browserBlocked" ? "This site blocks embedding (X-Frame-Options / CSP frame-ancestors)." : t("rightWorkbench.browserBlocked")}</div>
              <button type="button" onClick={() => switchMode("proxy")} style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", padding: "5px 9px", cursor: "pointer", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))" }}>{t("rightWorkbench.browserSwitchToProxy") === "rightWorkbench.browserSwitchToProxy" ? "Try proxy mode" : t("rightWorkbench.browserSwitchToProxy")}</button>
            </div>
          )}
          <Tooltip content={t("rightWorkbench.browserExternal") === "rightWorkbench.browserExternal" ? "Open in system browser" : t("rightWorkbench.browserExternal")}>
            <button type="button" onClick={() => window.open(url, "_blank", "noopener,noreferrer")} style={{ position: "absolute", top: 8, right: 8, display: "inline-flex", gap: 4, alignItems: "center", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "color-mix(in srgb, var(--bg-panel) 90%, transparent)", color: "var(--text-muted)", padding: "4px 7px", cursor: "pointer", fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))" }}><ExternalLink size={12} aria-hidden="true" />{t("rightWorkbench.browserExternal") === "rightWorkbench.browserExternal" ? "Open externally" : t("rightWorkbench.browserExternal")}</button>
          </Tooltip>
        </div>
      ) : (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center", padding: 20 }}>
          <div>{t("rightWorkbench.browserHint") === "rightWorkbench.browserHint" ? "Enter a URL to preview it in the workspace" : t("rightWorkbench.browserHint")}</div>
          <div style={{ fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))", opacity: 0.8 }}>{t("rightWorkbench.browserFrameNote") === "rightWorkbench.browserFrameNote" ? "Blank page means the site blocks embedding — switch to Proxy or use Open externally" : t("rightWorkbench.browserFrameNote")}</div>
        </div>
      )}
    </div>
  );
}

export function RightWorkbench({
  storageKey,
  cwd,
  hostId,
  remoteHost,
  files,
  agents,
  worktrees,
  connection,
  connectionEnabled = false,
  requestedView,
  onActiveViewChange,
  onOpenFile,
  sourceSessionId,
}: {
  storageKey?: string;
  cwd: string | null;
  /** The workspace's host (the Git view's status/diff polls address it). */
  hostId?: string;
  /** The workspace lives on a remote host: Files, Git and Worktrees are not available there yet. */
  remoteHost: boolean;
  files: ReactNode;
  agents: ReactNode;
  /** Right-panel Worktrees view content (rendered per `requestedView` / the + menu). */
  worktrees: ReactNode;
  /** Connection diagnostics view content, built with the pane's active flag so
   *  the panel polls only while its tab is truly shown (the shell adds the
   *  workbench's open state on top). */
  connection?: (active: boolean) => ReactNode;
  /** The "Show connection diagnostics" setting: off, the Connection view has
   *  no menu entry and persisted Connection tabs drop out of the layout. */
  connectionEnabled?: boolean;
  requestedView?: { view: WorkbenchView; nonce: number } | null;
  /** Reports which view the panes show, so the shell can badge/mark-read the Notifications tab. */
  onActiveViewChange?: (view: WorkbenchView | null) => void;
  onOpenFile?: (filePath: string, fileName: string) => void;
  /** Session whose workspace the Git view reads: status/diff and opened files
   *  resolve through it (folder + host of that session). */
  sourceSessionId?: string | null;
}) {
  const { t } = useI18n();
  const unreadNotifications = useUnreadNotificationCount();
  // Desktop opens the history from the top-bar bell; this surface is the phone's (upstream 351237d7).
  const isMobile = useIsMobile();
  const [layout, setLayout] = useState<Layout>(emptyLayout);
  const [ready, setReady] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState({ left: 6, top: 36 });
  const plusRef = useRef<HTMLButtonElement>(null);
  const key = `${STORAGE_PREFIX}${storageKey || "global"}`;

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(key);
      if (saved) {
        const parsed = normalizeLayout(JSON.parse(saved));
        setLayout(matchMobileViewport() ? parsed : withoutNotifications(parsed));
      }
    } catch { /* private browsing / malformed old state */ }
    setReady(true);
  }, [key]);

  useEffect(() => {
    if (!ready) return;
    try { window.localStorage.setItem(key, JSON.stringify(layout)); } catch { /* ignore storage quota */ }
  }, [key, layout, ready]);

  // Widening the window hands the history back to the bell; the bell-side
  // mark-read-on-close keeps the entries accounted for.
  useEffect(() => {
    if (isMobile) return;
    setLayout(withoutNotifications);
  }, [isMobile]);

  // Connection diagnostics off in this browser: a persisted or just-closed
  // Connection tab drops out (the same way desktop drops Notifications).
  useEffect(() => {
    if (connectionEnabled) return;
    setLayout(withoutConnection);
  }, [connectionEnabled]);

  const openView = useCallback((view: WorkbenchView) => {
    if (view === "notifications" && !matchMobileViewport()) return;
    if (view === "connection" && !connectionEnabled) return;
    setLayout((current) => {
      const existingIndex = current.panes.findIndex((pane) => pane.tabs.includes(view));
      if (existingIndex >= 0) return { ...current, panes: current.panes.map((pane, index) => index === existingIndex ? { ...pane, active: view } : pane) };
      const targetIndex = current.panes.length - 1;
      return { ...current, panes: current.panes.map((pane, index) => index === targetIndex ? { ...pane, tabs: [...pane.tabs, view], active: view } : pane) };
    });
  }, [connectionEnabled]);

  useEffect(() => {
    if (!requestedView) return;
    openView(requestedView.view);
  }, [openView, requestedView]);

  // The shell tracks the Notifications view through this (toggle badge +
  // mark-all-read when the user leaves it). A view active in any pane wins,
  // with the Notifications tab preferred when several panes are active.
  useEffect(() => {
    if (!onActiveViewChange) return;
    const active = layout.panes.some((pane) => pane.active === "notifications")
      ? "notifications"
      : layout.panes[0]?.active ?? null;
    onActiveViewChange(active);
  }, [layout, onActiveViewChange]);

  const closeView = useCallback((paneId: string, view: WorkbenchView) => {
    setLayout((current) => {
      const ownerId = current.panes.some((pane) => pane.id === paneId && pane.tabs.includes(view))
        ? paneId
        : current.panes.find((pane) => pane.tabs.includes(view))?.id;
      if (!ownerId) return current;
      const nextPanes = current.panes.map((pane) => {
        if (pane.id !== ownerId) return pane;
        const tabs = pane.tabs.filter((tab) => tab !== view);
        return { ...pane, tabs, active: pane.active === view ? tabs[0] ?? null : pane.active };
      }).filter((pane, index) => current.panes.length > 1 && pane.tabs.length === 0 ? index === 0 : true);
      return { ...current, panes: nextPanes.length ? nextPanes : emptyLayout().panes };
    });
  }, []);

  const splitPane = useCallback(() => {
    setLayout((current) => current.panes.length >= 2 ? current : { ...current, orientation: "vertical", panes: [...current.panes, { id: `pane-${current.panes.length + 1}`, tabs: [], active: null }] });
  }, []);

  const renderView = useCallback((view: WorkbenchView, active: boolean) => {
    if (view === "notifications") return <NotificationListView />;
    if (view === "files") return remoteHost
      ? <div style={{ height: "100%", display: "grid", placeItems: "center", padding: 20, color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center" }}>{t("hosts.notAvailableRemote")}</div>
      : files;
    if (view === "agents") return agents;
    if (view === "worktrees") return worktrees;
    if (view === "git") return remoteHost
      ? <div style={{ height: "100%", display: "grid", placeItems: "center", padding: 20, color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center" }}>{t("hosts.notAvailableRemote")}</div>
      : cwd && onOpenFile ? <GitChangesPanel key={`${hostId ?? LOCAL_HOST_ID}:${sourceSessionId ?? ""}:${cwd}`} cwd={cwd} hostId={hostId ?? LOCAL_HOST_ID} sourceSessionId={sourceSessionId} active={active} onOpenFile={onOpenFile} /> : <div style={{ height: "100%", display: "grid", placeItems: "center", padding: 20, color: "var(--text-dim)", fontSize: "calc(12px * var(--ui-font-scale-lg, 1))", textAlign: "center" }}>Select a workspace first.</div>;
    if (view === "sidechat") return <SideChatView cwd={cwd} />;
    if (view === "memory") return <MemoryPanel cwd={cwd} />;
    if (view === "connection") return connection ? connection(active) : null;
    return <BrowserView />;
  }, [agents, connection, cwd, hostId, files, onOpenFile, remoteHost, sourceSessionId, t, worktrees]);

  // The Notifications entry belongs to the top-bar bell on desktop (upstream 351237d7);
  // the Connection entry belongs to this browser's diagnostics setting.
  const actions = useMemo(() => (["notifications", "files", "agents", "git", "worktrees", "sidechat", "browser", "memory", "connection"] as WorkbenchView[]).filter((view) => (isMobile || view !== "notifications") && (connectionEnabled || view !== "connection")), [connectionEnabled, isMobile]);
  const emptyActions = actions;

  const updateMenuPosition = useCallback(() => {
    const rect = plusRef.current?.getBoundingClientRect();
    if (!rect) return;
    // Fixed positioning follows the exact clicked button while the clamps
    // keep the menu reachable at the viewport edges.
    const menuWidth = 166;
    const menuHeight = 224;
    setMenuPosition({
      left: Math.max(6, Math.min(rect.left, window.innerWidth - menuWidth - 6)),
      top: Math.max(6, Math.min(rect.bottom + 4, window.innerHeight - menuHeight - 6)),
    });
  }, []);
  const toggleMenu = useCallback(() => {
    setMenuOpen((current) => {
      const next = !current;
      if (next) updateMenuPosition();
      return next;
    });
  }, [updateMenuPosition]);

  useEffect(() => {
    if (!menuOpen) return;
    const reposition = () => updateMenuPosition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [menuOpen, updateMenuPosition]);

  // Keep the small plus menu attached to the button that opened it and close
  // it on an outside click/Escape.  This avoids a detached, screen-centred
  // popup when the right rail is resized or animated.
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (plusRef.current?.contains(target)) return;
      if ((target as Element).closest("[data-right-workbench-menu]")) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenuOpen(false);
        plusRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);
  const anyTabs = layout.panes.some((pane) => pane.tabs.length > 0);
  if (!anyTabs) {
    return (
      <div data-testid="right-workbench-empty" style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 24, background: "var(--bg)", color: "var(--text-muted)" }}>
        <div style={{ width: "min(390px, 100%)", textAlign: "center" }}>
          <div style={{ width: 42, height: 42, margin: "0 auto 12px", display: "grid", placeItems: "center", borderRadius: 14, background: "var(--bg-selected)", color: "var(--accent)" }}><Columns2 size={20} aria-hidden="true" /></div>
          <h2 style={{ margin: "0 0 6px", fontSize: "calc(16px * var(--ui-font-scale-lg, 1))", color: "var(--text)", fontWeight: 650 }}>{t("rightWorkbench.emptyTitle") === "rightWorkbench.emptyTitle" ? "Open a workspace" : t("rightWorkbench.emptyTitle")}</h2>
          <p style={{ margin: "0 0 18px", fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))", lineHeight: 1.55 }}>{t("rightWorkbench.emptyHint") === "rightWorkbench.emptyHint" ? "Pick an entry to open a workspace here; add a top/bottom split when needed." : t("rightWorkbench.emptyHint")}</p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 8, textAlign: "left" }}>
            {emptyActions.map((view) => { const meta = VIEW_META[view]; const Icon = meta.icon; return <button key={view} type="button" onClick={() => openView(view)} style={{ display: "flex", alignItems: "center", gap: 9, minHeight: 52, padding: "9px 10px", border: "1px solid var(--border)", borderRadius: "var(--radius-card)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", textAlign: "left", transition: "border-color var(--dur-fast) var(--ease-out-warm), transform var(--dur-fast) var(--ease-out-warm)" }}><Icon size={17} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" /><span><strong style={{ display: "block", fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))" }}>{labelFor(t, view)}</strong><small style={{ display: "block", marginTop: 2, color: "var(--text-dim)", fontSize: "calc(10px * var(--ui-font-scale-sm, 1))" }}>{descFor(t, view)}</small></span></button>; })}
          </div>
        </div>
      </div>
    );
  }

  const openTabs = layout.panes.flatMap((pane) => pane.tabs.map((view) => ({ view, paneId: pane.id })));
  return <div data-testid="right-workbench" style={{ height: "100%", minHeight: 0, display: "flex", flexDirection: "column", background: "var(--bg)" }}>
    <div style={{ position: "relative", display: "flex", alignItems: "center", gap: 3, minHeight: 34, padding: "3px 5px", borderBottom: "1px solid var(--border)", background: "var(--bg-panel)", flexShrink: 0, overflow: "hidden" }}>
      <Tooltip content={t("rightWorkbench.addTab") === "rightWorkbench.addTab" ? "Add a tab" : t("rightWorkbench.addTab")}>
        <button ref={plusRef} type="button" onClick={toggleMenu} aria-label={t("rightWorkbench.addTab") === "rightWorkbench.addTab" ? "Add a tab" : t("rightWorkbench.addTab")} aria-expanded={menuOpen} style={{ display: "grid", placeItems: "center", width: 26, height: 26, flexShrink: 0, border: 0, borderRadius: 5, background: menuOpen ? "var(--bg-selected)" : "transparent", color: menuOpen ? "var(--accent)" : "var(--text-muted)", cursor: "pointer" }}><Plus size={15} aria-hidden="true" /></button>
      </Tooltip>
      <div role="tablist" aria-label="Open workspaces" style={{ display: "flex", alignItems: "center", gap: 2, minWidth: 0, flex: 1, overflowX: "auto" }}>
        {openTabs.map(({ view, paneId }) => { const meta = VIEW_META[view]; const Icon = meta.icon; const tabLabel = labelFor(t, view); const active = layout.panes.find((pane) => pane.id === paneId)?.active === view; const tabTitle = view === "notifications" && unreadNotifications > 0 ? t("appShell.notificationsUnreadCount", { count: unreadNotifications }) : tabLabel; return <div key={view} role="presentation" style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0, borderBottom: active ? "2px solid var(--accent)" : "2px solid transparent", borderRadius: 5 }}><Tooltip content={tabTitle}>
          <button type="button" role="tab" aria-selected={active} onClick={() => setLayout((current) => ({ ...current, panes: current.panes.map((pane) => pane.id === paneId ? { ...pane, active: view } : pane) }))} style={{ display: "inline-flex", alignItems: "center", gap: 5, height: 25, padding: "0 6px", border: 0, background: "transparent", color: active ? "var(--text)" : "var(--text-muted)", cursor: "pointer", fontSize: "calc(10.5px * var(--ui-font-scale-sm, 1))", whiteSpace: "nowrap" }}><Icon size={12} aria-hidden="true" />{tabLabel}{view === "notifications" && unreadNotifications > 0 && <span aria-hidden="true" style={{ fontFamily: "var(--font-mono)", fontSize: "calc(9.5px * var(--ui-font-scale-sm, 1))", color: active ? "var(--accent)" : "var(--text-dim)", padding: "0 4px", borderRadius: 6, background: "var(--bg-subtle)" }}>{unreadNotifications > 99 ? "99+" : unreadNotifications}</span>}</button>
        </Tooltip><Tooltip content={(t("rightWorkbench.close") === "rightWorkbench.close" ? "Close" : t("rightWorkbench.close")) + " " + tabLabel}>
          <button type="button" onClick={() => closeView(paneId, view)} aria-label={(t("rightWorkbench.close") === "rightWorkbench.close" ? "Close" : t("rightWorkbench.close")) + " " + tabLabel} style={{ display: "grid", placeItems: "center", width: 18, height: 18, padding: 0, border: 0, borderRadius: 4, background: "transparent", color: "var(--text-dim)", cursor: "pointer" }}><X size={10} aria-hidden="true" /></button>
        </Tooltip></div>; })}
      </div>
      <Tooltip content={t("rightWorkbench.split") === "rightWorkbench.split" ? "Add a top/bottom split" : t("rightWorkbench.split")}>
        <button
        type="button"
        data-testid="right-workbench-split"
        onClick={splitPane}
        aria-label={t("rightWorkbench.split") === "rightWorkbench.split" ? "Add a top/bottom split" : t("rightWorkbench.split")}
        disabled={layout.panes.length >= 2}
        style={{ display: "grid", placeItems: "center", width: 24, height: 24, flexShrink: 0, border: 0, borderRadius: 5, background: "transparent", color: "var(--text-muted)", cursor: layout.panes.length >= 2 ? "not-allowed" : "pointer", opacity: layout.panes.length >= 2 ? 0.4 : 1 }}
      >
        <Split size={14} aria-hidden="true" />
      </button>
      </Tooltip>
      {menuOpen && <div data-right-workbench-menu role="menu" style={{ position: "fixed", left: menuPosition.left, top: menuPosition.top, zIndex: 1000, minWidth: 150, padding: 5, border: "1px solid var(--border)", borderRadius: "var(--radius-card)", background: "var(--bg-panel)", boxShadow: "var(--shadow-pop)" }}>{actions.map((view) => { const Icon = VIEW_META[view].icon; return <Tooltip key={view} content={labelFor(t, view)}>
        <button type="button" role="menuitem" onClick={() => { openView(view); setMenuOpen(false); }} style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "7px 8px", border: 0, borderRadius: 5, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: "calc(11.5px * var(--ui-font-scale-sm, 1))" }}><Icon size={14} style={{ color: "var(--accent)" }} aria-hidden="true" />{labelFor(t, view)}</button>
      </Tooltip>; })}</div>}
    </div>
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      {layout.panes.map((pane, index) => <div key={pane.id} style={{ position: "relative", minWidth: 0, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column", flex: index === 0 && layout.panes.length > 1 ? `0 0 ${layout.split}%` : 1 }}>
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden", position: "relative" }}>
          {pane.tabs.map((view) => (
            <div key={view} role="tabpanel" aria-label={labelFor(t, view)} aria-hidden={pane.active !== view} style={{ position: "absolute", inset: 0, visibility: pane.active === view ? "visible" : "hidden", pointerEvents: pane.active === view ? "auto" : "none", opacity: pane.active === view ? 1 : 0, transition: "opacity var(--dur-fast) var(--ease-out-warm)" }}>
              {renderView(view, pane.active === view)}
            </div>
          ))}
          {!pane.active && <div style={{ height: "100%", display: "grid", placeItems: "center", color: "var(--text-dim)", fontSize: "calc(11px * var(--ui-font-scale-sm, 1))", padding: 16, textAlign: "center" }}>Click the + above to add a workspace</div>}
        </div>
        {layout.panes.length > 1 && index === 0 && <div role="separator" aria-orientation="horizontal" aria-label="top/bottom split" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 1, background: "var(--border)", zIndex: 3 }} />}
      </div>)}
    </div>
  </div>;
}
