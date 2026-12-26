// @vitest-environment happy-dom
/** Markdown rendering, inline file links, and URL/HTML safety guards for Direct Chat answers. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { patchIndex } from "../reply-diff.js";
import { DirectChatMarkdown, safeExternalUrl } from "./markdown.js";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function renderMd(text: string, diff = "", onOpenFile = vi.fn()) {
  const paths = patchIndex(diff);
  await act(async () => {
    root.render(createElement(DirectChatMarkdown, { text, paths, onOpenFile }));
  });
  return { onOpenFile };
}

test("renders headings, lists, GFM tables, nested bold code, and fenced code blocks with Copy", async () => {
  const md = [
    "## Summary",
    "",
    "The total displays **`Total: $NaN`** for `my_var_name`.",
    "",
    "- **Rate:** `0.0825` (8.25%)",
    "- **Source:** [npm registry](https://registry.npmjs.org/vitest/latest)",
    "",
    "| Item | Qty | Total |",
    "|---|---:|---:|",
    "| Mug | 3 | $32.48 |",
    "",
    "```js",
    "export const RATE = 0.0825;",
    "```",
  ].join("\n");

  await renderMd(md);
  expect(host.querySelector("h2")?.textContent).toBe("Summary");
  expect(host.querySelector("strong code")?.textContent).toBe("Total: $NaN");
  // snake_case inside inline code or text is not broken into <em>
  expect(host.querySelector("em")).toBeNull();
  const items = Array.from(host.querySelectorAll("ul li")).map(li => li.textContent);
  expect(items).toEqual(["Rate: 0.0825 (8.25%)", "Source: npm registry"]);
  const link = host.querySelector<HTMLAnchorElement>("a");
  expect(link?.getAttribute("href")).toBe("https://registry.npmjs.org/vitest/latest");
  expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link?.getAttribute("target")).toBe("_blank");
  // GFM table
  const ths = Array.from(host.querySelectorAll("table thead th")).map(th => th.textContent);
  const tds = Array.from(host.querySelectorAll("table tbody td")).map(td => td.textContent);
  expect(ths).toEqual(["Item", "Qty", "Total"]);
  expect(tds).toEqual(["Mug", "3", "$32.48"]);
  // Code block with Copy button from Lead's ReplyBlocks
  expect(host.querySelector("pre.chat-code code")?.textContent).toBe("export const RATE = 0.0825;");
  expect(host.querySelector("button[data-code-copy]")?.textContent).toBe("Copy");
});

test("renders changed files as inline code-style links (never padded buttons) and strips file:// URLs", async () => {
  const diff = [
    "diff --git a/src/checkout/total.js b/src/checkout/total.js",
    "--- a/src/checkout/total.js",
    "+++ b/src/checkout/total.js",
    "@@ -1,3 +1,3 @@",
    "-sum += line.price;",
    "+sum += line.price * line.qty;",
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1,2 @@",
    " # Shop",
    "+Verified.",
  ].join("\n");

  const md = [
    "Tax is in [src/checkout/tax.js](file:///private/var/folders/tmp/src/checkout/tax.js#L2).",
    "Bug fixed in `src/checkout/total.js:7` and [total.js](file:///private/var/folders/tmp/src/checkout/total.js#L7) plus README.md.",
  ].join("\n");

  const { onOpenFile } = await renderMd(md, diff);
  // Zero file: anchors and no leaked local temp path
  expect(host.querySelectorAll("a").length).toBe(0);
  expect(host.textContent).not.toContain("/private/var/folders");
  expect(host.textContent).not.toContain("file://");
  // Unchanged file ref becomes plain inline <code>, changed file refs become inline .dc-file-link buttons
  const fileBtns = Array.from(host.querySelectorAll<HTMLButtonElement>("button.dc-file-link"));
  expect(fileBtns).toHaveLength(3);
  expect(fileBtns[0]?.querySelector("code")?.textContent).toBe("src/checkout/total.js:7");
  expect(fileBtns[2]?.querySelector("code")?.textContent).toBe("README.md");
  expect(fileBtns[0]?.classList.contains("k-btn")).toBe(false);
  await act(async () => { fileBtns[0]!.click(); });
  expect(onOpenFile).toHaveBeenCalledWith("src/checkout/total.js", 0);
});

test("security guard: javascript:, data:, file:, vbscript:, credentials, raw HTML and untrusted images never execute or link", async () => {
  const hostile = [
    "[xss1](javascript:alert(1))",
    "[xss2](JaVaScRiPt:alert(1))",
    "[xss3](   javascript:alert(1))",
    "[xss4](javascript&#58;alert(1))",
    "[data](data:text/html,<script>alert(1)</script>)",
    "[vb](vbscript:msgbox(1))",
    "[local](file:///etc/passwd)",
    "[creds](https://user:pass@evil.test/steal)",
    "![tracker](https://evil.test/pixel.png)",
    "<script>window.__pwned = true</script><img src=x onerror=alert(1)>",
  ].join("\n\n");

  await renderMd(hostile);
  expect(host.querySelectorAll("a")).toHaveLength(0);
  expect(host.querySelectorAll("script")).toHaveLength(0);
  expect(host.querySelectorAll("img")).toHaveLength(0);
  expect(host.textContent).toContain("xss1");
  expect(host.textContent).toContain("local");
  expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
  expect(safeExternalUrl("file:///etc/passwd")).toBeNull();
  expect(safeExternalUrl("data:text/html,hi")).toBeNull();
  expect(safeExternalUrl("https://user:pass@example.com")).toBeNull();
  expect(safeExternalUrl("https://example.com/ok")).toBe("https://example.com/ok");
});

test.each([
  ["nested quotes", ">".repeat(4_000) + " end"],
  ["one long line of quotes", ">".repeat(200_000) + " end"],
  ["unclosed bold", "**a ".repeat(60_000)],
  ["unclosed links", "[".repeat(200_000)],
  ["short lines of unclosed marks", ("*a_b[c~~d ".repeat(400) + "\n").repeat(60)],
  ["a heading of spaces", "# a" + " ".repeat(200_000) + "b"],
  ["a very wide table", "|a".repeat(30_000) + "\n" + "|---".repeat(30_000) + "\n" + "|\n".repeat(30_000)],
  ["headings of spaces", ("# a" + " ".repeat(4_900) + "\u2028b\n").repeat(50) + ("# a" + " ".repeat(4_900) + "b\n").repeat(50)],
  ["many small wide tables", ("|a".repeat(90) + "\n" + "|---".repeat(90) + "\n\n").repeat(500)],
  ["links ending in brackets", ("http://" + ")".repeat(4_900) + "\n").repeat(50)],
  ["a table with many short rows", "|a".repeat(90) + "\n" + "|---".repeat(90) + "\n" + "|\n".repeat(60_000)],
])("text an agent wrote can't freeze or crash the page: %s", (_name, text) => {
  expect(renderToStaticMarkup(createElement(DirectChatMarkdown, { text }))).toContain("dc-md");
}, 5_000);

test("closing marks around a heading, a fence and a bare link read as before", () => {
  const html = (text: string) => renderToStaticMarkup(createElement(DirectChatMarkdown, { text }));
  expect(html("~~~md\n\t~~~\n[example](https://example.org)\n~~~~")).not.toContain('href=');
  expect(html("## Totals ##  ")).toMatch(/>Totals<\/h/);
  expect(html("# C#")).toMatch(/>C#<\/h/);
  expect(html("``` ts  \nlet a\n```")).toContain("let a");
  expect(html("See (https://example.com/a_(b)).")).toContain('href="https://example.com/a_(b)"');
});
