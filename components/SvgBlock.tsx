"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { Tooltip } from "./ui/primitives";
import { useI18n } from "@/lib/i18n";
import { CodeBlock } from "./MermaidBlock";
import { ZoomDialog } from "./ZoomDialog";

interface SvgBlockProps {
  code: string;
  isStreaming?: boolean;
  defaultPreview?: boolean;
}

// omp/ompweb theme variable aliases. The TUI-facing svg conventions use
// --fg / --muted / --surface / --c1..--c6, which do not exist in the web
// theme; without aliases those fills resolve to nothing and the drawing
// turns black on a dark background. --c1..--c6 map to status colours as an
// approximation (#421).
const SVG_THEME_ALIASES: Record<string, string> = {
  "--fg": "var(--text)",
  "--muted": "var(--text-muted)",
  "--surface": "var(--bg-panel)",
  "--c1": "var(--accent)",
  "--c2": "var(--status-success)",
  "--c3": "var(--status-warning)",
  "--c4": "var(--status-error)",
  "--c5": "var(--status-modified)",
  "--c6": "var(--status-renamed)",
};

// script and foreignObject can run code or embed foreign content; style is
// stripped too — inline SVG CSS applies to the whole document, so a <style>
// block inside a fence could restyle the app. The reference implementation
// in #421 leaves <style> in place; this PR removes it.
const UNSAFE_TAGS = ["script", "foreignObject", "style"];
// Block every data: URI, not just data:text/html: a <use> or <image> can
// reference data:image/svg+xml,<svg><script>…</script></svg> and the browser
// parses and executes the nested SVG's scripts. vbscript: is dead in modern
// browsers but still honored by some embedded WebViews — block it too.
const UNSAFE_HREF = /^\s*(javascript|vbscript|data:)/i;
const UNSAFE_ATTRIBUTE = /^on/i;
// A style attribute can smuggle code through url(javascript:…) or the legacy
// IE expression(…); match inside url(…) rather than at the value start,
// since the URL sits after a property name (background: url(…)).
const UNSAFE_STYLE = /expression\s*\(|url\s*\(\s*['"]?\s*(javascript|vbscript|data):/i;

function sanitizeSvg(root: Element): void {
  for (const tag of UNSAFE_TAGS) {
    for (const el of root.querySelectorAll(tag)) el.remove();
  }
  // querySelectorAll("*") covers descendants only — the root itself can also
  // carry an on* handler or a javascript: href, so sweep it too.
  for (const el of [root, ...root.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      if (UNSAFE_ATTRIBUTE.test(attr.name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (/^(href|xlink:href)$/i.test(attr.name) && UNSAFE_HREF.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
      if (/^style$/i.test(attr.name) && UNSAFE_STYLE.test(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  }
}

/**
 * Parse + sanitize an SVG fence into embeddable markup, or null when the
 * source is not a well-formed `<svg>` document (malformed input, or a fence
 * still streaming half-written markup). Pure except for DOMParser /
 * XMLSerializer, so tests drive it directly.
 */
export function parseSvgMarkup(code: string): string | null {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(code, "image/svg+xml");
  } catch {
    return null;
  }
  if (doc.querySelector("parsererror")) return null;
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg") return null;
  sanitizeSvg(root);
  const style = root.getAttribute("style");
  root.setAttribute("style", `${style ? `${style};` : ""}max-width:100%;height:auto`);
  if (!root.hasAttribute("fill")) root.setAttribute("fill", "currentColor");
  if (!root.hasAttribute("xmlns")) root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  return new XMLSerializer().serializeToString(root);
}

/** Strip an XML prologue / leading comments and require an `<svg>` root. */
export function svgRootMarkup(code: string): string | null {
  let text = code.trim();
  for (;;) {
    if (text.startsWith("<?xml")) {
      const end = text.indexOf("?>");
      if (end < 0) return null;
      text = text.slice(end + 2).trim();
      continue;
    }
    if (text.startsWith("<!--")) {
      const end = text.indexOf("-->");
      if (end < 0) return null;
      text = text.slice(end + 3).trim();
      continue;
    }
    break;
  }
  return /^<svg(\s|>)/i.test(text) ? text : null;
}

/** The sanitized markup, inline so ompweb theme variables resolve (#421). */
function SvgImage({ markup }: { markup: string }) {
  return (
    <div
      className="markdown-svg-block"
      style={{
        ...SVG_THEME_ALIASES,
        color: "var(--text)",
        display: "flex",
        justifyContent: "center",
        overflow: "auto",
        padding: "4px 0",
      } as CSSProperties}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

/**
 * SVG code fence with an image preview, mirroring MermaidBlock's
 * source/preview toggle. The preview embeds the sanitized markup inline so
 * theme variables resolve; `sanitizeSvg` removes every active payload
 * (scripts, event handlers, foreignObject, <style>, dangerous hrefs and
 * style urls), so agent-generated markup stays inert.
 */
export function SvgBlock({ code, isStreaming, defaultPreview = false }: SvgBlockProps) {
  const { t } = useI18n();
  const [showPreview, setShowPreview] = useState(defaultPreview);
  const [zoomOpen, setZoomOpen] = useState(false);
  const previewVisible = showPreview && !isStreaming;

  // parseSvgMarkup returns null for malformed input — including a fence still
  // receiving streamed markup — and the source view carries it meanwhile.
  const markup = useMemo(() => (previewVisible ? parseSvgMarkup(code) : null), [code, previewVisible]);

  const previewButton = (
    <Tooltip content={isStreaming ? t("svgBlock.previewAfterStreaming") : (previewVisible ? t("svgBlock.showSourceTitle") : t("svgBlock.previewTitle"))}>
      <button
        type="button"
        onClick={() => setShowPreview((v) => !v)}
        disabled={isStreaming}
        aria-label={isStreaming ? t("svgBlock.previewAfterStreaming") : (previewVisible ? t("svgBlock.showSourceTitle") : t("svgBlock.previewTitle"))}
        className={["markdown-code-action", previewVisible ? "is-active" : ""].filter(Boolean).join(" ")}
      >
        {previewVisible ? t("svgBlock.source") : t("svgBlock.preview")}
      </button>
    </Tooltip>
  );

  if (!previewVisible) {
    return <CodeBlock code={code} lang="svg" headerAction={previewButton} isStreaming={isStreaming} />;
  }

  const body = markup === null ? (
    <div className="mermaid-block mermaid-block-error">
      <span>{t("svgBlock.invalidSvg")}</span>
    </div>
  ) : (
    <>
      {!zoomOpen && (
        <Tooltip content={t("svgBlock.openViewer")}>
          <button
            type="button"
            className="mermaid-block mermaid-preview-button"
            aria-label={t("svgBlock.openViewer")}
            onClick={() => setZoomOpen(true)}
          >
            <SvgImage markup={markup} />
          </button>
        </Tooltip>
      )}
      {zoomOpen && (
        <ZoomDialog
          ariaLabel={t("svgBlock.viewerLabel")}
          title={t("svgBlock.diagramTitle")}
          onClose={() => setZoomOpen(false)}
        >
          <SvgImage markup={markup} />
        </ZoomDialog>
      )}
    </>
  );

  return (
    <div className="markdown-code-block">
      <div className="markdown-code-header">
        <span className="markdown-code-lang">svg</span>
        {previewButton}
      </div>
      {body}
    </div>
  );
}
