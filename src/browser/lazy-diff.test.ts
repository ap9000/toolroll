// @vitest-environment happy-dom
/**
 * A result's other changed files, read when opened, in both forms a page can get it: the app's (lazy-diff.ts) and the
 * page script string (result-review.ts LAZY_DIFF_SCRIPT). One table runs against both: the read is the file's own run
 * fragment, once; a failed read says so and a reopen tries again; an address that isn't a run's fragment is never read;
 * a link to a line in a file not read yet opens and reads it.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { LAZY_DIFF_SCRIPT } from "../result-review.js";
import { installLazyDiffs } from "./lazy-diff.js";

const HREF = "/r/7?fragment=diff-file&path=b.ts";
const FILE = (href = HREF, id = "diff-file-0123456789abcdef") =>
  `<details class="diff-file" data-diff-lazy="${href}" id="${id}"><summary>b.ts</summary><div data-diff-body><p class="diff-lazy"><a href="${href}">Show</a></p></div></details>`;
const LINES = `<section class="diff-hunk" id="diff-file-0123456789abcdef-L1"><div class="diff-line" data-diff-file="b.ts" data-diff-line="1">new b</div></section>`;
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const open = async (file: HTMLDetailsElement) => { file.open = true; file.dispatchEvent(new Event("toggle")); await flush(); };
const close = (file: HTMLDetailsElement) => { file.open = false; file.dispatchEvent(new Event("toggle")); };
type Answer = { ok: boolean; type: string; text: () => Promise<string> };
const answer = (ok: boolean, text = LINES): Answer => ({ ok, type: "basic", text: () => Promise.resolve(text) });

let stop: (() => void) | null = null;
afterEach(() => { stop?.(); stop = null; document.body.innerHTML = ""; window.location.hash = ""; delete (window as { __soLazyDiff?: boolean }).__soLazyDiff; vi.unstubAllGlobals(); });

describe.each([
  ["the app", (fetcher: (url: string) => Promise<Answer>) => { stop = installLazyDiffs(fetcher as unknown as typeof fetch); }],
  ["the page script string", (fetcher: (url: string) => Promise<Answer>) => {
    vi.stubGlobal("fetch", fetcher);
    // The string's listeners live as long as the document: capture them so one case can't answer for the next.
    const added: [EventTarget, string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined][] = [];
    const watch = (target: Document | Window) => {
      const add = target.addEventListener.bind(target);
      target.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => { added.push([target, type, listener, options]); add(type, listener, options); }) as typeof target.addEventListener;
      return () => { target.addEventListener = add; };
    };
    const undo = [watch(document), watch(window)];
    try { new Function(LAZY_DIFF_SCRIPT)(); } finally { for (const one of undo) one(); }
    stop = () => { for (const [target, type, listener, options] of added) target.removeEventListener(type, listener, options); };
  }],
] as const)("%s", (_, install) => {
  test("opening a file reads its run fragment once and puts its lines in place", async () => {
    document.body.innerHTML = FILE();
    const fetcher = vi.fn(async (_url: string) => answer(true));
    install(fetcher);
    const file = document.querySelector("details")!;
    await open(file);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([HREF]);
    expect(file.querySelector('[data-diff-file="b.ts"]')).not.toBeNull();
    close(file);
    await open(file);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test("a failed read says so, and opening it again tries again", async () => {
    document.body.innerHTML = FILE();
    let ok = false;
    const fetcher = vi.fn(async (_url: string) => answer(ok));
    install(fetcher);
    const file = document.querySelector("details")!;
    await open(file);
    expect(file.textContent).toContain("didn't load");
    ok = true;
    close(file);
    await open(file);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(file.querySelector('[data-diff-file="b.ts"]')).not.toBeNull();
  });

  test("an address that isn't a run's own fragment is never read", async () => {
    document.body.innerHTML = FILE("https://elsewhere.example/r/7?fragment=diff-file&path=b.ts") + FILE("/settings?fragment=diff-file&path=b.ts", "diff-file-fedcba9876543210");
    const fetcher = vi.fn(async (_url: string) => answer(true));
    install(fetcher);
    for (const file of document.querySelectorAll("details")) await open(file);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("a link to a line in a file not read yet opens it and reads it", async () => {
    document.body.innerHTML = FILE();
    const fetcher = vi.fn(async (_url: string) => answer(true));
    install(fetcher);
    window.location.hash = "#diff-file-0123456789abcdef-L1";
    window.dispatchEvent(new Event("hashchange"));
    await flush();
    const file = document.querySelector("details")!;
    expect(file.open).toBe(true);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual([HREF]);
    expect(document.getElementById("diff-file-0123456789abcdef-L1")).not.toBeNull();
  });
});
