// @vitest-environment happy-dom
/** A live status refresh on the chat page (the React app's own: the focused task's room says "change", the page reads
 * its workspace again and React draws the difference). The focused task's status moves on under the reader: the control
 * they focused, a disclosure they opened, a note they are typing and the composer's draft and selection stay as they
 * were, and the refresh only reads (GET), never posts. Mounted from the console's own payload. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { request as httpRequest, type Server } from "node:http";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { addApprover } from "../scope.js";
import { register } from "../runner.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { sealScopeFixture, T0 } from "../../test/serve-kit.js";
import { WorkspaceApp } from "./app.js";
import { lazyPartsReady } from "./lazy-views.js";

class Events extends EventTarget {
  static all: Events[] = [];
  readyState = 1;
  close = vi.fn(() => { this.readyState = 2; });
  constructor(readonly url: string) { super(); Events.all.push(this); }
  emit(name: string, data: unknown) { this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) })); }
}

let store: Store, server: Server, port = 0, cookie = "", dirs: string[] = [], repo = "";
let root: Root | null = null;

function exchange(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const one = httpRequest({ host: "127.0.0.1", port, method, path, headers }, response => {
      let text = ""; response.setEncoding("utf8");
      response.on("data", chunk => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, text }));
    });
    one.on("error", reject);
    if (body !== undefined) one.write(body);
    one.end();
  });
}

beforeEach(async () => {
  Events.all = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Events);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  store = openStore(":memory:");
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  repo = realpathSync(mkdtempSync(join(tmpdir(), "so-refresh-repo-")));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const evidence = mkdtempSync(join(tmpdir(), "so-refresh-ev-"));
  dirs = [repo, evidence];
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap");
  store.createTask({ id: "t-refresh-status", title: "Refresh safely" }, T0);
  store.placeTask(store.refFor("built-in", "t-refresh-status").id, repo);
  sealScopeFixture(store, "t-refresh-status", alex.token, "Keep the draft");
  server = createDecisionServer({ store, evidenceRoot: evidence, repos: [repo], clock: () => new Date() });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  port = address.port;
  const login = await exchange("POST", "/login", { "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ name: "alex", token: alex.token }).toString());
  cookie = String(([] as string[]).concat(login.headers["set-cookie"] ?? [])[0] ?? "").split(";")[0]!;
});
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  server.closeAllConnections?.();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

test("a pending status refresh preserves focused controls, open details and dirty inputs; the composer keeps its draft and selection", async () => {
  const first = await exchange("GET", "/chat?task=t-refresh-status&format=workspace", { cookie, accept: "application/json" });
  expect(first.status).toBe(200);
  const initial = JSON.parse(first.text) as BrowserWorkspace;
  // Every read the page makes goes to the console, as the page's own fetch would; each is recorded.
  const reads: { method: string; path: string }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(String(input), "http://console.invalid");
    const method = init?.method ?? "GET";
    reads.push({ method, path: target.pathname + target.search });
    const headers: Record<string, string> = { cookie };
    new Headers(init?.headers).forEach((value, name) => { headers[name] = value; });
    const answer = await exchange(method, target.pathname + target.search, headers);
    return new Response(answer.status === 304 ? null : answer.text, { status: answer.status, headers: { etag: String(answer.headers["etag"] ?? "") } });
  }));
  // As the app's start does: the page's split parts (here the chat part, which draws the focused task) first, then the
  // render; mounted before them, the whole app waits on that part and draws nothing.
  await lazyPartsReady(initial);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(createElement(WorkspaceApp, { initial })));
  // The focused task's room is followed while its status can still move (the page's own data says so).
  expect(initial.focus?.live).toEqual({ room: "task:t-refresh-status" });
  const stream = Events.all.find(one => new URL(one.url, "http://console.invalid").searchParams.getAll("room").includes("task:t-refresh-status"));
  expect(stream).toBeDefined();
  const region = document.querySelector("#task-chat-live")!;
  const control = region.querySelector<HTMLElement>("[data-primary-action]")!;
  expect(control.textContent).toBe("Connect a builder");
  // The reader focuses the act, opens the attempts, starts a note in the region, and has a draft half-selected.
  control.focus();
  const details = region.querySelector("details")!;
  details.open = true;
  const note = document.createElement("input");
  region.append(note); note.value = "Unsubmitted decision note";
  const composer = document.createElement("textarea");
  document.body.append(composer);
  composer.value = "An unsent chat draft";

  // The desktop rail loads independently. Wait for its initial read so a second
  // pins request or any write during the status refresh still fails this test.
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(reads).toContainEqual({ method: "GET", path: "/api/team?pins=1" });
  });
  reads.length = 0;
  // The status moves on under the reader (a builder takes the project's work), and the room says so.
  register(store, { name: "night-shift-1", host: "here", capacity: 1, repos: [repo], now: new Date(), newToken: () => "tok" });
  // Each wait is on what the page draws: its act, read again from the console.
  const drawnAct = () => region.querySelector("[data-primary-action]")?.textContent;
  const drawn = (words: (act: string | null | undefined) => boolean) => vi.waitFor(async () => { await act(async () => {}); expect(words(drawnAct())).toBe(true); });
  await act(async () => { stream!.emit("change", { at: "moved" }); });
  await drawn(act => act !== "Connect a builder");
  // One read of the page itself, and nothing posted.
  expect(reads).toEqual([{ method: "GET", path: expect.stringMatching(/^\/chat\?task=t-refresh-status(&|$)/) }]);
  const after = document.querySelector("#task-chat-live")!;
  expect(after).toBe(region);
  // Focus, the open disclosure and the typed note are as the reader left them.
  expect(document.activeElement).toBe(control);
  expect(control.isConnected).toBe(true);
  expect(details.open).toBe(true);
  expect(note.isConnected && note.value).toBe("Unsubmitted decision note");
  // The composer keeps its draft and its selection through the next refresh too.
  composer.focus(); composer.setSelectionRange(3, 8);
  reads.length = 0;
  store.hold(store.lookupRef("t-refresh-status")!.id, "wait for the names", null, new Date());
  await act(async () => { stream!.emit("change", { at: "again" }); });
  await drawn(act => act === "Review hold");
  expect(reads.length > 0 && reads.every(one => one.method === "GET")).toBe(true);
  expect(document.activeElement).toBe(composer);
  expect(composer.value).toBe("An unsent chat draft");
  expect([composer.selectionStart, composer.selectionEnd]).toEqual([3, 8]);
});
