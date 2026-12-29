/** The thread list (thread-view.tsx, chat-v2.md V2-A2): one order for every item, the unread hairline where this person
 * stopped reading, the keyboard model (j/k/Enter), a page's own rows kept, and the rows nothing else draws. */
// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { BrowserMessage } from "../browser-workspace.js";
import { advanceHistory, atReadMark, finishHistory, type ThreadHistory, mergeThreadItems, threadItemsOf, ThreadView, unreadStartsAt, type ThreadItem } from "./thread-view.js";

const at = (s: number) => new Date(Date.UTC(2026, 11, 13, 9, 0, s)).toISOString();
const message = (id: number, who: "alex" | "lead", s: number, text = `m${id}`): ThreadItem => ({ kind: "message", key: `lm:${id}`, at: at(s), text, origin: "toolroll",
  sender: who === "lead" ? { kind: "lead", leadId: null, name: "Toolroll" } : { kind: "person", name: "alex" }, blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text }]] }], cards: [], attachments: [] });
const aside = (id: number, s: number): ThreadItem => ({ kind: "aside", key: `aside:${id}`, at: at(s), text: "between us", sender: { kind: "person", name: "pat" }, replyTo: null });
const pin = (id: number, s: number, revision = 3): ThreadItem => ({ kind: "pin", key: `pin:${id}`, pinKind: "status", at: at(s), editedAt: at(s + 30), revision, text: "Working on the totals fix", sender: { kind: "lead", leadId: "lead-1", name: "Payments lead" } });
const decision = (id: number, s: number, state: "open" | "answered" | "dismissed" | "overtaken" = "open"): ThreadItem => ({ kind: "decision", key: `anchor:${id}`, anchorId: id, decisionKind: "decision", refId: String(id), underMessageKey: "lm:1",
  question: "Round half up?", options: ["Yes", "No"], state, answeredBy: state === "answered" ? "pat" : null, at: at(s), href: `/d/${id}` });

let root: Root, host: HTMLDivElement;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
const render = (props: Parameters<typeof ThreadView>[0]) => act(() => root.render(createElement(ThreadView, props)));
const keys = () => [...host.querySelectorAll<HTMLElement>("[data-item]")].map(one => one.dataset["item"]);

test("items merge into one order (time, then what was said, asides, the pin, decisions), each key once, the page's copy winning", () => {
  const merged = mergeThreadItems([message(1, "alex", 0), message(2, "lead", 10, "page copy")], [decision(1, 10), aside(1, 10), pin(1, 10), message(2, "lead", 10, "window copy"), message(3, "alex", 20)]);
  expect(merged.map(one => one.key)).toEqual(["lm:1", "lm:2", "aside:1", "pin:1", "anchor:1", "lm:3"]);
  expect(merged.find(one => one.key === "lm:2")).toMatchObject({ text: "page copy" });
  // In one second, messages keep their numeric order (lm:9 before lm:10), as the server pages them.
  expect(mergeThreadItems([message(10, "lead", 30), message(9, "alex", 30)], []).map(one => one.key)).toEqual(["lm:9", "lm:10"]);
  const page: BrowserMessage[] = [{ id: 7, role: "operator", text: "hi", createdAt: at(1), activity: null, cards: [], blocks: [{ kind: "paragraph", lines: [[{ kind: "text", text: "hi" }]] }, { kind: "queued", messageId: 7, status: "queued", detail: "", removeAction: null, returnTo: null } as never] }];
  const items = threadItemsOf(page, "alex", "Toolroll");
  expect(items[0]).toMatchObject({ key: "lm:7", sender: { kind: "person", name: "alex" } });
  expect(items[0]!.blocks.map(one => one.kind)).toEqual(["paragraph"]);
  // The page's order wins over the clock: a queued message moved earlier stays where the server placed it.
  const moved: BrowserMessage[] = [{ id: 9, role: "operator", text: "second, moved first", createdAt: at(20), activity: null, cards: [], blocks: [] }, { id: 8, role: "operator", text: "first", createdAt: at(10), activity: null, cards: [], blocks: [] }];
  expect(mergeThreadItems(threadItemsOf(moved, "alex", "Toolroll"), [aside(1, 15)]).map(one => one.key)).toEqual(["lm:9", "aside:1", "lm:8"]);

  // A pending page belongs to a single visit and a continuous range of messages.
  const pending = { first: true };
  const loading: ThreadHistory = { threadKey: "lead:1", source: page, items: [message(7, "alex", 1)], older: "before7", pending, detached: false };
  const earlier = { items: [message(6, "lead", 0)], older: null };
  const loaded = finishHistory(loading, pending, earlier)!;
  const next = [...page, { ...page[0]!, id: 8 }];
  const joined = [...loaded.items, message(8, "lead", 2)];
  expect(advanceHistory(loaded, "lead:1", next, joined, false)?.items).toEqual(joined);
  expect(advanceHistory(loaded, "lead:1", [{ ...page[0]!, id: 50 }], joined, false)).toBeNull();
  expect(advanceHistory(loading, "lead:2", page, [], false)).toBeNull();
  expect(finishHistory(loading, pending, null)).toBeNull();
  const retry = { ...loading, pending: { first: true } };
  expect(finishHistory(retry, pending, earlier)).toBe(retry);
  const many = Array.from({ length: 180 }, (_, i) => message(i + 6, "lead", i));
  expect(advanceHistory(loaded, "lead:1", next, many, false)).toBeNull();
  const reading = advanceHistory(loaded, "lead:1", next, many, true)!;
  expect(reading.detached).toBe(true);
  expect(reading.items.length).toBeLessThan(many.length);
  expect(reading.items).toEqual(loaded.items);
  // Paging past the bound retains the contiguous older end and its exact server cursor.
  const more = { first: false };
  const full = { ...loaded, items: many.slice(20), older: "before26", pending: more };
  expect(finishHistory(full, more, null)).toEqual({ ...full, pending: null });
  const back = finishHistory(full, more, { items: many.slice(0, 20), older: "before6" })!;
  expect(back).toMatchObject({ detached: true, older: "before6", pending: null });
  expect(back.items).toEqual(many.slice(0, 160));
  // The latest window can roll over completely while reading a detached page.
  const replaced = [{ ...page[0]!, id: 250 }];
  expect(advanceHistory(back, "lead:1", replaced, [], true)).toEqual({ ...back, source: replaced });
  expect(advanceHistory(back, "lead:2", replaced, [], true)).toBeNull();
});

test("the unread hairline sits after the read mark, by key or by time, and never when everything was read", () => {
  const items = [message(1, "alex", 0), message(2, "lead", 10), aside(1, 15), message(3, "alex", 20)];
  expect(unreadStartsAt(items, null)).toBe(-1);
  expect(unreadStartsAt(items, { key: "lm:2", at: at(10) })).toBe(2);
  expect(unreadStartsAt(items, { key: "lm:99", at: at(12) })).toBe(2);
  expect(unreadStartsAt(items, { key: "lm:3", at: at(20) })).toBe(-1);
  const waiting = message(2, "alex", 21), old = { key: waiting.key, at: at(10) };
  const reordered = [message(1, "lead", 0), message(3, "lead", 20), waiting];
  expect(unreadStartsAt(reordered, old)).toBe(1);
  expect(unreadStartsAt(reordered, { ...old, at: at(20) })).toBe(1);
  expect(atReadMark(waiting, old)).toBe(false);
  expect(atReadMark(waiting, { ...old, at: waiting.at })).toBe(true);
  render({ items, readMark: { key: "lm:2", at: at(10) } });
  const hairline = host.querySelector("[data-unread]")!;
  expect(hairline.closest("[data-item]")!.getAttribute("data-item")).toBe("aside:1");
  expect(hairline.getAttribute("role")).toBe("separator");
});

test("rows: a named message, an aside, the lead's pin with its edits, and decisions in their four states; only decisions announce", () => {
  const items = [message(1, "lead", 0), aside(1, 1), pin(1, 2), decision(1, 3, "open"), decision(2, 4, "answered"), decision(3, 5, "dismissed"), decision(4, 6, "overtaken")];
  render({ items, readMark: null });
  expect(host.querySelector("[role=log]")!.getAttribute("aria-label")).toBe("Thread");
  expect(keys()).toEqual(["lm:1", "aside:1", "pin:1", "anchor:1", "anchor:2", "anchor:3", "anchor:4"]);
  expect(host.querySelector("[data-message-key='lm:1'] .lc-who b")!.textContent).toBe("Toolroll");
  expect(host.querySelector("[data-aside-key] .tv-aside-tag")!.textContent).toBe("Aside");
  expect(host.querySelector("[data-aside-key] .tv-aside-text")!.textContent).toBe("between us");
  expect(host.querySelector("[data-pin-key] b")!.textContent).toBe("Payments lead");
  expect(host.querySelector("[data-pin-key] button")!.textContent).toBe("Edited 2 times");
  expect([...host.querySelectorAll("[data-decision-key] header b")].map(one => one.textContent)).toEqual(["Needs you", "Answered", "Dismissed", "No longer applies"]);
  expect(host.querySelector("[data-decision-key='anchor:2'] .tv-by")!.textContent).toBe("by pat");
  expect([...host.querySelectorAll("[data-decision-open]")].map(one => one.textContent)).toEqual(["Answer", "Open", "Open", "Open"]);
  expect([...host.querySelectorAll("[aria-live]")].every(one => one.querySelector("[data-decision-key]") !== null)).toBe(true);
  expect(host.querySelectorAll("[aria-live]")).toHaveLength(4);
});

test("the page's own row is kept for a message it holds; others get the named row; Show earlier asks for more", () => {
  let loaded = 0;
  render({ items: [message(1, "alex", 0), message(2, "lead", 10)], readMark: null, earlier: { more: true, loading: false, load: () => { loaded++; } },
    renderMessage: item => item.key === "lm:2" ? createElement("article", { "data-own": item.key }, "mine") : undefined });
  expect(host.querySelector("[data-own='lm:2']")!.textContent).toBe("mine");
  expect(host.querySelector("[data-message-key='lm:1']")).not.toBeNull();
  act(() => host.querySelector<HTMLButtonElement>("[data-show-earlier]")!.click());
  expect(loaded).toBe(1);
});

test("renderMessage returning null omits the row wrapper completely so joined messages never double", () => {
  render({
    items: [message(1, "alex", 0), message(2, "alex", 5), message(3, "lead", 10)],
    readMark: null,
    renderMessage: item => item.key === "lm:2" ? null : createElement("article", { "data-own": item.key }, item.text),
  });
  expect(keys()).toEqual(["lm:1", "lm:3"]);
  expect(host.querySelector("[data-message-key='lm:2']")).toBeNull();
});

test("keyboard: j and k move between rows, Enter opens the focused decision, and typing in a field is left alone", () => {
  render({ items: [message(1, "alex", 0), decision(1, 3, "open"), message(2, "lead", 10)], readMark: null });
  const log = host.querySelector<HTMLElement>("[role=log]")!;
  const press = (key: string, target: HTMLElement = document.activeElement as HTMLElement) => act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  act(() => log.focus());
  press("j", log);
  expect((document.activeElement as HTMLElement).dataset["item"]).toBe("lm:1");
  press("j");
  expect((document.activeElement as HTMLElement).dataset["item"]).toBe("anchor:1");
  let opened = 0;
  host.querySelector<HTMLAnchorElement>("[data-decision-open]")!.addEventListener("click", event => { event.preventDefault(); opened++; });
  press("Enter");
  expect(opened).toBe(1);
  press("k");
  expect((document.activeElement as HTMLElement).dataset["item"]).toBe("lm:1");
  const field = document.createElement("textarea");
  log.append(field);
  act(() => field.focus());
  press("j", field);
  expect(document.activeElement).toBe(field);
});
