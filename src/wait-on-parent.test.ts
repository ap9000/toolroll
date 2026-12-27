/**
 * Waiting on a parent task to land on main (`until_landed` edge):
 * - `toolroll task block <child> --on <parent> --until-landed` and answering `wait-for-<parent>` record an until_landed edge.
 * - Dispatch skips the task with "Waiting for <parent> to land" even while the parent is Ready (state = 'done').
 * - CLI (`task show`, `task block`), Board (`board.ts`), Work list (`work-index.ts`), and Web task view (`buildTaskView`) show "waiting for X to land" / "Waiting to land".
 * - No planner runs until landed-work reconcile records a trusted landing on remote main; then exactly one planner runs
 *   with a note that the parent has since landed.
 * - Revisions target exact versions and clear when that version or a revision descendant lands; cycles/self-family/unknown ids are refused cleanly.
 * - Structured plan JSON `waitsOn` records until_landed edges while prose `## Dependencies` is never parsed for edges.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, planProblemsOf, taskVersionLanded, type Store } from "./store.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { run, type ExecResult } from "./exec.js";
import { WorktreePool, branchCreatedMessage } from "./worktree.js";
import { admitProject } from "./project-admission.js";
import { RemoteMains } from "./remote-main.js";
import { gitOf, landedResults as resultsWith, recordLandedIntent, type Git } from "./landed-cleanup.js";
import { diagnoseTaskDispatch, taskReadinessBlocker } from "./dispatch.js";
import { workIndexPage } from "./work-index.js";
import { installationStatus } from "./lead-status.js";
import { classify } from "./board.js";
import { buildTaskView } from "./server/task-view-data.js";
import { runOperate, EXIT } from "./operate.js";
import type { Runner } from "./builder.js";
import { storeEvidence } from "./evidence.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { assignmentOf } from "./assignment.js";

const DAY = 86_400_000;
const NOW = new Date("2026-12-10T10:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
const gitEnv = (date?: Date) => ({
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  ...(date === undefined ? {} : { GIT_AUTHOR_DATE: date.toISOString(), GIT_COMMITTER_DATE: date.toISOString() }),
});
const sh = (cwd: string, args: string[], date?: Date) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv(date) }).trim();

const PLAN_FILE = /STANDING-ORDERS-PLAN-[0-9a-f]{16}\.json/;
const PARK_FILE = /STANDING-ORDERS-PARK-[0-9a-f]{16}\.json/;
const OK: ExecResult = { code: 0, stdout: JSON.stringify({ result: "ok" }), stderr: "", timedOut: false, notFound: false };
const TRUSTED_URL = "https://trusted.example/app.git";

describe("wait on parent to land", () => {
  let dir: string;
  let dbFile: string;
  let repo: string;
  let otherRepo: string;
  let origin: string;
  let evidenceRoot: string;
  let poolRoot: string;
  let store: Store;
  let pool: WorktreePool;
  let password: string;
  const git: Git = gitOf();
  const access = { principal: "operator" as const, repos: null, includeUnplaced: true };

  const remoteRun: typeof run = (file, args, options) =>
    run(
      file,
      args.includes(TRUSTED_URL)
        ? args.map(arg => (arg === TRUSTED_URL ? origin : arg === "protocol.file.allow=never" ? "protocol.file.allow=always" : arg))
        : args,
      options,
    );
  const landedResults = (s: Store, now: Date) => resultsWith(s, git, new RemoteMains(s, remoteRun, evidenceRoot), repo, evidenceRoot, now);

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-wait-parent-")));
    dbFile = join(dir, "orders.db");
    repo = join(dir, "app");
    otherRepo = join(dir, "other");
    origin = join(dir, "origin.git");
    evidenceRoot = join(dir, "evidence");
    poolRoot = join(dir, "worktrees");
    mkdirSync(repo);
    mkdirSync(otherRepo);

    store = openStore(dbFile);
    register(store, { name: "builder-1", host: "test", capacity: 4, repos: [repo], now: at(-2 * DAY), newToken: () => "tok-builder-1" });
    for (const phase of ["build", "plan", "review"] as const) {
      store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", at(-2 * DAY));
    }
    const alex = addApprover(store, "alex", at(-2 * DAY));
    if (!alex.ok) throw new Error("approver");
    password = alex.token;
    pool = new WorktreePool(store, { root: poolRoot });
  });

  afterEach(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });

  async function initGitProject() {
    sh(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "README.md"), "hello\n");
    sh(repo, ["add", "."]);
    sh(repo, ["commit", "-qm", "init"], at(-2 * DAY));
    sh(dir, ["init", "-q", "--bare", "-b", "main", origin]);
    sh(repo, ["remote", "add", "origin", origin]);
    sh(repo, ["push", "-q", "origin", "main"]);
    const admitted = await admitProject(store, { registryFile: null, path: repo, actor: { label: "alex", origin: "cli" }, now: at(-2 * DAY), remoteUrl: TRUSTED_URL });
    if (!admitted.ok) throw new Error("admitProject");
  }

  function recordReadyTask(id: string, when = at(-DAY), options: { revisionOf?: { parentId: string; parentRunId: number }; head?: string } = {}) {
    store.createTask({ id, title: `Task ${id}` }, when);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo, {}, when);
    if (options.revisionOf !== undefined) {
      const brief = storeEvidence(store, evidenceRoot, options.revisionOf.parentRunId, "revision-brief", `rev-${id}.md`, Buffer.from("revise\n"), "test", when);
      store.handle.prepare("UPDATE task_ref SET revision_of = ?, revision_brief_artifact = ? WHERE id = ?")
        .run(options.revisionOf.parentId, brief, ref);
    }
    const proposed = propose(store, {
      taskId: id,
      goal: `Implement ${id}`,
      touches: ["src/"],
      acceptance: [{ id: "c1", statement: `${id} works`, how: null, evidence: ["check"] }],
      now: when,
    });
    const approved = approve(store, id, "alex", when, proposed.digest, password);
    if (!approved.ok) throw new Error(approved.reason);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route");
    const head = options.head ?? "a".repeat(40);
    const runId = store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: "builder-1", branch: `toolroll/${id}`, worktree: join(poolRoot, id), route: authority.stamp, now: when });
    store.stampRun(runId, { scopeDigest: store.getScope(id)!.digest, baseRevision: "0".repeat(40) });
    store.recordOutcomeFacts(runId, { headRevision: head, handoff: `Finished ${id}.` });
    store.finishRun(runId, { outcome: "built", committed: true, now: when });
    store.setTaskState(id, "done", when);
    return { ref, runId, head };
  }

  async function buildReadyTask(id: string, files: Record<string, string>, when = at(-DAY), options: { revisionOf?: { parentId: string; parentRunId: number } } = {}) {
    store.createTask({ id, title: `Task ${id}` }, when);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo, {}, when);
    if (options.revisionOf !== undefined) {
      const brief = storeEvidence(store, evidenceRoot, options.revisionOf.parentRunId, "revision-brief", `rev-${id}.md`, Buffer.from("revise\n"), "test", when);
      store.handle.prepare("UPDATE task_ref SET revision_of = ?, revision_brief_artifact = ? WHERE id = ?")
        .run(options.revisionOf.parentId, brief, ref);
    }
    const proposed = propose(store, {
      taskId: id,
      goal: `Implement ${id}`,
      touches: ["src/"],
      acceptance: [{ id: "c1", statement: `${id} works`, how: null, evidence: ["check"] }],
      now: when,
    });
    const approved = approve(store, id, "alex", when, proposed.digest, password);
    if (!approved.ok) throw new Error(approved.reason);
    const base = sh(repo, ["rev-parse", "main"]);
    sh(repo, ["update-ref", "--create-reflog", "-m", branchCreatedMessage(`toolroll-plan/${id}`), `refs/heads/toolroll-plan/${id}`, base, "0".repeat(40)], when);
    const leased = await pool.lease({ repo, branch: `toolroll/${id}`, base: "main", runner: "builder-1", taskRef: ref, now: when });
    if (!leased.ok) throw new Error(leased.message);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(leased.worktree.path, name, ".."), { recursive: true });
      writeFileSync(join(leased.worktree.path, name), text);
      sh(leased.worktree.path, ["add", name]);
    }
    sh(leased.worktree.path, ["commit", "-qm", `work ${id}`], when);
    const head = sh(leased.worktree.path, ["rev-parse", "HEAD"]);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route");
    const runId = store.startRun({ taskRef: ref, leaseId: `lease-${id}`, runner: "builder-1", branch: `toolroll/${id}`, worktree: leased.worktree.path, route: authority.stamp, now: when });
    store.stampRun(runId, { scopeDigest: store.getScope(id)!.digest, baseRevision: base });
    store.recordOutcomeFacts(runId, { headRevision: head, handoff: `Finished ${id}.` });
    store.finishRun(runId, { outcome: "built", committed: true, now: when });
    store.setTaskState(id, "done", when);
    expect((await pool.release(leased.worktree.path, when)).ok).toBe(true);
    return { ref, runId, head, worktree: leased.worktree.path };
  }

  function filePlannedTask(id: string, when = at(-60_000)): number {
    store.createTask({ id, title: `Plan ${id}` }, when);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, repo, {}, when);
    propose(store, {
      taskId: id,
      goal: `Deliver ${id}`,
      touches: ["src/"],
      acceptance: [{ id: "c1", statement: `${id} passes`, how: null, evidence: ["check"] }],
      now: when,
    });
    expect(store.requestPlan(ref, when)).toEqual({ ok: true });
    return ref;
  }

  function validPlanFor(id: string) {
    return {
      version: 1,
      goal: `Deliver ${id}`,
      outOfScope: null,
      touches: ["src/"],
      acceptance: [{ id: "c1", statement: `${id} passes`, evidence: ["check"], how: null }],
      amendment: null,
      plan: [
        "## Approach",
        "Build on top of the landed parent changes.",
        "## Milestones",
        "1. Implement the requested change.",
        "## Dependencies",
        "- None found.",
        "## Risks",
        "- None found.",
        "## Proof",
        "- c1 — run the focused tests.",
      ].join("\n"),
    };
  }

  test("CLI task block --until-landed, task show, board, and web task view show waiting for X to land", async () => {
    recordReadyTask("parent-task", at(-DAY));
    const childRef = filePlannedTask("child-task", at(-60_000));

    const blockOut: string[] = [];
    const blockCode = await runOperate("task", ["block", "child-task", "--on", "parent-task", "--until-landed"], line => blockOut.push(line), {
      databaseFile: dbFile,
      now: at(0),
    });
    expect(blockCode).toBe(EXIT.ok);
    expect(blockOut.join("\n")).toContain("child-task now waits for parent-task to land.");
    expect(store.blockerEdges("child-task")).toEqual([{ blocker: "parent-task", untilLanded: true }]);

    const showOut: string[] = [];
    const showCode = await runOperate("task", ["show", "child-task"], line => showOut.push(line), {
      databaseFile: dbFile,
      now: at(1_000),
    });
    expect(showCode).toBe(EXIT.ok);
    const showText = showOut.join("\n");
    expect(showText).toContain("Waiting for parent-task to land");
    expect(showText).toContain("waiting for parent-task to land");

    const board = store.boardScoped(repo, at(1_000));
    const facts = board.tasks.find(one => one.taskId === "child-task")!;
    expect(facts.unmetDependency).toBe("parent-task");
    expect(facts.blockerUntilLanded).toBe(true);
    expect(classify(facts, at(1_000))).toMatchObject({ lane: "waiting", reason: "waiting for parent-task to land" });

    const diagnosis = diagnoseTaskDispatch(store, "child-task", at(1_000));
    expect(diagnosis).toMatchObject({
      code: "waiting-dependency",
      summary: "Waiting for parent-task to land",
      detail: "parent-task must land on main before this task can start.",
    });
    const view = buildTaskView({
      task: store.getTask("child-task")!,
      scope: store.getScope("child-task"),
      runs: [],
      decisions: [],
      incidents: [],
      plan: "requested",
      planDocument: null,
      repo,
      holds: [],
      claimed: false,
      waitsFor: [{ id: "parent-task", title: "Task parent-task", state: "done", admitted: true, untilLanded: true }],
      dispatch: diagnosis,
      now: at(1_000),
      csrf: "",
      nonce: "",
      problem: null,
      strikes: 0,
      approvalFresh: null,
      gaps: [],
    });
    const waitsSection = view.manage.find(s => s.content.kind === "waits-for");
    expect(waitsSection?.content).toMatchObject({
      kind: "waits-for",
      waitsFor: [{ id: "parent-task", state: "Waiting to land", admitted: true }],
    });
    expect(view.statusCard?.statusCard).toMatchObject({
      label: "Waiting",
      detail: "parent-task must land on main before this task can start.",
    });
    // The page says it once, by title and with a link; Details keeps the whole list.
    expect(view.waitsFor).toEqual([{ text: "Waits for ", href: null }, { text: "Task parent-task", href: "/t/parent-task" }, { text: " to land", href: null }]);
    expect(view.details!.flatMap(group => group.facts).filter(fact => fact.label === "Blocked by")).toEqual([{ label: "Blocked by", parts: [{ label: "Task parent-task", href: "/t/parent-task" }] }]);
    expect(taskReadinessBlocker(store, childRef, at(1_000))).toMatchObject({
      code: "dependency",
      blockerId: "parent-task",
      blockerState: "done",
      untilLanded: true,
      message: "Waiting for parent-task to land",
    });
  });

  test("answer wait-for-<parent>: no planner runs while parent is Ready unlanded, then exactly one runs after landing", async () => {
    await initGitProject();
    const parentId = "review-pending-status-v4";
    const childId = "question-before-finding";
    const parent = await buildReadyTask(parentId, { "src/parent.ts": "export const parent = 1;\n" });
    const childRef = filePlannedTask(childId);

    const prompts: string[] = [];
    let plannerCalls = 0;
    const stubAgent: Runner = async (_file, args, options) => {
      plannerCalls++;
      const cwd = options?.cwd ?? "";
      const prompt = String(args[args.indexOf("-p") + 1] ?? "");
      prompts.push(prompt);
      if (plannerCalls === 1) {
        const parkName = PARK_FILE.exec(prompt)![0];
        writeFileSync(join(cwd, parkName), JSON.stringify({
          urgency: "blocking",
          recap: `${parentId} is Ready but not merged to main yet.`,
          question: `Build on unmerged ${parentId}, or wait for it to land?`,
          options: [
            { id: `wait-for-${parentId}`, label: "Wait for it to land", consequence: "Sleep until it merges to main.", reversible: true },
            { id: "build-now", label: "Build on unmerged branch", consequence: "May need rebasing later.", reversible: true },
          ],
          recommendation: `wait-for-${parentId}`,
        }));
      } else {
        const planName = PLAN_FILE.exec(prompt)![0];
        writeFileSync(join(cwd, planName), JSON.stringify(validPlanFor(childId)));
      }
      return OK;
    };

    const tick = async (when: Date) => {
      const out: string[] = [];
      const code = await runOperate("tick", ["--repo", repo, "--runner", "builder-1", "--token", "tok-builder-1", "--pool", poolRoot, "--json"], line => out.push(line), {
        databaseFile: dbFile,
        now: when,
        agentRunner: stubAgent,
      });
      return { code, body: JSON.parse(out.join("\n")) as Record<string, unknown> };
    };

    // Tick 1: planner runs once and parks wait-for-review-pending-status-v4.
    expect((await tick(at(0))).code).toBe(EXIT.ok);
    expect(plannerCalls).toBe(1);
    expect(prompts[0]).toContain("wait-for-<task-id>");
    const [decision] = store.decisionsForTask(childRef);
    expect(decision).toBeDefined();

    // Person answers wait-for-review-pending-status-v4: edge is added atomically in the answer's transaction.
    const answered = store.answerDecision({ id: decision!.id, choice: `wait-for-${parentId}`, by: "alex", via: "cli" }, at(1_000));
    expect(answered.ok).toBe(true);
    expect(store.blockers(childId)).toEqual([parentId]);
    expect(store.handle.prepare("SELECT until_landed FROM task_edge WHERE blocked = ? AND blocker = ?").get(childId, parentId)).toEqual({ until_landed: 1 });

    // Parent is Ready (state = 'done') but NOT landed: child is NOT ready and every read surface agrees.
    expect(store.getTask(parentId)?.state).toBe("done");
    expect(store.listReady(at(2_000)).map(one => one.externalId)).not.toContain(childId);
    expect(taskReadinessBlocker(store, childRef, at(2_000))).toEqual({
      code: "dependency",
      blockerId: parentId,
      blockerState: "done",
      untilLanded: true,
      message: `Waiting for ${parentId} to land`,
    });
    expect(diagnoseTaskDispatch(store, childId, at(2_000))).toMatchObject({
      condition: "waiting",
      code: "waiting-dependency",
      summary: `Waiting for ${parentId} to land`,
      detail: `${parentId} must land on main before this task can start.`,
      blockerTaskId: parentId,
    });
    // Project-access redaction hides blocker id for callers without access to its repo.
    expect(diagnoseTaskDispatch(store, childId, at(2_000), [])).toMatchObject({
      code: "waiting-dependency",
      summary: "Waiting for another task to land",
      detail: "A task in another project must land on main before this task can start.",
      blockerTaskId: null,
    });
    // Stubbed agentRunner never spawned a real child PID, so mark the finished planner run's custody settled before reading Work.
    const stamp = at(2_000).toISOString();
    store.handle.prepare("INSERT INTO run_process_summary (run, witnesses, process_groups, first_observed_at, last_observed_at, last_exited_at, settled_at) VALUES (?, 1, 0, ?, ?, ?, ?)")
      .run(decision!.run, stamp, stamp, stamp, stamp);
    const row = workIndexPage(store, at(2_000), access).items.find(one => one.activeTaskId === childId)!;
    expect(row.assignmentState).toBe("working");
    expect(row.status.detail).toBe(`Waiting for ${parentId} to land.`);
    expect(installationStatus(store, at(2_000)).queued.tasks).toContainEqual({ task: childId, reason: "waiting for another task" });
    expect(store.fleetQueue(at(2_000)).find(one => one.id === childId)?.blockers).toBe(1);

    // Ticks 2 & 3 while parent is unlanded: NO planner runs (queue is empty for dispatch).
    expect(await tick(at(3_000))).toMatchObject({ code: EXIT.refused, body: { reason: "empty" } });
    expect(await tick(at(4_000))).toMatchObject({ code: EXIT.refused, body: { reason: "empty" } });
    expect(plannerCalls).toBe(1);

    // Parent lands on origin/main and landed-work reconcile records it.
    sh(repo, ["merge", "--ff-only", `toolroll/${parentId}`], at(5_000));
    sh(repo, ["push", "-q", "origin", "main"]);
    const found = await landedResults(store, at(6_000));
    expect(found.found.map(one => one.taskId)).toEqual([parentId]);
    const wakeBefore = store.wakeSeq();
    const recorded = recordLandedIntent(store, found.found[0]!, at(6_000), evidenceRoot);
    expect(recorded).toMatchObject({ ok: true, completed: true });
    expect(store.wakeSeq()).toBeGreaterThan(wakeBefore);
    expect(taskVersionLanded(store, parentId)).toBe(true);
    expect(store.listReady(at(7_000)).map(one => one.externalId)).toContain(childId);

    // Tick 4: EXACTLY ONE planner runs, and its brief notes that the parent has since landed on main.
    expect((await tick(at(8_000))).code).toBe(EXIT.ok);
    expect(plannerCalls).toBe(2);
    expect(prompts[1]).toContain("have since landed on main");
    expect(prompts[1]).toContain(parentId);
    expect(store.lookupRef(childId)?.plan).toBe("drafted");

    // Tick 5: drafted plan awaits approval — no extra planner runs.
    expect((await tick(at(9_000))).code).toBe(EXIT.refused);
    expect(plannerCalls).toBe(2);
    expect(parent.head).toHaveLength(40);
  });

  test("waiting on revision v2 stays blocked when only v1 landed, and clears when v2 or descendant v3 lands (including already-completed parent)", async () => {
    await initGitProject();
    const root = await buildReadyTask("parent-root", { "src/a.ts": "export const a = 1;\n" }, at(-3 * DAY));
    store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, trusted, actor, created_at)
      VALUES (?, ?, ?, 'rcpt-v1', ?, 'merged', 'merged', 1, 1, 'toolroll:landed', ?)`).run(repo, "parent-root", root.runId, root.head, at(-2 * DAY).toISOString());
    const rev2 = await buildReadyTask("parent-rev-2", { "src/b.ts": "export const b = 2;\n" }, at(-2 * DAY), {
      revisionOf: { parentId: "parent-root", parentRunId: root.runId },
    });
    const rev3 = await buildReadyTask("parent-rev-3", { "src/c.ts": "export const c = 3;\n" }, at(-DAY), {
      revisionOf: { parentId: "parent-rev-2", parentRunId: rev2.runId },
    });
    const childRef = filePlannedTask("child-of-rev");

    const wakeBeforeEdge = store.wakeSeq();
    expect(store.addEdge("child-of-rev", "parent-rev-2", { untilLanded: true })).toEqual({ ok: true });
    expect(store.wakeSeq()).toBeGreaterThan(wakeBeforeEdge);
    expect(store.blockers("child-of-rev")).toEqual(["parent-rev-2"]);
    expect(taskVersionLanded(store, "parent-root")).toBe(true);
    expect(taskVersionLanded(store, "parent-rev-2")).toBe(false);
    expect(taskReadinessBlocker(store, childRef, at(0))).toEqual({
      code: "dependency",
      blockerId: "parent-rev-2",
      blockerState: "done",
      untilLanded: true,
      message: "Waiting for parent-rev-2 to land",
    });
    expect(store.listReady(at(0)).map(one => one.externalId)).not.toContain("child-of-rev");

    const receipt = assignmentOf(store, "parent-rev-3", at(1_000), access, evidenceRoot)!.receipt!.digest;
    store.recordAction({
      at: at(1_000).toISOString(),
      actor: "operator:alex",
      repo,
      taskId: "parent-root",
      runId: rev3.runId,
      action: COMPLETION_ACTION,
      outcome: receipt,
      source: "work",
      detail: "manually completed",
    });
    sh(repo, ["merge", "--ff-only", "toolroll/parent-rev-3"], at(2_000));
    sh(repo, ["push", "-q", "origin", "main"]);
    await pool.discard(root.worktree, at(2_000));
    await pool.discard(rev2.worktree, at(2_000));
    await pool.discard(rev3.worktree, at(2_000));
    sh(repo, ["branch", "-D", "toolroll-plan/parent-root", "toolroll-plan/parent-rev-2", "toolroll-plan/parent-rev-3"]);

    const found = await landedResults(store, at(3_000));
    expect(found.found.map(one => one.taskId)).toEqual(["parent-rev-3"]);
    expect(found.found[0]!.completes).toBe(false);
    const wakeBeforeLand = store.wakeSeq();
    const recorded = recordLandedIntent(store, found.found[0]!, at(3_000), evidenceRoot);
    expect(recorded).toMatchObject({ ok: true, completed: false });
    expect(store.wakeSeq()).toBeGreaterThan(wakeBeforeLand);
    expect(taskVersionLanded(store, "parent-rev-2")).toBe(true);
    expect(taskReadinessBlocker(store, childRef, at(4_000))).toBeNull();
    expect(store.listReady(at(4_000)).map(one => one.externalId)).toContain("child-of-rev");
  });

  test("cross-project wait-for answers record the edge; unknown, self, own-family and cycle wait-for answers are refused with hold kept", async () => {
    const tA = filePlannedTask("task-a");
    const tB = filePlannedTask("task-b");
    store.createTask({ id: "other-proj-task", title: "Other project" }, at(-60_000));
    store.placeTask(store.refFor("built-in", "other-proj-task").id, otherRepo, {}, at(-60_000));

    let runSeq = 0;
    const parkWithHold = (taskRef: number, choice: string) => {
      runSeq += 1;
      const authority = store.routeAuthorityFor(taskRef, "planner");
      if (!authority?.ok) throw new Error("route");
      const runId = store.startRun({ taskRef, leaseId: `l-${runSeq}`, runner: "builder-1", role: "planner", branch: "toolroll-plan/x", worktree: "/tmp/x", route: authority.stamp, now: at(0) });
      const decId = store.saveDecision({
        run: runId,
        urgency: "blocking",
        recap: "Need input.",
        question: "Wait?",
        options: [
          { id: choice, label: "Wait", consequence: "Waits.", reversible: true },
          { id: "go", label: "Go", consequence: "Goes.", reversible: true },
        ],
        recommendation: choice,
      }, at(1_000));
      store.holdOwned({ taskRef, ownerKind: "decision", ownerId: String(decId), reason: "decision", until: null }, at(1_000));
      return decId;
    };

    const badDec = parkWithHold(tA, "wait-for-does-not-exist");
    const badAns = store.answerDecision({ id: badDec, choice: "wait-for-does-not-exist", by: "alex", via: "cli" }, at(2_000));
    expect(badAns.ok).toBe(false);
    if (!badAns.ok) expect(badAns.reason).toMatch(/unknown task "does-not-exist"/);
    expect(store.getDecision(badDec)?.state).toBe("open");
    expect(store.activeHolds(tA, at(2_000)).some(h => h.ownerKind === "decision" && h.ownerId === String(badDec))).toBe(true);
    expect(store.blockers("task-a")).toEqual([]);
    expect(store.answerDecision({ id: badDec, choice: "go", by: "alex", via: "cli" }, at(2_500)).ok).toBe(true);

    const selfDec = parkWithHold(tA, "wait-for-task-a");
    const selfAns = store.answerDecision({ id: selfDec, choice: "wait-for-task-a", by: "alex", via: "cli" }, at(3_000));
    expect(selfAns.ok).toBe(false);
    if (!selfAns.ok) expect(selfAns.reason).toMatch(/own family/);
    expect(store.getDecision(selfDec)?.state).toBe("open");
    expect(store.answerDecision({ id: selfDec, choice: "go", by: "alex", via: "cli" }, at(3_500)).ok).toBe(true);

    const crossDec = parkWithHold(tA, "wait-for-other-proj-task");
    expect(store.answerDecision({ id: crossDec, choice: "wait-for-other-proj-task", by: "alex", via: "cli" }, at(4_000)).ok).toBe(true);
    expect(store.getDecision(crossDec)?.state).toBe("answered");
    expect(store.blockers("task-a")).toEqual(["other-proj-task"]);
    expect(store.handle.prepare("SELECT until_landed FROM task_edge WHERE blocked = ? AND blocker = ?").get("task-a", "other-proj-task")).toEqual({ until_landed: 1 });

    expect(store.addEdge("task-a", "task-b", { untilLanded: true })).toEqual({ ok: true });
    const cycleDec = parkWithHold(tB, "wait-for-task-a");
    const cycleAns = store.answerDecision({ id: cycleDec, choice: "wait-for-task-a", by: "alex", via: "cli" }, at(5_000));
    expect(cycleAns.ok).toBe(false);
    if (!cycleAns.ok) expect(cycleAns.reason).toMatch(/already waits on this task.*cycle/i);
    const cliOut: string[] = [];
    const cliCode = await runOperate("decide", [String(cycleDec), "--choose", "wait-for-task-a", "--as", "alex", "--token", password], line => cliOut.push(line), {
      databaseFile: dbFile,
      now: at(5_100),
    });
    expect(cliCode).toBe(EXIT.refused);
    expect(cliOut.join("\n")).toMatch(/already waits on this task.*cycle/i);
    expect(store.getDecision(cycleDec)?.state).toBe("open");
    expect(store.blockers("task-b")).toEqual([]);

    expect(store.addEdge("task-b", "task-a", { untilLanded: true })).toMatchObject({ ok: false });
    expect(store.addEdge("task-a", "task-a", { untilLanded: true })).toMatchObject({ ok: false });

    // Upgrading an ordinary edge to untilLanded = 1 works and never downgrades on a plain addEdge.
    expect(store.addEdge("task-b", "other-proj-task")).toEqual({ ok: true });
    expect(store.handle.prepare("SELECT until_landed FROM task_edge WHERE blocked = ? AND blocker = ?").get("task-b", "other-proj-task")).toEqual({ until_landed: 0 });
    expect(store.addEdge("task-b", "other-proj-task", { untilLanded: true })).toEqual({ ok: true });
    expect(store.handle.prepare("SELECT until_landed FROM task_edge WHERE blocked = ? AND blocker = ?").get("task-b", "other-proj-task")).toEqual({ until_landed: 1 });
    expect(store.addEdge("task-b", "other-proj-task")).toEqual({ ok: true });
    expect(store.handle.prepare("SELECT until_landed FROM task_edge WHERE blocked = ? AND blocker = ?").get("task-b", "other-proj-task")).toEqual({ until_landed: 1 });

    // Self-family cycle refused.
    const root = recordReadyTask("fam-root", at(-2 * DAY));
    const rev = recordReadyTask("fam-rev", at(-DAY), { revisionOf: { parentId: "fam-root", parentRunId: root.runId } });
    expect(store.addEdge("fam-rev", "fam-root", { untilLanded: true })).toMatchObject({ ok: false });
    expect(store.addEdge("fam-root", "fam-rev", { untilLanded: true })).toMatchObject({ ok: false });
    const famDec = parkWithHold(rev.ref, "wait-for-fam-root");
    const famAns = store.answerDecision({ id: famDec, choice: "wait-for-fam-root", by: "alex", via: "cli" }, at(6_000));
    expect(famAns.ok).toBe(false);
    if (!famAns.ok) expect(famAns.reason).toMatch(/own family/);
  });

  test("plan prose naming an unlanded task drafts with no edge; structured waitsOn records until_landed edge and waits until remote landing", async () => {
    await initGitProject();
    const parentId = "unmerged-parent-v2";
    await buildReadyTask(parentId, { "src/parent.ts": "export const p = 2;\n" });

    const proseChildId = "plan-prose-only";
    filePlannedTask(proseChildId);

    const proseAgent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      const prompt = String(args[args.indexOf("-p") + 1] ?? "");
      expect(prompt).toContain("waitsOn");
      expect(prompt).toContain("never read for task dependencies");
      const planName = PLAN_FILE.exec(prompt)![0];
      writeFileSync(join(cwd, planName), JSON.stringify({
        ...validPlanFor(proseChildId),
        plan: [
          "## Approach",
          `Independent of ${parentId}.`,
          "## Milestones",
          "1. Implement the requested change.",
          "## Dependencies",
          `- Does not depend on ${parentId}; works on current main alone.`,
          "## Risks",
          "- None found.",
          "## Proof",
          "- c1 — run the focused tests.",
        ].join("\n"),
      }));
      return OK;
    };

    const tickWith = async (agentRunner: Runner, when: Date) => {
      const out: string[] = [];
      const code = await runOperate("tick", ["--repo", repo, "--runner", "builder-1", "--token", "tok-builder-1", "--pool", poolRoot, "--json"], line => out.push(line), {
        databaseFile: dbFile,
        now: when,
        agentRunner,
      });
      return { code, body: JSON.parse(out.join("\n")) as Record<string, unknown> };
    };

    expect((await tickWith(proseAgent, at(0))).code).toBe(EXIT.ok);
    expect(store.lookupRef(proseChildId)?.plan).toBe("drafted");
    expect(store.blockers(proseChildId)).toEqual([]);

    const childId = "plan-waits-on-parent";
    const childRef = filePlannedTask(childId, at(1_000));

    let plannerCalls = 0;
    const waitsOnAgent: Runner = async (_file, args, options) => {
      plannerCalls += 1;
      const cwd = options?.cwd ?? "";
      const prompt = String(args[args.indexOf("-p") + 1] ?? "");
      const planName = PLAN_FILE.exec(prompt)![0];
      writeFileSync(join(cwd, planName), JSON.stringify({
        ...validPlanFor(childId),
        waitsOn: [parentId, parentId],
      }));
      return OK;
    };

    const first = await tickWith(waitsOnAgent, at(2_000));
    expect(plannerCalls).toBe(1);
    expect(first.body["dispatched"]).toContainEqual(expect.objectContaining({
      id: childId,
      outcome: "skipped",
      reason: "waiting-for-parent",
      detail: `Waiting for ${parentId} to land`,
    }));
    expect(store.lookupRef(childId)?.plan).toBe("requested");
    expect(store.lookupRef(childId)?.planStrikes).toBe(0);
    expect(store.runsFor(childRef).find(r => r.role === "planner")).toMatchObject({
      outcome: "refused",
      reason: "waiting-for-parent",
    });
    expect(store.blockers(childId)).toEqual([parentId]);
    expect(store.handle.prepare("SELECT until_landed FROM task_edge WHERE blocked = ? AND blocker = ?").get(childId, parentId)).toEqual({ until_landed: 1 });

    expect(await tickWith(waitsOnAgent, at(4_000))).toMatchObject({ code: EXIT.refused, body: { reason: "nothing-dispatched" } });
    expect(plannerCalls).toBe(1);

    sh(repo, ["merge", "--ff-only", `toolroll/${parentId}`], at(5_000));
    sh(repo, ["push", "-q", "origin", "main"]);
    const found = await landedResults(store, at(6_000));
    expect(found.found.map(one => one.taskId)).toEqual([parentId]);
    expect(recordLandedIntent(store, found.found[0]!, at(6_000), evidenceRoot)).toMatchObject({ ok: true, completed: true });

    expect((await tickWith(waitsOnAgent, at(7_000))).code).toBe(EXIT.ok);
    expect(plannerCalls).toBe(2);
    expect(store.lookupRef(childId)?.plan).toBe("drafted");
  });

  test("waitsOn cycle, unknown task, and self-family are refused with plain reasons and record no edge (repairable in same session)", async () => {
    await initGitProject();
    const taskA = "cycle-a";
    const taskB = "cycle-b";
    filePlannedTask(taskA, at(-120_000));
    const refB = filePlannedTask(taskB, at(-60_000));
    expect(store.addEdge(taskA, taskB, { untilLanded: true })).toEqual({ ok: true });

    const noResumePrompts: string[] = [];
    const cycleNoResumeAgent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      const prompt = String(args[args.indexOf("-p") + 1] ?? "");
      noResumePrompts.push(prompt);
      const planName = PLAN_FILE.exec(prompt)![0];
      writeFileSync(join(cwd, planName), JSON.stringify({
        ...validPlanFor(taskB),
        waitsOn: [taskA],
      }));
      return OK;
    };

    const tickWith = async (agentRunner: Runner, when: Date) => {
      const out: string[] = [];
      const code = await runOperate("tick", ["--repo", repo, "--runner", "builder-1", "--token", "tok-builder-1", "--pool", poolRoot, "--json"], line => out.push(line), {
        databaseFile: dbFile,
        now: when,
        agentRunner,
      });
      return { code, body: JSON.parse(out.join("\n")) as Record<string, unknown> };
    };

    await tickWith(cycleNoResumeAgent, at(0));
    expect(noResumePrompts).toHaveLength(1);
    expect(store.blockers(taskB)).toEqual([]);
    const incidentHold = store.activeHolds(refB, at(1_000)).find(h => h.ownerKind === "incident");
    expect(incidentHold?.reason).toContain("malformed-plan");
    const failedRun = store.runsFor(refB).find(r => r.role === "planner")!;
    expect(planProblemsOf(store, failedRun.id)?.join("\n")).toMatch(/already waits on this task.*cycle/i);

    store.releaseOwnedHold("incident", incidentHold!.ownerId);
    const repairPrompts: string[] = [];
    const cycleRepairAgent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      const prompt = String(args[args.indexOf("-p") + 1] ?? "");
      repairPrompts.push(prompt);
      const planName = PLAN_FILE.exec(prompt)![0];
      if (repairPrompts.length === 1) {
        writeFileSync(join(cwd, planName), JSON.stringify({
          ...validPlanFor(taskB),
          waitsOn: [taskA, "ghost-parent", taskB],
        }));
      } else {
        writeFileSync(join(cwd, planName), JSON.stringify(validPlanFor(taskB)));
      }
      return { code: 0, stdout: JSON.stringify({ result: "ok", session_id: "sess-waits-on-fix" }), stderr: "", timedOut: false, notFound: false };
    };

    expect((await tickWith(cycleRepairAgent, at(2_000))).code).toBe(EXIT.ok);
    expect(repairPrompts).toHaveLength(2);
    expect(repairPrompts[1]).toMatch(/already waits on this task.*cycle/i);
    expect(repairPrompts[1]).toMatch(/unknown task "ghost-parent"/);
    expect(repairPrompts[1]).toMatch(/own family/);
    expect(store.blockers(taskB)).toEqual([]);
    expect(store.lookupRef(taskB)?.plan).toBe("drafted");
  });

  test("until-landed wait clears only on remote main proof (local-main-only keeps waiters waiting, including untrusted pre-existing teardown)", async () => {
    await initGitProject();
    const parentId = "remote-proof-parent";
    const childId = "remote-proof-child";
    const parent = await buildReadyTask(parentId, { "src/remote.ts": "export const r = 1;\n" });
    const childRef = filePlannedTask(childId);
    expect(store.addEdge(childId, parentId, { untilLanded: true })).toEqual({ ok: true });

    let plannerCalls = 0;
    const stubAgent: Runner = async (_file, args, options) => {
      plannerCalls += 1;
      const cwd = options?.cwd ?? "";
      const prompt = String(args[args.indexOf("-p") + 1] ?? "");
      const planName = PLAN_FILE.exec(prompt)![0];
      writeFileSync(join(cwd, planName), JSON.stringify(validPlanFor(childId)));
      return OK;
    };

    const tick = async (when: Date) => {
      const out: string[] = [];
      const code = await runOperate("tick", ["--repo", repo, "--runner", "builder-1", "--token", "tok-builder-1", "--pool", poolRoot, "--json"], line => out.push(line), {
        databaseFile: dbFile,
        now: when,
        agentRunner: stubAgent,
      });
      return { code, body: JSON.parse(out.join("\n")) as Record<string, unknown> };
    };

    sh(repo, ["merge", "--ff-only", `toolroll/${parentId}`], at(1_000));
    const receipt = assignmentOf(store, parentId, at(1_500), access, evidenceRoot)!.receipt!.digest;
    store.recordAction({
      at: at(1_500).toISOString(),
      actor: "operator:alex",
      repo,
      taskId: parentId,
      runId: parent.runId,
      action: COMPLETION_ACTION,
      outcome: receipt,
      source: "work",
      detail: "manually completed",
    });

    const localOnly = await landedResults(store, at(2_000));
    expect(localOnly.found).toEqual([]);
    expect(taskVersionLanded(store, parentId)).toBe(false);
    expect(taskReadinessBlocker(store, childRef, at(2_000))).toMatchObject({
      code: "dependency",
      blockerId: parentId,
      untilLanded: true,
    });
    expect(await tick(at(2_500))).toMatchObject({ code: EXIT.refused, body: { reason: "empty" } });
    expect(plannerCalls).toBe(0);

    // Pre-existing untrusted (local-main) landed_cleanup row must NOT clear the waiter.
    store.handle.prepare(`INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, trusted, actor, created_at)
      VALUES (?, ?, ?, ?, ?, 'in-main', 'its commits are in main', 0, 0, 'toolroll:landed', ?)`).run(
      repo, parentId, parent.runId, receipt, parent.head, at(2_600).toISOString(),
    );
    expect(taskVersionLanded(store, parentId)).toBe(false);
    expect((await landedResults(store, at(3_000))).found).toEqual([]);
    expect(await tick(at(3_500))).toMatchObject({ code: EXIT.refused, body: { reason: "empty" } });
    expect(plannerCalls).toBe(0);

    // Push parent to origin/main -> reconcile promotes untrusted row to trusted=1!
    sh(repo, ["push", "-q", "origin", "main"]);
    const remoteFound = await landedResults(store, at(4_000));
    expect(remoteFound.found.map(one => one.taskId)).toEqual([parentId]);
    expect(remoteFound.found[0]!.trusted).toBe(true);
    const wakeBefore = store.wakeSeq();
    const promoted = recordLandedIntent(store, remoteFound.found[0]!, at(4_000), evidenceRoot);
    expect(promoted).toMatchObject({ ok: true, completed: false });
    expect(store.wakeSeq()).toBeGreaterThan(wakeBefore);
    expect(store.handle.prepare("SELECT trusted FROM landed_cleanup WHERE run_id = ?").get(parent.runId)).toEqual({ trusted: 1 });
    expect(taskVersionLanded(store, parentId)).toBe(true);

    expect((await tick(at(5_000))).code).toBe(EXIT.ok);
    expect(plannerCalls).toBe(1);
    expect(store.lookupRef(childId)?.plan).toBe("drafted");
    expect((await tick(at(6_000))).code).toBe(EXIT.refused);
    expect(plannerCalls).toBe(1);
  });

  test("park-time validation flags unknown wait-for options as malformed so same-session correction fixes them before parking", async () => {
    await initGitProject();
    const realParent = "real-parent-task";
    await buildReadyTask(realParent, { "src/rp.ts": "export const rp = 1;\n" });
    const childId = "bad-wait-option-child";
    const childRef = filePlannedTask(childId);

    const sessionId = "sess-wait-fix-1";
    const prompts: string[] = [];
    const stubAgent: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      const prompt = String(args[args.indexOf("-p") + 1] ?? "");
      prompts.push(prompt);
      const parkName = PARK_FILE.exec(prompt)![0];
      if (prompts.length === 1) {
        writeFileSync(join(cwd, parkName), JSON.stringify({
          urgency: "blocking",
          recap: "Waiting on a parent.",
          question: "Should we wait?",
          options: [
            { id: "wait-for-ghost-task", label: "Wait for ghost", consequence: "Waits.", reversible: true },
            { id: "proceed", label: "Proceed now", consequence: "Starts now.", reversible: true },
          ],
          recommendation: "wait-for-ghost-task",
        }));
      } else {
        writeFileSync(join(cwd, parkName), JSON.stringify({
          urgency: "blocking",
          recap: "Waiting on a parent.",
          question: "Should we wait?",
          options: [
            { id: `wait-for-${realParent}`, label: "Wait for parent", consequence: "Waits.", reversible: true },
            { id: "proceed", label: "Proceed now", consequence: "Starts now.", reversible: true },
          ],
          recommendation: `wait-for-${realParent}`,
        }));
      }
      return { code: 0, stdout: JSON.stringify({ result: "ok", session_id: sessionId }), stderr: "", timedOut: false, notFound: false };
    };

    const out: string[] = [];
    const code = await runOperate("tick", ["--repo", repo, "--runner", "builder-1", "--token", "tok-builder-1", "--pool", poolRoot, "--json"], line => out.push(line), {
      databaseFile: dbFile,
      now: at(0),
      agentRunner: stubAgent,
    });
    expect(code).toBe(EXIT.ok);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("wait-for-ghost-task");
    const [decision] = store.decisionsForTask(childRef);
    expect(decision?.options.map(o => o.id)).toEqual([`wait-for-${realParent}`, "proceed"]);
  });
});
