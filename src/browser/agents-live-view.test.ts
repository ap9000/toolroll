// @vitest-environment happy-dom
/** The Live grid in the browser (agents-live-view.tsx): tiles from /agents/live, their lines and subagents from the
 * read windows; subagents nested under their parent, holding Done for 30 s, then leaving; nothing leaves while the
 * grid is being looked at; Needs you only on the question; the terminals line; and nothing on it that acts. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserAgentsView } from "../browser-workspace.js";
import { AgentsView } from "./views/agents-view.js";
import { LiveGrid } from "./views/agents-live-view.js";

class Events extends EventTarget {
  static latest: Events | null = null;
  static CLOSED = 2;
  readyState = 1;
  close = vi.fn(() => { this.readyState = 2; });
  constructor(readonly url: string) { super(); Events.latest = this; }
}

const NOW = Date.parse("2026-10-27T12:00:00.000Z");
const iso = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString();
const tile = (runId: number, extra: Record<string, unknown> = {}) => ({ runId, role: "builder", title: `Task ${runId}`, project: "/p/shop-web", agent: "claude", model: "sonnet",
  startedAt: iso(600 - runId), endedAt: null, state: "working", why: null, quietSince: null, local: true, parentRun: null, taskId: `t-${runId}`, taskHref: `/t/t-${runId}`, ...extra });
let tiles: unknown[] = [];
let leads: unknown[] = [];
const sub: Record<number, unknown[]> = {};
const requests: { url: string; method: string }[] = [];
let root: Root | null = null, host: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("EventSource", Events);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? "GET" });
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url === "/agents/live") return json({ tiles, leads });
    if (url === "/term/state") return json({ sessions: [{ endedAt: null }, { endedAt: null }, { endedAt: iso(5) }] });
    const run = Number(/\/agents\/live\/(\d+)/.exec(url)?.[1]);
    if (url.includes("file=main")) return json({ records: [{ k: "say", at: iso(30), t: [`main words of ${run}`] }], cursor: "c", more: false });
    return json({ records: sub[run] ?? [], cursor: "c", more: false });
  }));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  host.remove();
  requests.length = 0;
  leads = [];
  for (const key of Object.keys(sub)) delete sub[Number(key)];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const view: BrowserAgentsView = { kind: "agents", groups: [], selected: null, lanes: null, empty: null, live: true };
const flush = async () => { for (let n = 0; n < 6; n += 1) await act(async () => { await vi.advanceTimersByTimeAsync(10); }); };

test("tiles, nested subagents, Needs you, the terminals line, and no control that acts", async () => {
  tiles = [tile(1, { state: "needs-you", why: "quiet", quietSince: iso(300) }), tile(2, { now: "Working…" }), tile(3, { state: "needs-you", why: "question" })];
  sub[2] = [{ k: "child", s: 1, at: iso(100), parent: "s1", desc: "Reproduce the failure" }, { k: "say", s: 1, at: iso(90), t: ["child words"] },
    { k: "child", s: 2, at: iso(80), parent: "s1", desc: "Review the parser" }, { k: "end", s: 2, at: iso(5), ok: true }];
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  expect([...host.querySelectorAll("[data-live-tile]")].map(one => one.getAttribute("data-live-tile"))).toEqual(["1", "2", "3"]);
  const quiet = host.querySelector('[data-live-tile="1"]')!;
  expect(quiet.querySelector("[data-live-chip]")).toBeNull();
  const asking = host.querySelector('[data-live-tile="3"]')!;
  expect(asking.querySelector("[data-live-chip]")?.textContent).toBe("Needs you");
  // Needs you is the one solid chip: ink with paper words and no dot (the proof script measures its contrast).
  expect(asking.querySelector("[data-live-chip]")?.className).toContain("bg-wait");
  expect(asking.querySelector("[data-live-chip] > span")).toBeNull();
  expect(quiet.textContent).toContain("Quiet for 5 min");
  const parent = host.querySelector('[data-live-tile="2"]')!;
  expect(parent.querySelector("[data-live-now]")?.textContent).toBe("Task running · 9 min ago");
  expect([...parent.querySelectorAll("[data-live-child]")].map(one => one.textContent?.includes("Done") ? "done" : "working")).toEqual(["working", "done"]);
  expect(parent.textContent).toContain("child words");
  expect(host.textContent).toContain("2 terminals you're driving");
  expect(host.querySelector('a[href="/term"]')).not.toBeNull();
  // Nothing here acts: no form, no button that posts, every request a GET.
  expect(host.querySelectorAll("form, textarea, button[type=submit]").length).toBe(0);
  expect(requests.every(one => one.method === "GET")).toBe(true);
  // Codex av6 #2: no link into the List view's agent page (opening it there marks seen and watches): nothing here opens it.
  expect(host.querySelectorAll('a[href^="/agents?run="]').length).toBe(0);

  // A Done subagent holds for 30 s, then leaves.
  await act(async () => { await vi.advanceTimersByTimeAsync(26_000); });
  expect(parent.querySelectorAll("[data-live-child]").length).toBe(1);
});

test("nothing leaves while the grid is being looked at; it goes when focus leaves", async () => {
  tiles = [tile(1), tile(2), tile(3)];
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  const grid = host.querySelector("[data-live-grid] ul")!;
  const link = grid.querySelector("[role=log]")! as HTMLElement;
  await act(async () => { link.focus(); }); // looking: focus in the grid
  tiles = [tile(1), tile(3)];
  // The room's change makes the page read the tiles again: run 2 has left.
  expect(Events.latest?.url).toContain("agents-live");
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  await flush();
  const shown = () => [...host.querySelectorAll("[data-live-tile]")].map(one => one.getAttribute("data-live-tile"));
  expect(shown()).toEqual(["1", "2", "3"]); // held while the grid is being looked at
  await act(async () => { link.blur(); });
  await flush();
  expect(shown()).toEqual(["1", "3"]);
});

// ---- Codex av6, round 1 ----------------------------------------------------------------------------------------------
import { applyWindow, createScheduler, EMPTY, KEEP_LINES } from "./views/agents-live-view.js";

const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  ({ ok: status >= 200 && status < 300, status, headers: new Headers(headers), json: async () => body }) as unknown as Response;

test("#1 failures back off and never spin: a run of failures, a deadline, a 429 that asks for time", async () => {
  const calls: number[] = [];
  const failing = vi.fn(async () => { calls.push(Date.now()); throw new Error("down"); }) as unknown as typeof fetch;
  const one = createScheduler(() => {}, failing);
  one.want(["7:main"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(calls.length).toBeGreaterThan(2);
  expect(calls.length).toBeLessThan(10); // 1 s, 2 s, 4 s … 30 s: a handful in a minute, never a loop
  one.dispose();
  const asked: number[] = [];
  const busy = vi.fn(async () => { asked.push(Date.now()); return reply(429, {}, { "retry-after": "20" }); }) as unknown as typeof fetch;
  const two = createScheduler(() => {}, busy);
  two.want(["7:main"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(19_000); });
  expect(asked.length).toBe(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(asked.length).toBe(2);
  two.dispose();
});

test("#4 the page going aborts every read and starts none after", async () => {
  const signals: AbortSignal[] = [];
  const hanging = vi.fn((_url: string, init?: RequestInit) => { signals.push(init!.signal!); return new Promise<Response>(() => {}); }) as unknown as typeof fetch;
  const scheduler = createScheduler(() => {}, hanging);
  scheduler.want(["1:main", "1:sub", "2:main", "2:sub", "3:main", "3:sub"]);
  expect(signals).toHaveLength(4); // four at most
  scheduler.dispose();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(hanging).toHaveBeenCalledTimes(4);
});

test("#5 #6 #9 each file keeps its own state; a restart starts that file over; steps close by id; output is kept", () => {
  let stream = applyWindow(EMPTY, "main", { error: "gone" });
  stream = applyWindow(stream, "sub", { records: [] });
  expect([stream.mainState, stream.subState]).toEqual(["unavailable", "ready"]);
  stream = applyWindow(EMPTY, "main", { records: [
    { k: "step", id: "s1", kind: "command", target: "npm test" }, { k: "step", id: "s2", kind: "read", target: "a.ts" },
    { k: "done", id: "s1", ok: true, out: ["24 passed"] }, { k: "step", id: "s3", kind: "edit", target: "b.ts", once: true }] });
  expect(stream.main.open.map(([, words]) => words)).toEqual(["Reading a.ts"]); // s2 still open; the one-off s3 opens nothing
  expect(stream.main.lines).toContain("  24 passed");
  stream = applyWindow(stream, "main", { restarted: true, records: [{ k: "say", t: ["new file"] }] });
  expect(stream.main.lines).toEqual(["Output restarted.", "new file"]);
  let sub = applyWindow(EMPTY, "sub", { records: [{ k: "child", s: 1, desc: "a" }, { k: "step", s: 1, id: "c1s1", kind: "read", target: "x" }, { k: "done", s: 1, id: "c1s1", ok: true }] });
  expect(sub.children.get(1)!.open).toEqual([]);
  sub = applyWindow(sub, "sub", { restarted: true, records: [{ k: "child", s: 2, desc: "b" }] });
  expect([...sub.children.keys()]).toEqual([2]);
  expect(applyWindow(EMPTY, "main", { records: Array.from({ length: KEEP_LINES + 50 }, (_, i) => ({ k: "say", t: [`l${i}`] })) }).main.lines).toHaveLength(KEEP_LINES);
});

test("#7 one streamed set: the newest 24 local runs are read and shown live; the 25th says so and is never read", async () => {
  tiles = Array.from({ length: 25 }, (_, i) => tile(25 - i));
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  expect(host.querySelector('[data-live-tile="1"]')?.textContent).toContain("Not shown live");
  expect(requests.some(one => one.url.startsWith("/agents/live/1?"))).toBe(false);
  expect(requests.some(one => one.url.startsWith("/agents/live/25?"))).toBe(true);
  expect(host.querySelector("[data-live-headline]")?.textContent).toContain("24 of 25 shown live");
});

test("#8 an older answer to the tile list never replaces a newer one", async () => {
  const held: ((value: unknown) => void)[] = [];
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (url === "/agents/live") return new Promise(resolve => held.push(resolve));
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ records: [], more: false }) });
  }));
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  const answer = (runs: number[]) => ({ ok: true, json: async () => ({ tiles: runs.map(run => tile(run)) }) });
  await act(async () => { held[1]!(answer([2, 3])); });
  await act(async () => { held[0]!(answer([1])); });
  await flush();
  expect([...host.querySelectorAll("[data-live-tile]")].map(one => one.getAttribute("data-live-tile"))).toEqual(["2", "3"]);
});

test("#10 #11 pointer and focus hold the grid together; an expired subagent never comes back", async () => {
  tiles = [tile(1), tile(2)];
  sub[1] = [{ k: "child", s: 1, at: iso(100), desc: "old helper" }, { k: "end", s: 1, at: iso(40), ok: true }];
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  expect(host.querySelectorAll("[data-live-child]").length).toBe(0); // ended 40 s ago: already gone
  const grid = host.querySelector("[data-live-grid] ul")!;
  await act(async () => { grid.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
  await flush();
  expect(host.querySelectorAll("[data-live-child]").length).toBe(0); // looking never brings it back
  const log = host.querySelector('[data-live-tile="2"] [role=log]') as HTMLElement;
  await act(async () => { log.focus(); });
  tiles = [tile(1)];
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "y" }) })); });
  await flush();
  await act(async () => { grid.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
  await flush();
  expect(host.querySelector('[data-live-tile="2"]')).not.toBeNull(); // the pointer left, but focus still holds it
});

test("#12 repairs nest under their build; a subagent's subagent nests under it", async () => {
  tiles = [tile(1), tile(2, { role: "repair", parentRun: 1, title: "Fix the handoff" })];
  sub[1] = [{ k: "child", s: 1, at: iso(50), desc: "outer" }, { k: "child", s: 2, at: iso(40), desc: "inner", via: 1 }];
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  const build = host.querySelector('[data-live-tile="1"]')!;
  expect(build.querySelector('[data-live-tile="2"]')?.textContent).toContain("Fix the handoff");
  expect(build.querySelector('[data-live-child="1"] [data-live-child="2"]')?.textContent).toContain("inner");
});

test("#13 #14 the well keeps every retained line (scrollable); chips print ink text on their soft fill", async () => {
  tiles = [tile(1), tile(2, { state: "done", endedAt: iso(2) })];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url === "/agents/live") return json({ tiles });
    if (url.includes("file=main")) return json({ records: Array.from({ length: 40 }, (_, i) => ({ k: "say", t: [`line ${i}`] })), more: false });
    return json({ records: [], more: false });
  }));
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  expect(host.querySelector("[data-live-lines]")?.textContent).toContain("line 0");
  expect(host.querySelector("[data-live-lines]")?.textContent).toContain("line 39");
  expect(host.querySelector("[data-live-chip]")?.className).toContain("text-foreground");
});

// ---- Codex av6, round 2 ----------------------------------------------------------------------------------------------

test("r2 #1 a server that asks for longer than our cap is given it (seconds or a date)", async () => {
  for (const header of [() => "60", () => new Date(Date.now() + 61_000).toUTCString()].map(make => make)) {
    const asked: number[] = [];
    const busy = vi.fn(async () => { asked.push(Date.now()); return reply(429, {}, { "retry-after": header() }); }) as unknown as typeof fetch;
    const scheduler = createScheduler(() => {}, busy);
    scheduler.want(["7:main"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
    expect(asked.length).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(asked.length).toBe(2);
    scheduler.dispose();
  }
});

test("r2 #5 #6 D a failure is reported as retrying; the subagents' file has its own notices", async () => {
  const heard: string[] = [];
  const scheduler = createScheduler((_key, answer) => heard.push(answer.error ?? "ok"), vi.fn(async () => reply(500)) as unknown as typeof fetch);
  scheduler.want(["7:sub"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(heard).toEqual(["retry"]);
  scheduler.dispose();
  let stream = applyWindow(EMPTY, "main", { records: [{ k: "say", t: ["hi"] }] });
  expect(applyWindow(stream, "sub", { error: "unavailable" }).subState).toBe("unavailable");
  expect(applyWindow(stream, "sub", { error: "missing" }).subState).toBe("ready"); // no subagents yet is not a problem
  stream = applyWindow(stream, "sub", { records: [{ k: "child", s: 1, desc: "a" }, { k: "over" }] });
  expect(stream.over).toBe(true);
  stream = applyWindow(stream, "sub", { restarted: true, records: [] });
  expect([stream.subRestarted, stream.children.size, stream.over]).toEqual([true, 0, false]);
});

test("r2 C an ended subagent whose time or outcome isn't known reads Ended, neutral, and is not shown as just finished", () => {
  const stream = applyWindow(EMPTY, "sub", { records: [{ k: "child", s: 1, at: iso(3600), desc: "old" }, { k: "end", s: 1, ok: null }] });
  expect(stream.children.get(1)).toMatchObject({ endedAt: 0, ok: null });
});

test("r2 #7 Show live swaps a run in; a run that leaves the streamed set is no longer read", async () => {
  tiles = Array.from({ length: 25 }, (_, i) => tile(25 - i));
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  const button = [...host.querySelectorAll('[data-live-tile="1"] button')].find(one => one.textContent === "Show live") as HTMLButtonElement;
  await act(async () => { button.click(); });
  await flush();
  expect(requests.some(one => one.url.startsWith("/agents/live/1?"))).toBe(true);
  expect(host.querySelector('[data-live-tile="2"]')?.textContent).toContain("Not shown live"); // the oldest gave way
  requests.length = 0;
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "z" }) })); });
  await flush();
  expect(requests.some(one => one.url.startsWith("/agents/live/2?"))).toBe(false);
});

test("r2 E a held tile keeps its output; focus lost with its element lets the grid go", async () => {
  tiles = [tile(1), tile(2)];
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  const grid = host.querySelector("[data-live-grid] ul")!;
  const log = host.querySelector('[data-live-tile="2"] [role=log]') as HTMLElement;
  await act(async () => { log.focus(); });
  tiles = [tile(1)];
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "q" }) })); });
  await flush();
  expect(host.querySelector('[data-live-tile="2"] [data-live-lines]')).not.toBeNull(); // held, and still showing its lines
  expect(host.textContent).not.toContain("Not shown live");
  // The focused element goes away without a blur: the grid lets go on its next look.
  await act(async () => { (document.activeElement as HTMLElement | null)?.remove(); document.body.focus(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  void grid;
  expect(host.querySelector('[data-live-tile="2"]')).toBeNull();
});

test("r2 #7 keep(): a file that left the streamed set stops being retried", async () => {
  const calls: string[] = [];
  const failing = vi.fn(async (url: string) => { calls.push(url); throw new Error("down"); }) as unknown as typeof fetch;
  const scheduler = createScheduler(() => {}, failing);
  scheduler.want(["2:main"]);
  await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
  const before = calls.length;
  scheduler.keep(new Set());
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(calls.length).toBe(before);
  scheduler.dispose();
});

// ---- slice 7: full screen --------------------------------------------------------------------------------------------

test("a tile opens full screen (?run=), keeps 2,000 lines, opens every subagent, links to its task; Escape returns to the tile", async () => {
  tiles = [tile(4, { taskId: "t-4" })];
  sub[4] = [{ k: "child", s: 1, at: iso(50), desc: "helper one" }, { k: "child", s: 2, at: iso(40), desc: "helper two" }];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url === "/agents/live") return json({ tiles });
    if (url.includes("file=main")) return json({ records: Array.from({ length: 900 }, (_, i) => ({ k: "say", t: [`line ${i}`] })), more: false });
    return json({ records: sub[4], more: false });
  }));
  history.replaceState(null, "", "/agents?view=live");
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  const opener = host.querySelector('[data-live-open="4"]') as HTMLButtonElement;
  await act(async () => { opener.click(); });
  await flush();
  expect(location.search).toBe("?view=live&run=4");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(document.activeElement?.textContent).toBe("Close");
  expect(dialog.querySelector('a[href="/t/t-4"]')?.textContent).toBe("Open task");
  expect(dialog.querySelectorAll("[data-live-child]").length).toBe(2);
  // Upgraded slide-over unified inspector exposes Live / Diff / Terminal tabs and an inline Steer composer.
  expect([...dialog.querySelectorAll('[role="tab"]')].map(one => one.textContent)).toEqual(["Live", "Diff", "Terminal"]);
  expect(dialog.querySelector("[data-inspector-steer] textarea")).not.toBeNull();
  // The open agent keeps more than a tile does (2,000): a fresh read of it keeps all 900 lines.
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "r" }) })); });
  await flush();
  expect(document.querySelector('[role="dialog"] [data-live-lines]')?.textContent).toContain("line 0\n");
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(50); });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(location.search).toBe("?view=live");
  expect(document.activeElement).toBe(host.querySelector('[data-live-open="4"]'));
});

test("reloading ?view=live&run= opens that agent straight away", async () => {
  tiles = [tile(5, { taskId: "t-5", title: "Reloaded one" })];
  history.replaceState(null, "", "/agents?view=live&run=5");
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  expect(document.querySelector('[role="dialog"] [data-live-full-title]')?.textContent).toBe("Reloaded one");
  history.replaceState(null, "", "/agents?view=live");
});

// ---- Codex av7, round 1 ----------------------------------------------------------------------------------------------
const openFull = async (run: number) => {
  await act(async () => { (host.querySelector(`[data-live-open="${run}"]`) as HTMLButtonElement).click(); });
  await flush();
};
const render7 = async () => { await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); }); await flush(); };

test("av7 #1 the dialog is modal: the grid behind it is hidden from assistive tech and focus stays inside", async () => {
  tiles = [tile(1), tile(2)];
  history.replaceState(null, "", "/agents?view=live");
  await render7();
  await openFull(1);
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.getAttribute("aria-modal") ?? "true").toBe("true");
  expect(host.getAttribute("aria-hidden")).toBe("true"); // the page behind it, hidden while it is open
  expect(dialog.contains(document.activeElement)).toBe(true);
});

test("av7 #2 a reloaded open run is read even past the 24 shown live", async () => {
  tiles = Array.from({ length: 25 }, (_, i) => tile(25 - i));
  history.replaceState(null, "", "/agents?view=live&run=1");
  await render7();
  expect(requests.some(one => one.url.startsWith("/agents/live/1?"))).toBe(true);
  history.replaceState(null, "", "/agents?view=live");
});

test("av7 #3 full screen shows the same output states as the tile", async () => {
  tiles = [tile(3)];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/agents/live") return { ok: true, status: 200, json: async () => ({ tiles }) };
    if (url.includes("file=main")) return { ok: false, status: 404, headers: new Headers(), json: async () => ({ error: "run" }) };
    return { ok: true, status: 200, json: async () => ({ records: [], more: false }) };
  }));
  history.replaceState(null, "", "/agents?view=live");
  await render7();
  await openFull(3);
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Output unavailable.");
});

test("av7 #4 #5 Back closes it and focus returns to the tile; a double open leaves one history entry", async () => {
  tiles = [tile(4)];
  history.replaceState(null, "", "/agents?view=live");
  await render7();
  const length = history.length;
  const opener = host.querySelector('[data-live-open="4"]') as HTMLButtonElement;
  await act(async () => { opener.click(); opener.click(); });
  await flush();
  expect(history.length).toBe(length + 1);
  history.replaceState(null, "", "/agents?view=live");
  await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
  await flush();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector('[data-live-open="4"]'));
});

test("av7 #6 closing gives the run back its tile's 200 lines", async () => {
  tiles = [tile(6)];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/agents/live") return { ok: true, status: 200, json: async () => ({ tiles }) };
    if (url.includes("file=main")) return { ok: true, status: 200, json: async () => ({ records: Array.from({ length: 900 }, (_, i) => ({ k: "say", t: [`line ${i}`] })), more: false }) };
    return { ok: true, status: 200, json: async () => ({ records: [], more: false }) };
  }));
  history.replaceState(null, "", "/agents?view=live&run=6");
  await render7();
  expect(document.querySelector('[role="dialog"] [data-live-lines]')?.textContent?.split("\n").length).toBe(900);
  await act(async () => { (document.querySelector('[role="dialog"] button') as HTMLButtonElement).click(); });
  await flush();
  expect(host.querySelector('[data-live-tile="6"] [data-live-lines]')?.textContent?.split("\n").length).toBe(200);
});

test("av7 #7 a task this console doesn't keep has no Open task link", async () => {
  tiles = [tile(7, { taskHref: null })];
  history.replaceState(null, "", "/agents?view=live&run=7");
  await render7();
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Open task");
  history.replaceState(null, "", "/agents?view=live");
});

// ---- Codex av7, round 2 ----------------------------------------------------------------------------------------------

test("av7 r2: the dialog is named by its title; opening a run already shown live evicts nobody", async () => {
  tiles = Array.from({ length: 25 }, (_, i) => tile(25 - i));
  history.replaceState(null, "", "/agents?view=live&run=25");
  await render7();
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(document.getElementById(dialog.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Task 25");
  await act(async () => { (document.querySelector('[role="dialog"] button') as HTMLButtonElement).click(); });
  await flush();
  expect(host.querySelector("[data-live-headline]")?.textContent).toContain("24 of 25 shown live");
  history.replaceState(null, "", "/agents?view=live&run=25");
  await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
  await flush();
  expect(host.querySelector("[data-live-headline]")?.textContent).toContain("24 of 25 shown live");
  history.replaceState(null, "", "/agents?view=live");
});

test("av7 r2: subagent and connection notices show even when the run's own output is unavailable", async () => {
  tiles = [tile(9)];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/agents/live") return { ok: true, status: 200, json: async () => ({ tiles }) };
    if (url.includes("file=main")) return { ok: false, status: 404, headers: new Headers(), json: async () => ({}) };
    return { ok: false, status: 500, headers: new Headers(), json: async () => ({}) };
  }));
  history.replaceState(null, "", "/agents?view=live&run=9");
  await render7();
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("error")); });
  const text = document.querySelector('[role="dialog"]')?.textContent ?? "";
  expect(text).toContain("Output unavailable.");
  expect(text).toContain("Couldn't read the helpers' output. Retrying.");
  history.replaceState(null, "", "/agents?view=live");
});

test("slice 8: the owner's lead turn is a tile, full screen with its chat and task a link away, and nothing that acts", async () => {
  history.replaceState(null, "", "/agents?view=live");
  tiles = [tile(1)];
  leads = [{ thread: 9, turn: 4, scope: "task", title: "Fix the login", project: "/p/shop-web", state: "working", startedAt: iso(40), endedAt: null,
    stepAt: [iso(40), iso(20)], doing: "Reading the task", lines: ["· Reading the task…", "Looking at the login form."], earlier: false, chatHref: "/chat?task=t-1", taskHref: "/t/t-1" }];
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  const lead = host.querySelector('[data-live-lead="9"]')!;
  expect(lead.textContent).toContain("Fix the login");
  expect(lead.textContent).toContain("lead chat · shop-web · step 2");
  expect(lead.textContent).toContain("Reading the task");
  expect(lead.querySelector("[data-live-lines]")?.textContent).toBe("· Reading the task…\nLooking at the login form.");
  expect(host.querySelector("[data-live-headline]")?.textContent).toContain("2 agents working");
  await act(async () => { (lead.querySelector("[data-live-open-lead]") as HTMLButtonElement).click(); });
  expect(location.search).toBe("?view=live&lead=9");
  const full = document.querySelector("[data-live-full]")!;
  expect(full.querySelector("[data-live-full-title]")?.textContent).toBe("Fix the login");
  expect(full.querySelector('a[href="/chat?task=t-1"]')?.textContent).toBe("Open chat");
  expect(full.querySelector('a[href="/t/t-1"]')?.textContent).toBe("Open task");
  expect(full.querySelectorAll("form, textarea, button[type=submit]").length).toBe(0);
  await act(async () => { (full.querySelector("button") as HTMLButtonElement).click(); });
  expect(document.querySelector("[data-live-full]")).toBeNull();
  expect(requests.every(one => one.method === "GET")).toBe(true);
});

const leadOf = (thread: number) => ({ thread, turn: 4, scope: "lead", title: "Lead chat", project: null, state: "working", startedAt: iso(40), endedAt: null,
  stepAt: [iso(40)], doing: "Thinking", lines: ["Reading the queue."], earlier: false, chatHref: "/chat", taskHref: null });

test("Codex av8 #6: a lost connection is said inside the lead dialog too", async () => {
  leads = [leadOf(9)];
  history.replaceState(null, "", "/agents?view=live&lead=9");
  await render7();
  await act(async () => { Events.latest!.readyState = 0; Events.latest!.dispatchEvent(new MessageEvent("error")); });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Reconnecting… these lines may not be the latest.");
  await act(async () => { Events.latest!.readyState = 1; Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  await flush();
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Reconnecting");
  history.replaceState(null, "", "/agents?view=live");
});

test("Codex av8 #7: an address naming both a run and a lead opens one dialog, the run's", async () => {
  tiles = [tile(1)];
  leads = [leadOf(9)];
  history.replaceState(null, "", "/agents?view=live&run=1&lead=9");
  await render7();
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(document.querySelector("[data-live-full-title]")?.textContent).toBe("Task 1");
  history.replaceState(null, "", "/agents?view=live");
});

test("Codex av8 r2 #3: a dropped line that is reconnecting by itself is said too, and cleared once the room answers", async () => {
  // The page's one stream stays quiet for 30 s after an earlier test's ended one: start past that.
  vi.setSystemTime(NOW + 31_000);
  leads = [leadOf(9)];
  history.replaceState(null, "", "/agents?view=live&lead=9");
  await render7();
  await act(async () => { Events.latest!.readyState = 0; Events.latest!.dispatchEvent(new MessageEvent("error")); });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Reconnecting… these lines may not be the latest.");
  await act(async () => { Events.latest!.readyState = 1; Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  await flush();
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Reconnecting");
  history.replaceState(null, "", "/agents?view=live");
});

// ---- Work a lead filed (docs/plans/lead-dispatched-tiles.md) ----------------------------------------------------------
test("filed runs nest under their lead's tile, then under a quiet header once it has gone; each is shown once; full screen lists them", async () => {
  history.replaceState(null, "", "/agents?view=live");
  const filed = (runId: number, extra: Record<string, unknown> = {}) => tile(runId, { filedBy: { thread: 9, chat: "lead" }, now: "Edited files · just now", ...extra });
  tiles = [tile(1), filed(2), filed(3, { project: "/p/payments-api" }), filed(4, { role: "repair", parentRun: 2 })];
  sub[2] = [{ k: "child", s: 1, at: iso(100), parent: "s1", desc: "Reproduce the failure" }, { k: "child", s: 2, at: iso(80), parent: "s1", desc: "Review the parser" }, { k: "end", s: 2, at: iso(5), ok: true }];
  leads = [leadOf(9)];
  await render7();
  const shown = () => [...host.querySelectorAll("[data-live-tile]")].map(one => one.getAttribute("data-live-tile"));
  // Under the lead's tile, in the grid's order, the repair under its build; every run once.
  const lead = host.querySelector('[data-live-lead="9"]')!;
  expect([...lead.querySelectorAll('[data-live-filed="9"] > [data-live-tile]')].map(one => one.getAttribute("data-live-tile"))).toEqual(["2", "3"]);
  expect(lead.querySelector('[data-live-tile="2"] [data-live-tile="4"]')).not.toBeNull();
  // The group stands where its first run stands (run 1 started first), so the lead's tile leaving moves nothing.
  expect(shown()).toEqual(["1", "2", "4", "3"]);
  expect(new Set(shown()).size).toBe(shown().length);
  // A filed build's own subagents still nest under it, and the Done one still holds 30 s, then leaves.
  expect(lead.querySelectorAll('[data-live-tile="2"] [data-live-child]')).toHaveLength(2);
  // Full screen: the runs it filed are listed with their state and their task.
  await act(async () => { (lead.querySelector("[data-live-open-lead]") as HTMLButtonElement).click(); });
  const full = document.querySelector("[data-live-full-filed]")!;
  // Codex r1 #4: the repair under its build is listed too.
  expect([...full.querySelectorAll("li")].map(one => one.textContent)).toEqual(["Task 2Edited files · just nowOpen task", "Task 3Edited files · just nowOpen task", "Task 4Edited files · just nowOpen task"]);
  await act(async () => { (document.querySelector("[data-live-full] button") as HTMLButtonElement).click(); });
  await flush();
  await act(async () => { (document.activeElement as HTMLElement | null)?.blur(); }); // not looking: the grid lets go
  await act(async () => { await vi.advanceTimersByTimeAsync(26_000); });
  expect(host.querySelectorAll('[data-live-tile="2"] [data-live-child]')).toHaveLength(1);

  // The lead's turn leaves: its runs stay nested, now under a quiet header where the first of them stood, never top-level,
  // and are not rebuilt (Codex design r1 #3): the same elements, so their scroll and follow state stay.
  const before = host.querySelector('[data-live-tile="2"]');
  leads = [];
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  await flush();
  expect(host.querySelector("[data-live-lead]")).toBeNull();
  const group = host.querySelector('[data-live-filed-group="9"]')!;
  expect(group.firstElementChild?.textContent).toBe("Filed by lead chat · shop-web, payments-api");
  expect(group.querySelector("[data-live-chip]")?.closest("[data-live-tile]")).not.toBeNull(); // no chip of its own
  expect([...group.querySelectorAll('[data-live-filed="9"] > [data-live-tile]')].map(one => one.getAttribute("data-live-tile"))).toEqual(["2", "3"]);
  expect(shown()).toEqual(["1", "2", "4", "3"]);
  expect(host.querySelector('[data-live-tile="2"]')).toBe(before);
  // The header goes with its last run.
  tiles = [tile(1)];
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  await flush();
  expect(host.querySelector("[data-live-filed-group]")).toBeNull();
  expect(shown()).toEqual(["1"]);
});

test("a filed repair whose build has left nests under its lead once; a lead with nothing filed stays a plain tile", async () => {
  history.replaceState(null, "", "/agents?view=live");
  tiles = [tile(1), tile(5, { role: "repair", parentRun: 99, filedBy: { thread: 9, chat: "task" } })];
  leads = [leadOf(9), leadOf(8)];
  await render7();
  expect([...host.querySelectorAll('[data-live-lead="9"] [data-live-filed="9"] > [data-live-tile]')].map(one => one.getAttribute("data-live-tile"))).toEqual(["5"]);
  expect(host.querySelectorAll('[data-live-tile="5"]')).toHaveLength(1);
  expect(host.querySelector('[data-live-lead="8"] [data-live-filed]')).toBeNull();
});

test("Codex filed r1 #5: the open lead dialog keeps listing what it filed after its turn leaves the grid", async () => {
  tiles = [tile(2, { filedBy: { thread: 9, chat: "lead" } })];
  leads = [leadOf(9)];
  history.replaceState(null, "", "/agents?view=live&lead=9");
  await render7();
  expect(document.querySelectorAll("[data-live-full-filed] li")).toHaveLength(1);
  leads = [];
  await act(async () => { Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  await flush();
  expect(document.querySelector("[data-live-full-title]")?.textContent).toBe("This reply isn't on the grid anymore");
  expect(document.querySelectorAll("[data-live-full-filed] li")).toHaveLength(1);
  // Codex filed r2 #1: a lost connection is said there too, and cleared once the room answers.
  await act(async () => { Events.latest!.readyState = 0; Events.latest!.dispatchEvent(new MessageEvent("error")); });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Reconnecting… these lines may not be the latest.");
  await act(async () => { Events.latest!.readyState = 1; Events.latest!.dispatchEvent(new MessageEvent("change", { data: JSON.stringify({ room: "agents-live", at: "x" }) })); });
  await flush();
  expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("Reconnecting");
  history.replaceState(null, "", "/agents?view=live");
});

// ---- a thread opened from the list: what was said, and what it changed --------------------------------------------------

test("a thread opens read-only: the person's messages marked You before the agent's words, its changes file by file, hostile text inert", async () => {
  const T = "c".repeat(32);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? "GET" });
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url === "/agents/live") return json({ tiles: [], leads: [] });
    if (url === "/agents/live/threads") return json({ threads: [{ id: T, title: "Fix it", project: "shop", live: false, waiting: 0, turn: "finished", ended: false, stopPending: false, ship: null }] });
    if (url === `/agents/live/thread/${T}?file=main`) return json({ live: false, window: { ok: true, records: [
      { k: "you", at: iso(60), t: ["<img src=x onerror=alert(1)>please fix it"] }, { k: "say", at: iso(60), t: ["Done <b>now</b>"] }] } });
    if (url === `/agents/live/thread/${T}/diff`) return json({ files: [{ file: 0, path: "<script>alert(3)</script>.ts", additions: 1, deletions: 0, binary: false }], problem: null, patchTruncated: false });
    if (url === `/agents/live/thread/${T}/diff?file=0`) return json({ file: { hunks: [{ header: "@@ -0,0 +1 @@", lines: [{ kind: "addition", text: "<img src=x onerror=alert(2)>", oldLine: null, newLine: 1 }] }] } });
    return json({ sessions: [] });
  }));
  await act(async () => { root = createRoot(host); root.render(createElement(AgentsView, { view, LiveGrid })); });
  await flush();
  await act(async () => { (host.querySelector(`[data-live-thread-open="${T}"]`) as HTMLButtonElement).click(); });
  await flush();
  const detail = host.querySelector(`[data-live-thread-detail="${T}"]`)!;
  const mine = detail.querySelector("[data-conversation-note]")!;
  expect(mine.textContent).toContain("<img src=x onerror=alert(1)>please fix it");
  expect(mine.textContent).toContain("You");
  const said = detail.querySelector("[data-work-say]")!;
  expect(mine.compareDocumentPosition(said) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => { (detail.querySelector("[data-live-thread-diff] button") as HTMLButtonElement).click(); });
  await flush();
  expect(detail.querySelector("[data-check-excerpt]")?.textContent).toContain("<img src=x onerror=alert(2)>");
  expect(detail.textContent).toContain("<script>alert(3)</script>.ts");
  expect(host.querySelectorAll("img, script, b").length).toBe(0);
  expect(requests.every(one => one.method === "GET")).toBe(true);
});

// ---- P3b: actionable Live Grid tiles + Slide-Over Unified Inspector Drawer -------------------------------------------

import { FormToken } from "./ui/index.js";

test("P3b: active tiles show Now line, helper badge, touched-files pill, and inline Pause/Resume/Stop with CSRF", async () => {
  const posted: { url: string; body: URLSearchParams }[] = [];
  tiles = [tile(10, { taskId: "t-10", now: "Editing src/app.ts", changedFiles: 3, subagentCount: 2 })];
  sub[10] = [
    { k: "child", s: 1, at: iso(40), desc: "Investigate test flake" },
    { k: "child", s: 2, at: iso(30), desc: "Inspect build logs" },
  ];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      posted.push({ url, body: new URLSearchParams(String(init?.body ?? "")) });
      return { ok: true, status: 200, type: "basic", json: async () => ({ ok: true }) };
    }
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url === "/agents/live") return json({ tiles, leads: [] });
    if (url.includes("file=main")) return json({ records: [{ k: "say", at: iso(10), t: ["working on it"] }], cursor: "c", more: false });
    if (url.includes("file=sub")) return json({ records: sub[10], cursor: "c", more: false });
    return json({ sessions: [] });
  }));
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(FormToken.Provider, { value: "csrf-live" }, createElement(AgentsView, { view, LiveGrid })));
  });
  await flush();
  const card = host.querySelector('[data-live-tile="10"]')!;
  expect(card.querySelector("[data-live-now]")?.textContent).toBe("Editing src/app.ts");
  expect(card.querySelector("[data-live-helpers]")?.textContent).toBe("2 helpers");
  expect(card.querySelector("[data-live-files]")?.textContent).toBe("+3 files");
  // Pause posts with CSRF, then flips inline button to Resume.
  await act(async () => { (card.querySelector('[data-live-action="pause"]') as HTMLButtonElement).click(); });
  await flush();
  expect(posted[0]!.url).toBe("/t/t-10/pause");
  expect(posted[0]!.body.get("csrf")).toBe("csrf-live");
  expect(posted[0]!.body.get("run")).toBe("10");
  expect(card.querySelector('[data-live-action="resume"]')).not.toBeNull();
  // Resume posts mode=resume with CSRF.
  await act(async () => { (card.querySelector('[data-live-action="resume"]') as HTMLButtonElement).click(); });
  await flush();
  expect(posted[1]!.url).toBe("/t/t-10/pause");
  expect(posted[1]!.body.get("mode")).toBe("resume");
  expect(posted[1]!.body.get("csrf")).toBe("csrf-live");
  // Stop posts to /t/<taskId>/stop with CSRF.
  await act(async () => { (card.querySelector('[data-live-action="stop"]') as HTMLButtonElement).click(); });
  await flush();
  expect(posted[2]!.url).toBe("/t/t-10/stop");
  expect(posted[2]!.body.get("csrf")).toBe("csrf-live");
  expect(posted[2]!.body.get("run")).toBe("10");
});

test("P3b: slide-over inspector switches Live (with Steer), Diff (live worktree + expandable hunks), and Terminal tabs", async () => {
  const posted: { url: string; body: URLSearchParams }[] = [];
  let diffCalls = 0;
  tiles = [tile(11, { taskId: "t-11", title: "Live inspector run" })];
  sub[11] = [{ k: "child", s: 1, at: iso(20), desc: "Check API contract" }];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "POST") {
      posted.push({ url, body: new URLSearchParams(String(init?.body ?? "")) });
      return { ok: true, status: 200, type: "basic", json: async () => ({ ok: true }) };
    }
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (url === "/agents/live") return json({ tiles, leads: [] });
    if (url === "/agents/live/run/11/diff") {
      diffCalls += 1;
      return json({
        version: 1,
        live: true,
        files: [{ index: 0, path: "src/browser/demo.ts", status: "M", added: 2, removed: 1 }],
        totals: { files: 1, added: 2, removed: 1 },
      });
    }
    if (url === "/agents/live/run/11/diff?file=0") {
      return json({
        version: 1,
        live: true,
        files: [{ index: 0, path: "src/browser/demo.ts", status: "M", added: 2, removed: 1 }],
        file: {
          path: "src/browser/demo.ts",
          hunks: [{
            header: "@@ -1,2 +1,3 @@",
            lines: [
              { kind: "context", oldLine: 1, newLine: 1, text: "const a = 1;" },
              { kind: "deletion", oldLine: 2, newLine: null, text: "const b = 2;" },
              { kind: "addition", oldLine: null, newLine: 2, text: "const b = 3;" },
            ],
          }],
        },
      });
    }
    if (url.includes("file=main")) return json({ records: [{ k: "say", at: iso(10), t: ["streaming output"] }], cursor: "c", more: false });
    if (url.includes("file=sub")) return json({ records: sub[11], cursor: "c", more: false });
    return json({ sessions: [] });
  }));
  history.replaceState(null, "", "/agents?view=live");
  await act(async () => {
    root = createRoot(host);
    root.render(createElement(FormToken.Provider, { value: "csrf-insp" }, createElement(AgentsView, { view, LiveGrid })));
  });
  await flush();
  await act(async () => { (host.querySelector('[data-live-open="11"]') as HTMLButtonElement).click(); });
  await flush();

  const drawer = document.querySelector('[data-live-inspector="11"]')!;
  expect(drawer.className).toContain("agents-inspector-drawer");
  // Live tab: inline Steer composer posts to /t/t-11/steer.
  const steerBox = drawer.querySelector<HTMLTextAreaElement>("[data-inspector-steer] textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(steerBox, "Focus on the edge case");
    steerBox.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { (drawer.querySelector("[data-inspector-steer-send]") as HTMLButtonElement).click(); });
  await flush();
  expect(posted).toHaveLength(1);
  expect(posted[0]!.url).toBe("/t/t-11/steer");
  expect(posted[0]!.body.get("csrf")).toBe("csrf-insp");
  expect(posted[0]!.body.get("note")).toBe("Focus on the edge case");
  expect(drawer.querySelector("[data-inspector-steer-status]")?.textContent).toBe("Note saved. The agent can read it when it next checks for notes.");

  // Switch to Diff tab: renders "Live worktree" badge, changed file list, and expandable unified hunks.
  const diffTab = drawer.querySelector<HTMLButtonElement>('[data-k-tab="diff"]')!;
  await act(async () => { diffTab.click(); });
  await flush();
  expect(drawer.querySelector("[data-live-diff-badge]")?.textContent).toBe("Live worktree");
  expect(drawer.querySelector('[data-live-diff-file="src/browser/demo.ts"]')?.textContent).toContain("+2");
  await act(async () => { (drawer.querySelector('[data-live-diff-toggle="0"]') as HTMLButtonElement).click(); });
  await flush();
  const hunks = drawer.querySelector('[data-live-diff-hunks="0"]')!;
  expect(hunks.textContent).toContain("@@ -1,2 +1,3 @@");
  expect(hunks.textContent).toContain("const b = 3;");
  // Gentle auto-refresh while running (5 s).
  const beforePoll = diffCalls;
  await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
  expect(diffCalls).toBeGreaterThan(beforePoll);

  // Switch to Terminal tab: renders link to /term?task=t-11&run=11.
  const termTab = drawer.querySelector<HTMLButtonElement>('[data-k-tab="terminal"]')!;
  await act(async () => { termTab.click(); });
  await flush();
  const link = drawer.querySelector<HTMLAnchorElement>("[data-inspector-terminal-link]")!;
  expect(link.getAttribute("href")).toBe("/term?task=t-11&run=11");
  expect(link.textContent).toContain("Open interactive terminal");
  history.replaceState(null, "", "/agents?view=live");
});

test("P3b: Diff tab gracefully shows 'No changes yet' on 404 or empty file list", async () => {
  tiles = [tile(12, { taskId: "t-12" })];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/agents/live") return { ok: true, status: 200, json: async () => ({ tiles, leads: [] }) };
    if (url === "/agents/live/run/12/diff") return { ok: false, status: 404, json: async () => ({ error: "not_found" }) };
    return { ok: true, status: 200, json: async () => ({ records: [], more: false }) };
  }));
  history.replaceState(null, "", "/agents?view=live&run=12");
  await render7();
  const drawer = document.querySelector('[data-live-inspector="12"]')!;
  await act(async () => { (drawer.querySelector('[data-k-tab="diff"]') as HTMLButtonElement).click(); });
  await flush();
  expect(drawer.querySelector("[data-live-diff-empty]")?.textContent).toContain("No changes yet");
  history.replaceState(null, "", "/agents?view=live");
});
