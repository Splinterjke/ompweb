"use client";

import { Fragment, useEffect, useEffectEvent, useMemo, useReducer, useRef, useState } from "react";
import { ArrowLeft } from "lucide-react";
import { CHAT_COLUMN_MAX_WIDTH } from "@/lib/chat-layout";
import { collectToolResults } from "@/lib/passive-tool-context";
import { useI18n } from "@/lib/i18n";
import { formatCost, formatDuration, formatTokens, fullModel, modelEffort } from "@/lib/subagent-format";
import { MarkdownBody } from "./MarkdownBody";
import { MessageView } from "./MessageView";
import { SubagentStatusIcon } from "./SubagentStatusIcon";
import type { SubagentInfo, SubagentActivityEvent } from "@/lib/subagent-types";
import type { AgentMessage } from "@/lib/types";

interface SubagentMessagesPage {
  sessionFile: string;
  fromByte: number;
  nextByte: number;
  reset?: boolean;
  messages: AgentMessage[];
  totalBytes?: number;
  error?: string;
}

const BLOCK_LABEL_STYLE: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 10,
  fontWeight: 700,
  letterSpacing: 0.4,
  textTransform: "uppercase",
  color: "var(--text-dim)",
};

export function SubagentDetails({ agent, resolvedModel, file }: { agent?: string; resolvedModel?: string; file?: string }) {
  const { t } = useI18n();
  const items = [
    [t("subagentTranscript.agentLabel"), agent],
    [t("subagentTranscript.modelLabel"), fullModel(resolvedModel)],
    [t("subagentTranscript.effortLabel"), modelEffort(resolvedModel)],
    [t("subagentTranscript.fileLabel"), file],
  ].filter((item): item is [string, string] => Boolean(item[1]));
  if (items.length === 0) return null;
  return (
    <dl style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", gap: "2px 10px", margin: "4px 0", fontSize: 11, fontFamily: "var(--font-mono)" }}>
      {items.map(([label, value]) => (
        <Fragment key={label}>
          <dt style={{ color: "var(--text-dim)" }}>{label}</dt>
          <dd style={{ margin: 0, minWidth: 0, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** Recursive renderer for structured completions: string values keep their
 * line breaks (JSON.parse already unescapes them), arrays become bullet
 * lists, nested objects become aligned key/value rows. */
function JsonValue({ value }: { value: unknown }) {
  if (typeof value === "string") {
    return (
      <div style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.55 }}>
        {value}
      </div>
    );
  }
  if (Array.isArray(value)) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
        {value.map((item, i) => (
          <div key={i} style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
            <span style={{ color: "var(--text-dim)", flexShrink: 0 }}>•</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <JsonValue value={item} />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {Object.keys(record).map((key) => (
          <div key={key} style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <span style={{ flex: "0 1 7rem", minWidth: 0, overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 10.5, color: "var(--text-dim)", paddingTop: 2 }}>{key}</span>
            <div style={{ minWidth: 0, flex: 1 }}>
              <JsonValue value={record[key]} />
            </div>
          </div>
        ))}
      </div>
    );
  }
  return <span style={{ color: "var(--text-muted)", fontSize: 12 }}>{String(value)}</span>;
}

/** The subagent's assignment, rendered as markdown. Exported for SSR tests. */
export function TaskBlock({ task, sourceSessionId }: { task: string; sourceSessionId?: string | null }) {
  const { t } = useI18n();
  if (!task) return null;
  return (
    <section style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-subtle)", padding: "10px 12px" }}>
      <h2 style={BLOCK_LABEL_STYLE}>{t("subagentTranscript.taskLabel")}</h2>
      <div style={{ marginTop: 6 }}>
        <MarkdownBody className="markdown-subagent-text" sourceSessionId={sourceSessionId}>{task}</MarkdownBody>
      </div>
    </section>
  );
}

/** The subagent's final output (`<id>.md`). Exported for SSR tests. */
export function CompletionBlock({ completion, truncated, sourceSessionId }: { completion: string | null; truncated: boolean; sourceSessionId?: string | null }) {
  const { t } = useI18n();
  let parsed: Record<string, unknown> | null = null;
  if (completion) {
    try {
      const candidate = JSON.parse(completion) as unknown;
      if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }
  const keys = parsed ? Object.keys(parsed) : [];
  const singleText = parsed && keys.length === 1 && typeof parsed[keys[0]] === "string" ? parsed[keys[0]] as string : null;
  return (
    <section style={{ border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", padding: "10px 12px" }}>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <h2 style={BLOCK_LABEL_STYLE}>{t("subagentTranscript.resultLabel")}</h2>
        {truncated && <span style={{ fontSize: 10.5, color: "var(--text-dim)" }}>{t("subagentTranscript.completionTruncated")}</span>}
      </div>
      {singleText ? (
        <div style={{ marginTop: 6, whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.55 }}>
          {singleText}
        </div>
      ) : parsed ? (
        <div style={{ marginTop: 6 }}>
          <JsonValue value={parsed} />
        </div>
      ) : completion ? (
        <div style={{ marginTop: 6 }}>
          <MarkdownBody className="markdown-subagent-text" sourceSessionId={sourceSessionId}>{completion}</MarkdownBody>
        </div>
      ) : (
        <div style={{ marginTop: 6, fontSize: 12, color: "var(--text-dim)", fontStyle: "italic" }}>
          {t("subagentTranscript.noCompletion")}
        </div>
      )}
    </section>
  );
}

function useArtifactRead(version: number, read: (signal: AbortSignal) => Promise<void>) {
  const [request, refresh] = useReducer((n: number) => n + 1, 0);
  const [readVersion, setReadVersion] = useState(version);
  const [loading, setLoading] = useState(true);
  const [settled, setSettled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useEffectEvent(async (signal: AbortSignal) => {
    setReadVersion(version);
    setLoading(true);
    setError(null);
    try {
      await read(signal);
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        setSettled(true);
      }
    }
  });
  useEffect(() => {
    const controller = new AbortController();
    void run(controller.signal);
    return () => controller.abort();
  }, [request]);
  const stale = readVersion !== version;
  useEffect(() => {
    if (!stale || loading) return;
    const timer = setTimeout(refresh, 600);
    return () => clearTimeout(timer);
  }, [stale, loading]);
  return { loading, settled, error, refresh };
}

function transcriptMessage(message: AgentMessage): AgentMessage {
  if (message.role === "assistant" && !Array.isArray(message.content)) {
    return { ...message, content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : [] };
  }
  if (message.role === "user" && typeof message.content !== "string" && !Array.isArray(message.content)) {
    return { ...message, content: "" };
  }
  return message;
}

export function SubagentTranscript({ subagent, sessionId, parentTitle, transcriptVersion, events, onBack, toolCallsDefaultCollapsed, expandThinkingByDefault, hideThinking }: {
  subagent: SubagentInfo;
  sessionId: string;
  parentTitle: string;
  transcriptVersion: number;
  events?: SubagentActivityEvent[];
  onBack: () => void;
  toolCallsDefaultCollapsed?: boolean;
  expandThinkingByDefault?: boolean;
  hideThinking?: boolean;
}) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subagent.id)}`;
  const [output, setOutput] = useState<{ completion: string | null; truncated: boolean }>({ completion: null, truncated: false });
  const completion = useArtifactRead(transcriptVersion, async (signal) => {
    const res = await fetch(`${url}?mode=completion`, { signal });
    if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
    const next = res.status === 404 ? null : await res.json() as { completion?: string | null; truncated?: boolean };
    if (!signal.aborted) setOutput({ completion: next?.completion ?? null, truncated: Boolean(next?.truncated) });
  });

  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [page, setPage] = useState<Pick<SubagentMessagesPage, "nextByte" | "sessionFile"> & { hasMore: boolean }>();
  const transcript = useArtifactRead(transcriptVersion, async (signal) => {
    const res = await fetch(`${url}?fromByte=${page?.nextByte ?? 0}`, { signal });
    if (res.status === 404) return;
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(typeof body?.error === "string" ? body.error : `HTTP ${res.status}`);
    }
    const next = await res.json() as SubagentMessagesPage;
    if (signal.aborted) return;
    if (next.error) throw new Error(next.error);
    if (next.reset || next.messages.length > 0) {
      const rows = next.messages.map(transcriptMessage);
      setMessages((prev) => next.reset || !prev.length ? rows : [...prev, ...rows]);
    }
    const more = typeof next.totalBytes === "number" ? next.nextByte < next.totalBytes : next.messages.length > 0;
    setPage({ sessionFile: next.sessionFile, nextByte: next.nextByte, hasMore: more && next.nextByte > next.fromByte });
  });
  const toolResults = useMemo(() => collectToolResults(messages), [messages]);
  const calls = useMemo(() => {
    const ids = new Set<string>();
    for (const msg of messages) {
      if (msg.role === "assistant") {
        for (const block of msg.content) if (block.type === "toolCall" && block.toolCallId) ids.add(block.toolCallId);
      }
    }
    return ids;
  }, [messages]);
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLParagraphElement>(null);
  const pageEnd = page?.hasMore && !transcript.error ? page.nextByte : null;
  const { loading: pageLoading, refresh: loadPage } = transcript;
  useEffect(() => {
    if (pageEnd === null || pageLoading || !sentinel.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadPage();
    }, { root: scroller.current, rootMargin: "0px 0px 600px 0px" });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [pageEnd, pageLoading, loadPage]);
  const { progress, result } = subagent;
  const live = subagent.source !== "history";
  const tokens = formatTokens(progress?.tokens);
  const meta = [tokens && t("chatWindow.tokensUnit", { count: tokens }), formatCost(progress?.cost), formatDuration(progress?.durationMs)].filter(Boolean).join(" · ");
  const outcomeError = result?.abortReason ?? result?.error;
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={t("subagentTranscript.title")}>
      <header className="shrink-0 border-b border-border px-4 py-2">
        <div className="mx-auto flex w-full min-w-0 items-center gap-2" style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH }}>
          <button type="button" className="settings-back min-w-0" style={{ marginInline: -10 }} aria-label={t("subagentTranscript.back", { title: parentTitle })} onClick={onBack}>
            <ArrowLeft size={14} className="shrink-0" aria-hidden="true" />
            <span className="truncate">{parentTitle}</span>
          </button>
          <span aria-hidden="true" className="text-text-dim">/</span>
          <h1 ref={heading} tabIndex={-1} className="min-w-0 truncate font-mono text-sm font-semibold" style={{ outline: "none" }}>{subagent.id}</h1>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-text-muted">
            <SubagentStatusIcon status={subagent.status} live={live} />
            {t(`chatWindow.subagentState.${subagent.status}`)}
          </span>
        </div>
      </header>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 py-5" data-selection-scope="chat">
        <div className="mx-auto flex w-full min-w-0 flex-col gap-4" style={{ maxWidth: CHAT_COLUMN_MAX_WIDTH, overflowWrap: "anywhere" }}>
          <div className="border-b border-border pb-4">
            {subagent.description && <p className="text-sm">{subagent.description}</p>}
            <SubagentDetails agent={subagent.agent} resolvedModel={progress?.resolvedModel} file={subagent.sessionFile ?? page?.sessionFile} />
            {meta && <p className="font-mono text-xs text-text-dim">{meta}</p>}
            {outcomeError && <p className="text-xs" style={{ color: "var(--status-error)" }}>{outcomeError}</p>}
          </div>
          {(output.completion || completion.settled && !completion.error && subagent.status !== "started") && <CompletionBlock {...output} sourceSessionId={sessionId} />}
          {completion.error && <div role="alert" className="text-xs" style={{ color: "var(--status-error)" }}>
            {completion.error} <button type="button" className="settings-back" onClick={completion.refresh}>{t("chatWindow.retry")}</button>
          </div>}
          {transcript.settled && !messages.some((message) => message.role === "user") && <TaskBlock task={subagent.task ?? subagent.assignment ?? progress?.task ?? ""} sourceSessionId={sessionId} />}
          {messages.map((message, i) => {
            if (message.role !== "toolResult") {
              return <MessageView key={i} message={message} toolResults={toolResults} sessionId={sessionId} showTimestamp prevTimestamp={messages[i - 1]?.timestamp} toolCallsDefaultCollapsed={toolCallsDefaultCollapsed} thinkingDisplayMode={expandThinkingByDefault ? "expanded" : "auto"} hideThinking={hideThinking} />;
            }
            if (calls.has(message.toolCallId)) return null;
            const text = typeof message.content === "string" ? message.content : message.content?.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n");
            return (
              <details key={i} className="text-xs">
                <summary className="cursor-pointer font-mono">{message.toolName ?? t("subagentTranscript.resultLabel")}</summary>
                <pre className="whitespace-pre-wrap">{text || t(message.isError ? "messageView.responseError" : "messageView.noOutput")}</pre>
              </details>
            );
          })}
          {transcript.error && <p role="alert" className="text-xs" style={{ color: "var(--status-error)" }}>{transcript.error}</p>}
          {!messages.length && !transcript.error && transcript.settled && <p className="text-sm text-text-dim">{t("subagentTranscript.noMessages")}</p>}
          {!transcript.settled && <p className="text-xs text-text-dim">{t("subagentTranscript.loading")}</p>}
          {transcript.error && (
            <button type="button" className="settings-back self-start" disabled={transcript.loading} onClick={transcript.refresh}>{t("chatWindow.retry")}</button>
          )}
          {pageEnd !== null && <p ref={sentinel} className="text-xs text-text-dim" style={{ minHeight: 1 }}>{transcript.loading ? t("subagentTranscript.loading") : null}</p>}
          {live && !output.completion && !!events?.length && (
            <ul className="grid gap-1 font-mono text-xs text-text-muted" aria-live="polite">
              {events.slice(-4).map((event, i) => <li key={i} className={event.kind === "tool" ? "text-accent" : undefined}>{event.label}</li>)}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
