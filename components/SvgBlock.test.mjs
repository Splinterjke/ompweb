import "../tests/setup-dom.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

// SvgBlock parses at render time with the browser globals; jsdom provides
// them on window, so expose them before importing the component.
globalThis.DOMParser = window.DOMParser;
globalThis.XMLSerializer = window.XMLSerializer;

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const { SvgBlock, svgRootMarkup, parseSvgMarkup } = await jiti.import("./SvgBlock.tsx");
const { markdownCodeRenderer } = await jiti.import("./MarkdownCode.tsx");

const svgSrc = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>`;

const validSvg = `<svg viewBox="0 0 420 90" font-family="system-ui, sans-serif">
  <text x="0" y="18" font-size="13" fill="var(--muted)">svg block renders inline</text>
  <rect x="0" y="30" width="400" height="46" rx="6" fill="none" stroke="var(--border)"/>
</svg>`;

test("svgRootMarkup requires an <svg> root, tolerating prologue and comments", () => {
  assert.ok(svgRootMarkup(svgSrc));
  assert.ok(svgRootMarkup(`<?xml version="1.0"?>\n<!-- note -->\n${svgSrc}\n`));
  assert.equal(svgRootMarkup("<html></html>"), null);
  assert.equal(svgRootMarkup("<svgrect/>"), null);
  assert.equal(svgRootMarkup(""), null);
});

test("parseSvgMarkup keeps a valid svg and normalizes its root", () => {
  const markup = parseSvgMarkup(validSvg);
  assert.match(markup, /<svg[^>]*viewBox="0 0 420 90"/);
  assert.match(markup, /max-width:100%;height:auto/);
  assert.match(markup, /fill="currentColor"/);
  assert.match(markup, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  // Theme-variable fills survive sanitization.
  assert.match(markup, /fill="var\(--muted\)"/);
});

test("parseSvgMarkup strips script, event handlers, foreignObject, style and javascript hrefs", () => {
  const markup = parseSvgMarkup(`<svg viewBox="0 0 10 10" onload="alert(1)" xmlns:xlink="http://www.w3.org/1999/xlink">
    <script>alert(2)</script>
    <style>rect { fill: red; }</style>
    <foreignObject><div>evil</div></foreignObject>
    <a href="javascript:alert(3)"><text>x</text></a>
    <a xlink:href="data:text/html,&lt;script&gt;alert(4)&lt;/script&gt;"><text>y</text></a>
    <rect width="10" height="10" />
  </svg>`);
  assert.doesNotMatch(markup, /<script/);
  assert.doesNotMatch(markup, /onload/);
  assert.doesNotMatch(markup, /foreignObject/);
  assert.doesNotMatch(markup, /<style/);
  assert.doesNotMatch(markup, /javascript:/);
  assert.doesNotMatch(markup, /data:text\/html/);
  assert.match(markup, /<rect/);
});

test("parseSvgMarkup blocks data: svg hrefs, vbscript: hrefs and dangerous style urls", () => {
  const markup = parseSvgMarkup(`<svg viewBox="0 0 10 10" xmlns:xlink="http://www.w3.org/1999/xlink">
    <use xlink:href="data:image/svg+xml,&lt;svg&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;/svg&gt;" />
    <image href="data:image/svg+xml,&lt;svg&gt;&lt;script&gt;alert(2)&lt;/script&gt;&lt;/svg&gt;" />
    <a href="vbscript:alert(3)"><text>x</text></a>
    <rect width="10" height="10" style="background: url('javascript:alert(4)')" />
    <circle r="5" style="width: expression(alert(5))" />
    <ellipse rx="5" ry="5" style="fill: red" />
  </svg>`);
  assert.doesNotMatch(markup, /data:image\/svg\+xml/);
  assert.doesNotMatch(markup, /vbscript:/);
  assert.doesNotMatch(markup, /javascript:/);
  assert.doesNotMatch(markup, /expression\(/);
  // The elements survive with the dangerous attributes removed…
  assert.match(markup, /<use/);
  assert.match(markup, /<image/);
  assert.match(markup, /<rect/);
  assert.match(markup, /<circle/);
  // …while a benign style attribute is kept.
  assert.match(markup, /fill: red/);
});

test("parseSvgMarkup keeps an explicit root fill instead of forcing currentColor", () => {
  const markup = parseSvgMarkup(`<svg viewBox="0 0 10 10" fill="red"><rect width="10" height="10" /></svg>`);
  assert.match(markup, /fill="red"/);
  assert.doesNotMatch(markup, /fill="currentColor"/);
});

test("parseSvgMarkup returns null for malformed markup and non-svg roots", () => {
  assert.equal(parseSvgMarkup(`<svg viewBox="0 0 10 10"><rect`), null);
  assert.equal(parseSvgMarkup(`<html><body>not svg</body></html>`), null);
  assert.equal(parseSvgMarkup(``), null);
});

test("SvgBlock renders source by default", () => {
  const html = renderToStaticMarkup(
    React.createElement(SvgBlock, { code: svgSrc }),
  );

  // en.json is assembled from locale parts; before assembly the key renders as-is.
  assert.match(html, />(Preview|svgBlock\.preview)</);
  assert.doesNotMatch(html, /data:image\/svg\+xml/);
  assert.doesNotMatch(html, /markdown-svg-block/);
});

test("SvgBlock preview renders the sanitized markup inline with theme aliases", () => {
  const html = renderToStaticMarkup(
    React.createElement(SvgBlock, { code: validSvg, defaultPreview: true }),
  );

  assert.match(html, /markdown-svg-block/);
  assert.match(html, /<svg[^>]*viewBox="0 0 420 90"/);
  assert.match(html, /--muted:var\(--text-muted\)/);
  // Inline embedding replaces the old data-URI <img> rendering.
  assert.doesNotMatch(html, /data:image\/svg\+xml/);
});

test("SvgBlock preview strips active content from the markup", () => {
  const html = renderToStaticMarkup(
    React.createElement(SvgBlock, {
      code: `<svg viewBox="0 0 10 10"><script>alert(1)</script><rect onload="alert(2)" width="10" height="10" /></svg>`,
      defaultPreview: true,
    }),
  );
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /onload/);
  assert.match(html, /<rect/);
});

test("SvgBlock preview keeps a UTF-8 payload", () => {
  const code = `<svg xmlns="http://www.w3.org/2000/svg"><text>日本語</text></svg>`;
  const html = renderToStaticMarkup(
    React.createElement(SvgBlock, { code, defaultPreview: true }),
  );
  assert.match(html, /日本語/);
  assert.match(html, /<svg/);
});

test("SvgBlock with isStreaming falls back to source view", () => {
  const html = renderToStaticMarkup(
    React.createElement(SvgBlock, { code: svgSrc, isStreaming: true, defaultPreview: true }),
  );
  assert.match(html, /disabled/);
  assert.doesNotMatch(html, /markdown-svg-block/);
});

test("SvgBlock without an svg root shows the invalid marker", () => {
  const html = renderToStaticMarkup(
    React.createElement(SvgBlock, { code: "not svg at all", defaultPreview: true }),
  );
  assert.match(html, /svgBlock\.invalidSvg|Invalid SVG image/);
  assert.doesNotMatch(html, /markdown-svg-block/);
});

test("markdown code renderer dispatches svg to SvgBlock and leaves mermaid and json alone", () => {
  const PreviewCode = markdownCodeRenderer({ defaultPreview: true });
  const svgHtml = renderToStaticMarkup(
    React.createElement(PreviewCode, { className: "language-svg", children: validSvg }),
  );
  assert.match(svgHtml, /markdown-svg-block/);

  const Code = markdownCodeRenderer({});
  const mermaidHtml = renderToStaticMarkup(
    React.createElement(Code, { className: "language-mermaid", children: "graph TD\n  A-->B" }),
  );
  assert.match(mermaidHtml, />(Preview|mermaidBlock\.preview)</);
  assert.doesNotMatch(mermaidHtml, /markdown-svg-block/);

  const jsonHtml = renderToStaticMarkup(
    React.createElement(Code, { className: "language-json", children: `{\n  "a": 1\n}` }),
  );
  assert.match(jsonHtml, /markdown-code-block/);
  assert.match(jsonHtml, />json</);
});
