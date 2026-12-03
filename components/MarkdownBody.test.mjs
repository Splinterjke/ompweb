import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const { MarkdownBody } = await import("./MarkdownBody.tsx");
const { normalizeDisplayMath, loadMathMarkdownPlugins } = await import("../lib/markdown.ts");
const { GithubRepoContext } = await import("../lib/github-refs.ts");
const { renderedTextNodes } = await import("../lib/session-match-listing.ts");

function renderMarkdown(markdown) {
  return renderToStaticMarkup(
    React.createElement(MarkdownBody, {
      cwd: "/home/me/project",
      onOpenFile() {},
    }, markdown),
  );
}

test("opens non-file markdown links in a safe new tab", () => {
  const html = renderMarkdown("[docs](https://example.com/docs)");

  assert.match(
    html,
    /<a (?=[^>]*href="https:\/\/example\.com\/docs")(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")[^>]*>docs<\/a>/,
  );
  assert.doesNotMatch(html, /\snode=/);
});

test("keeps local file markdown links in the app", () => {
  const html = renderMarkdown("[file](components/MarkdownBody.tsx)");

  assert.match(html, /<a href="components\/MarkdownBody\.tsx">file<\/a>/);
  assert.doesNotMatch(html, /target=|rel=|\snode=/);
});

test("renders math as plain text until the lazy KaTeX pipeline loads", () => {
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.doesNotMatch(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("renders LaTeX parenthesis delimiters as inline math", async () => {
  await loadMathMarkdownPlugins();
  const html = renderMarkdown(String.raw`射线为 \(r_c = K^{-1}p\)。`);

  assert.match(html, /class="katex"/);
  assert.match(html, /r_c/);
});

test("keeps dollar amounts literal while $x$ stays math", async () => {
  await loadMathMarkdownPlugins();
  const katexCount = (html) => html.match(/class="katex"/g)?.length ?? 0;
  const literal = [
    ["Costs $5 and $10, or $ 3 $ each.", /Costs \$5 and \$10, or \$ 3 \$ each\./],
    ["De R$5,00 por R$ 10 e US$3.", /De R\$5,00 por R\$ 10 e US\$3\./],
    ["Total: **$5** or **$10**", /<strong>\$5<\/strong> or <strong>\$10<\/strong>/],
    ["> costs $5 and\n> then $10 ok", /costs \$5 and\nthen \$10 ok/],
    ["`$a$` and $x$5", /<code[^>]*>\$a\$<\/code> and \$x\$5/],
    ["open https://x.com/?q=$HOME and $5", /href="https:\/\/x\.com\/\?q=\$HOME"[^>]*>https:\/\/x\.com\/\?q=\$HOME<\/a> and \$5/],
    ["Price $5<br>and $6", /Price \$5<br\/?>and \$6/],
    ["<b>Note:</b> costs $5 and $10", /<b>Note:<\/b> costs \$5 and \$10/],
    [">     echo $HOME", /<code[^>]*>echo \$HOME\n?<\/code>/],
    ["<div>\nPrice $5 and $6\n</div>", /<div>\nPrice \$5 and \$6\n<\/div>/],
  ];
  for (const [markdown, expected] of literal) {
    const html = renderMarkdown(markdown);
    assert.equal(katexCount(html), 0, markdown);
    assert.match(html, expected, markdown);
  }

  assert.equal(katexCount(renderMarkdown("Let $x^2$ and $y$ be $3.")), 2);
  assert.equal(katexCount(renderMarkdown("price is $5, then $x$ later")), 1);
  assert.equal(katexCount(renderMarkdown("设$x$为实数，$y$也是")), 2);
  assert.equal(katexCount(renderMarkdown(String.raw`see $\text{https://example.com}$ and $a +` + "\n" + "b$")), 2);
  assert.equal(katexCount(renderMarkdown(String.raw`\( x + y \) and \(x\)2`)), 2);
  assert.deepEqual(renderedTextNodes("Costs $5 and $10 each"), ["Costs $5 and $10 each"]);
});

test("renders paired LaTeX bracket delimiters as display math", async () => {
  await loadMathMarkdownPlugins();
  const html = renderMarkdown(String.raw`\[
P(\lambda)=o_b+\lambda r_b
\]`);
  const oneLineHtml = renderMarkdown(String.raw`\[P(\lambda)=o_b+\lambda r_b\]`);

  assert.match(html, /class="katex-display"/);
  assert.match(html, /lambda/);
  assert.match(oneLineHtml, /class="katex-display"/);
});

test("leaves an unmatched LaTeX bracket delimiter unchanged", () => {
  const markdown = String.raw`before
\[
x + y
after`;

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside Markdown code", () => {
  const markdown = "    \\(indented\\)\n\n`code\n\\(inline\\)`\n\n```text\n\\[\nfenced\n\\]\n```";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize LaTeX delimiters inside raw HTML code", () => {
  const markdown = "<code>\\(inline\\)</code>\n\n<pre>\n\\(block\\)\n</pre>";

  assert.equal(normalizeDisplayMath(markdown), markdown);
});

test("does not normalize escaped delimiters or link destinations", () => {
  const escaped = String.raw`Literal: \\(x+y\\).`;
  const link = String.raw`[docs](https://example.com/\(manual\))`;

  assert.equal(normalizeDisplayMath(escaped), escaped);
  assert.equal(normalizeDisplayMath(link), link);
});

function renderWithRepo(markdown, repo) {
  return renderToStaticMarkup(
    React.createElement(GithubRepoContext.Provider, { value: repo }, React.createElement(MarkdownBody, null, markdown)),
  );
}

test("links bare #N to the session repository and owner/repo#N to its own", () => {
  const html = renderWithRepo("On PR #3460 (see can1357/oh-my-pi#12130).", "ompweb-dev/ompweb");

  assert.match(html, /<a href="https:\/\/github\.com\/ompweb-dev\/ompweb\/issues\/3460"[^>]*>#3460<\/a>/);
  assert.match(html, /<a href="https:\/\/github\.com\/can1357\/oh-my-pi\/issues\/12130"[^>]*>can1357\/oh-my-pi#12130<\/a>/);
});

test("leaves bare #N plain without a repository but still links owner/repo#N", () => {
  const html = renderWithRepo("#12 and a/b#7", null);

  assert.doesNotMatch(html, /issues\/12/);
  assert.match(html, /href="https:\/\/github\.com\/a\/b\/issues\/7"/);
});

test("does not link references in code, existing links, or glued to words and paths", () => {
  const html = renderWithRepo("`#1` [see #2](https://x.test) C#3 file.ts#4 a/b/c#5 #6x #0 https://x.test/p#7", "o/r");

  assert.doesNotMatch(html, /github\.com/);
});

test("does not leak react-markdown node metadata onto inline code", () => {
  const html = renderMarkdown("Run `npm test` or [`docs`](https://example.com).");

  assert.match(html, /<code class="markdown-inline-code">npm test<\/code>/);
  assert.doesNotMatch(html, /\snode=/);
});

test("returns exact input reference when no math syntax is present and preserves pre blocks with math-like text", () => {
  const plain = "Hello world\nThis has no math syntax at all.\n";
  assert.strictEqual(normalizeDisplayMath(plain), plain);

  const preWithMathLike = "<pre>\n$$x = y$$\n\\[z = w\\]\n\\(a = b\\)\n</pre>";
  assert.equal(normalizeDisplayMath(preWithMathLike), preWithMathLike);
});

const NUMERIC_TABLE = "| Item | Tokens |\n| ---- | ------ |\n| A    | 8k tok |\n| B    | 2k tok |\n";

test("renders a numeric table as an accessible chart when autoCharts is on", () => {
  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, { cwd: "/home/me/project", onOpenFile() {}, autoCharts: true, isStreaming: false }, NUMERIC_TABLE),
  );

  assert.match(html, /data-table-chart/);
  assert.match(html, /class="markdown-table-wrap"/, "the source table stays visible under the chart");
});

test("keeps charts off while streaming the same numeric table", () => {
  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, { cwd: "/home/me/project", onOpenFile() {}, autoCharts: true, isStreaming: true }, NUMERIC_TABLE),
  );

  assert.doesNotMatch(html, /data-table-chart/);
  assert.match(html, /class="markdown-table-wrap"/);
});
