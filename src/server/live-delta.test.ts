/**
 * Server-side `/live` SSE delta protocol and per-viewer access enforcement:
 * - `workspace`: typed `task-state` and `task-now` deltas with monotonic cursors,
 *   filtered per viewer against live repo access and scope changes (`noop` / `resync`).
 * - `task:<root>`: typed `task-now` deltas on live activity / `agent_now` updates,
 *   `resync` on structural changes, secret redaction, and `localLive` separation.
 * - `chat`: typed `chat-message` deltas projected through the full-read pipeline,
 *   isolated per viewer and dropped on session revocation or scope narrowing.
 */
import { createTestWorld } from "../../test/test-world.js";
import { beforeEach, describe, expect, test } from "vitest";
import { acquire } from "../claim.js";
import { register } from "../runner.js";
import { addApprover } from "../scope.js";
import { captureRunLiveDetail, type Store } from "../store.js";
import { presented, T0 } from "../../test/serve-kit.js";
import { LIVE_FRAMES_HEADER } from "../browser/live-supervisor.js";
import { isLiveDelta, readLiveCursor, type LiveDelta } from "../live-delta.js";
import { subscriptionCredentialKey } from "../converse.js";
import { verifyApproverStanding } from "../principal.js";
import { PersistentSessions } from "./session.js";

const w = createTestWorld({ phases: false, approver: false, closeAll: true, serve: false });
const url = (path: string) => w.url(path);
let store: Store;
let repoA: string;
let repoB: string;
let alexToken: string;
let robinToken: string;

const live = (...rooms: string[]) => `/live?${rooms.map(one => `room=${encodeURIComponent(one)}`).join("&")}`;

async function login(name: string, token: string): Promise<string> {
  const response = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name, token }), redirect: "manual" });
  expect(response.status).toBe(303);
  return (response.headers.get("set-cookie") ?? "").split(";")[0] as string;
}

function placed(id: string, repo: string): number {
  store.createTask({ id, title: `work ${id}` }, T0);
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, repo);
  return ref;
}

function running(id: string, repo: string): { ref: number; run: number } {
  const ref = placed(id, repo);
  const taken = acquire(store, ref, "builder-1", { token: "tok-builder-1", now: new Date(), ttlMs: 3_600_000 });
  if (!taken.ok) throw new Error("claim failed");
  const run = store.startRun({ taskRef: ref, leaseId: taken.claim.leaseId, runner: "builder-1", branch: `b-${id}`, worktree: `/pool/${id}`, now: new Date(), ...presented(store, ref, "builder") });
  return { ref, run };
}

async function openStream(path: string, cookie: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(url(path), { headers: { cookie, accept: "text/event-stream", ...headers }, signal: controller.signal, redirect: "manual" });
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const reader = response.status === 200 ? response.body!.getReader() : null;
  let buffer = "";
  const decoder = new TextDecoder();
  const until = async (done: (all: typeof events) => boolean, ms = 5_000): Promise<typeof events> => {
    const deadline = Date.now() + ms;
    while (!done(events) && reader !== null && Date.now() < deadline) {
      const next = await Promise.race([reader.read(), new Promise<null>(resolve => setTimeout(() => resolve(null), Math.max(1, deadline - Date.now())))]); // guard: bound SSE read ceiling
      if (next === null || next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
        const name = /^event: (.+)$/m.exec(block)?.[1], raw = /^data: (.+)$/m.exec(block)?.[1];
        if (name !== undefined && raw !== undefined) events.push({ event: name, data: JSON.parse(raw) as Record<string, unknown> });
      }
    }
    return events;
  };
  return { response, events, until, close: () => controller.abort() };
}

beforeEach(async () => {
  ({ store } = w);
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  repoA = w.dir("so-live-delta-a-", true);
  repoB = w.dir("so-live-delta-b-", true);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex failed");
  alexToken = alex.token;
  const robin = addApprover(store, "robin", T0, { name: "alex", token: alexToken });
  if (!robin.ok) throw new Error("robin failed");
  robinToken = robin.token;
  expect(store.setAccountProjects("robin", [repoB], "alex", T0)).toEqual({ ok: true });
  register(store, { name: "builder-1", host: "here", capacity: 4, repos: [repoA, repoB], now: new Date(), newToken: () => "tok-builder-1" });
  await w.boot({ repos: [repoA, repoB], clock: () => new Date() });
});

describe("workspace deltas and per-viewer access", () => {
  test("task state changes emit typed task-state deltas with monotonic cursors and per-viewer repo filtering", async () => {
    placed("t-a", repoA);
    placed("t-b", repoB);
    const alexCookie = await login("alex", alexToken);
    const robinCookie = await login("robin", robinToken);
    const alexStream = await openStream(live("workspace"), alexCookie);
    const robinStream = await openStream(live("workspace"), robinCookie);
    try {
      const wsEvents = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");
      await alexStream.until(all => wsEvents(all).length >= 1);
      await robinStream.until(all => wsEvents(all).length >= 1);

      const alexInit = wsEvents(alexStream.events)[0]!.data;
      const robinInit = wsEvents(robinStream.events)[0]!.data;
      expect(readLiveCursor(alexInit)).toBe(1);
      expect(alexInit["delta"]).toBeUndefined();
      expect(readLiveCursor(robinInit)).toBe(1);
      expect(robinInit["delta"]).toBeUndefined();

      // Move task in project A -> Alex gets typed task-state delta, Robin gets noop with zero project A leakage.
      expect(store.setTaskState("t-a", "cancelled", new Date())).toEqual({ ok: true });
      await alexStream.until(all => wsEvents(all).length >= 2);
      await robinStream.until(all => wsEvents(all).length >= 2);

      const alexSecond = wsEvents(alexStream.events)[1]!.data;
      expect(readLiveCursor(alexSecond)).toBe(2);
      expect(isLiveDelta(alexSecond["delta"])).toBe(true);
      expect(alexSecond["delta"]).toMatchObject({
        kind: "task-state",
        tasks: [{ taskId: "t-a", rootId: "t-a", state: "cancelled", repo: repoA }],
      });

      const robinSecond = wsEvents(robinStream.events)[1]!.data;
      expect(readLiveCursor(robinSecond)).toBe(2);
      expect(robinSecond["delta"]).toEqual({ kind: "noop" });
      expect(JSON.stringify(robinStream.events)).not.toContain("t-a");
      expect(JSON.stringify(robinStream.events)).not.toContain(repoA);

      // Wait past workspace minIntervalMs (1 s) and move task in project B -> Robin receives project B delta with cursor 3.
      await new Promise(resolve => setTimeout(resolve, 1_050)); // guard: bound workspace 1s settle window
      expect(store.setTaskState("t-b", "cancelled", new Date())).toEqual({ ok: true });
      await robinStream.until(all => wsEvents(all).length >= 3);
      const robinThird = wsEvents(robinStream.events)[2]!.data;
      expect(readLiveCursor(robinThird)).toBe(3);
      expect(robinThird["delta"]).toMatchObject({
        kind: "task-state",
        tasks: [{ taskId: "t-b", rootId: "t-b", state: "cancelled", repo: repoB }],
      });

      // Narrow Robin's projects_json directly (without rotating session) and mutate project B -> Robin gets resync, zero task data.
      await new Promise(resolve => setTimeout(resolve, 1_050)); // guard: bound workspace 1s settle window
      store.handle.prepare("UPDATE approver SET projects_json = '[]' WHERE name = 'robin'").run();
      placed("t-b2", repoB);
      await robinStream.until(all => wsEvents(all).length >= 4);
      const robinFourth = wsEvents(robinStream.events)[3]!.data;
      expect(readLiveCursor(robinFourth)).toBe(4);
      expect(robinFourth["delta"]).toEqual({ kind: "resync" });
      expect(JSON.stringify(robinFourth)).not.toContain("t-b2");
    } finally {
      alexStream.close();
      robinStream.close();
    }
  });
});

describe("task room live-now deltas, localLive separation, and redaction", () => {
  test("framed task room emits task-now deltas on activity and agent_now updates, resync on structural changes, and redacts secrets", async () => {
    const { ref, run } = running("t-watch", repoA);
    const cookie = await login("alex", alexToken);
    const page = await openStream(live("task:t-watch"), cookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      const taskChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "task:t-watch");
      await page.until(all => all.some(one => one.event === "synced"));
      expect(readLiveCursor(taskChanges(page.events)[0]!.data)).toBe(1);
      expect(taskChanges(page.events)[0]!.data["delta"]).toBeUndefined();

      // 1. Live activity update -> task-now delta with cursor 2.
      const t1 = new Date();
      store.recordRunActivity(run, "command", t1);
      await page.until(all => taskChanges(all).length >= 2);
      const second = taskChanges(page.events)[1]!.data;
      expect(readLiveCursor(second)).toBe(2);
      expect(isLiveDelta(second["delta"])).toBe(true);
      expect(second["delta"]).toMatchObject({
        kind: "task-now",
        taskId: "t-watch",
        rootId: "t-watch",
        runId: run,
        activity: { what: "Ran a command", worker: "online" },
      });

      // 2. agent_now plan + intent update (with a secret-shaped string and command text while run commands are captured on):
      // non-local cookie viewer must never receive raw command text (`localLive: false`) or secrets.
      captureRunLiveDetail(store, run, true, new Date());
      const secret = ["sk", "ant", "api03", "abcdefghij".repeat(4)].join("-");
      const t2 = new Date(t1.getTime() + 1_000).toISOString();
      const attemptKey = String((store.handle.prepare("SELECT attempt_key FROM run WHERE id = ?").get(run) as { attempt_key: string }).attempt_key);
      store.handle.prepare(`INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at, plan_json, plan_at, intent_text, intent_item, intent_at)
        VALUES (?, ?, ?, 'busy', ?, ?, ?, ?, ?, 2, ?)`).run(
        ref,
        run,
        attemptKey,
        t2,
        t2,
        JSON.stringify([{ text: "Reproduce delay", status: "done" }, { text: `Check ${secret}`, status: "active" }]),
        t2,
        `echo hidden-cmd`,
        t2,
      );
      await page.until(all => taskChanges(all).length >= 3);
      const third = taskChanges(page.events)[2]!.data;
      expect(readLiveCursor(third)).toBe(3);
      const thirdDelta = third["delta"] as Extract<LiveDelta, { kind: "task-now" }>;
      expect(thirdDelta.kind).toBe("task-now");
      expect(thirdDelta.activity.now?.plan).toMatchObject({ done: 1, total: 2 });
      expect(JSON.stringify(third)).not.toContain(secret);
      expect(JSON.stringify(third)).not.toContain("api03");
      expect(JSON.stringify(third)).not.toContain("hidden-cmd");

      // 3. Structural change (open decision containing a secret) -> resync delta with cursor 4, zero secret leakage.
      store.handle.prepare("INSERT INTO decision (run, urgency, state, recap, question, options, recommendation, created_at) VALUES (?, 'blocking', 'open', ?, ?, '[]', 'one', ?)")
        .run(run, `Recap ${secret}`, `Use ${secret}?`, new Date(t1.getTime() + 2_000).toISOString());
      await page.until(all => taskChanges(all).length >= 4);
      const fourth = taskChanges(page.events)[3]!.data;
      expect(readLiveCursor(fourth)).toBe(4);
      expect(fourth["delta"]).toEqual({ kind: "resync" });
      expect(JSON.stringify(page.events)).not.toContain(secret);
      expect(JSON.stringify(page.events)).not.toContain("api03");
    } finally {
      page.close();
    }
  });
});

describe("chat room chat-message deltas and revocation", () => {
  test("new messages on an admitted thread emit typed chat-message deltas and workspace emits noop; revoked session gets gone", async () => {
    store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repoA, repoB]);
    if (!standing.ok) throw new Error("standing failed");
    const sessionId = store.mintLeadSession({
      approver: "alex",
      approverGeneration: standing.who.generation,
      credentialKey: subscriptionCredentialKey("claude-subscription"),
      ceilingMicrousd: 0,
      ceilingDigest: standing.who.ceilingDigest,
      termsDigest: "terms-test",
    }, T0);
    const thread = store.openLeadThread("alex", standing.who, T0, { kind: "lead" }).thread;

    const alexCookie = await login("alex", alexToken);
    const robinCookie = await login("robin", robinToken);
    const alexPage = await openStream(live("chat", "workspace"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    const robinPage = await openStream(live("chat"), robinCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await alexPage.until(all => all.some(one => one.event === "synced"));
      await robinPage.until(all => all.some(one => one.event === "synced"));
      const initTurn = alexPage.events.find(one => one.event === "turn" && one.data["room"] === "chat")!;
      expect(readLiveCursor(initTurn.data)).toBe(1);

      const chatChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "chat");
      const wsChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");

      // Insert a persisted message in Alex's thread -> Alex receives chat-message delta (cursor 2) and workspace noop; Robin sees nothing.
      store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'assistant', ?, NULL, ?, 0)")
        .run(thread.id, "All checks passed on the build.", new Date().toISOString());
      await alexPage.until(all => chatChanges(all).length >= 1 && wsChanges(all).length >= 2);
      const chatDeltaFrame = chatChanges(alexPage.events)[0]!.data;
      expect(readLiveCursor(chatDeltaFrame)).toBe(2);
      expect(isLiveDelta(chatDeltaFrame["delta"])).toBe(true);
      expect(chatDeltaFrame["delta"]).toMatchObject({
        kind: "chat-message",
        sessionId,
        threadId: thread.id,
        pendingTurnId: null,
        failure: null,
      });
      const delta = chatDeltaFrame["delta"] as Extract<LiveDelta, { kind: "chat-message" }>;
      expect(delta.messages).toHaveLength(1);
      expect(delta.messages[0]!.text).toBe("All checks passed on the build.");
      expect(wsChanges(alexPage.events)[1]!.data["delta"]).toEqual({ kind: "noop" });
      expect(chatChanges(robinPage.events)).toHaveLength(0);
      expect(JSON.stringify(robinPage.events)).not.toContain("All checks passed");

      // Revoke Alex's web session, then write a private message -> Alex hears gone + ended, NEVER the message.
      store.dropWebSession(PersistentSessions.hash(alexCookie.split("=")[1]!));
      store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'assistant', ?, NULL, ?, 0)")
        .run(thread.id, "Private after revocation.", new Date(Date.now() + 1_000).toISOString());
      await alexPage.until(all => all.some(one => one.event === "ended"), 2_000);
      expect(alexPage.events.some(one => one.event === "gone")).toBe(true);
      expect(JSON.stringify(alexPage.events)).not.toContain("Private after revocation");
    } finally {
      alexPage.close();
      robinPage.close();
    }
  });
});
