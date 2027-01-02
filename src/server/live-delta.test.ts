/**
 * Server-side `/live` SSE delta protocol and per-viewer access enforcement:
 * - `workspace`: typed `task-state` and `task-now` deltas with monotonic cursors,
 *   filtered per viewer against live repo access and scope changes (`noop` / `resync`).
 * - `task:<root>`: typed `task-now` deltas on live activity / `agent_now` updates,
 *   `resync` on structural changes, secret redaction, and `localLive` separation.
 * - `chat`: typed `chat-message` deltas projected through the full-read pipeline,
 *   isolated per viewer and dropped on session revocation or scope narrowing.
 */
import { request as httpRequest } from "node:http";
import { createTestWorld } from "../../test/test-world.js";
import { beforeEach, describe, expect, test } from "vitest";
import { mintApiToken } from "../api-tokens.js";
import { acquire } from "../claim.js";
import { register } from "../runner.js";
import { addApprover, approve, propose } from "../scope.js";
import { captureRunLiveDetail, type Store } from "../store.js";
import { presented, T0 } from "../../test/serve-kit.js";
import type { BrowserWorkspace } from "../browser-workspace.js";
import { applyLiveDelta, parseLiveRevision } from "../browser/live-delta.js";
import { LIVE_FRAMES_HEADER } from "../browser/live-supervisor.js";
import { parseWorkspaceText } from "../browser/workspace-client.js";
import { isLiveDelta, readLiveCursor, type LiveDelta } from "../live-delta.js";
import { subscriptionCredentialKey } from "../converse.js";
import { verifyApproverStanding } from "../principal.js";
import { liveTaskNowWave, taskFingerprintParts } from "../task-live.js";
import { prepareWorkspaceRevision } from "../workspace-revision.js";
import {
  THREAD_CHAT_FINGERPRINT_SQL,
  threadChatFingerprint,
  WATERMARK_SQL,
  WorkspaceDeltaTracker,
} from "./live-deltas.js";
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

async function openStream(path: string, cookie: string | null, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await fetch(url(path), {
    headers: { ...(cookie === null ? {} : { cookie }), accept: "text/event-stream", ...headers },
    signal: controller.signal,
    redirect: "manual",
  });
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

/** Open an SSE stream over `node:http` (without Node fetch's browser `sec-fetch-mode` header, for `terminal-remote` requests). */
async function openRawStream(path: string, headers: Record<string, string>) {
  const parsed = new URL(url(path));
  const events: { event: string; data: Record<string, unknown> }[] = [];
  let buffer = "";
  let ended = false;
  const waiters: (() => void)[] = [];
  const wake = () => { while (waiters.length > 0) waiters.shift()!(); };
  let req!: ReturnType<typeof httpRequest>;
  const status = await new Promise<number>((resolve, reject) => {
    req = httpRequest({
      host: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      method: "GET",
      headers: { host: parsed.host, accept: "text/event-stream", ...headers },
    }, res => {
      res.setEncoding("utf8");
      res.on("data", chunk => {
        buffer += String(chunk);
        for (let cut = buffer.indexOf("\n\n"); cut >= 0; cut = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
          const name = /^event: (.+)$/m.exec(block)?.[1], raw = /^data: (.+)$/m.exec(block)?.[1];
          if (name !== undefined && raw !== undefined) events.push({ event: name, data: JSON.parse(raw) as Record<string, unknown> });
        }
        wake();
      });
      res.on("end", () => { ended = true; wake(); });
      res.on("close", () => { ended = true; wake(); });
      resolve(res.statusCode ?? 0);
    });
    req.on("error", err => { ended = true; wake(); reject(err); });
    req.end();
  });
  const until = async (done: (all: typeof events) => boolean, ms = 5_000): Promise<typeof events> => {
    const deadline = Date.now() + ms;
    while (!done(events) && !ended && Date.now() < deadline) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { resolve(); }, Math.max(1, deadline - Date.now())); // guard: bound SSE read ceiling
        waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return events;
  };
  return { status, events, until, close: () => req.destroy() };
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

      // Move task in project B -> Robin receives project B delta with cursor 3 once workspace settle fires (fact-based wait, no sleep).
      expect(store.setTaskState("t-b", "cancelled", new Date())).toEqual({ ok: true });
      await robinStream.until(all => wsEvents(all).length >= 3);
      const robinThird = wsEvents(robinStream.events)[2]!.data;
      expect(readLiveCursor(robinThird)).toBe(3);
      expect(robinThird["delta"]).toMatchObject({
        kind: "task-state",
        tasks: [{ taskId: "t-b", rootId: "t-b", state: "cancelled", repo: repoB }],
      });

      // Narrow Robin's projects_json directly (without rotating session) and mutate project B -> Robin gets resync, zero task data.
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

  test("H1: task room re-proves placement on every delivery and sends gone when moved out of cookie or restricted remote token access", async () => {
    const movedCookie = running("t-move-cookie", repoB);
    const movedRemote = running("t-move-remote", repoB);

    // 1. Cookie viewer (Robin, restricted to repoB) subscribes to task in repoB.
    const robinCookie = await login("robin", robinToken);
    const robinTask = await openStream(live("task:t-move-cookie"), robinCookie, { [LIVE_FRAMES_HEADER]: "1" });

    // 2. Restricted remote token (Alex's account has ALL projects, but token is scoped to [repoB] only).
    const minted = mintApiToken();
    store.createApiToken({
      id: minted.id,
      account: "alex",
      name: "remote-repo-b",
      secretHash: minted.hash,
      access: "read",
      projects: [repoB],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      by: "alex",
    }, T0);
    const identity = store.workspaceIdentity();
    const remoteHeaders = {
      authorization: `Bearer ${minted.token}`,
      "x-toolroll-client": "terminal-remote",
      "x-toolroll-workspace": identity.id,
      "x-toolroll-recovery": identity.recoveryGeneration,
      [LIVE_FRAMES_HEADER]: "1",
    };
    const remoteTask = await openRawStream(live("task:t-move-remote"), remoteHeaders);
    expect(remoteTask.status).toBe(200);

    try {
      await robinTask.until(all => all.some(one => one.event === "synced"));
      await remoteTask.until(all => all.some(one => one.event === "synced"));

      // Move both tasks to repoA (excluded from Robin AND from Alex's repoB-scoped remote token), then write new activity.
      store.placeTask(movedCookie.ref, repoA);
      store.recordRunActivity(movedCookie.run, "command", new Date());
      await robinTask.until(all => all.some(one => one.event === "ended"));
      expect(robinTask.events.some(one => one.event === "gone" && one.data["room"] === "task:t-move-cookie")).toBe(true);
      expect(robinTask.events.some(one => one.event === "change" && one.data["delta"] !== undefined)).toBe(false);

      store.placeTask(movedRemote.ref, repoA);
      store.recordRunActivity(movedRemote.run, "command", new Date());
      await remoteTask.until(all => all.some(one => one.event === "ended"));
      expect(remoteTask.events.some(one => one.event === "gone" && one.data["room"] === "task:t-move-remote")).toBe(true);
      expect(remoteTask.events.some(one => one.event === "change" && one.data["delta"] !== undefined)).toBe(false);
    } finally {
      robinTask.close();
      remoteTask.close();
    }
  });

  test("H1: cross-repo and broken revision_of descendants are excluded from task fingerprints and fail closed to resync in workspace deltas", () => {
    const wr = prepareWorkspaceRevision(store);
    const parent = running("t-root-a", repoA);
    const child = running("t-child-b", repoB);
    // Forge a cross-repo revision_of link with no valid revision-brief artifact.
    store.handle.prepare("UPDATE task_ref SET revision_of = ? WHERE id = ?").run("t-root-a", child.ref);

    const fpBefore = taskFingerprintParts(store, "t-root-a", new Date());
    expect(fpBefore).not.toBeNull();
    // Mutating the cross-repo child must NOT perturb the root family's fingerprint.
    store.recordRunActivity(child.run, "command", new Date());
    const fpAfter = taskFingerprintParts(store, "t-root-a", new Date());
    expect(fpAfter).toEqual(fpBefore);

    // WorkspaceDeltaTracker must fail closed to resync on broken/cross-repo ancestry (never leaking parent root id).
    const tracker = new WorkspaceDeltaTracker(store);
    tracker.ensureBaseline(wr.current());
    expect(store.setTaskState("t-child-b", "cancelled", new Date())).toEqual({ ok: true });
    expect(tracker.advance(wr.current(), false, new Date())).toEqual({ kind: "resync" });
    expect(parent.run).toBeGreaterThan(0);
  });

  test("H5: WorkspaceDeltaTracker fails closed to resync on drained engine_dirty, raw deleted gaps, mixed writes, and untracked writes", () => {
    const wr = prepareWorkspaceRevision(store);
    placed("t-h5-a", repoA);
    placed("t-h5-b", repoA);
    placed("t-h5-c", repoA);
    placed("t-h5-d", repoA);
    const active = running("t-h5-live", repoA);

    // 1. Exact Codex repro: cancel A -> engine drains dirty queue (with housekeeping_cursor) -> cancel B -> resync.
    const tracker1 = new WorkspaceDeltaTracker(store);
    tracker1.ensureBaseline(wr.current());
    expect(store.setTaskState("t-h5-a", "cancelled", new Date())).toEqual({ ok: true });
    const maxSeq = Number((store.handle.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM engine_dirty").get() as { n: number }).n);
    store.handle.prepare("INSERT OR REPLACE INTO housekeeping_cursor (key, value, updated_at) VALUES ('engine-dirty:v1', ?, ?)").run(String(maxSeq), new Date().toISOString());
    store.handle.prepare("DELETE FROM engine_dirty WHERE seq <= ?").run(maxSeq);
    expect(store.setTaskState("t-h5-b", "cancelled", new Date())).toEqual({ ok: true });
    expect(tracker1.advance(wr.current(), false, new Date())).toEqual({ kind: "resync" });

    // 2. Raw delete from engine_dirty without updating housekeeping_cursor -> contiguous seq check fails -> resync.
    const tracker2 = new WorkspaceDeltaTracker(store);
    tracker2.ensureBaseline(wr.current());
    expect(store.setTaskState("t-h5-c", "cancelled", new Date())).toEqual({ ok: true });
    store.handle.prepare("DELETE FROM engine_dirty").run();
    expect(store.setTaskState("t-h5-d", "cancelled", new Date())).toEqual({ ok: true });
    expect(tracker2.advance(wr.current(), false, new Date())).toEqual({ kind: "resync" });

    // 3. Mixed write in one interval (task state + unrelated live activity) -> resync (never drops activity).
    placed("t-h5-mix", repoA);
    const tracker3 = new WorkspaceDeltaTracker(store);
    tracker3.ensureBaseline(wr.current());
    expect(store.setTaskState("t-h5-mix", "cancelled", new Date())).toEqual({ ok: true });
    store.recordRunActivity(active.run, "command", new Date());
    expect(tracker3.advance(wr.current(), false, new Date())).toEqual({ kind: "resync" });

    // 4. Untracked write (action_ledger) -> resync.
    const tracker4 = new WorkspaceDeltaTracker(store);
    tracker4.ensureBaseline(wr.current());
    store.recordAction({ at: new Date().toISOString(), actor: "alex", repo: repoA, taskId: null, runId: null, action: "settings updated", outcome: "accepted", source: "request" });
    expect(tracker4.advance(wr.current(), false, new Date())).toEqual({ kind: "resync" });

    // 5. Non-state task update (title or priority) alone or batched with a state write -> resync.
    placed("t-h5-meta", repoA);
    placed("t-h5-prio", repoA);
    const tracker5 = new WorkspaceDeltaTracker(store);
    tracker5.ensureBaseline(wr.current());
    store.handle.prepare("UPDATE task SET title = ? WHERE id = ?").run("Renamed title", "t-h5-meta");
    expect(store.setTaskState("t-h5-prio", "cancelled", new Date())).toEqual({ ok: true });
    expect(tracker5.advance(wr.current(), false, new Date())).toEqual({ kind: "resync" });

    const tracker6 = new WorkspaceDeltaTracker(store);
    tracker6.ensureBaseline(wr.current());
    store.handle.prepare("UPDATE task SET priority = 9 WHERE id = ?").run("t-h5-meta");
    expect(tracker6.advance(wr.current(), false, new Date())).toEqual({ kind: "resync" });
  });

  test("N1: shared external_id across different backends/projects never leaks runId or activity to cookie or restricted remote-token viewers", async () => {
    // Robin is restricted to repoB; Alex's minted remote token is also restricted to repoB.
    // Built-in task `shared-ext-1` lives in repoB (admitted to both); non-built-in `github` task `shared-ext-1` lives in repoA (excluded from both!).
    const builtInRef = placed("shared-ext-1", repoB);
    const foreignRef = store.refFor("github", "shared-ext-1", "ours").id;
    store.placeTask(foreignRef, repoA);
    expect(foreignRef).not.toBe(builtInRef);

    const taken = acquire(store, foreignRef, "builder-1", { token: "tok-builder-1", now: new Date(), ttlMs: 3_600_000 });
    if (!taken.ok) throw new Error("foreign claim failed");
    const foreignRun = store.startRun({
      taskRef: foreignRef,
      leaseId: taken.claim.leaseId,
      runner: "builder-1",
      branch: "b-foreign-shared",
      worktree: "/pool/foreign-shared",
      now: new Date(),
      ...presented(store, foreignRef, "builder"),
    });

    const robinCookie = await login("robin", robinToken);
    const minted = mintApiToken();
    store.createApiToken({
      id: minted.id,
      account: "alex",
      name: "n1-repo-b-only",
      secretHash: minted.hash,
      access: "read",
      projects: [repoB],
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      by: "alex",
    }, T0);
    const identity = store.workspaceIdentity();
    const remoteHeaders = {
      authorization: `Bearer ${minted.token}`,
      "x-toolroll-client": "terminal-remote",
      "x-toolroll-workspace": identity.id,
      "x-toolroll-recovery": identity.recoveryGeneration,
      [LIVE_FRAMES_HEADER]: "1",
    };

    const robinWs = await openStream(live("workspace"), robinCookie, { [LIVE_FRAMES_HEADER]: "1" });
    const remoteWs = await openRawStream(live("workspace"), remoteHeaders);
    expect(remoteWs.status).toBe(200);
    try {
      await robinWs.until(all => all.some(one => one.event === "synced"));
      await remoteWs.until(all => all.some(one => one.event === "synced"));
      const wsChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");
      const beforeRobin = wsChanges(robinWs.events).length;
      const beforeRemote = wsChanges(remoteWs.events).length;

      // Update live activity on the excluded repoA / github run sharing external_id `shared-ext-1`.
      store.recordRunActivity(foreignRun, "command", new Date());
      await robinWs.until(all => wsChanges(all).length > beforeRobin);
      await remoteWs.until(all => wsChanges(all).length > beforeRemote);

      const robinFrame = wsChanges(robinWs.events).at(-1)!.data;
      const remoteFrame = wsChanges(remoteWs.events).at(-1)!.data;
      // Identity is non-built-in -> must fail closed to resync; NEVER emit task-now, runId, or "Ran a command".
      expect(robinFrame["delta"]).toEqual({ kind: "resync" });
      expect(remoteFrame["delta"]).toEqual({ kind: "resync" });
      for (const payload of [JSON.stringify(robinWs.events), JSON.stringify(remoteWs.events)]) {
        expect(payload).not.toContain("Ran a command");
        expect(payload).not.toContain(`"runId":${foreignRun}`);
        expect(payload).not.toContain("shared-ext-1");
      }

      // Fresh authorized read also excludes the repoA run for Robin.
      const robinFresh = await fetch(url("/?format=workspace"), { headers: { cookie: robinCookie, accept: "application/json" } });
      expect(robinFresh.status).toBe(200);
      const robinBody = await robinFresh.text();
      expect(robinBody).not.toContain("Ran a command");
      expect(robinBody).not.toContain(`"runId":${foreignRun}`);
    } finally {
      robinWs.close();
      remoteWs.close();
    }
  });

  test("N4: unknown transaction coverage and complete activity fingerprint (transcript_at, same-length plan_json, tool_kind) fail closed to resync", () => {
    const wr = prepareWorkspaceRevision(store);
    const now = new Date("2026-10-07T12:00:00.000Z");
    const runA = running("t-n4-a", repoA);
    const runB = running("t-n4-b", repoA);
    placed("t-n4-rename", repoA);
    const attemptA = String((store.handle.prepare("SELECT attempt_key FROM run WHERE id = ?").get(runA.run) as { attempt_key: string }).attempt_key);
    store.handle.prepare(
      `INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at, plan_json, plan_at, tool_kind, tool_at)
       VALUES (?, ?, ?, 'busy', ?, ?, ?, ?, 'tool', ?)`,
    ).run(runA.ref, runA.run, attemptA, now.toISOString(), now.toISOString(), JSON.stringify([{ text: "Step", status: "todo" }]), now.toISOString(), now.toISOString());

    // 1. Unknown transaction coverage (simulating cross-process/unlogged write on raw handle):
    //    one transaction renames B and updates A's activity with a single revision increment -> MUST resync!
    const tracker1 = new WorkspaceDeltaTracker(store);
    tracker1.ensureBaseline(wr.current(), now);
    const raw = store.raw();
    raw.exec("BEGIN IMMEDIATE");
    try {
      raw.prepare("UPDATE task SET title = ? WHERE id = ?").run("Renamed concurrently", "t-n4-rename");
      raw.prepare("INSERT OR REPLACE INTO run_activity (run, kind, at) VALUES (?, 'command', ?)").run(runA.run, new Date(now.getTime() + 1_000).toISOString());
      raw.prepare("UPDATE service_cursor SET value = CAST(value AS INTEGER) + 1 WHERE key = 'workspace-content:v1'").run();
      raw.exec("COMMIT");
    } catch (err) {
      raw.exec("ROLLBACK");
      throw err;
    }
    expect(tracker1.advance(wr.current(), false, new Date(now.getTime() + 1_000))).toEqual({ kind: "resync" });

    // 2. Advancing A's `transcript_at` while updating B's activity in the same interval -> BOTH A and B changed -> MUST resync!
    const tracker2 = new WorkspaceDeltaTracker(store);
    const t2 = new Date(now.getTime() + 2_000);
    tracker2.ensureBaseline(wr.current(), t2);
    store.transact(() => {
      store.handle.prepare("UPDATE agent_now SET transcript_at = ? WHERE run = ?").run(new Date(now.getTime() + 3_000).toISOString(), runA.run);
      store.recordRunActivity(runB.run, "edit", new Date(now.getTime() + 3_000));
    });
    expect(tracker2.advance(wr.current(), false, new Date(now.getTime() + 3_000))).toEqual({ kind: "resync" });

    // 3. Same-length `plan_json` change ("todo" -> "done") on A while updating B's activity -> MUST resync!
    const tracker3 = new WorkspaceDeltaTracker(store);
    const t3 = new Date(now.getTime() + 4_000);
    tracker3.ensureBaseline(wr.current(), t3);
    store.transact(() => {
      store.handle.prepare("UPDATE agent_now SET plan_json = ? WHERE run = ?").run(JSON.stringify([{ text: "Step", status: "done" }]), runA.run);
      store.recordRunActivity(runB.run, "command", new Date(now.getTime() + 5_000));
    });
    expect(tracker3.advance(wr.current(), false, new Date(now.getTime() + 5_000))).toEqual({ kind: "resync" });

    // 4. `tool_kind` change on A alone IS detected by taskFingerprintParts too.
    const fpBefore = taskFingerprintParts(store, "t-n4-a", t3);
    store.handle.prepare("UPDATE agent_now SET tool_kind = 'command' WHERE run = ?").run(runA.run);
    const fpAfter = taskFingerprintParts(store, "t-n4-a", t3);
    expect(fpAfter?.now).not.toBe(fpBefore?.now);
  });

  test("N5: crossed lease expiry triggers resync even when another run's activity advances the workspace revision", async () => {
    let clockNow = new Date("2026-10-07T12:00:00.000Z");
    await w.boot({ repos: [repoA, repoB], clock: () => clockNow });
    register(store, { name: "builder-n5", host: "here", capacity: 4, repos: [repoA, repoB], now: clockNow, newToken: () => "tok-n5" });

    const refA = placed("t-n5-a", repoA);
    const refB = placed("t-n5-b", repoA);
    const claimA = acquire(store, refA, "builder-n5", { token: "tok-n5", now: clockNow, ttlMs: 5_000 });
    const claimB = acquire(store, refB, "builder-n5", { token: "tok-n5", now: clockNow, ttlMs: 60_000 });
    if (!claimA.ok || !claimB.ok) throw new Error("claims failed");
    const runA = store.startRun({ taskRef: refA, leaseId: claimA.claim.leaseId, runner: "builder-n5", branch: "b-n5-a", worktree: "/pool/n5-a", now: clockNow, ...presented(store, refA, "builder") });
    const runB = store.startRun({ taskRef: refB, leaseId: claimB.claim.leaseId, runner: "builder-n5", branch: "b-n5-b", worktree: "/pool/n5-b", now: clockNow, ...presented(store, refB, "builder") });
    expect(runA).toBeGreaterThan(0);

    // Also test WorkspaceDeltaTracker directly at the crossed lease boundary.
    const wr = prepareWorkspaceRevision(store);
    const tracker = new WorkspaceDeltaTracker(store);
    tracker.ensureBaseline(wr.current(), clockNow);

    const alexCookie = await login("alex", alexToken);
    const chatBefore = await fetch(url("/chat?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(chatBefore.status).toBe(200);
    const chatWsBefore = parseWorkspaceText(await chatBefore.text()) as BrowserWorkspace;
    expect(chatWsBefore.crew.filter(one => one.state === "working").map(one => one.id).sort((a, b) => a.localeCompare(b))).toEqual(["t-n5-a", "t-n5-b"]);

    const ws = await openStream(live("workspace"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await ws.until(all => all.some(one => one.event === "synced"));
      const wsChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");
      const beforeCount = wsChanges(ws.events).length;

      // Cross runA's 5s lease expiry AND update runB's activity in the same interval -> revision advances!
      clockNow = new Date(clockNow.getTime() + 6_000);
      store.recordRunActivity(runB, "command", clockNow);
      await ws.until(all => wsChanges(all).length > beforeCount);

      const frame = wsChanges(ws.events).at(-1)!.data;
      expect(frame["delta"]).toEqual({ kind: "resync" });
      expect(tracker.advance(wr.current(), false, clockNow)).toEqual({ kind: "resync" });

      // Fresh read now shows only 1 working task (t-n5-b / runB), matching the recovery triggered by resync.
      const chatAfter = await fetch(url("/chat?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } });
      expect(chatAfter.status).toBe(200);
      const chatWsAfter = parseWorkspaceText(await chatAfter.text()) as BrowserWorkspace;
      expect(chatWsAfter.crew.filter(one => one.state === "working").map(one => one.id)).toEqual(["t-n5-b"]);
    } finally {
      ws.close();
    }
  });

  test("N5: an inclusive runner boundary already at equality on join does not falsely resync at 0ms elapsed, and resyncs once crossed", async () => {
    let clockNow = new Date("2026-10-07T12:00:00.000Z");
    await w.boot({ repos: [repoA, repoB], clock: () => clockNow });
    // Register runner exactly DEFAULT_LIVENESS_MS (60s) before clockNow so `expiresAt(clockNow) === clockNow.getTime()`.
    register(store, {
      name: "builder-n5-eq",
      host: "here",
      capacity: 4,
      repos: [repoA],
      now: new Date(clockNow.getTime() - 60_000),
      newToken: () => "tok-n5-eq",
    });
    placed("t-n5-eq-1", repoA);
    placed("t-n5-eq-2", repoA);

    const alexCookie = await login("alex", alexToken);
    const ws = await openStream(live("workspace"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await ws.until(all => all.some(one => one.event === "synced"));
      const wsChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");
      const before = wsChanges(ws.events).length;

      // Write at the exact same timestamp (0ms elapsed): no expiry boundary crossed -> typed `task-state` delta.
      expect(store.setTaskState("t-n5-eq-1", "cancelled", clockNow)).toEqual({ ok: true });
      await ws.until(all => wsChanges(all).length > before);
      expect((wsChanges(ws.events).at(-1)!.data["delta"] as LiveDelta).kind).toBe("task-state");

      // Move 1ms past the inclusive equality boundary + write -> boundary IS crossed -> `resync`.
      const beforeCross = wsChanges(ws.events).length;
      clockNow = new Date(clockNow.getTime() + 1);
      expect(store.setTaskState("t-n5-eq-2", "cancelled", clockNow)).toEqual({ ok: true });
      await ws.until(all => wsChanges(all).length > beforeCross);
      expect(wsChanges(ws.events).at(-1)!.data["delta"]).toEqual({ kind: "resync" });
    } finally {
      ws.close();
    }
  });

  test("N6: cancelling a 41st same-project task outside truncated Crew forces Task page resync and matches fresh Crew order", async () => {
    const baseMs = Date.parse("2026-10-07T10:00:00.000Z");
    // Construct 41 same-project tasks all at ORDER=4: #1 (`t-n6-01`, oldest) is approved/queued, #2..41 are cancelled.
    // `t-n6-01` sits outside the 40-entry truncated Crew; cancelling it updates `updated_at` and moves it to position 0!
    for (let i = 1; i <= 41; i += 1) {
      const id = `t-n6-${String(i).padStart(2, "0")}`;
      const at = new Date(baseMs + i * 1_000);
      store.createTask({ id, title: `Task ${i}` }, at);
      const ref = store.refFor("built-in", id, "ours").id;
      store.placeTask(ref, repoA, {}, at);
      if (i === 1) {
        const scoped = propose(store, { taskId: id, goal: "Goal", touches: ["src/"], now: at });
        expect(approve(store, id, "alex", at, scoped.digest, alexToken).ok).toBe(true);
      } else {
        expect(store.setTaskState(id, "cancelled", at)).toEqual({ ok: true });
      }
    }
    const alexCookie = await login("alex", alexToken);
    const openRes = await fetch(url("/t/t-n6-41?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(openRes.status).toBe(200);
    const openWs = parseWorkspaceText(await openRes.text()) as BrowserWorkspace;
    expect(openWs.crew.length).toBe(40);
    expect(openWs.crewTruncated).toBe(true);
    // `t-n6-01` is the oldest task and sits outside the 40-entry Crew window.
    expect(openWs.crew.some(item => item.id === "t-n6-01")).toBe(false);

    const ws = await openStream(live("workspace"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await ws.until(all => all.some(one => one.event === "synced"));
      const wsChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");
      const before = wsChanges(ws.events).length;

      const cancelAt = new Date(baseMs + 99_000);
      expect(store.setTaskState("t-n6-01", "cancelled", cancelAt)).toEqual({ ok: true });
      await ws.until(all => wsChanges(all).length > before);
      const delta = wsChanges(ws.events).at(-1)!.data["delta"] as LiveDelta;
      expect(delta.kind).toBe("task-state");
      expect(wsChanges(ws.events).at(-1)!.data["entityId"]).toBe("t-n6-01");
      // Must NOT accept as unchanged workspace: Crew is truncated and cancelling `t-n6-01` moves it to position 0!
      expect(applyLiveDelta(openWs, delta, { room: "workspace", at: String(wsChanges(ws.events).at(-1)!.data["at"]) })).toEqual({ patched: false });

      const freshRes = await fetch(url("/t/t-n6-41?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } });
      expect(freshRes.status).toBe(200);
      const freshWs = parseWorkspaceText(await freshRes.text()) as BrowserWorkspace;
      expect(freshWs.crew[0]?.id).toBe("t-n6-01");
    } finally {
      ws.close();
    }
  });

  test("N7: Chat read receipt (POST /engine/chat/thread/<key>/read) emits workspace noop and narrow chat-read delta without resync or cross-viewer leakage", async () => {
    store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const alexStanding = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repoA, repoB], "personal");
    const robinStanding = verifyApproverStanding(store, "robin", store.accountOf("robin")!.generation, [repoB], "personal");
    if (!alexStanding.ok || !robinStanding.ok) throw new Error("standing failed");
    store.mintLeadSession({
      approver: "alex",
      approverGeneration: alexStanding.who.generation,
      credentialKey: subscriptionCredentialKey("claude-subscription"),
      ceilingMicrousd: 0,
      ceilingDigest: alexStanding.who.ceilingDigest,
      termsDigest: "terms-alex",
    }, T0);
    store.mintLeadSession({
      approver: "robin",
      approverGeneration: robinStanding.who.generation,
      credentialKey: subscriptionCredentialKey("claude-subscription"),
      ceilingMicrousd: 0,
      ceilingDigest: robinStanding.who.ceilingDigest,
      termsDigest: "terms-robin",
    }, T0);
    const alexThread = store.openLeadThread("alex", alexStanding.who, T0, { kind: "lead" }).thread;
    const robinThread = store.openLeadThread("robin", robinStanding.who, T0, { kind: "lead" }).thread;
    const msgAt = "2026-10-07T12:00:00.000Z";
    const msgId = store.appendLeadMessage({ thread: alexThread.id, turn: null, role: "assistant", text: "Checks passed." }, new Date(msgAt));

    const alexCookie = await login("alex", alexToken);
    const robinCookie = await login("robin", robinToken);
    const chatRes = await fetch(url("/chat?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(chatRes.status).toBe(200);
    let alexWs = parseWorkspaceText(await chatRes.text()) as BrowserWorkspace;
    expect(alexWs.conversation?.threadKey).toBe(`lead:${alexThread.id}`);
    expect(alexWs.conversation?.readMark).toBeNull();

    const alexStream = await openStream(live("workspace", "chat"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    const robinStream = await openStream(live("chat"), robinCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await alexStream.until(all => all.some(one => one.event === "synced"));
      await robinStream.until(all => all.some(one => one.event === "synced"));
      const wsChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");
      const chatChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "chat");
      const beforeWs = wsChanges(alexStream.events).length;
      const beforeChat = chatChanges(alexStream.events).length;

      // Real browser read receipt from `lead-chat.tsx:422`.
      const postRead = await fetch(url(`/engine/chat/thread/${encodeURIComponent(`lead:${alexThread.id}`)}/read`), {
        method: "POST",
        headers: {
          cookie: alexCookie,
          "content-type": "application/json",
          "x-csrf-token": alexWs.csrf,
          accept: "application/json",
          origin: url(""),
        },
        body: JSON.stringify({ key: `lm:${msgId}`, at: msgAt }),
      });
      expect(postRead.status).toBe(200);
      const postBody = await postRead.json() as { ok: boolean; readMark: unknown };
      expect(postBody).toEqual({ ok: true, readMark: { key: `lm:${msgId}`, at: msgAt } });

      await alexStream.until(all => wsChanges(all).length > beforeWs && chatChanges(all).length > beforeChat);
      const wsFrame = wsChanges(alexStream.events).at(-1)!.data;
      const chatFrame = chatChanges(alexStream.events).at(-1)!.data;
      // Every workspace change caused by the read receipt (including its request audit rows) must be `noop`, never `resync`.
      for (const frame of wsChanges(alexStream.events).slice(beforeWs)) {
        expect(frame.data["delta"]).toEqual({ kind: "noop" });
        expect(frame.data["entityId"]).toBeUndefined();
      }
      expect(chatFrame["entityId"]).toBe(`lead:${alexThread.id}`);
      expect(chatFrame["delta"]).toEqual({
        kind: "chat-read",
        threadId: alexThread.id,
        readMark: { key: `lm:${msgId}`, at: msgAt },
      });

      // Apply both deltas and prove exact equality with a fresh authorized GET /chat?format=workspace.
      const p1 = applyLiveDelta(alexWs, wsFrame["delta"] as LiveDelta, { room: "workspace", at: String(wsFrame["at"]), revision: String(wsFrame["revision"]) });
      expect(p1.patched).toBe(true);
      if (p1.patched) alexWs = p1.workspace;
      const p2 = applyLiveDelta(alexWs, chatFrame["delta"] as LiveDelta, { room: "chat", at: String(chatFrame["at"]), revision: String(chatFrame["revision"]) });
      expect(p2.patched).toBe(true);
      if (p2.patched) alexWs = p2.workspace;
      expect(alexWs.conversation?.readMark).toEqual({ key: `lm:${msgId}`, at: msgAt });

      const freshChat = parseWorkspaceText(await (await fetch(url("/chat?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } })).text()) as BrowserWorkspace;
      expect({ ...alexWs, conversation: { ...alexWs.conversation!, requestId: "<req>" } })
        .toEqual({ ...freshChat, conversation: { ...freshChat.conversation!, requestId: "<req>" } });

      // Drain Robin's stream through a subsequent write on Robin's thread to prove Alex's read receipt never reached Robin.
      store.appendLeadMessage({ thread: robinThread.id, turn: null, role: "assistant", text: "Robin update." }, new Date("2026-10-07T12:01:00.000Z"));
      await robinStream.until(all => chatChanges(all).length >= 1);
      expect(JSON.stringify(robinStream.events)).not.toContain(`lm:${msgId}`);
      expect(robinStream.events.some(e => (e.data["delta"] as { kind?: string } | undefined)?.kind === "chat-read")).toBe(false);
    } finally {
      alexStream.close();
      robinStream.close();
    }
  });

  test("H2: SSR HTML, workspace JSON, and 304 responses bind liveRevision matching the /live workspace anchor", async () => {
    placed("t-rev-a", repoA);
    placed("t-rev-b", repoB);
    const alexCookie = await login("alex", alexToken);
    const robinCookie = await login("robin", robinToken);

    const workRes = await fetch(url("/?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(workRes.status).toBe(200);
    const workHeaderRev = workRes.headers.get("x-toolroll-revision");
    const workBody = await workRes.json() as { liveRevision?: string };
    expect(workBody.liveRevision).toMatch(/^v1:\d+$/);
    expect(workBody.liveRevision).toBe(workHeaderRev);

    // Robin views a repoB task; cancelling a repoA task bumps liveRevision without changing anything Robin sees.
    const taskRes = await fetch(url("/t/t-rev-b?format=workspace"), { headers: { cookie: robinCookie, accept: "application/json" } });
    expect(taskRes.status).toBe(200);
    const taskEtag = taskRes.headers.get("etag")!;
    const taskBody = await taskRes.json() as { liveRevision?: string };
    expect(taskBody.liveRevision).toBe(workBody.liveRevision);

    const ws = await openStream(live("workspace"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await ws.until(all => all.some(one => one.event === "synced"));
      const anchor = ws.events.find(one => one.event === "change" && one.data["room"] === "workspace")!;
      expect(anchor.data["at"]).toBe(workBody.liveRevision);
    } finally {
      ws.close();
    }

    // Mutate a task outside Robin's projects -> conditional re-read of /t/t-rev-b still returns 304 with the NEW X-Toolroll-Revision!
    expect(store.setTaskState("t-rev-a", "cancelled", new Date())).toEqual({ ok: true });
    const recheck = await fetch(url("/t/t-rev-b?format=workspace"), {
      headers: { cookie: robinCookie, accept: "application/json", "if-none-match": taskEtag },
    });
    expect(recheck.status).toBe(304);
    const newRev = recheck.headers.get("x-toolroll-revision");
    expect(newRev).toMatch(/^v1:\d+$/);
    expect(newRev).not.toBe(workBody.liveRevision);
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
      expect(second["entityId"]).toBe("t-watch");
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

  test("M2: task room refuses task-now and emits resync once the open run's live lease is released", async () => {
    const { ref, run } = running("t-lease", repoA);
    const cookie = await login("alex", alexToken);
    const page = await openStream(live("task:t-lease"), cookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      const taskChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "task:t-lease");
      await page.until(all => all.some(one => one.event === "synced"));

      // Release the claim while leaving the run open -> structural lease digest moves AND liveTaskNowWave returns null.
      store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ? AND released_at IS NULL").run(new Date().toISOString(), ref);
      expect(liveTaskNowWave(store, "t-lease", new Date())).toBeNull();
      store.recordRunActivity(run, "command", new Date());
      await page.until(all => taskChanges(all).length >= 2);
      const changed = taskChanges(page.events)[1]!.data;
      expect(changed["delta"]).toEqual({ kind: "resync" });
    } finally {
      page.close();
    }
  });
});

describe("chat room chat-message deltas and revocation", () => {
  test("new messages on an admitted thread emit typed chat-message deltas and workspace emits noop; revoked session gets gone", async () => {
    store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repoA, repoB], "personal");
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
    const robinStanding = verifyApproverStanding(store, "robin", store.accountOf("robin")!.generation, [repoB], "personal");
    if (!robinStanding.ok) throw new Error("robin standing failed");
    store.mintLeadSession({
      approver: "robin",
      approverGeneration: robinStanding.who.generation,
      credentialKey: subscriptionCredentialKey("claude-subscription"),
      ceilingMicrousd: 0,
      ceilingDigest: robinStanding.who.ceilingDigest,
      termsDigest: "terms-test",
    }, T0);
    const robinThread = store.openLeadThread("robin", robinStanding.who, T0, { kind: "lead" }).thread;

    const alexCookie = await login("alex", alexToken);
    const robinCookie = await login("robin", robinToken);
    const alexPage = await openStream(live("chat", "workspace"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    const robinPage = await openStream(live("chat"), robinCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await alexPage.until(all => all.some(one => one.event === "synced"));
      await robinPage.until(all => all.some(one => one.event === "synced"));
      const initTurn = alexPage.events.find(one => one.event === "turn" && one.data["room"] === "chat")!;
      expect(readLiveCursor(initTurn.data)).toBe(1);
      expect(initTurn.data).toMatchObject({ sessionId, threadId: thread.id, version: expect.any(String) });

      const chatChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "chat");
      const wsChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "workspace");

      // Insert a persisted message in Alex's thread -> Alex receives chat-message delta (cursor 2) and workspace noop.
      store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'assistant', ?, NULL, ?, 0)")
        .run(thread.id, "All checks passed on the build.", new Date().toISOString());
      await alexPage.until(all => chatChanges(all).length >= 1 && wsChanges(all).length >= 2);
      const chatDeltaFrame = chatChanges(alexPage.events)[0]!.data;
      expect(readLiveCursor(chatDeltaFrame)).toBe(2);
      expect(isLiveDelta(chatDeltaFrame["delta"])).toBe(true);
      expect(chatDeltaFrame["entityId"]).toBe(`lead:${thread.id}`);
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

      // Standalone pin write on Alex's thread -> emits chat-message delta with the pin and workspace noop (no resync).
      const pinAt = new Date(Date.now() + 500).toISOString();
      store.handle.prepare("INSERT INTO thread_pin (thread_key, pin_kind, lead, text, revision, created_at, refreshed_at) VALUES (?, 'status', NULL, 'Live pin update.', 1, ?, ?)")
        .run(`lead:${thread.id}`, pinAt, pinAt);
      await alexPage.until(all => chatChanges(all).length >= 2 && wsChanges(all).length >= 3);
      const pinDeltaFrame = chatChanges(alexPage.events)[1]!.data;
      expect(readLiveCursor(pinDeltaFrame)).toBe(3);
      expect(isLiveDelta(pinDeltaFrame["delta"])).toBe(true);
      const pinDelta = pinDeltaFrame["delta"] as Extract<LiveDelta, { kind: "chat-message" }>;
      expect(pinDelta.extras?.some(one => one.kind === "pin" && one.text === "Live pin update.")).toBe(true);
      expect(wsChanges(alexPage.events)[2]!.data["delta"]).toEqual({ kind: "noop" });

      // L1: actively consume Robin's stream AFTER Alex's private write by delivering a message to Robin's own thread,
      // proving Robin's stream kept reading and never received Alex's private message.
      store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'assistant', ?, NULL, ?, 0)")
        .run(robinThread.id, "Robin private update.", new Date().toISOString());
      await robinPage.until(all => chatChanges(all).length >= 1);
      expect(chatChanges(robinPage.events)).toHaveLength(1);
      expect(JSON.stringify(robinPage.events)).toContain("Robin private update.");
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

  test("M1 & M3: first chat delta includes updated existing proposal cards, queue reorders move fingerprint, and cursors stay monotonic across reconnects", async () => {
    store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repoA, repoB], "personal");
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
    const nowIso = new Date().toISOString();
    const turnId = Number(store.handle.prepare(
      "INSERT INTO mate_turn (approver, session, thread, credential_key, state, created_at, deadline_at, reserved_microusd, finished_at) VALUES (?, ?, ?, ?, 'answered', ?, ?, 0, ?)",
    ).run("alex", sessionId, thread.id, subscriptionCredentialKey("claude-subscription"), nowIso, nowIso, nowIso).lastInsertRowid);
    const existingMsgId = Number(store.handle.prepare(
      "INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, ?, 'assistant', ?, NULL, ?, 0)",
    ).run(thread.id, turnId, "Ready to file the task.", nowIso).lastInsertRowid);
    const propId = Number(store.handle.prepare(
      "INSERT INTO lead_proposal (thread, turn, kind, payload_json, ceiling_digest, state, created_at) VALUES (?, ?, 'task', ?, ?, 'pending', ?)",
    ).run(thread.id, turnId, JSON.stringify({ title: "Fix login", repo: repoA, body: "Fix it" }), standing.who.ceilingDigest, nowIso).lastInsertRowid);

    placed("t-created", repoA);
    const alexCookie = await login("alex", alexToken);
    const page1 = await openStream(live("chat"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    let page2: Awaited<ReturnType<typeof openStream>> | null = null;
    try {
      await page1.until(all => all.some(one => one.event === "synced"));
      const chatChanges = (all: { event: string; data: Record<string, unknown> }[]) =>
        all.filter(one => one.event === "change" && one.data["room"] === "chat");

      // M1 part 1: on the VERY FIRST delta after join, confirm an existing proposal AND add a new message in one tx.
      // Both the updated existing message (whose card changed) and the new message MUST be delivered.
      let secondMsgId = 0;
      store.transact(() => {
        store.handle.prepare("UPDATE lead_proposal SET state = 'confirmed', resolved_at = ?, outcome_json = ? WHERE id = ?")
          .run(new Date().toISOString(), JSON.stringify({ ok: true, id: "t-created", taskId: "t-created" }), propId);
        secondMsgId = Number(store.handle.prepare(
          "INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'assistant', ?, NULL, ?, 0)",
        ).run(thread.id, "Created the task.", new Date().toISOString()).lastInsertRowid);
      });
      await page1.until(all => chatChanges(all).length >= 1);
      const firstFrame = chatChanges(page1.events)[0]!.data;
      const firstCursor = readLiveCursor(firstFrame)!;
      expect(firstCursor).toBeGreaterThan(1);
      const firstDelta = firstFrame["delta"] as Extract<LiveDelta, { kind: "chat-message" }>;
      expect(firstDelta.messages.map(m => m.id).sort((a, b) => a - b)).toEqual([existingMsgId, secondMsgId].sort((a, b) => a - b));
      const updatedExisting = firstDelta.messages.find(m => m.id === existingMsgId)!;
      expect(updatedExisting.cards.some(c => c.id === propId && c.state === "confirmed")).toBe(true);

      // M1 part 2: queue reorder where MAX(revision) stays 2 still changes threadChatFingerprint and emits a delta.
      const qIds: number[] = [];
      store.transact(() => {
        for (const [i, rev] of [[1, 1], [2, 2], [3, 1]] as const) {
          const mid = Number(store.handle.prepare(
            "INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'operator', ?, NULL, ?, 0)",
          ).run(thread.id, `Queued item ${i}`, nowIso).lastInsertRowid);
          qIds.push(mid);
          store.handle.prepare(
            `INSERT INTO lead_queue (message, thread, approver, approver_generation, session, ceiling_digest, request_id, payload_hash, context_json, status, revision, created_at)
             VALUES (?, ?, 'alex', ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
          ).run(mid, thread.id, standing.who.generation, sessionId, standing.who.ceilingDigest, `req-${i}`, `hash-${i}`, JSON.stringify({ queueSlot: mid }), rev, nowIso);
        }
      });
      await page1.until(all => chatChanges(all).length >= 2);
      const fpBeforeReorder = threadChatFingerprint(store, thread.id, "alex");
      // Swap qIds[0] and qIds[2] queueSlots while keeping MAX(revision) = 2 unchanged!
      store.transact(() => {
        store.handle.prepare("UPDATE lead_queue SET context_json = ?, revision = 2 WHERE message = ?").run(JSON.stringify({ queueSlot: qIds[2]! }), qIds[0]!);
        store.handle.prepare("UPDATE lead_queue SET context_json = ?, revision = 2 WHERE message = ?").run(JSON.stringify({ queueSlot: qIds[0]! }), qIds[2]!);
      });
      const fpAfterReorder = threadChatFingerprint(store, thread.id, "alex");
      expect(fpAfterReorder).not.toBe(fpBeforeReorder);
      await page1.until(all => chatChanges(all).length >= 3);
      const reorderDelta = chatChanges(page1.events)[2]!.data["delta"] as Extract<LiveDelta, { kind: "chat-message" }>;
      expect(reorderDelta.messageIds).toBeDefined();
      const idx0 = reorderDelta.messageIds!.indexOf(qIds[0]!);
      const idx2 = reorderDelta.messageIds!.indexOf(qIds[2]!);
      expect(idx2).toBeLessThan(idx0);

      // M3: opening a second chat stream (handover/reconnect) continues at the current monotonic cursor (never restarts at 1)
      // and both streams advance to the exact same next cursor on the next write.
      const cursorBeforeSecond = readLiveCursor(chatChanges(page1.events)[2]!.data)!;
      page2 = await openStream(live("chat"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
      await page2.until(all => all.some(one => one.event === "synced"));
      const page2Init = page2.events.find(one => one.event === "turn" && one.data["room"] === "chat")!;
      expect(readLiveCursor(page2Init.data)).toBe(cursorBeforeSecond);
      expect(page2Init.data["version"]).toBe(reorderDelta.version);

      store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'assistant', ?, NULL, ?, 0)")
        .run(thread.id, "After handover.", new Date().toISOString());
      await page1.until(all => chatChanges(all).length >= 4);
      await page2.until(all => chatChanges(all).length >= 1);
      expect(readLiveCursor(chatChanges(page1.events)[3]!.data)).toBe(cursorBeforeSecond + 1);
      expect(readLiveCursor(chatChanges(page2.events)[0]!.data)).toBe(cursorBeforeSecond + 1);

      // A task write alone must update the existing card on the next chat delta.
      store.setTaskState("t-created", "cancelled", T0);
      await page2.until(all => chatChanges(all).length >= 2);
      const changed = chatChanges(page2.events)[1]!.data["delta"] as Extract<LiveDelta, { kind: "chat-message" }>;
      expect(changed.messages.find(m => m.id === existingMsgId)?.cards).toContainEqual(
        expect.objectContaining({ id: propId, taskHeadline: "Stopped" }));
    } finally {
      page1.close();
      page2?.close();
    }
  });

  test("M3: joining a chat stream while a reply turn is running delivers cursor and version anchor on the first turn frame", async () => {
    let signalRunning!: () => void;
    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>(resolve => { signalRunning = resolve; });
    const turnGate = new Promise<void>(resolve => { releaseTurn = resolve; });
    await w.boot({
      repos: [repoA, repoB],
      clock: () => new Date(),
      subscriptionChatRunner: async () => {
        signalRunning();
        await turnGate;
        return { ok: true, answer: { text: "Done answering.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: 0 } };
      },
    });
    store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const alexCookie = await login("alex", alexToken);
    const chatPage = await fetch(url("/chat?format=workspace"), { headers: { cookie: alexCookie, accept: "application/json" } });
    expect(chatPage.status).toBe(200);
    const wsJson = await chatPage.json() as { csrf: string };

    // Start a live turn in the background.
    const postPromise = fetch(url("/chat"), {
      method: "POST",
      headers: { cookie: alexCookie, "content-type": "application/x-www-form-urlencoded", origin: url("") },
      body: new URLSearchParams({ csrf: wsJson.csrf, message: "Status check please" }),
      redirect: "manual",
    });
    await turnStarted;

    // Join `/live?room=chat` WHILE the turn is running -> opening `turn` frame must carry cursor + version anchor before `synced`.
    const stream = await openStream(live("chat"), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
    try {
      await stream.until(all => all.some(one => one.event === "synced"));
      const firstTurn = stream.events.find(one => one.event === "turn" && one.data["room"] === "chat");
      expect(firstTurn).toBeDefined();
      expect(readLiveCursor(firstTurn!.data)).toBeGreaterThanOrEqual(1);
      expect(typeof firstTurn!.data["version"]).toBe("string");
      expect(typeof firstTurn!.data["threadId"]).toBe("number");
      expect(firstTurn!.data["state"]).not.toBe("idle");
    } finally {
      releaseTurn();
      await postPromise;
      stream.close();
    }
  });
});

describe("M4: indexed delta query plans", () => {
  test("WATERMARK_SQL and THREAD_CHAT_FINGERPRINT_SQL never scan agent_now, mate_turn, lead_proposal, lead_queue, or lead_thread", () => {
    const forbidden = [
      /\bSCAN\s+agent_now\b/i,
      /\bSCAN\s+mate_turn\b/i,
      /\bSCAN\s+lead_proposal\b/i,
      /\bSCAN\s+lead_queue\b/i,
      /\bSCAN\s+lead_thread\b/i,
      /\bSCAN\s+claim\b/i,
      /\bSCAN\s+runner\b/i,
      /\bSCAN\s+thread_read\b/i,
      /\bSCAN\s+thread_pin\b/i,
      /\bSCAN\s+thread_aside\b/i,
      /\bSCAN\s+decision_anchor\b/i,
    ];
    const wmPlan = (store.handle.prepare(`EXPLAIN QUERY PLAN ${WATERMARK_SQL}`).all(T0.toISOString(), T0.toISOString()) as { detail?: string }[])
      .map(row => String(row.detail ?? "")).join("\n");
    const chatPlan = (store.handle.prepare(`EXPLAIN QUERY PLAN ${THREAD_CHAT_FINGERPRINT_SQL}`).all(1, "[1]", "[1]", "[]", "alex") as { detail?: string }[])
      .map(row => String(row.detail ?? "")).join("\n");
    expect(chatPlan).toMatch(/SEARCH p USING INTEGER PRIMARY KEY/);
    expect(chatPlan).toMatch(/SEARCH lead_turn_page_ref USING INDEX .*\(turn=\?\)/);
    expect(chatPlan).toContain("lead_status_task_run");
    expect(chatPlan).toContain("task_act_task");
    expect(chatPlan).toContain("hold_by_task");
    expect(chatPlan).toContain("work_family_parent");
    expect(chatPlan).toContain("one_open_decision_per_run");
    expect(chatPlan).toContain("finding_family");
    expect(chatPlan).toContain("sqlite_autoindex_finding_answer");
    for (const pattern of forbidden) {
      expect(wmPlan).not.toMatch(pattern);
      expect(chatPlan).not.toMatch(pattern);
    }
  });
});

describe("mixed-stream end-to-end equivalence (patched state == fresh authorized read)", () => {
  test("after a mixed stream of chat, live-now, queue-reorder, drained-dirty and mixed writes, Work, active Task and Chat match fresh authorized reads", async () => {
    const fixedNow = new Date("2026-10-07T12:00:00.000Z");
    await w.boot({ repos: [repoA, repoB], clock: () => fixedNow });
    store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 200, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", T0);
    const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repoA, repoB], "personal");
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
    const nowIso = fixedNow.toISOString();
    const turnId = Number(store.handle.prepare(
      "INSERT INTO mate_turn (approver, session, thread, credential_key, state, created_at, deadline_at, reserved_microusd, finished_at) VALUES (?, ?, ?, ?, 'answered', ?, ?, 0, ?)",
    ).run("alex", sessionId, thread.id, subscriptionCredentialKey("claude-subscription"), nowIso, nowIso, nowIso).lastInsertRowid);
    store.handle.prepare(
      "INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, ?, 'assistant', ?, NULL, ?, 0)",
    ).run(thread.id, turnId, "Ready to start.", nowIso);
    const propId = Number(store.handle.prepare(
      "INSERT INTO lead_proposal (thread, turn, kind, payload_json, ceiling_digest, state, created_at) VALUES (?, ?, 'task', ?, ?, 'pending', ?)",
    ).run(thread.id, turnId, JSON.stringify({ title: "Ship patch", repo: repoA, body: "Ship it" }), standing.who.ceilingDigest, nowIso).lastInsertRowid);

    // Seed an active running task (with valid live lease at fixedNow) and three queued tasks.
    register(store, { name: "builder-1", host: "here", capacity: 4, repos: [repoA, repoB], now: fixedNow, newToken: () => "tok-builder-1" });
    const activeRef = placed("t-eq-live", repoA);
    const activeClaim = acquire(store, activeRef, "builder-1", { token: "tok-builder-1", now: fixedNow, ttlMs: 3_600_000 });
    if (!activeClaim.ok) throw new Error("claim failed");
    const activeRun = store.startRun({
      taskRef: activeRef,
      leaseId: activeClaim.claim.leaseId,
      runner: "builder-1",
      branch: "b-eq-live",
      worktree: "/pool/eq-live",
      now: fixedNow,
      ...presented(store, activeRef, "builder"),
    });
    placed("t-eq-1", repoA);
    placed("t-eq-2", repoA);
    placed("t-eq-3", repoB);

    const alexCookie = await login("alex", alexToken);
    const readFresh = async (path: string): Promise<BrowserWorkspace> => {
      const sep = path.includes("?") ? "&" : "?";
      const res = await fetch(url(`${path}${sep}format=workspace`), {
        headers: { cookie: alexCookie, accept: "application/json", "x-toolroll-work": "1" },
      });
      expect(res.status, `GET ${path}`).toBe(200);
      return parseWorkspaceText(await res.text()) as BrowserWorkspace;
    };
    const normalize = (ws: BrowserWorkspace) => ({
      ...ws,
      ...(ws.conversation === null ? {} : { conversation: { ...ws.conversation, requestId: "<req>" } }),
      // `summary` room maintains live sidebar projectStates separately from workspace deltas.
      projectStates: undefined,
    });

    type PageHarness = {
      name: string;
      path: string;
      rooms: string[];
      ws: BrowserWorkspace;
      stream: Awaited<ReturnType<typeof openStream>>;
      processed: number;
      cursors: Map<string, number>;
      rereads: number;
    };

    const pages: PageHarness[] = [];
    for (const spec of [
      { name: "Work", path: "/", rooms: ["workspace", "summary"] },
      { name: "Task", path: "/t/t-eq-live", rooms: ["task:t-eq-live", "workspace", "summary"] },
      { name: "Chat", path: "/chat", rooms: ["workspace", "chat", "summary"] },
    ]) {
      const ws = await readFresh(spec.path);
      const stream = await openStream(live(...spec.rooms), alexCookie, { [LIVE_FRAMES_HEADER]: "1" });
      pages.push({ ...spec, ws, stream, processed: 0, cursors: new Map(), rereads: 0 });
    }

    const drainAndSync = async (page: PageHarness) => {
      let needReread = false;
      while (page.processed < page.stream.events.length) {
        const frame = page.stream.events[page.processed++]!;
        const room = typeof frame.data["room"] === "string" ? frame.data["room"] : null;
        if (room === null || room === "summary") continue;
        if (frame.event === "turn" && room === "chat") {
          const cursor = readLiveCursor(frame.data);
          if (cursor !== null) page.cursors.set(room, cursor);
          if (frame.data["version"] !== page.ws.conversation?.version || frame.data["sessionId"] !== page.ws.conversation?.sessionId) {
            needReread = true;
          }
          continue;
        }
        if (frame.event !== "change") continue;
        const cursor = readLiveCursor(frame.data);
        const hasDelta = frame.data["delta"] !== undefined;
        if (cursor === null) { needReread = true; continue; }
        const prev = page.cursors.get(room);
        page.cursors.set(room, cursor);
        if (!hasDelta) {
          if (prev !== undefined && prev !== cursor) needReread = true;
          if (room === "workspace" && frame.data["at"] !== page.ws.liveRevision) needReread = true;
          continue;
        }
        if (prev === undefined || cursor !== prev + 1 || !isLiveDelta(frame.data["delta"])) {
          needReread = true;
          continue;
        }
        const applied = applyLiveDelta(page.ws, frame.data["delta"], {
          room,
          ...(typeof frame.data["at"] === "string" ? { at: frame.data["at"] } : {}),
          ...(typeof frame.data["revision"] === "string" ? { revision: frame.data["revision"] } : {}),
        });
        if (!applied.patched) needReread = true;
        else page.ws = applied.workspace;
      }
      if (needReread) {
        page.ws = await readFresh(page.path);
        page.rereads += 1;
      }
    };

    const waitAll = async (targetRev: number, expectChatChange = false, expectTaskChange = false) => {
      for (const page of pages) {
        const startChatCount = page.stream.events.filter(e => e.event === "change" && e.data["room"] === "chat").length;
        const startTaskCount = page.stream.events.filter(e => e.event === "change" && e.data["room"] === "task:t-eq-live").length;
        await page.stream.until(all => {
          const wsReached = all.some(e => e.event === "change" && e.data["room"] === "workspace"
            && (parseLiveRevision(typeof e.data["revision"] === "string" ? e.data["revision"] : String(e.data["at"] ?? "")) ?? 0) >= targetRev);
          const chatOk = !expectChatChange || !page.rooms.includes("chat")
            || all.filter(e => e.event === "change" && e.data["room"] === "chat").length > startChatCount;
          const taskOk = !expectTaskChange || !page.rooms.includes("task:t-eq-live")
            || all.filter(e => e.event === "change" && e.data["room"] === "task:t-eq-live").length > startTaskCount;
          return wsReached && chatOk && taskOk;
        });
        await drainAndSync(page);
      }
    };

    const wr = prepareWorkspaceRevision(store);
    const revNum = () => parseLiveRevision(wr.current())!;

    try {
      for (const page of pages) {
        await page.stream.until(all => all.some(e => e.event === "synced"));
        await drainAndSync(page);
        expect(page.rereads, `${page.name} initial sync`).toBe(0);
      }

      // 1. Chat write: confirm existing proposal card AND append assistant message in one tx -> 0 full workspace re-reads!
      store.transact(() => {
        store.handle.prepare("UPDATE lead_proposal SET state = 'confirmed', resolved_at = ?, outcome_json = ? WHERE id = ?")
          .run(nowIso, JSON.stringify({ ok: true, id: "t-eq-1" }), propId);
        store.handle.prepare("INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'assistant', ?, NULL, ?, 0)")
          .run(thread.id, "Filed and confirmed.", nowIso);
      });
      await waitAll(revNum(), true, false);
      for (const page of pages) {
        expect(page.rereads, `${page.name} re-reads after chat write`).toBe(0);
        expect(normalize(page.ws), `${page.name} equals fresh read after chat write`).toEqual(normalize(await readFresh(page.path)));
      }

      // 2. Active task live activity + agent_now plan update -> 0 full workspace re-reads on Work, Task, and Chat!
      const attemptKey = String((store.handle.prepare("SELECT attempt_key FROM run WHERE id = ?").get(activeRun) as { attempt_key: string }).attempt_key);
      store.transact(() => {
        store.recordRunActivity(activeRun, "command", fixedNow);
        store.handle.prepare(`INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at, plan_json, plan_at, step_text, step_at)
          VALUES (?, ?, ?, 'busy', ?, ?, ?, ?, ?, ?)`).run(
          activeRef, activeRun, attemptKey, nowIso, nowIso,
          JSON.stringify([{ text: "Compile", status: "done" }, { text: "Verify", status: "active" }]),
          nowIso, "Running verification suite", nowIso,
        );
      });
      await waitAll(revNum(), false, true);
      for (const page of pages) {
        expect(page.rereads, `${page.name} re-reads after active task-now`).toBe(0);
        expect(normalize(page.ws), `${page.name} equals fresh read after active task-now`).toEqual(normalize(await readFresh(page.path)));
      }

      // 3. Chat queue insert + queue reorder -> 0 full workspace re-reads on Work, Task, and Chat!
      const qIds: number[] = [];
      store.transact(() => {
        for (const i of [1, 2]) {
          const mid = Number(store.handle.prepare(
            "INSERT INTO lead_message (thread, turn, role, text, activity, created_at, pending) VALUES (?, NULL, 'operator', ?, NULL, ?, 0)",
          ).run(thread.id, `Follow-up ${i}`, nowIso).lastInsertRowid);
          qIds.push(mid);
          store.handle.prepare(
            `INSERT INTO lead_queue (message, thread, approver, approver_generation, session, ceiling_digest, request_id, payload_hash, context_json, status, revision, created_at)
             VALUES (?, ?, 'alex', ?, ?, ?, ?, ?, ?, 'queued', 1, ?)`,
          ).run(mid, thread.id, standing.who.generation, sessionId, standing.who.ceilingDigest, `eq-req-${i}`, `eq-hash-${i}`, JSON.stringify({ queueSlot: mid }), nowIso);
        }
      });
      await waitAll(revNum(), true, false);
      store.transact(() => {
        store.handle.prepare("UPDATE lead_queue SET context_json = ?, revision = 2 WHERE message = ?").run(JSON.stringify({ queueSlot: qIds[1]! }), qIds[0]!);
        store.handle.prepare("UPDATE lead_queue SET context_json = ?, revision = 2 WHERE message = ?").run(JSON.stringify({ queueSlot: qIds[0]! }), qIds[1]!);
      });
      await waitAll(revNum(), true, false);
      for (const page of pages) {
        expect(page.rereads, `${page.name} re-reads after queue reorder`).toBe(0);
        expect(normalize(page.ws), `${page.name} equals fresh read after queue reorder`).toEqual(normalize(await readFresh(page.path)));
      }

      // 4. Drained engine_dirty + task cancellations (H5/H6) -> cleanly resyncs and matches fresh reads!
      expect(store.setTaskState("t-eq-1", "cancelled", fixedNow)).toEqual({ ok: true });
      const maxSeq = Number((store.handle.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM engine_dirty").get() as { n: number }).n);
      store.handle.prepare("INSERT OR REPLACE INTO housekeeping_cursor (key, value, updated_at) VALUES ('engine-dirty:v1', ?, ?)").run(String(maxSeq), nowIso);
      store.handle.prepare("DELETE FROM engine_dirty WHERE seq <= ?").run(maxSeq);
      expect(store.setTaskState("t-eq-2", "cancelled", fixedNow)).toEqual({ ok: true });
      await waitAll(revNum(), false, false);

      // 5. Mixed write: task state + active run activity in one interval -> cleanly resyncs and matches fresh reads!
      expect(store.setTaskState("t-eq-3", "cancelled", fixedNow)).toEqual({ ok: true });
      store.recordRunActivity(activeRun, "edit", fixedNow);
      await waitAll(revNum(), false, true);

      for (const page of pages) {
        expect(normalize(page.ws), `${page.name} final state equals fresh authorized read`).toEqual(normalize(await readFresh(page.path)));
      }
    } finally {
      for (const page of pages) page.stream.close();
    }
  });
});
