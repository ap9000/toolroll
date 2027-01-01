// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserConversation } from "../browser-workspace.js";
import { LiveReplyBubble, useLiveReply } from "./live-reply.js";

class Events extends EventTarget {
  static latest: Events;
  static CLOSED = 2;
  readyState = 1;
  close = vi.fn(() => { this.readyState = 2; });
  constructor(readonly url: string) { super(); Events.latest = this; }
}
const chat = { sessionId: 1, taskId: null, project: null } as BrowserConversation;
const done = vi.fn();
function WatchedReply() {
  return createElement(LiveReplyBubble, { live: useLiveReply(chat, true, done), leadName: "Lead" });
}
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Events);
  done.mockClear();
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(createElement(WatchedReply)));
});
afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); });
const emit = async (steps: unknown[], ended = false, extra: Record<string, unknown> = {}) => act(async () => {
  Events.latest.dispatchEvent(new MessageEvent("turn", { data: JSON.stringify({ room: "chat", steps, done: ended, ok: ended, ...extra }) }));
});
const step = (calls: unknown[], text = "") => ({ tools: calls.map(() => "Reading the flows"), toolCalls: calls, text });
const call = (id: string, state: string, reason?: string) => ({ id, label: "Reading the flows", state, ...(reason === undefined ? {} : { reason }) });
const rows = () => [...document.querySelectorAll<HTMLLIElement>(".so-live-steps li")];

test("a turn started elsewhere wakes an idle conversation once before its workspace read", async () => {
  function Idle() {
    useLiveReply(chat, false, done);
    return null;
  }
  await act(async () => root.render(createElement(Idle)));
  await emit([], false, { turn: 11, automatic: true });
  await emit([], false, { turn: 11, text: "Reading" });
  expect(done).toHaveBeenCalledTimes(1);
  await emit([], true, { turn: 11 });
  expect(done).toHaveBeenCalledTimes(2);
});

test("a step followed by another tool and text stays running until its own success is reported", async () => {
  await emit([step([call("one", "running"), call("two", "succeeded")]), { tools: [], text: "I am still checking." }]);
  expect(rows().map(row => row.dataset.state)).toEqual(["running", "succeeded"]);
  expect(rows()[0]!.textContent).toContain("Running");
  expect(rows()[0]!.dataset.done).toBe("false");
  await emit([step([call("one", "succeeded"), call("two", "succeeded")])]);
  expect(rows().map(row => row.dataset.done)).toEqual(["true", "true"]);
  expect(rows()[0]!.textContent).toContain("Done");
});

test("a failed call keeps its reason when a same-label retry succeeds and the turn ends", async () => {
  const reason = "No such flow in your projects. <script>unsafe()</script>";
  const steps = [step([call("one", "failed", reason), call("two", "succeeded")], "I checked the list.")];
  await emit(steps, true);
  expect(rows().map(row => row.dataset.state)).toEqual(["failed", "succeeded"]);
  expect(rows()[0]!.textContent).toContain("Failed");
  expect(rows()[0]!.querySelector(".so-tool-reason")!.textContent).toBe(reason);
  expect(document.querySelector("script")).toBeNull();
  expect(document.querySelector(".so-working, .so-live-caret")).toBeNull();
  expect(done).toHaveBeenCalledOnce();
  // The page's stream stays open for its other rooms (and the conversation's next reply).
  expect(Events.latest.url).toBe("/live?room=chat");
  expect(Events.latest.close).not.toHaveBeenCalled();
});

test("old snapshots and invalid outcomes never imply success from text, position or turn success", async () => {
  await emit([
    { tools: ["Reading the task", "Reading the result"], text: "Here is what I found." },
    step([call("missing-reason", "failed"), call("unsupported", "done"), { ...call("mismatch", "succeeded"), label: "Wrong label" }]),
  ], true);
  expect(rows()).toHaveLength(5);
  expect(rows().every(row => row.dataset.state === "unknown" && row.dataset.done === "false")).toBe(true);
  expect(rows().every(row => row.textContent!.includes("Outcome not reported"))).toBe(true);
});

test.each(["ended"])("an unresolved call becomes unknown when the stream is %s", async how => {
  const steps = [step([call("pending", "running"), call("done", "succeeded")])];
  await emit(steps);
  if (how === "ended") await emit(steps, true);
  else await act(async () => { Events.latest.readyState = Events.CLOSED; Events.latest.dispatchEvent(new Event("error")); });
  expect(rows().map(row => row.dataset.state)).toEqual(["unknown", "succeeded"]);
  // A lost stream says so and reloads; it never reads as still working or as finished.
  expect(document.querySelector("[data-live-status]")?.textContent ?? null).toBe(how === "ended" ? null : "Connection lost — reloading");
});

test("running, done and failed steps render together with the full long reason", async () => {
  const reason = "The saved changes could not be verified. The result is still available for you to inspect, but this step could not read its saved changes. Open the result to see which files and checks were saved before deciding what to do next.";
  await emit([
    step([call("pending", "running"), call("finished", "succeeded"), call("failed", "failed", reason)]),
    { tools: [] },
  ], false, { status: "Writing…", text: "I am still checking the remaining work." });
  expect(document.querySelector("ul[aria-label='Tool steps']")).not.toBeNull();
  expect(rows().map(row => row.dataset.state)).toEqual(["running", "succeeded", "failed"]);
  expect(rows().map(row => row.dataset.done)).toEqual(["false", "true", "false"]);
  expect(rows().map(row => row.querySelector(".so-tool-status")!.textContent)).toEqual([" · Running", " · Done", " · Failed"]);
  expect(document.querySelectorAll(".so-tool-reason")).toHaveLength(1);
  expect(rows()[2]!.querySelector(".so-tool-reason")!.textContent).toBe(reason);
  expect(document.querySelector(".so-live-text")!.textContent).toBe("I am still checking the remaining work.");
});

test("the lead chat's running answer: its rows, the words being written, and always one live row last", async () => {
  function Lead() { return createElement(LiveReplyBubble, { live: useLiveReply(chat, true, done), leadName: "Lead", look: "lead" }); }
  await act(async () => root.render(createElement(Lead)));
  const article = () => document.querySelector("[data-live-reply]")!;
  const status = () => document.querySelector("[data-live-status]")!.textContent;
  const oneLast = () => { expect(document.querySelectorAll("[data-live-row]")).toHaveLength(1); expect(article().lastElementChild!.hasAttribute("data-live-row")).toBe(true); };
  expect(status()).toBe("Thinking");
  oneLast();
  const say = { kind: "say", id: "s1", text: "I'll look at what's open." };
  await emit([], false, { turn: 3, startedAt: Date.now() - 65_000, work: { v: 1, parts: [say], now: "Reading “Fix login”" } });
  expect([status(), document.querySelector(".lc-row-time")!.textContent]).toEqual(["Reading “Fix login”", "1m 5s"]);
  expect(article().querySelector(".lc-say")!.textContent).toBe("I'll look at what's open.");
  oneLast();
  // The words being written travel once, as `text`; the last part only marks their place.
  const group = { kind: "work", id: "w1", summary: "Read “Fix login”", calls: [{ id: "a", label: "Read “Fix login”", state: "succeeded" }] };
  const parts = [say, group, { kind: "say", id: "s2", text: "" }];
  await emit([], false, { turn: 3, status: "Writing…", text: "It is **ready**.", work: { v: 1, parts, now: null } });
  expect(status()).toBe("Writing");
  expect(article().hasAttribute("data-live-done")).toBe(false);
  expect(document.querySelector("[data-live-text]")!.textContent).toBe("It is ready.");
  oneLast();
  // Answered: the same rows and words stay until the saved message takes their place, with nothing still running.
  await emit([], true, { turn: 3, text: "", work: { v: 1, parts, now: null } });
  expect(article().getAttribute("data-live-done")).toBe("1");
  expect(document.querySelector("[data-live-text]")!.textContent).toBe("It is ready.");
  expect(article().querySelector(".lc-work")!.textContent).toBe("Read “Fix login”");
  expect(document.querySelector("[data-live-row]")).toBeNull();
});

test("one status line, the steps behind a closed disclosure, and shaped partial text drawn as React text", async () => {
  await emit([step([call("one", "running")])], false, { status: "Reading the flows…", text: "" });
  expect(document.querySelectorAll("[data-live-status]")).toHaveLength(1);
  expect(document.querySelector("[data-live-status]")!.textContent).toBe("Reading the flows…");
  const steps = document.querySelector<HTMLDetailsElement>("details.k-disclose")!;
  expect(steps.open).toBe(false);
  expect(steps.querySelector("summary")!.textContent).toBe("Steps (1)");
  await emit([step([call("one", "succeeded")])], false, { status: "Writing…", text: "Two are **ready**, see [example.com](https://example.com/x) and <b>this</b>" });
  const text = document.querySelector("[data-live-text]")!;
  expect(text.querySelector("strong")!.textContent).toBe("ready");
  expect(text.querySelector("a")!.getAttribute("href")).toBe("https://example.com/x");
  expect(text.querySelector("b")).toBeNull();
  expect(text.textContent).toContain("<b>this</b>");
  expect(document.querySelector(".so-live-caret")).not.toBeNull();
});

test("a reply that ends failed drops its partial text at once; one that answered keeps it until the saved message", async () => {
  await emit([step([])], false, { status: "Writing…", text: "Half of an answer" });
  await emit([step([])], true, { ok: false, text: "" });
  expect(document.querySelector("[data-live-text]")).toBeNull();
  expect(done).toHaveBeenCalledOnce();
  await act(async () => root.render(createElement(WatchedReply, { key: "again" })));
  await emit([step([])], false, { status: "Writing…", text: "The whole answer" });
  await emit([step([])], true, { ok: true, text: "" });
  expect(document.querySelector("[data-live-text]")!.textContent).toBe("The whole answer");
});

test("lead live reply draws joined message parts in order, never shows Working on it, and keeps stopped work", async () => {
  function Lead() { return createElement(LiveReplyBubble, { live: useLiveReply(chat, true, done), leadName: "Lead", look: "lead" }); }
  await act(async () => root.render(createElement(Lead)));
  const parts = [
    { kind: "work", id: "w1", summary: "Read 2 tasks", calls: [{ id: "a", label: "Read tasks", state: "succeeded" }] },
    { kind: "message", id: "m5", message: 5, text: "Check GitHub commits too." },
    { kind: "work", id: "w2", summary: "Searched the web for GitHub commits", calls: [{ id: "b", label: "Searched the web for GitHub commits", state: "succeeded" }] },
  ];
  await emit([], false, { turn: 9, startedAt: Date.now() - 10_000, status: "Working on it", work: { v: 1, parts, now: "Working on it" } });
  const article = document.querySelector("[data-live-reply]")!;
  expect(document.querySelector("[data-live-status]")!.textContent).toBe("Thinking");
  expect([...article.children].map(one => one.getAttribute("data-work-row") ?? one.getAttribute("data-joined-message") ?? (one.hasAttribute("data-live-row") ? "live" : one.className)))
    .toEqual(["w1", "5", "w2", "live"]);
  expect(article.querySelector('[data-joined-message="5"]')!.getAttribute("aria-label")).toBe("You");
  // Stopping keeps the work rows and shows quiet stopped text instead of dropping them like an error.
  await emit([], true, { turn: 9, ok: false, stopped: true, text: "Partial findings before stop." });
  expect(article.querySelector("[data-work-row='w1']")).not.toBeNull();
  expect(article.querySelector('[data-joined-message="5"]')).not.toBeNull();
  expect(document.querySelector("[data-live-text]")!.textContent).toBe("Partial findings before stop.");
  expect(article.querySelector("[data-stopped-answer]")!.textContent).toBe("You stopped this answer.");
  expect(document.querySelector("[data-live-row]")).toBeNull();
});

// Last: a stream the hub gave up on stays given up for the rest of this file.
test("a lost connection dims what was written and asks for the saved state", async () => {
  await emit([step([call("pending", "running"), call("done", "succeeded")])], false, { status: "Writing…", text: "Partway there" });
  await act(async () => { Events.latest.readyState = Events.CLOSED; Events.latest.dispatchEvent(new Event("error")); });
  // An unresolved call becomes unknown; the line says so and reloads, never reading as working or finished.
  expect(rows().map(row => row.dataset.state)).toEqual(["unknown", "succeeded"]);
  expect(document.querySelector("[data-live-status]")!.textContent).toBe("Connection lost — reloading");
  expect(document.querySelector("[data-live-reply]")!.hasAttribute("data-live-lost")).toBe(true);
  expect(document.querySelector("[data-live-text]")!.textContent).toBe("Partway there");
  // A late turn from the closed stream must not replace the saved-state prompt.
  await emit([], true, { text: "Late answer" });
  expect(document.querySelector("[data-live-status]")!.textContent).toBe("Connection lost — reloading");
  expect(document.querySelector("[data-live-text]")!.textContent).toBe("Partway there");
});
