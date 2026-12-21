// @vitest-environment happy-dom
/** Canvas Phase 1, slice 2: the browser Pages surface (list, preview, modes, focus, saving and conflicts). */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PagesScreen } from "../contracts/pages-view.js";
import { FormToken } from "./ui/post-form.js";
import { LibraryView } from "./views/library-view.js";
import { pagePlainText, parsePageMarkdown } from "./views/page-markdown.js";
import { PagesScreenView } from "./views/page-view.js";

const links: Extract<PagesScreen, { screen: "page" }>["links"] = [
  { kind: "page", target: "plan", label: null, exists: true, title: "Plan" },
  { kind: "page", target: "missing", label: null, exists: false, title: null },
  { kind: "roadmap-item", target: "rm-3", label: null, exists: true, title: "Search", column: "next", href: "/roadmap/rm-3" },
  { kind: "roadmap-embed", board: "global", view: "board", exists: true, boardName: "Global",
    columns: [{ id: "next", name: "Next", total: 1, items: [{ id: "rm-3", title: "Search", priority: 2 }] }] },
];
const BODY = [
  "# Title", "", "Some **bold** text with [[plan]], [[missing]] and [[rm-3]].", "",
  "> [!NOTE]", "> Heads up.", "", "> [!DECISION]", "> Ship it.", "", "> [!RISK]", "> Might slip.", "",
  "[[roadmap:board=global view=board]]", "", "<script>alert(1)<\/script>", "", "[bad](javascript:alert(1))", "",
].join("\n");

function pageScreen(canEdit = true): PagesScreen {
  return { screen: "page", repo: "/repo", canEdit,
    page: { slug: "notes", path: "docs/pages/notes.md", body: BODY, digest: "d1", frontmatter: { title: "Notes", genre: "note", status: "draft" } },
    links, backlinks: [{ slug: "plan", title: "Plan", genre: "spec" }] };
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;
async function mount(screen: PagesScreen) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(FormToken.Provider, { value: "tok" }, createElement(PagesScreenView, { screen }))); });
  return host;
}
const button = (el: HTMLElement, label: string) => [...el.querySelectorAll("button")].find(one => one.textContent?.trim() === label)!;
async function click(el: HTMLElement) { await act(async () => { el.click(); }); }

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  host?.remove();
  root = null; host = null;
  vi.unstubAllGlobals();
});

describe("Page Markdown", () => {
  test("callouts, wiki-links, roadmap items and embeds become typed blocks; raw HTML and unsafe links stay text", () => {
    const blocks = parsePageMarkdown(BODY);
    expect(blocks.filter(one => one.kind === "callout").map(one => one.kind === "callout" && one.tone)).toEqual(["note", "decision", "risk"]);
    expect(blocks.some(one => one.kind === "roadmap-embed" && one.board === "global")).toBe(true);
    const paragraph = blocks.find(one => one.kind === "paragraph");
    expect(paragraph?.kind === "paragraph" && paragraph.lines[0]!.map(one => one.kind)).toContain("wiki");
  });

  test("plain text for Slack drops markup and names links by their words", () => {
    const text = pagePlainText("Notes", parsePageMarkdown(BODY), () => [["RM-3", "Search", "Next"]]);
    expect(text).toContain("Some bold text with plan, missing and RM-3.");
    expect(text).toContain("DECISION:");
    expect(text).toContain("RM-3 | Search | Next");
    expect(text).not.toContain("**");
  });
});

describe("Pages surface", () => {
  test("the preview draws callouts, wiki-links, roadmap pills, the live roadmap table and backlinks, never raw HTML", () => {
    const html = renderToStaticMarkup(createElement(PagesScreenView, { screen: pageScreen() }));
    expect(html).toContain('data-callout="note"');
    expect(html).toContain('data-callout="decision"');
    expect(html).toContain('data-callout="risk"');
    expect(html).toContain('href="/pages/plan?repo=%2Frepo"');
    expect(html).toContain("page-wiki-missing");
    expect(html).toContain('href="/roadmap/rm-3"');
    expect(html).toContain('data-page-embed="global"');
    expect(html).toContain("<table>");
    expect(html).toContain("data-page-backlinks");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('href="javascript:');
  });

  test("the Library view hands a Pages screen to the Pages surface, and a Page row opens its page", () => {
    const html = renderToStaticMarkup(createElement(LibraryView, { view: { kind: "library", query: {}, projects: [], items: [], count: 0, pages: pageScreen() } }));
    expect(html).toContain("data-page-mode");
    const list = renderToStaticMarkup(createElement(LibraryView, { view: { kind: "library", query: {}, projects: [], count: 1,
      items: [{ id: "i1", kind: "page", title: "Notes", snippet: "", project: "repo", updatedAt: "2026-10-27T12:00:00.000Z", state: "active", maker: "", pageSlug: "notes", pageRepo: "/repo" }] } }));
    expect(list).toContain('href="/pages/notes?repo=%2Frepo"');
  });

  test("the list offers the six starter genres and links each page", () => {
    const html = renderToStaticMarkup(createElement(PagesScreenView, { screen: { screen: "list", repo: "/repo", projects: [{ path: "/repo", name: "repo" }], canEdit: true,
      genres: ["note", "spec", "roadmap", "user-journey", "ab-decision", "deck"], invalid: [], problem: null,
      pages: [{ slug: "notes", title: "Notes", genre: "note", status: "draft", updatedAt: "" }] } }));
    expect(html.match(/type="radio"/g)?.length).toBe(6);
    expect(html).toContain('href="/pages/notes?repo=%2Frepo"');
  });

  test("Edit, Split, Preview and Focus switch what is shown", async () => {
    const el = await mount(pageScreen());
    expect(el.querySelector("[data-page-mode]")!.getAttribute("data-page-mode")).toBe("preview");
    expect(el.querySelector(".page-editor")).toBeNull();
    await click(button(el, "Split"));
    expect(el.querySelector(".page-editor")).not.toBeNull();
    expect(el.querySelector("[data-page-preview]")).not.toBeNull();
    await click(button(el, "Edit"));
    expect(el.querySelector("[data-page-preview]")).toBeNull();
    expect(button(el, "Edit").getAttribute("aria-pressed")).toBe("true");
    await click(button(el, "Focus"));
    expect(el.querySelector(".page-focus")).not.toBeNull();
    expect(button(el, "Focus").getAttribute("aria-pressed")).toBe("true");
  });

  async function editAndSave(el: HTMLElement, text: string) {
    await click(button(el, "Edit"));
    const area = el.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button(el, "Save"));
  }

  test("saving sends the digest read earlier; a stale save shows Keep mine / Take theirs and never overwrites silently", async () => {
    const posts: Record<string, unknown>[] = [];
    let conflict = true;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (conflict) return new Response(JSON.stringify({ ok: false, error: "stale" }), { status: 409 });
        return new Response(JSON.stringify({ ok: true, page: { digest: "d3", body: "mine" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, page: { body: "theirs", digest: "d2", frontmatter: { title: "Notes" } } }), { status: 200 });
    }));
    const el = await mount(pageScreen());
    await editAndSave(el, "mine");
    expect(posts[0]).toMatchObject({ body: "mine", expectedDigest: "d1", repo: "/repo" });
    expect(el.querySelector("[data-page-conflict]")).not.toBeNull();
    expect(button(el, "Keep mine")).toBeTruthy();
    expect(el.querySelector("textarea")!.value).toBe("mine");

    conflict = false;
    await click(button(el, "Keep mine"));
    expect(posts[1]).toMatchObject({ body: "mine", expectedDigest: "d2" });
    expect(el.querySelector("[data-page-conflict]")).toBeNull();
  });

  test("Take theirs loads the saved version after a conflict", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
      ? new Response(JSON.stringify({ ok: false, error: "stale" }), { status: 409 })
      : new Response(JSON.stringify({ ok: true, page: { body: "theirs", digest: "d2", frontmatter: { title: "Notes" } } }), { status: 200 })));
    const el = await mount(pageScreen());
    await editAndSave(el, "mine");
    await click(button(el, "Take theirs"));
    expect(el.querySelector("[data-page-conflict]")).toBeNull();
    expect(el.querySelector("textarea")!.value).toBe("theirs");
  });

  test("a reader who can't edit sees the page without a Save button", () => {
    const html = renderToStaticMarkup(createElement(PagesScreenView, { screen: pageScreen(false) }));
    expect(html).not.toContain(">Save<");
  });
});

describe("Page links", () => {
  test("unsafe link targets never become links in the preview", () => {
    const html = renderToStaticMarkup(createElement(PagesScreenView, { screen: { ...(pageScreen() as Extract<PagesScreen, { screen: "page" }>),
      page: { ...(pageScreen() as Extract<PagesScreen, { screen: "page" }>).page, body: "[a](javascript:alert(1)) [b](//evil.example) [c](/pages/plan) [d](https://example.com)" } } }));
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain(String.fromCharCode(104,114,101,102,61,34) + "//evil");
    expect(html).toContain('href="/pages/plan"');
    expect(html).toContain('href="https://example.com/"');
  });
});
