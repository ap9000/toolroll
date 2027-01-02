/** One live stream per page through the server (GET /live): each room is admitted with its page's own checks, a write
 * reaches the rooms it touches at once, who else is here, the last-activity line on Task, Home and Crew, and the
 * stream's rooms: workspace, task, flow, team. */
import { createTestWorld } from "../test/test-world.js";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { acquire } from "./claim.js";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { type Store } from "./store.js";
import type { BrowserTaskView, BrowserWorkspace } from "./browser-workspace.js";
import { presented, T0 } from "../test/serve-kit.js";
import { mintApiToken } from "./api-tokens.js";
import { flowFromSteps } from "./flows.js";
import { compileWorkflowDraft, presetDraft } from "./workflow-draft.js";
import { LIVE_FRAMES_HEADER } from "./browser/live-supervisor.js";
import { PING_BUDGET, PingBudget } from "./server/live.js";

const w = createTestWorld({ phases: false, approver: false, closeAll: true, serve: false });
const { url } = w;
let store: Store;
let base: string;
let evidenceRoot: string;
let repoA: string;
let repoB: string;
let alexToken: string;
/** A page's stream for these rooms. */
const live = (...rooms: string[]) => `/live?${rooms.map(one => `room=${encodeURIComponent(one)}`).join("&")}`;
const taskRoom = (task: string) => `task:${encodeURIComponent(task)}`;
let robinToken: string;

async function login(name: string, token: string): Promise<string> {
  const response = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" });
  expect(response.status).toBe(303);
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

/** A running task in a project: placed, claimed on a live lease, its run started. */
function running(id: string, repo: string): number {
  store.createTask({ id, title: `work ${id}` }, T0);
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, repo);
  const taken = acquire(store, ref, "builder-1", { token: "tok-builder-1", now: new Date(), ttlMs: 3_600_000 });
  if (!taken.ok) throw new Error("claim failed");
  return store.startRun({ taskRef: ref, leaseId: taken.claim.leaseId, runner: "builder-1", branch: `b-${id}`, worktree: `/pool/${id}`, now: new Date(), ...presented(store, ref, "builder") });
}

/** An open stream's events, read as they arrive until `until` says enough (or the wait runs out). */
async function stream(path: string, cookie: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(url(path), { headers: { ...(cookie === "" ? {} : { cookie }), accept: "text/event-stream", ...headers }, signal: controller.signal, redirect: "manual" });
  const events: { event: string; data: unknown }[] = [];
  const reader = response.status === 200 ? response.body!.getReader() : null;
  let buffer = "";
  const decoder = new TextDecoder();
  const until = async (done: (all: typeof events) => boolean, ms = 5_000): Promise<typeof events> => {
    const deadline = Date.now() + ms;
    while (!done(events) && reader !== null && Date.now() < deadline) {
      const next = await Promise.race([reader.read(), new Promise<null>(resolve => setTimeout(() => resolve(null), deadline - Date.now()))]);
      if (next === null || next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
        const name = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
        if (name !== undefined && data !== undefined) events.push({ event: name, data: JSON.parse(data) });
      }
    }
    return events;
  };
  return { response, events, until, close: () => controller.abort() };
}

beforeEach(async () => {
  ({ store, evidenceRoot } = w);
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  repoA = w.dir("standing-orders-live-tasks-a-", true);
  repoB = w.dir("standing-orders-live-tasks-b-", true);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap failed");
  alexToken = alex.token;
  const robin = addApprover(store, "robin", T0, { name: "alex", token: alexToken });
  if (!robin.ok) throw new Error("robin");
  robinToken = robin.token;
  // Robin works in project B only.
  expect(store.setAccountProjects("robin", [repoB], "alex", T0)).toEqual({ ok: true });
  register(store, { name: "builder-1", host: "here", capacity: 4, repos: [repoA, repoB], now: new Date(), newToken: () => "tok-builder-1" });
  await w.boot({ repos: [repoA, repoB], clock: () => new Date(Date.now()) });
  base = w.base;

});

describe("the task room", () => {
  test("a signed-in page hears where the task stands, then a nudge when the agent does something", async () => {
    const run = running("t-live", repoA);
    const cookie = await login("alex", alexToken);
    const page = await stream(live(taskRoom("t-live")), cookie);
    expect(page.response.status).toBe(200);
    expect(page.response.headers.get("content-type")).toBe("text/event-stream");
    const [first] = await page.until(all => all.some(one => one.event === "here"));
    expect(first).toMatchObject({ event: "change", data: { room: "task:t-live", at: expect.stringMatching(/^[0-9a-f]{16}$/) } });

    // The agent runs a command: the next tick nudges, with no task data in it.
    store.recordRunActivity(run, "command", new Date());
    const changes = (await page.until(all => all.filter(one => one.event === "change").length >= 2)).filter(one => one.event === "change");
    expect(changes).toHaveLength(2);
    expect(changes[1]!.data).not.toEqual(changes[0]!.data);
    expect(Object.keys(changes[1]!.data as object)).toEqual(["room", "at", "revision"]);
    expect((changes[1]!.data as { room: string }).room).toBe("task:t-live");
    page.close();
  });

  test("a reader that asks for frames hears `hello` first (this server run, its tick), then the same room events; one that doesn't hears no hello", async () => {
    running("t-hello", repoA);
    const cookie = await login("alex", alexToken);
    const framed = await stream(live(taskRoom("t-hello")), cookie, { [LIVE_FRAMES_HEADER]: "1" });
    const again = await stream(live("workspace"), cookie, { [LIVE_FRAMES_HEADER]: "1" });
    const plain = await stream(live(taskRoom("t-hello")), cookie);
    const [hello, first] = await framed.until(all => all.some(one => one.event === "synced"));
    // The hello names this stream for its own page's probe (fluid pages 1b): server-minted, one per stream.
    expect(hello).toEqual({ event: "hello", data: { incarnation: expect.stringMatching(/^[0-9a-f]{18}$/), tick: 15_000, conn: expect.stringMatching(/^[0-9a-f]{24}$/) } });
    expect(first).toMatchObject({ event: "change", data: { room: "task:t-hello" } });
    // `synced` comes after every room's first words (the task's change and who is here).
    expect(framed.events.map(one => one.event).slice(0, 4)).toEqual(["hello", "change", "here", "synced"]);
    const [helloAgain] = await again.until(all => all.length > 0);
    const conn = (one: { data: unknown }) => (one.data as { conn: string }).conn;
    expect(helloAgain).toEqual({ event: "hello", data: { ...(hello!.data as object), conn: expect.stringMatching(/^[0-9a-f]{24}$/) } });
    expect(conn(helloAgain!)).not.toBe(conn(hello!));
    const [plainFirst] = await plain.until(all => all.some(one => one.event === "here"));
    expect(plainFirst).toMatchObject({ event: "change", data: { room: "task:t-hello" } });
    expect(plain.events.some(one => one.event === "hello" || one.event === "synced")).toBe(false);
    for (const one of [framed, again, plain]) one.close();
  });

  test("a revision's address follows its family: the stream is the family root's", async () => {
    running("t-root", repoA);
    const cookie = await login("alex", alexToken);
    const missing = await stream(live(taskRoom("nothing-here")), cookie);
    expect(missing.response.status).toBe(404);
    const ok = await stream(live(taskRoom("t-root")), cookie);
    expect(ok.response.status).toBe(200);
    ok.close();
  });

  test("without a signed-in browser session there is no stream", async () => {
    running("t-anon", repoA);
    const anonymous = await stream(live(taskRoom("t-anon")), "");
    expect(anonymous.response.status).not.toBe(200);
    expect(anonymous.response.headers.get("content-type") ?? "").not.toContain("text/event-stream");
  });

  test("a project-scoped account hears only its own projects' tasks, and who else is looking", async () => {
    running("t-a", repoA);
    running("t-b", repoB);
    const alex = await login("alex", alexToken), robin = await login("robin", robinToken);
    const outside = await stream(live(taskRoom("t-a")), robin);
    expect(outside.response.status).toBe(404);
    expect(outside.response.headers.get("content-type") ?? "").not.toContain("text/event-stream");

    const alexOn = await stream(live(taskRoom("t-b")), alex);
    expect(alexOn.response.status).toBe(200);
    await alexOn.until(all => all.some(one => one.event === "here"));
    const robinOn = await stream(live(taskRoom("t-b")), robin);
    expect(robinOn.response.status).toBe(200);
    const heard = await alexOn.until(all => all.some(one => one.event === "here" && (one.data as { people: string[] }).people.includes("robin")));
    expect(heard.filter(one => one.event === "here").at(-1)!.data).toEqual({ room: "task:t-b", people: ["robin"] });
    const robinHeard = await robinOn.until(all => all.some(one => one.event === "here" && (one.data as { people: string[] }).people.includes("alex")));
    expect(robinHeard.filter(one => one.event === "here").at(-1)!.data).toEqual({ room: "task:t-b", people: ["alex"] });

    // Robin leaves: Alex hears it.
    robinOn.close();
    const after = await alexOn.until(all => { const last = all.filter(one => one.event === "here").at(-1); return last !== undefined && (last.data as { people: string[] }).people.length === 0; });
    expect(after.filter(one => one.event === "here").at(-1)!.data).toEqual({ room: "task:t-b", people: [] });
    alexOn.close();
  });
});

describe("the task room on the bus", () => {
  const changes = (all: { event: string }[]) => all.filter(one => one.event === "change").length;

  test("a person granted one project never hears another project's writes or who is there, and is dropped when narrowed", async () => {
    const runA = running("t-a", repoA), runB = running("t-b", repoB);
    const alex = await login("alex", alexToken), robin = await login("robin", robinToken);
    const robinOn = await stream(live(taskRoom("t-b")), robin);
    await robinOn.until(all => all.some(one => one.event === "here"));
    const alexOn = await stream(live(taskRoom("t-a")), alex);
    await alexOn.until(all => all.some(one => one.event === "here"));

    // Work in project A: Alex hears it before the stream's next 15 s beat (`until` gives up after 5); Robin, in project B
    // only, hears nothing.
    store.recordRunActivity(runA, "command", new Date());
    await alexOn.until(all => changes(all) >= 2);
    expect(changes(alexOn.events)).toBe(2);

    // Work in project B reaches Robin; the project A write before it never did (it would be a third change).
    store.recordRunActivity(runB, "command", new Date());
    await robinOn.until(all => changes(all) >= 2);
    expect(changes(robinOn.events)).toBe(2);
    expect(JSON.stringify(robinOn.events)).not.toContain("alex");

    const steps = url("/t/t-b/steps");
    const tag = (await fetch(steps, { headers: { cookie: robin } })).headers.get("etag");
    expect(tag).toBeTruthy();
    const condition = { cookie: robin, "if-none-match": tag! };
    expect((await fetch(steps, { headers: condition })).status).toBe(304);
    // Robin's projects narrow (itself a write): the stream ends at once, not at the next poll.
    expect(store.setAccountProjects("robin", [repoA], "alex", new Date())).toEqual({ ok: true });
    await robinOn.until(all => all.some(one => one.event === "ended"), 2_000);
    const denied = await fetch(steps, { headers: condition, redirect: "manual" });
    expect(denied.status).toBe(303);
    expect(denied.headers.get("location")).toMatch(/^\/login/);
    expect(denied.headers.has("etag")).toBe(false);
    expect(robinOn.events.slice(-2).map(one => one.event)).toEqual(["gone", "ended"]);
    robinOn.close(); alexOn.close();
  });

  test("a task chat room admits by task family scope and drops when the viewer's projects narrow", async () => {
    running("t-a", repoA);
    running("t-b", repoB);
    const robin = await login("robin", robinToken);
    const outside = await stream(live("chat?task=t-a"), robin);
    expect(outside.response.status).toBe(404);

    const robinChat = await stream(live("chat?task=t-b"), robin, { [LIVE_FRAMES_HEADER]: "1" });
    expect(robinChat.response.status).toBe(200);
    await robinChat.until(all => all.some(one => one.event === "synced"), 2_000);
    expect(store.setAccountProjects("robin", [repoA], "alex", new Date())).toEqual({ ok: true });
    await robinChat.until(all => all.some(one => one.event === "ended"), 2_000);
    expect(robinChat.events.slice(-2).map(one => one.event)).toEqual(["gone", "ended"]);
    robinChat.close();
  });

  test("a drafted workflow's room opens only for the person it was drafted for", async () => {
    const target = { id: "claude", name: "Claude", model: "sonnet", models: ["sonnet"] };
    const compiled = compileWorkflowDraft(presetDraft("bug-fix", target), [target]);
    if (!compiled.ok) throw new Error("draft");
    const flow = store.createFlow({ repo: repoB, by: "alex", name: "Payroll rescue", definitionJson: JSON.stringify(compiled.definition) }, T0);
    const statuses = [];
    for (const [name, token] of [["alex", alexToken], ["robin", robinToken]] as const) {
      const page = await stream(live(`flow:${flow}`), await login(name, token));
      statuses.push(page.response.status);
      page.close();
    }
    expect(statuses).toEqual([200, 404]);
  });

  test("redaction holds: a key-shaped string written at runtime never reaches the stream", async () => {
    const run = running("t-secret", repoA);
    const cookie = await login("alex", alexToken);
    const page = await stream(live(taskRoom("t-secret")), cookie);
    await page.until(all => all.some(one => one.event === "here"));
    const key = ["sk", "ant", "api03", Array.from({ length: 40 }, (_, index) => "abcdefghij"[index % 10]).join("")].join("-");
    store.recordRunActivity(run, "command", new Date());
    store.handle.prepare("INSERT INTO decision (run, urgency, state, recap, question, options, recommendation, created_at) VALUES (?, 'blocking', 'open', ?, ?, '[]', 'one', ?)")
      .run(run, `The tool call was given ${key}`, `Use ${key}?`, new Date().toISOString());
    await page.until(all => changes(all) >= 3, 2_000);
    expect(changes(page.events)).toBeGreaterThanOrEqual(2);
    const sent = JSON.stringify(page.events);
    expect(sent).not.toContain(key);
    expect(sent).not.toContain("api03");
    for (const one of page.events.filter(item => item.event === "change")) expect(Object.keys(one.data as object)).toEqual(["room", "at", "revision"]);
    page.close();
  });
});

describe("what the agent did last, on every page that shows a running task", () => {
  const read = async (cookie: string, path: string): Promise<BrowserWorkspace> => {
    await (await fetch(url(path), { headers: { cookie } })).text();
    const response = await fetch(url(`${path}${path.includes("?") ? "&" : "?"}format=workspace`), { headers: { cookie } });
    expect(response.status).toBe(200);
    return response.json() as Promise<BrowserWorkspace>;
  };

  test("the recorded activity is our words only: nothing a tool was given reaches the page", async () => {
    const run = running("t-quiet", repoA);
    const cookie = await login("alex", alexToken);
    const task = (await read(cookie, "/t/t-quiet")).view as BrowserTaskView;
    expect(task.activity).toMatchObject({ what: "Started", worker: "online" });
    store.recordRunActivity(run, "lookup", new Date());
    const body = await (await fetch(url("/t/t-quiet?format=workspace"), { headers: { cookie } })).text();
    expect(body).toContain('"what":"Looked something up"');
  });
});

describe("one stream per page", () => {
  test("rooms are validated before anything is looked up; a malformed or repeated room opens nothing", async () => {
    const cookie = await login("alex", alexToken);
    for (const path of ["/live", live("nowhere"), live("task:"), live("flow:0"), live("flow:1?card=x"), live("workspace?x=1"), live("chat?task=a&project=b"),
      live("workspace", "workspace"), live("team", "team?conversation=c"), `${live("workspace")}&other=1`, live("a", "b", "c", "d", "e", "f")]) {
      const page = await stream(path, cookie);
      expect(page.response.status, path).toBe(400);
      expect(await page.response.json(), path).toEqual({ error: "room" });
    }
  });

  test("a page's rooms share one stream: the workspace hears every write, the task only its own", async () => {
    const runA = running("t-a", repoA);
    running("t-other", repoB);
    const cookie = await login("alex", alexToken);
    const page = await stream(live("workspace", taskRoom("t-a")), cookie);
    expect(page.response.status).toBe(200);
    await page.until(all => all.some(one => one.event === "here"));
    const of = (room: string) => page.events.filter(one => one.event === "change" && (one.data as { room: string }).room === room).length;
    expect(of("workspace")).toBe(1);
    expect(of("task:t-a")).toBe(1);
    store.recordRunActivity(runA, "command", new Date());
    await page.until(() => of("workspace") >= 2 && of("task:t-a") >= 2);
    expect([of("workspace"), of("task:t-a")]).toEqual([2, 2]);
    // Another task's write moves the workspace, not this task (a burst of writes is one workspace nudge a second).
    await new Promise(resolve => setTimeout(resolve, 1_100));
    store.createTask({ id: "t-new", title: "another" }, new Date());
    await page.until(() => of("workspace") >= 3);
    expect(of("workspace")).toBe(3);
    expect(of("task:t-a")).toBe(2);
    page.close();
  });

  test("an API token reads only the team room; a browser room answers it as the old streams did", async () => {
    running("t-a", repoA);
    const minted = mintApiToken();
    store.createApiToken({ id: minted.id, account: "alex", name: "reader", secretHash: minted.hash, access: "read", projects: [repoA], expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
    for (const room of ["workspace", taskRoom("t-a"), "chat", "flow:1"]) {
      const page = await stream(live(room), "", { authorization: `Bearer ${minted.token}` });
      expect(page.response.status, room).toBe(403);
      expect(await page.response.json()).toEqual({ error: "session" });
    }
    const team = await stream(live("team"), "", { authorization: `Bearer ${minted.token}` });
    expect(team.response.status).toBe(200);
    const [first] = await team.until(all => all.length > 0);
    expect(first).toMatchObject({ event: "change", data: { room: "team", at: expect.any(String) } });
    team.close();
    const headers = { authorization: `Bearer ${minted.token}` };
    const tag = (await fetch(url("/api/team"), { headers })).headers.get("etag");
    expect(tag).toBeTruthy();
    const conditional = { ...headers, "if-none-match": tag! };
    expect((await fetch(url("/api/team"), { headers: conditional })).status).toBe(304);
    expect(store.revokeApiToken(minted.id, "alex", new Date())).toBe(true);
    const denied = await fetch(url("/api/team"), { headers: conditional });
    expect(denied.status).toBe(401);
    expect(denied.headers.has("etag")).toBe(false);
  });

  test("signing out ends the page's rooms at the next write", async () => {
    const run = running("t-a", repoA);
    const cookie = await login("alex", alexToken);
    const page = await stream(live("workspace", taskRoom("t-a")), cookie);
    await page.until(all => all.some(one => one.event === "here"));
    const reads = new Map<string, string>();
    const other = await login("alex", alexToken);
    for (const path of ["/work/rows", "/t/t-a/steps", "/engine/chat", "/api/team"]) {
      const first = await fetch(url(path), { headers: { cookie } });
      const tag = first.headers.get("etag");
      expect(tag, path).toBeTruthy();
      const headers = { cookie, "if-none-match": `"old", ${tag!.slice(2)}` };
      const hit = await fetch(url(path), { headers });
      expect([hit.status, hit.headers.get("etag"), await hit.text()], path).toEqual([304, tag, ""]);
      expect((await fetch(url(path), { headers: { ...headers, cookie: other } })).status, path).toBe(200);
      reads.set(path, tag!);
    }
    const queued = "queued-steps";
    store.createTask({ id: queued, title: "Check access" }, new Date());
    store.placeTask(store.refFor("built-in", queued, "ours").id, repoA);
    const steps = url(`/t/${queued}/steps`);
    const tag = (await fetch(steps, { headers: { cookie } })).headers.get("etag");
    expect(tag).toBeTruthy();
    const headers = { cookie, "if-none-match": tag! };
    expect((await fetch(steps, { headers })).status).toBe(304);
    expect((await fetch(steps, { headers: { ...headers, "x-toolroll-features": "task.recovery.v1" } })).status).toBe(200);
    store.setTaskState(queued, "cancelled", new Date());
    expect((await fetch(steps, { headers })).status).toBe(200);
    const out = await w.postForm("/logout", cookie, { csrf: await csrfOf(cookie) });
    expect(out.status).toBe(303);
    for (const [path, tag] of reads) {
      const denied = await fetch(url(path), { headers: { cookie, "if-none-match": tag }, redirect: "manual" });
      expect([303, 401, 403], path).toContain(denied.status);
      expect(denied.headers.has("etag")).toBe(false);
    }
    store.recordRunActivity(run, "command", new Date());
    await page.until(all => all.filter(one => one.event === "gone").length >= 2, 3_000);
    expect(page.events.filter(one => one.event === "gone").map(one => (one.data as { room: string }).room).sort()).toEqual(["task:t-a", "workspace"]);
    page.close();
  });

  test("a project-scoped account's flow outside its projects is not found; its own opens with who is here", async () => {
    const definitionJson = JSON.stringify(flowFromSteps([{ title: "Inbox", kind: "inbox" }], null));
    const outside = store.createFlow({ repo: repoA, name: "Support", by: "alex", definitionJson }, new Date());
    const own = store.createFlow({ repo: repoB, name: "Billing", by: "alex", definitionJson }, new Date());
    const robin = await login("robin", robinToken);
    const refused = await stream(live(`flow:${outside}`), robin);
    expect(refused.response.status).toBe(404);
    expect(await refused.response.json()).toEqual({ error: "flow" });
    const page = await stream(live(`flow:${own}?editing=1`), robin);
    expect(page.response.status).toBe(200);
    const heard = await page.until(all => all.some(one => one.event === "here"));
    expect(heard.find(one => one.event === "here")!.data).toEqual({ room: `flow:${own}?editing=1`, people: [] });
    page.close();
  });
});

/** GET /live/ping (fluid pages 1b): a page's probe of its own stream, bound to that stream and the session that opened it. */
describe("the probe", () => {
  const ping = (query: string, headers: Record<string, string> = {}) => fetch(url(`/live/ping?${query}`), { headers, redirect: "manual" });
  /** A page's frames stream and the name its hello gave it. */
  async function framedPage(cookie: string, ...rooms: string[]) {
    const page = await stream(live(...(rooms.length === 0 ? ["workspace"] : rooms)), cookie, { [LIVE_FRAMES_HEADER]: "1" });
    expect(page.response.status).toBe(200);
    await page.until(all => all.some(one => one.event === "synced"));
    const conn = (page.events[0]!.data as { conn: string }).conn;
    expect(conn).toMatch(/^[0-9a-f]{24}$/);
    return { ...page, conn };
  }

  test("a ping answers 204 and the pong arrives on that very stream, with the page's number", async () => {
    const cookie = await login("alex", alexToken);
    const page = await framedPage(cookie);
    const other = await framedPage(cookie);
    const answer = await ping(`conn=${page.conn}&n=7`, { cookie });
    expect(answer.status).toBe(204);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    await page.until(all => all.some(one => one.event === "pong"));
    expect(page.events.find(one => one.event === "pong")!.data).toEqual({ n: 7 });
    // Only that stream: the page's other stream hears nothing of it.
    await other.until(() => false, 300);
    expect(other.events.some(one => one.event === "pong")).toBe(false);
    page.close(); other.close();
  });

  test("foreign, ended and unknown connections all hear the same 404, and no stream hears a pong", async () => {
    const alex = await login("alex", alexToken), robin = await login("robin", robinToken), alexElsewhere = await login("alex", alexToken);
    const page = await framedPage(alex);
    const refusal = async (cookie: string, conn: string) => {
      const answer = await ping(`conn=${conn}&n=1`, { cookie });
      return [answer.status, answer.headers.get("content-type"), await answer.text()];
    };
    const notFound = [404, "application/json", JSON.stringify({ error: "conn" })];
    // Another account's session, and another session of the same account: foreign.
    expect(await refusal(robin, page.conn)).toEqual(notFound);
    expect(await refusal(alexElsewhere, page.conn)).toEqual(notFound);
    // Never minted.
    expect(await refusal(alex, "0123456789abcdef01234567")).toEqual(notFound);
    expect(page.events.some(one => one.event === "pong")).toBe(false);
    // Its own session still reaches it, until it ends.
    expect((await ping(`conn=${page.conn}&n=2`, { cookie: alex })).status).toBe(204);
    page.close();
    // Once the server has seen it end (a moment), the same miss. (One ping: pings spend a per-session budget.)
    await new Promise(done => setTimeout(done, 300));
    expect(await refusal(alex, page.conn)).toEqual(notFound);
    // A stream read without frames has no name to probe at all.
    const plain = await stream(live("workspace"), alex);
    await plain.until(all => all.length > 0);
    expect(plain.events.some(one => one.event === "hello")).toBe(false);
    plain.close();
  });

  test("only a browser session pings, with exactly a conn and a number", async () => {
    const cookie = await login("alex", alexToken);
    const page = await framedPage(cookie);
    for (const query of ["", `conn=${page.conn}`, "n=1", `conn=${page.conn}&n=1&room=workspace`, `conn=${page.conn}&conn=${page.conn}&n=1`,
      `conn=${page.conn.toUpperCase()}&n=1`, `conn=${page.conn}&n=01`, `conn=${page.conn}&n=1234567890`, `conn=${page.conn}x&n=1`]) {
      const answer = await ping(query, { cookie });
      expect([answer.status, await answer.text()], query).toEqual([400, JSON.stringify({ error: "ping" })]);
    }
    // Signed out: no ping, only the way to sign in.
    const anonymous = await ping(`conn=${page.conn}&n=1`);
    expect([200, 204]).not.toContain(anonymous.status);
    // A token never pings, even its owner's.
    const minted = mintApiToken();
    store.createApiToken({ id: minted.id, account: "alex", name: "reader", secretHash: minted.hash, access: "read", projects: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, new Date());
    expect((await ping(`conn=${page.conn}&n=1`, { authorization: `Bearer ${minted.token}` })).status).toBe(403);
    expect(page.events.some(one => one.event === "pong")).toBe(false);
    page.close();
  });

  test("a conversation with no reply running says so (an idle word), and its stream says `synced` right after its rooms join", async () => {
    const cookie = await login("alex", alexToken);
    const page = await stream(live("chat", "workspace"), cookie, { [LIVE_FRAMES_HEADER]: "1" });
    expect(page.response.status).toBe(200);
    await page.until(all => all.some(one => one.event === "synced"), 2_000);
    expect(page.events.map(one => one.event)).toEqual(["hello", "turn", "change", "synced"]);
    expect(page.events[1]!.data).toMatchObject({ room: "chat", state: "idle", seq: expect.any(Number) });
    page.close();
  });

  test("a pong is a delivery: a viewer who no longer passes hears its rooms go and the stream end, never the pong", async () => {
    running("t-b", repoB);
    const robin = await login("robin", robinToken);
    const page = await framedPage(robin, taskRoom("t-b"));
    // Robin loses project B with nothing else changing about the session (no generation bump): only a delivery's proof sees it.
    store.raw().prepare("UPDATE approver SET projects_json = ? WHERE name = 'robin'").run(JSON.stringify([repoA]));
    const answer = await ping(`conn=${page.conn}&n=1`, { cookie: robin });
    expect(answer.status).toBe(404);
    await page.until(all => all.some(one => one.event === "ended"), 2_000);
    expect(page.events.filter(one => one.event === "gone").map(one => (one.data as { room: string }).room)).toEqual(["task:t-b"]);
    expect(page.events.some(one => one.event === "pong")).toBe(false);
    page.close();
  });

  test("pings spend a budget per session before any room proves its viewer: past it, 429 with Retry-After and no pong; a replayed number is refused", async () => {
    const cookie = await login("alex", alexToken);
    const page = await framedPage(cookie);
    for (let n = 1; n <= PING_BUDGET.perSession; n += 1) expect((await ping(`conn=${page.conn}&n=${n}`, { cookie })).status, String(n)).toBe(204);
    const refused = await ping(`conn=${page.conn}&n=${PING_BUDGET.perSession + 1}`, { cookie });
    expect([refused.status, await refused.text()]).toEqual([429, JSON.stringify({ error: "busy" })]);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    await page.until(all => all.filter(one => one.event === "pong").length >= PING_BUDGET.perSession);
    await page.until(() => false, 200);
    expect(page.events.filter(one => one.event === "pong")).toHaveLength(PING_BUDGET.perSession);
    // Another session has its own budget; a number that doesn't grow is a replay.
    const other = await login("alex", alexToken);
    const otherPage = await framedPage(other);
    expect((await ping(`conn=${otherPage.conn}&n=5`, { cookie: other })).status).toBe(204);
    expect((await ping(`conn=${otherPage.conn}&n=5`, { cookie: other })).status).toBe(409);
    expect((await ping(`conn=${otherPage.conn}&n=4`, { cookie: other })).status).toBe(409);
    page.close(); otherPage.close();
  });

  test("the budget's windows: per session, overall, and both open again after the window", () => {
    const budget = new PingBudget({ perSession: 2, global: 3, windowMs: 1_000 });
    expect([budget.take("a", 0), budget.take("a", 10), budget.take("a", 20)]).toEqual([{ ok: true }, { ok: true }, { ok: false, retryAfterMs: 980 }]);
    expect([budget.take("b", 30), budget.take("c", 40)]).toEqual([{ ok: true }, { ok: false, retryAfterMs: 960 }]);
    expect([budget.take("a", 1_000), budget.take("c", 1_001)]).toEqual([{ ok: true }, { ok: true }]);
  });

  test("a ping never extends the session: a tab that only pings idles out on time", async () => {
    const real = Date.now();
    const at = (hours: number) => vi.spyOn(Date, "now").mockReturnValue(real + hours * 3_600_000);
    try {
      const pinging = await login("alex", alexToken), browsing = await login("alex", alexToken);
      const pinged = await framedPage(pinging), browsed = await framedPage(browsing);
      at(11);
      expect((await ping(`conn=${pinged.conn}&n=1`, { cookie: pinging })).status).toBe(204);
      // The control: an ordinary page visit at the same time does extend its session.
      expect((await fetch(url("/settings"), { headers: { cookie: browsing }, redirect: "manual" })).status).toBe(200);
      at(13);
      expect((await fetch(url("/settings"), { headers: { cookie: browsing }, redirect: "manual" })).status).toBe(200);
      const idle = await fetch(url("/settings"), { headers: { cookie: pinging }, redirect: "manual" });
      expect(idle.status).not.toBe(200);
      expect(idle.headers.get("location") ?? "").toContain("/login");
      pinged.close(); browsed.close();
    } finally { vi.restoreAllMocks(); }
  });
});

async function csrfOf(cookie: string): Promise<string> {
  const html = await (await fetch(url("/settings"), { headers: { cookie } })).text();
  return /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? /"csrf":"([^"]+)"/.exec(html)![1]!;
}
