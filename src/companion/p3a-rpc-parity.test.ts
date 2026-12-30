/**
 * Track P3a: Companion RPC Parity — `agents.live`, `run.diff`, `run.window.read` / `run.watch.subscribe` with
 * `file: "sub"`, and `task.pause` / `task.resume` (live-pause vs Gate 2 stopped-run preservation).
 */
import { unlockPhone } from "../../test/webauthn-test-support.js";
import { grantFor, ruleById } from "../route-rules.js";
import { execFileSync } from "node:child_process";
import { leadModels } from "../../test/lead-effort.js";
import { readFileSync, appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ingestStatus, attemptKeyOf } from "../agent-board.js";
import { acquire } from "../claim.js";
import { canvasProjectId } from "../canvas-reads.js";
import { storeEvidence } from "../evidence.js";
import { sendFinding } from "../findings.js";
import { liveDir, liveLogPath, openLiveLog } from "../live.js";
import { register } from "../runner.js";
import { addApprover } from "../scope.js";
import { createDecisionServer, phoneReadsOf, phoneActionsOf } from "../serve.js";
import { captureRunLiveDetail, openStore, type Store } from "../store.js";
import { requestTaskStop } from "../task-control.js";
import { canvasIdKey } from "./canvas.js";
import { CompanionDaemonEngine, type CompanionReadHandlers, type PairedDevicePrincipal } from "./daemon.js";
import { activePasskeyLease } from "./passkey-gate.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./store.js";
import { createCompanionWork } from "./work.js";
import { EngineWire, PairingPhone, PhoneSession } from "../../test/companion-phone.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../../test/webauthn-test-support.js";
import { derivePasskeyUserHandle } from "./webauthn.js";

const T0 = new Date("2026-11-29T10:00:00.000Z");
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

let dir: string;
let store: Store;
let server: Server;
let evidenceRoot: string;
let repoA: string;
let repoB: string;
let worktreeA: string;
let reads: CompanionReadHandlers;
let beaPrincipal: PairedDevicePrincipal;
let visibleRun: number;
let hiddenRun: number;
let sealedRun: number;
let clockAt = T0.getTime();
let tick = 0;
const clock = () => new Date(clockAt += tick);

function startRun(id: string, repo: string, worktree: string, role: "builder" | "scout" = "builder"): number {
  store.createTask({ id, title: `Task ${id}`, ...(role === "scout" ? { deliverable: "report" } : {}) }, T0);
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, repo);
  const took = acquire(store, ref, "mac-runner", { now: clock(), token: "tok-mac", ttlMs: 3_600_000 });
  if (!took.ok) throw new Error(took.reason);
  return store.startRun({
    taskRef: ref,
    leaseId: took.claim.leaseId,
    runner: "mac-runner",
    role,
    branch: `b-${id}`,
    worktree,
    now: clock(),
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "sonnet", chosen: "legacy" },
  });
}

beforeEach(() => {
  clockAt = T0.getTime();
  tick = 0;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-p3a-comp-")));
  evidenceRoot = join(dir, "evidence");
  repoA = join(dir, "repo-a");
  repoB = join(dir, "repo-b");
  worktreeA = join(dir, "wt-a");
  mkdirSync(evidenceRoot, { mode: 0o700 });
  mkdirSync(liveDir(evidenceRoot), { mode: 0o700 });
  for (const d of [repoA, repoB]) {
    mkdirSync(d);
    git(d, "init", "-q", "-b", "main");
  }
  mkdirSync(join(repoA, "src"));
  writeFileSync(join(repoA, "src/item.ts"), "export const x = 1;\n");
  git(repoA, "add", "src/item.ts");
  git(repoA, "commit", "-qm", "init");
  git(repoA, "worktree", "add", "-q", "-b", "b-t-vis", worktreeA);
  writeFileSync(join(worktreeA, "src/item.ts"), "export const x = 2;\n");

  store = openStore(join(dir, "state.db"));
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("alex");
  const bea = addApprover(store, "bea", T0, { name: "alex", token: alex.token });
  if (!bea.ok) throw new Error("bea");
  expect(store.setAccountProjects("bea", [repoA], "alex", T0)).toEqual({ ok: true });
  loadOrCreateCompanionHostKeys(store.handle, T0);
  register(store, { name: "mac-runner", host: "mac", capacity: 6, repos: [repoA, repoB], now: T0, newToken: () => "tok-mac" });

  server = createDecisionServer({
    store, connectionHome: dir,
    evidenceRoot,
    repos: [repoA, repoB],
    localRunner: "mac-runner",
    connectionProbe: async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, notFound: true }),
    clock,
  });
  reads = phoneReadsOf(server)!;

  visibleRun = startRun("t-vis", repoA, worktreeA);
  const visRef = store.lookupRef("t-vis")!.id;
  store.handle.prepare(
    "INSERT INTO agent_now (task_ref, run, attempt_key, state, state_at, transcript_at, said_note, diff_files) VALUES (?, ?, ?, 'busy', ?, ?, ?, ?)",
  ).run(visRef, visibleRun, attemptKeyOf(store, visibleRun)!, T0.toISOString(), T0.toISOString(), "Writing parity tests", 1);
  const log = openLiveLog(evidenceRoot, visibleRun, { base: worktreeA, commands: false })!;
  log.observe({
    type: "assistant",
    parent_tool_use_id: null,
    message: { content: [{ type: "text", text: "Main stream note" }, { type: "tool_use", id: "child-1", name: "Task", input: { description: "Helper task" } }] },
  });
  log.observe({
    type: "assistant",
    parent_tool_use_id: "child-1",
    message: { content: [{ type: "text", text: "Subagent stream note" }] },
  });
  log.close();

  hiddenRun = startRun("t-hid", repoB, repoB);
  sealedRun = startRun("t-sealed", repoA, repoA);
  store.finishRun(sealedRun, { outcome: "built", committed: true, now: T0 });
  const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
  storeEvidence(store, evidenceRoot, sealedRun, "terminal-diff", "diff.patch", Buffer.from(patch), "git diff (exit 0)", T0, { captureStatus: "ok" });

  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, {
    deviceId: "dev_bea",
    accountName: "bea",
    deviceName: "Bea's iPhone",
    phoneStaticPub: Buffer.alloc(32, 1),
    deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3),
    recoveryGeneration: identity.recoveryGeneration,
    accountGeneration: store.accountOf("bea")!.generation,
    createdAt: T0.toISOString(),
  });
  expect(activatePendingDevice(store, "dev_bea", T0)).toBe("activated");
  beaPrincipal = {
    kind: "paired-device",
    deviceId: "dev_bea",
    accountName: "bea",
    workspaceId: identity.id,
    recoveryGeneration: identity.recoveryGeneration,
    requestFromThisComputer: false,
  };
});

afterEach(async () => {
  vi.useRealTimers();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Companion Gate 1 reads: agents.live, run.diff, run.window.read & run.watch.subscribe (file: sub)", () => {
  test("agents.live returns scoped fleet tiles with now, subagentCount, changedFiles, provider, model", async () => {
    const items = [{ text: "Check the build", status: "active" }];
    store.handle.prepare("UPDATE agent_now SET plan_json=?, plan_at=?, live_cursor=? WHERE run=?").run(JSON.stringify(items), T0.toISOString(), JSON.stringify({ activeStepAt: T0.toISOString() }), visibleRun);
    const res = await reads.agentsLive!(beaPrincipal, {}) as {
      version: number;
      tiles: { runId: number; taskId: string | null; now: string | null; subagentCount: number; changedFiles: number; provider: string; model: string | null }[];
    };
    expect(res.version).toBe(1);
    const vis = res.tiles.find(t => t.runId === visibleRun);
    expect(vis).toMatchObject({
      runId: visibleRun,
      taskId: "t-vis",
      now: "Writing parity tests",
      plan: { items }, activeStepAt: T0.toISOString(),
      subagentCount: 1,
      changedFiles: 1,
      provider: "claude",
      model: "sonnet",
    });
    expect(res.tiles.some(t => t.runId === hiddenRun)).toBe(false);
    // No saved process for these runs. The phone can ask for usage without
    // gaining another project or getting invented zeros.
    expect(await reads.agentsLive!(beaPrincipal, { usage: true })).toEqual(res);
    const tile = async () => ((await reads.agentsLive!(beaPrincipal, {})) as typeof res).tiles.find(t => t.runId === sealedRun);
    expect(await tile()).toMatchObject({ seen: false });
    const { opening } = await reads.taskSteps(beaPrincipal, { task: "t-sealed" }) as { opening: string };
    expect(await tile()).toMatchObject({ seen: false });
    await reads.threadOpened!(beaPrincipal, { opening });
    expect(await tile()).toMatchObject({ seen: true });
    const asking = async () => ((await reads.agentsLive!(beaPrincipal, {})) as typeof res).tiles.find(t => t.runId === visibleRun);
    const ask = (key: string, nextOffset: number) => ingestStatus(store, visibleRun, attemptKeyOf(store, visibleRun)!,
      { nextOffset, lines: [{ status: "needs-decision", key, question: "Keep the old format?" }] }, T0);
    ask("format", 1);
    expect(await asking()).toMatchObject({ state: "needs-you", seen: false });
    await reads.threadOpened!(beaPrincipal, { opening: (await reads.taskSteps(beaPrincipal, { task: "t-vis" }) as { opening: string }).opening });
    expect(await asking()).toMatchObject({ state: "needs-you", seen: true });
    ask("second", 2);
    expect(await asking()).toMatchObject({ state: "needs-you", seen: false });
    expect(store.setAccountProjects("bea", [repoB], "alex", T0)).toEqual({ ok: true });
    await expect(reads.threadOpened!(beaPrincipal, { opening })).rejects.toMatchObject({ code: "standing_revoked" });
  });

  test("run.diff returns live worktree diff, file hunks, sealed fallback, and denies hidden runs", async () => {
    const live = await reads.runDiff!(beaPrincipal, { run: visibleRun }) as { live: boolean; run: number; files: { path: string }[] };
    expect(live).toMatchObject({ live: true, run: visibleRun });
    expect(live.files.map(f => f.path)).toEqual(["src/item.ts"]);

    const hunk = await reads.runDiff!(beaPrincipal, { run: visibleRun, file: 0 }) as { live: boolean; part: number; file: { path: string }; snapshot: string };
    expect(hunk).toMatchObject({ live: true, part: 0, file: { path: "src/item.ts" } });

    expect(await reads.runDiff!(beaPrincipal, { run: visibleRun, cursor: "" })).toMatchObject({
      run: visibleRun, text: expect.stringContaining("export const x = 2;"), next: null,
    });
    expect(hunk.snapshot).toMatch(/^[a-f0-9]{64}$/);
    const context = () => reads.runDiff!(beaPrincipal, { run: visibleRun, file: 0, from: 1, count: 1 });
    expect(await context()).toMatchObject({ snapshot: hunk.snapshot, lines: [{ newLine: 1, text: "export const x = 2;" }] });
    writeFileSync(join(worktreeA, "src/item.ts"), "export const x = 3;\n");
    expect(await context()).toMatchObject({ snapshot: expect.not.stringMatching(hunk.snapshot), lines: [{ text: "export const x = 3;" }] });

    const sealed = await reads.runDiff!(beaPrincipal, { run: sealedRun }) as { live: boolean; run: number; files: { path: string }[] };
    expect(sealed).toMatchObject({ live: false, run: sealedRun });
    expect(sealed.files.map(f => f.path)).toEqual(["a.ts"]);

    await expect(reads.runDiff!(beaPrincipal, { run: hiddenRun })).rejects.toMatchObject({ code: "not_found" });

    // The only key marker follows the live display limit but is still in git's output.
    const fence = "-".repeat(5);
    writeFileSync(join(worktreeA, "src/item.ts"), "shortTail==\n" + "ordinary line\n".repeat(36_000) + fence + "END PRIVATE KEY" + fence + "\n");
    clockAt += 4_000;
    const hidden = await reads.runDiff!(beaPrincipal, { run: visibleRun, file: 0 });
    expect(JSON.stringify(hidden).includes("shortTail")).toBe(false);
    expect(JSON.stringify(await reads.runDiff!(beaPrincipal, { run: visibleRun, cursor: "" }))).not.toContain("shortTail");
    expect(hidden).toMatchObject({ file: { hunks: [] } });

    // An untracked file larger than the read budget cannot be checked as a whole.
    writeFileSync(join(worktreeA, "src/item.ts"), "export const x = 2;\n");
    writeFileSync(join(worktreeA, "notes"), "shortTail==\n" + "ordinary line\n".repeat(5000) + "Private-MAC: hidden\n");
    clockAt += 4_000;
    expect(await reads.runDiff!(beaPrincipal, { run: visibleRun })).toMatchObject({
      patchTruncated: true, totals: { filesTruncated: true }, files: [{ path: "src/item.ts" }],
    });
  });

  test.each([true, false])("the phone's live output shows commands only when the run was started with Show commands on (%s)", async shown => {
    captureRunLiveDetail(store, visibleRun, shown, T0);
    appendFileSync(liveLogPath(evidenceRoot, visibleRun), JSON.stringify({ k: "step", kind: "command", at: T0.toISOString(), id: "s9", target: "echo a-shown-command" }) + "\n");
    const read = await reads.runWindowRead(beaPrincipal, { run: visibleRun }) as { window: { records: unknown[] } };
    expect(JSON.stringify(read.window.records).includes("a-shown-command")).toBe(shown);
  });

  test("run.window.read and run.watch.subscribe support file: 'sub' while keeping 'main' default", async () => {
    const mainWin = await reads.runWindowRead(beaPrincipal, { run: visibleRun }) as { window: { records: unknown[] } };
    expect(JSON.stringify(mainWin.window.records)).toContain("Main stream note");
    expect(JSON.stringify(mainWin.window.records)).not.toContain("Subagent stream note");

    const subWin = await reads.runWindowRead(beaPrincipal, { run: visibleRun, file: "sub" }) as { window: { records: unknown[] } };
    expect(JSON.stringify(subWin.window.records)).toContain("Subagent stream note");
    expect(JSON.stringify(subWin.window.records)).not.toContain("Main stream note");

    const watched: string[] = [];
    const sub = reads.runWatchSubscribe!(
      beaPrincipal,
      { run: visibleRun, file: "sub" },
      record => watched.push(record.toString("utf8")),
      () => {},
    );
    expect(sub.ok).toBe(true);
    await vi.waitFor(() => expect(watched.join("\n")).toContain("Subagent stream note"));
    if (sub.ok) sub.unsubscribe();
    expect(watched.join("\n")).toContain("Subagent stream note");
    expect(watched.join("\n")).not.toContain("Main stream note");
  });
});

describe("Companion task.pause & task.resume + daemon dispatch", () => {
  test("task.pause pauses a live Claude build and task.resume resumes it without touching Gate 2 stopped-run resume", async () => {
    // Mark t-vis running and visibleRun as a live Claude build accepting steering + pause input
    store.setTaskState("t-vis", "running", T0);
    store.setRunPhase(visibleRun, "agent-running", T0);
    store.markSteerFolderOpened(visibleRun, T0);
    store.markLiveInputOpened(visibleRun, T0);
    const work = createCompanionWork({
      runtime: {
        store,
        clock,
        evidenceRoot,
        managedRepos: () => [repoA, repoB],
        visible: path => path === repoA || path === repoB,
        familyOf: task => store.taskFamilyOf(task, [repoA, repoB], false),
        runVisible: run => run.id === visibleRun || run.id === sealedRun,
      },
      nowMs: () => clockAt,
    });

    const paused = await work.call(beaPrincipal, "task.pause", {
      task: "t-vis",
      run: visibleRun,
      note: "Check edge case first",
      idempotencyKey: KEY(1),
    }) as { task: string; run: number; paused: boolean; resumed: boolean; pause: number; replayed: boolean };
    expect(paused).toMatchObject({ task: "t-vis", run: visibleRun, paused: true, resumed: false, replayed: false });
    expect(store.pauseStateOf(visibleRun)).toBe("pausing");

    // Replay returns cached receipt cleanly
    expect(await work.call(beaPrincipal, "task.pause", {
      task: "t-vis",
      run: visibleRun,
      note: "Check edge case first",
      idempotencyKey: KEY(1),
    })).toMatchObject({ task: "t-vis", run: visibleRun, paused: true, resumed: false, replayed: true });

    // Runner sends interrupt and confirms paused -> task.resume queues a resume
    store.markPauseSent(paused.pause, new Date(clockAt + 500));
    store.markRunPaused(visibleRun, new Date(clockAt + 1_000));
    expect(store.pauseStateOf(visibleRun)).toBe("paused");

    await expect(work.call(beaPrincipal, "task.resume", {
      task: "t-vis", run: visibleRun, idempotencyKey: KEY(2),
    })).rejects.toMatchObject({ code: "passkey_step_up_required" });
    await unlockPhone(store, clock, beaPrincipal);
    const resumed = await work.call(beaPrincipal, "task.resume", {
      task: "t-vis",
      run: visibleRun,
      idempotencyKey: KEY(2),
    }) as { task: string; run: number; resumed: boolean; replayed: boolean };
    expect(resumed).toMatchObject({ task: "t-vis", run: visibleRun, resumed: true, replayed: false });
    expect(store.unsentResumes(visibleRun).length).toBe(1);

    // Daemon dispatch: live-pause task.resume goes to work.call; Gate 2 task.resume goes to actions.taskResume
    const gate2Calls: unknown[] = [];
    const workCalls: string[] = [];
    const engine = new CompanionDaemonEngine({
      store,
      paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }],
      handlers: reads,
      work: {
        call: async (p, route, params) => {
          workCalls.push(route);
          return work.call(p, route, params);
        },
      },
      actions: {
        passkeyChallenge: () => ({ challenge: "c" }),
        taskApprove: () => ({ ok: true }),
        taskRevise: () => ({ ok: true }),
        taskCancel: () => ({ ok: true }),
        taskResume: (_p: unknown, params: unknown) => { gate2Calls.push(params); return { ok: true, gate: 2 }; },
      } as never,
    });
    try {
      const started = engine.startPairing("alex", "alex:s", store.accountOf("alex")!.generation);
      if (!started.ok) throw new Error(started.error);
      const phone = await PairingPhone.scan(started.qr, EngineWire.open(engine, "pair", started.qr.pairSessionId));
      await phone.ready();
      await engine.confirmPairing(started.qr.pairSessionId, "alex:s");
      const out = await phone.answer(1);
      if (!out || !out.ok) throw new Error("pair failed");
      const paired = phone.paired(out.result);
      await phone.done(paired.deviceId);
      await phone.answer(3);

      const session = await PhoneSession.connect(paired, EngineWire.open(engine, "device", paired.deviceId));
      expect(await session.call("device.hello")).toMatchObject({ ok: true });
      expect(await session.call("agents.live", {})).toMatchObject({ ok: true, result: { version: 1 } });
      expect(await session.call("run.diff", { run: visibleRun })).toMatchObject({ ok: true, result: { live: true, run: visibleRun } });

      // Live pause via daemon
      store.markRunPaused(visibleRun, new Date(clockAt + 2_000));
      await unlockPhone(store, clock, { ...beaPrincipal, accountName: "alex", deviceId: paired.deviceId });
      const liveResume = await session.call("task.resume", { task: "t-vis", run: visibleRun, idempotencyKey: KEY(3) });
      expect(liveResume).toMatchObject({ ok: true, result: { task: "t-vis", run: visibleRun, resumed: true } });
      expect(workCalls).toContain("task.resume");
      expect(gate2Calls).toHaveLength(0);

      // Gate 2 stopped-run resume via daemon (runId + challenge) still routes to actions.taskResume
      const gate2Resume = await session.call("task.resume", {
        task: "t-sealed",
        runId: String(sealedRun),
        challenge: "chal-1",
        useFreshSession: true,
        idempotencyKey: KEY(4),
      });
      expect(gate2Resume).toMatchObject({ ok: true, result: { ok: true, gate: 2 } });
      expect(gate2Calls).toHaveLength(1);
    } finally {
      engine.handleRelayDisconnected();
    }
  });

  test("work.rows accepts a visible project id and refuses hidden or unknown project ids alike", async () => {
    const key = canvasIdKey(store);
    const projectA = canvasProjectId(repoA, key);
    const projectB = canvasProjectId(repoB, key);
    const id = store.workspaceIdentity();
    const alexAcc = store.accountOf("alex")!;
    savePendingDevice(store.handle, {
      deviceId: "dev_alex_proj",
      accountName: "alex",
      deviceName: "Alex iPhone",
      phoneStaticPub: Buffer.alloc(32, 9),
      deviceRelayPub: Buffer.alloc(32, 10),
      devicePsk: Buffer.alloc(32, 11),
      recoveryGeneration: id.recoveryGeneration,
      accountGeneration: alexAcc.generation,
      createdAt: T0.toISOString(),
    });
    expect(activatePendingDevice(store, "dev_alex_proj", T0)).toBe("activated");
    const alexPrincipal: PairedDevicePrincipal = {
      kind: "paired-device",
      deviceId: "dev_alex_proj",
      accountName: "alex",
      workspaceId: id.id,
      recoveryGeneration: id.recoveryGeneration,
      requestFromThisComputer: false,
    };
    store.createTask({ id: "t-away", title: "Another project" }, T0);
    store.placeTask(store.refFor("built-in", "t-away").id, repoB);
    store.setTaskState("t-away", "failed", T0);
    type Rows = { project: string | null; alertBadge: number; rows: { id: string }[] };
    const onlyA = await reads.workRows(alexPrincipal, { project: projectA }) as Rows;
    expect(onlyA.project).toBe(repoA);
    const all = await reads.workRows(alexPrincipal, {}) as Rows;
    expect(all.alertBadge).toBeGreaterThan(onlyA.alertBadge);
    const { opening } = await reads.taskSteps(alexPrincipal, { task: "t-away" }) as { opening: string };
    await reads.threadOpened!(alexPrincipal, { opening });
    expect(await reads.workRows(alexPrincipal, {})).toMatchObject({ alertBadge: all.alertBadge - 1 });
    expect(await reads.workRows(alexPrincipal, { project: projectA })).toMatchObject({ alertBadge: onlyA.alertBadge });
    expect(onlyA.rows.map(r => r.id)).toContain("t-vis");
    expect(onlyA.rows.map(r => r.id)).not.toContain("t-hid");
    await expect(reads.workRows(beaPrincipal, { project: projectB })).rejects.toMatchObject({ code: "not_found" });
    await expect(reads.workRows(beaPrincipal, { project: "p0123456789abcdef" })).rejects.toMatchObject({ code: "not_found" });
    await expect(reads.workRows(beaPrincipal, { project: repoA })).rejects.toMatchObject({ code: "invalid_params" });
    expect((await reads.workRows(beaPrincipal, { project: projectA }) as Rows).rows.map(r => r.id)).toContain("t-vis");
  });

  test("task.steps carries family findings and stopped run for Gate 2 unblock resume", async () => {
    const sent = sendFinding(store, { taskId: "t-vis", source: "person", by: "alex", summary: "Handle null case", file: "src/item.ts", line: 12, severity: "HIGH" }, T0);
    expect(sent.ok).toBe(true);
    type Steps = { findings?: { id: number; source: string; from: string; severity: string | null; file: string | null; line: number | null; summary: string; state: string }[]; stopped?: { run: number } | null };
    const steps = await reads.taskSteps(beaPrincipal, { task: "t-vis" }) as Steps;
    expect(steps.findings).toEqual([{ id: (sent as { id: number }).id, source: "person", from: "a person", severity: "HIGH", file: "src/item.ts", line: 12, summary: "Handle null case", state: expect.any(String) }]);
    expect(steps.stopped).toBeUndefined();

    // A finding that waits on its sender is shown to a teammate, who isn't asked to decide it.
    const waitingOn = async (sender: string) => {
      store.handle.prepare("UPDATE finding SET state='with-person', escalation='person', sent_by=? WHERE id=?").run(sender, (sent as { id: number }).id);
      return (await reads.taskSteps(beaPrincipal, { task: "t-vis" }) as Steps).findings?.map(one => one.state);
    };
    expect(await waitingOn("alex")).toEqual(["open"]);
    expect(await waitingOn("bea")).toEqual(["with-person"]);
    store.handle.prepare("UPDATE finding SET state='open', escalation=NULL, sent_by='alex' WHERE id=?").run((sent as { id: number }).id);

    const stopRun = startRun("t-stop", repoA, repoA);
    expect(requestTaskStop(store, { taskId: "t-stop", runId: stopRun, by: "alex", via: "web" }, clock()).ok).toBe(true);
    store.finishRun(stopRun, { outcome: "failed", reason: "interrupted", committed: false, now: clock() });
    const stopped = await reads.taskSteps(beaPrincipal, { task: "t-stop" }) as Steps;
    expect(stopped.stopped).toEqual({ run: stopRun });
    expect(stopped.findings).toBeUndefined();
  });

  test("task.result returns readable scout report / handoff alongside screenshots and checks, refusing hidden tasks", async () => {
    const scoutRun = startRun("t-scout", repoA, repoA, "scout");
    const report = {
      title: "Where the drift lives",
      summary: "Two rounding sites disagree.",
      report: "# Drift\n\nThe footer sums raw rows.",
      followUps: [{ title: "Round the footer", goal: "Sum rounded rows." }],
      items: [{ title: "The footer sums raw rows", why: "Totals drift by a cent.", url: "https://shop.example.com/cart", image: null }],
      images: [{ file: "cart.png", caption: "Cart total", url: "https://shop.example.com/cart", artifact: 99, sha256: "a".repeat(64) }],
    };
    storeEvidence(store, evidenceRoot, scoutRun, "report", "report.json", Buffer.from(JSON.stringify(report), "utf8"), "scout report (validated)", T0);
    store.finishRun(scoutRun, { outcome: "built", reason: "report-delivered", committed: false, now: T0 });
    store.setTaskState("t-scout", "done", T0);

    const read = await reads.taskResult!(beaPrincipal, { task: "t-scout" }) as Record<string, unknown>;
    expect(read).toMatchObject({
      task: "t-scout",
      deliverable: "report",
      run: scoutRun,
      summary: "Two rounding sites disagree.",
      unavailableScreens: 1,
      report: {
        ok: true,
        title: "Where the drift lives",
        document: "# Drift\n\nThe footer sums raw rows.",
        shots: [{ file: "cart.png", artifactUrl: null, problem: expect.any(String) }],
        truncated: false,
      },
      screenshots: [],
    });
    await expect(reads.taskResult!(beaPrincipal, { task: "t-hid" })).rejects.toMatchObject({ code: "not_found" });
    await expect(reads.taskResult!(beaPrincipal, { task: "t-missing" })).rejects.toMatchObject({ code: "not_found" });
  });
});

test("changing a model twice keeps the phone's session open while time passes", async () => {
  const actions = phoneActionsOf(server)!, phone = { ...beaPrincipal, deviceId: "alex-phone", accountName: "alex" };
  savePendingDevice(store.handle, { ...phone, deviceName: "Phone", phoneStaticPub: Buffer.alloc(32, 7), deviceRelayPub: Buffer.alloc(32, 8),
    devicePsk: Buffer.alloc(32, 9), accountGeneration: store.accountOf("alex")!.generation, createdAt: clock().toISOString() });
  expect(activatePendingDevice(store, phone.deviceId, clock())).toBe("activated");
  await enrollAndUnlock(actions, phone, simulatedPasskey(), derivePasskeyUserHandle(phone.workspaceId, "alex"), { coverage: 1 });
  tick = 1;
  const open = () => activePasskeyLease(store, phone.deviceId, "alex", clock())?.id;
  const session = open();
  expect(session).toBeTruthy();
  for (const role of ["plan", "review"]) {
    const { digest, catalog } = actions.agents!.read(phone, { project: "all" }) as { digest: string; catalog: { provider: string; options: { value: string }[] }[] };
    const change = { project: "all", digest, role, provider: "claude", model: catalog.find(group => group.provider === "claude")!.options[0]!.value };
    const { challenge } = await actions.approvalChallenge(phone, { verb: "policy", action: "models", ...change }) as { challenge: string };
    actions.agents!.set(phone, { ...change, challenge, useFreshSession: true });
    expect(store.phaseConfig("installation", role as "plan")).toMatchObject({ model: change.model });
    expect(open()).toBe(session);
  }
});

test("paired model settings use the console roles and exact single-use passkey, even while approvals are unlocked", async () => {
  const actions = phoneActionsOf(server)!;
  const project = canvasProjectId(repoA, canvasIdKey(store));
  const hidden = canvasProjectId(repoB, canvasIdKey(store));
  const limited = actions.agents!.read(beaPrincipal, { project });
  expect(limited).toMatchObject({ canChange: false, projects: [{ id: project }], agents: [], catalog: [] });
  expect(JSON.stringify(limited)).not.toContain(repoB);
  expect(() => actions.agents!.read(beaPrincipal, { project: hidden })).toThrow(/project/i);
  await expect(actions.agents!.check(beaPrincipal, { project })).rejects.toMatchObject({ code: "not_operator" });
  expect(() => actions.agents!.set(beaPrincipal, { project })).toThrow(/operator/i);
  const engine = new CompanionDaemonEngine({ store, handlers: reads, actions,
    paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }] });
  try {
    const started = engine.startPairing("alex", "alex:s", store.accountOf("alex")!.generation);
    if (!started.ok) throw new Error(started.error);
    const phone = await PairingPhone.scan(started.qr, EngineWire.open(engine, "pair", started.qr.pairSessionId));
    await phone.ready();
    await engine.confirmPairing(started.qr.pairSessionId, "alex:s");
    const out = await phone.answer(1);
    if (!out?.ok) throw new Error("pair failed");
    const paired = phone.paired(out.result);
    await phone.done(paired.deviceId);
    await phone.answer(3);
    const session = await PhoneSession.connect(paired, EngineWire.open(engine, "device", paired.deviceId));
    expect(await session.call("device.hello")).toMatchObject({ ok: true, result: { features: expect.arrayContaining(["models.v1"]) } });
    const key = simulatedPasskey();
    const handle = derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");
    await enrollAndUnlock(actions, { ...beaPrincipal, deviceId: paired.deviceId, accountName: "alex" }, key, handle);
    async function read(scope: string) {
      const reply = await session.call("models.read.v1", { project: scope });
      if (!reply.ok) throw Error(reply.code);
      expect(reply.result).toMatchObject({ version: 1, project: scope, canChange: true });
      expect(JSON.stringify(reply.result)).not.toContain(dir);
      return reply.result as { digest: string; catalog: { provider: string; options: { value: string }[] }[] };
    }
    async function signed(change: Record<string, unknown>) {
      const asked = await session.call("approval.challenge", { verb: "policy", action: "models", ...change });
      if (!asked.ok) throw Error(asked.code);
      const { challenge } = asked.result as { challenge: string };
      expect(challenge).not.toBe("");
      expect(asked.result).toMatchObject({ userVerification: "required", binding: {
        action: "models", title: change["project"] === "all" ? "All projects" : "repo-a",
        project: change["project"], role: change["role"], digest: change["digest"],
      } });
      return { ...change, challenge, assertion: assertionPayload(key, challenge, handle) };
    }
    const checked = await session.call("agents.check.v1", { project: "all" });
    expect(checked).toMatchObject({ ok: true, result: { agents: expect.arrayContaining([
      expect.objectContaining({ id: "claude", logo: "claude", state: "not-installed" }),
    ]) } });
    // Codex isn't installed here, so nothing offers a sign-in and nothing starts one.
    expect(await session.call("agents.signin.read.v1", { provider: "codex" })).toMatchObject({ ok: true, result: { provider: "codex", state: "none" } });
    expect(await session.call("agents.signin.start.v1", { provider: "codex" })).toMatchObject({ ok: false, code: "passkey_required" });
    expect(await session.call("agents.signin.start.v1", { provider: "codex", assertion: { useFreshSession: true }, challenge: "any" }))
      .toMatchObject({ ok: false, code: "passkey_step_up_required" });
    const initial = await read("all");
    const subscription = initial.catalog.find(group => group.provider === "claude-subscription");
    expect(subscription?.options).toContainEqual(expect.objectContaining({ value: "opus", name: "Opus (CLI default)", earlier: true }));
    expect(subscription?.options).toContainEqual(expect.objectContaining({ value: "claude-opus-5-6", name: "Claude Opus 5.6" }));
    const model = initial.catalog.find(group => group.provider === "claude")!.options[0]!.value;
    const plan = { project: "all", digest: initial.digest, role: "plan", provider: "claude", model };
    expect(await session.call("models.set.v1", plan)).toMatchObject({ ok: false, code: "passkey_required" });
    expect(await session.call("models.set.v1", { ...plan, useFreshSession: true })).toMatchObject({ ok: false });
    expect(await session.call("approval.challenge", { ...plan, role: "review", provider: "gemini", verb: "policy", action: "models" }))
      .toMatchObject({ ok: false, code: "invalid_params" });
    const proof = await signed(plan);
    expect(await session.call("models.set.v1", { ...proof, role: "build" })).toMatchObject({ ok: false });
    expect(store.phaseConfig("installation", "build")).toBeNull();
    expect(await session.call("models.set.v1", proof)).toMatchObject({ ok: true });
    expect(store.phaseConfig("installation", "plan")).toMatchObject({ provider: "claude", model });
    expect(await session.call("models.set.v1", proof)).toMatchObject({ ok: false });
    const inherited = await read(project);
    expect(inherited).toMatchObject({ roles: expect.arrayContaining([{ role: "plan", provider: "claude", model, overridden: false }]) });
    const local = await signed({ ...plan, project, digest: inherited.digest });
    expect(await session.call("models.set.v1", local)).toMatchObject({ ok: true });
    expect(store.phaseConfig(repoA, "plan")).toMatchObject({ model });
    const reset = await signed({ project, digest: (await read(project)).digest, role: "plan", clear: true });
    expect(await session.call("models.set.v1", reset)).toMatchObject({ ok: true });
    expect(store.phaseConfig(repoA, "plan")).toBeNull();
    expect(await session.call("models.set.v1", local)).toMatchObject({ ok: false, code: "passkey_required" });
    for (const role of ["build", "review"] as const) {
      const choice = { ...plan, role, digest: (await read("all")).digest };
      expect(await session.call("models.set.v1", await signed(choice))).toMatchObject({ ok: true });
      expect(store.phaseConfig("installation", role)).toMatchObject({ provider: "claude", model });
    }
    for (const phase of ["build", "repair"] as const) {
      store.setPhaseConfig("installation", phase, "codex", "gpt-5.4", "alex", new Date());
    }
    store.setPhaseTierConfig("installation", "repair", "strong", "codex", "gpt-5.4", "alex", new Date());
    const build = { ...plan, role: "build", digest: (await read("all")).digest };
    const repairFollowed = ["routine", "strong"].map(tier => ({ tier, clear: true, provider: "claude", model }));
    const preview = await session.call("approval.challenge", { verb: "policy", action: "models", ...build });
    expect(preview).toMatchObject({ ok: true, result: { binding: { repairFollowed } } });
    const signedBuild = await signed(build);
    expect(await session.call("models.set.v1", signedBuild)).toMatchObject({ ok: false, code: "stale" });
    expect(await session.call("models.set.v1", { ...signedBuild, repairFollowed: repairFollowed.slice(0, 1) })).toMatchObject({ ok: false });
    expect(store.phaseConfig("installation", "repair")).toMatchObject({ provider: "codex" });
    expect(await session.call("models.set.v1", { ...signedBuild, repairFollowed })).toMatchObject({ ok: true,
      result: { repairFollowed, notice: expect.any(String) } });
    expect(store.phaseConfig("installation", "repair")).toBeNull();
    expect(store.phaseTierConfig("installation", "repair", "strong")).toBeNull();
    const lead = { role: "lead", provider: "claude-subscription", model };
    const stale = await signed({ ...plan, digest: (await read(project)).digest, project });
    expect(await session.call("models.set.v1", await signed({ ...lead, project: "all", digest: (await read("all")).digest }))).toMatchObject({ ok: true });
    expect(await session.call("models.set.v1", stale)).toMatchObject({ ok: false, code: "stale" });
    expect(await session.call("models.set.v1", { ...lead, project, digest: (await read(project)).digest }))
      .toMatchObject({ ok: false, code: "passkey_required" });
    const override = await signed({ ...lead, provider: "codex-subscription", model: "default", project, digest: (await read(project)).digest });
    expect(await session.call("models.set.v1", { ...override, provider: lead.provider })).toMatchObject({ ok: false, code: "passkey_required" });
    expect(await session.call("models.set.v1", override)).toMatchObject({ ok: true });
    expect(await read(project)).toMatchObject({ roles: expect.arrayContaining([{ role: "lead", provider: "codex-subscription", model: "default", overridden: true }]) });
    expect(store.getChatConfig()?.provider).toBe("claude-subscription");
    expect(await session.call("models.set.v1", await signed({ project, role: "lead", clear: true, digest: (await read(project)).digest }))).toMatchObject({ ok: true });
    expect(await read(project)).toMatchObject({ roles: expect.arrayContaining([{ role: "lead", provider: "claude-subscription", model, overridden: false }]) });
    leadModels(dir);
    const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/lead-effort.json", import.meta.url), "utf8"));
    const { provider, model: slug, effort } = fixture.binding;
    const select = { provider, model: slug, role: "lead", project: "all" };
    const choose = async () => ({ ...select, digest: (await read("all")).digest });
    const picked = { ...await choose(), effort };
    const challenge = await session.call("approval.challenge", { ...picked, verb: "policy", action: "models" });
    expect(challenge).toMatchObject({ ok: true, result: { wording: fixture.wording, binding: { ...fixture.binding, digest: picked.digest } } });
    const unsigned = await signed(await choose());
    expect(await session.call("models.set.v1", { ...unsigned, effort })).toMatchObject({ ok: false, code: "passkey_required" });
    const confirmed = await signed(picked);
    expect(await session.call("models.set.v1", { ...confirmed, effort: "auto" })).toMatchObject({ ok: false, code: "passkey_required" });
    expect(await session.call("models.set.v1", confirmed)).toMatchObject({ ok: true });
    expect(await session.call("models.set.v1", await signed(await choose()))).toMatchObject({ ok: true });
    expect(store.getChatConfig()?.effort).toBe("persistent");
    expect(await session.call("models.set.v1", await signed({ ...await choose(), effort: "auto" }))).toMatchObject({ ok: true });
    expect(store.getChatConfig()?.effort).toBeNull();
    const scoped = await signed({ ...picked, project, digest: (await read(project)).digest });
    expect(await session.call("models.set.v1", scoped)).toMatchObject({ ok: true });
    expect(await read(project)).toMatchObject({ roles: expect.arrayContaining([expect.objectContaining({ role: "lead", effort, overridden: true })]) });
    expect(store.getChatConfig()?.effort).toBeNull();
    expect(await session.call("approval.challenge", { ...picked, digest: (await read("all")).digest, model: "gpt-6.2-astra",
      verb: "policy", action: "models" })).toMatchObject({ ok: false, code: "invalid_params" });
    const paused = Number(store.handle.prepare(`INSERT INTO route_rule (repo, cohort_size, kind, provider, model, configured_provider,
      configured_model, state, generation, grant_json, prices_json, depends_json, accepted_by, accepted_at)
      VALUES (?, 'medium', 'rule', 'claude', ?, 'claude', ?, 'paused', 1, ?, '{}', '{}', 'alex', ?)`)
      .run(repoA, model, model, JSON.stringify(grantFor(T0)), T0.toISOString()).lastInsertRowid);
    const routed = await read(project) as unknown as { routing: { changes: { digest: string; terms: string }[] } };
    const terms = routed.routing.changes[0]!;
    const change = { action: "routing", role: "keep", model: String(paused), project, digest: terms.digest };
    expect(() => actions.agents!.set(beaPrincipal, change)).toThrow(/operator/i);
    expect(await session.call("models.set.v1", change)).toMatchObject({ ok: false });
    const request = await session.call("approval.challenge", { ...change, verb: "policy" });
    expect(request).toMatchObject({ ok: true, result: { binding: { ...change, terms: terms.terms }, userVerification: "required" } });
    if (!request.ok) throw Error(request.code);
    const ruleChallenge = (request.result as { challenge: string }).challenge;
    const grant = { ...change, challenge: ruleChallenge, assertion: assertionPayload(key, ruleChallenge, handle) };
    for (const tampered of [{ assertion: { useFreshSession: true } }, { role: "accept" }, { model: "1x" }, { project: hidden }, { digest: "different" }]) {
      expect(await session.call("models.set.v1", { ...grant, ...tampered })).toMatchObject({ ok: false });
      expect(ruleById(store, paused)?.state).toBe("paused");
    }
    expect(await session.call("models.set.v1", grant)).toMatchObject({ ok: true });
    expect(ruleById(store, paused)?.state).toBe("active");
    expect(await session.call("models.set.v1", grant)).toMatchObject({ ok: false });
    const pending = await signed({ ...plan, role: "build", project, digest: (await read(project)).digest });
    store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = 'alex'").run(JSON.stringify([repoA]));
    expect(await session.call("models.set.v1", pending)).toMatchObject({ ok: false, code: "not_operator" });
    expect(store.phaseConfig(repoA, "build")).toBeNull();
  } finally { engine.handleRelayDisconnected(); }
});
