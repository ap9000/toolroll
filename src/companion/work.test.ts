/**
 * New task and send-back from a paired iPhone (companion/work.ts): who may (an approver on a standing phone, in a
 * project or task in view), that both end at a person's approval (no fast start, no mode approval, no approval in the
 * same act), the per-tap receipt (a replay is the same task, other words with the same key are refused), the limits, and
 * the GitHub link read through this Mac's own gh.
 */
import { Crew } from "../crew/board.js";
import { advanceFlows } from "../flow-engine.js";
import { connectJobChat, setupKey } from "../task-setup.js";
import { unlockPhone } from "../../test/webauthn-test-support.js";
import { sendFinding, escalateFindingToPerson } from "../findings.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { canvasProjectId } from "../canvas-reads.js";
import { flowFromSteps } from "../flows.js";
import { legacyWorkflowPresets, type newTaskWorkflows } from "../new-task-workflows.js";
import { verifyApproverByPassword } from "../principal.js";
import { revisionSourceOf } from "../result-review.js";
import { addApprover, approve, propose } from "../scope.js";
import { openStore, type Artifact, type Store } from "../store.js";
import { canvasIdKey } from "./canvas.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { activatePendingDevice, DURABLE_RECEIPTS_PER_DEVICE, IDEMPOTENCY_MAX_PER_DEVICE, loadOrCreateCompanionHostKeys, pruneDeviceIdempotency, revokePairedDeviceRecord, savePendingDevice, sweepCompanionRecords } from "./store.js";
import { CompanionWorkError, createCompanionWork, PHONE_ACCEPTANCE, WORK_NOT_APPROVER } from "./work.js";
import type { GhExec } from "../github-import.js";
import { compileWorkflowDraft, presetDraft } from "../workflow-draft.js";
import { workflowPresetSummaries } from "../workflow-presets.js";

const T0 = new Date("2026-11-29T09:00:00.000Z");
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PATCH = "diff --git a/src/total.ts b/src/total.ts\n--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,3 +1,3 @@\n export function total() {\n-  return 1;\n+  return 2;\n }\n";

let dir: string, store: Store, evidenceRoot: string, repo: string, other: string, token: string;
let clockAt = T0.getTime();
const clock = () => new Date(clockAt);
let gh: GhExec = async () => ({ code: 1, stdout: "", stderr: "no gh in tests" });

function harness() {
  return createCompanionWork({
    runtime: {
      store, clock, evidenceRoot,
      managedRepos: () => [repo, other],
      visible: one => one === repo || one === other,
      familyOf: task => store.taskFamilyOf(task, [repo, other], false),
      runVisible: () => true,
    },
    github: { exec: (file, args, options) => gh(file, args, options), gh: "/usr/bin/gh" },
    nowMs: () => clockAt,
  });
}

function pairPhone(deviceId: string, account: string): PairedDevicePrincipal {
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId, accountName: account, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf(account)!.generation, createdAt: clock().toISOString() });
  expect(activatePendingDevice(store, deviceId, clock())).toBe("activated");
  return { kind: "paired-device", deviceId, accountName: account, workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
}

const idOf = (path: string) => canvasProjectId(path, canvasIdKey(store));
async function codeOf(work: () => Promise<unknown>): Promise<string> {
  try { await work(); return "ok"; } catch (error) { return error instanceof CompanionWorkError || (error as { code?: unknown }).code !== undefined ? String((error as { code: unknown }).code) : `threw: ${String(error)}`; }
}
const tasks = () => Number(store.handle.prepare("SELECT count(*) AS n FROM task").get()!["n"]);
const approved = (id: string) => { const scope = store.getScope(id); return scope !== null && scope.approvedDigest != null && scope.approvedDigest === scope.digest; };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-phone-work-"));
  evidenceRoot = join(dir, "evidence");
  for (const path of [evidenceRoot, join(dir, "alpha-project"), join(dir, "beta-project")]) mkdirSync(path);
  repo = realpathSync(join(dir, "alpha-project"));
  other = realpathSync(join(dir, "beta-project"));
  store = openStore(join(dir, "orders.db"));
  for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "ops", T0);
  clockAt = T0.getTime();
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap");
  token = alex.token;
  const bea = addApprover(store, "bea", T0, { name: "alex", token });
  if (!bea.ok) throw new Error("bea");
  // bea may use one project only (set before pairing: an access change retires the account's phones).
  expect(store.setAccountProjects("bea", [repo], "alex", T0)).toEqual({ ok: true });
  loadOrCreateCompanionHostKeys(store.handle, T0);
  gh = async () => ({ code: 1, stdout: "", stderr: "no gh in tests" });
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

describe("task.projects", () => {
  test("lists only the account's projects, by ids keyed on this Mac; a viewer gets none", async () => {
    const work = harness();
    const bea = pairPhone("dev-bea", "bea");
    expect(await work.call(bea, "task.projects", {})).toEqual({ canCreate: true, problem: null, projects: [{ id: idOf(repo), name: "alpha-project" }] });
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'bea'").run();
    expect(await work.call(bea, "task.projects", {})).toEqual({ canCreate: false, problem: WORK_NOT_APPROVER, projects: [] });
  });
});

describe("task.create", () => {
  test("files the task as the console's planned filing, by the phone's person, waiting for approval; a replay is the same task", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const params = { project: idOf(repo), title: "Show totals with tax", communication:"isolated", planFirst: true, idempotencyKey: KEY(1) };
    const made = await work.call(alex, "task.create", params) as { task: string; planning: boolean; replayed: boolean };
    expect(made).toMatchObject({ planning: true, replayed: false, setup:{planning:"auto",communication:"isolated"} });
    expect(await codeOf(()=>work.call(alex,"task.create",{ ...params,communication:"auto" }))).toBe("idempotency_key_conflict");
    expect(await codeOf(()=>work.call(alex,"task.create",{ ...params,communication:"crew" }))).toBe("idempotency_key_conflict");
    const ref = store.lookupRef(made.task)!;
    expect(ref.repo).toBe(repo);
    expect(ref.plan).toBe("requested");
    expect(store.handle.prepare("SELECT filed_via, filed_by, filed_by_kind FROM task_ref WHERE external_id = ?").get(made.task)).toEqual({ filed_via: "phone", filed_by: "alex", filed_by_kind: "person" });
    expect(approved(made.task)).toBe(false);
    const before = tasks();
    expect(await work.call(alex, "task.create", params)).toEqual({ ...made, replayed: true });
    expect(tasks()).toBe(before);
    // The same key with other words is refused, and files nothing.
    expect(await codeOf(() => work.call(alex, "task.create", { ...params, title: "Something else" }))).toBe("idempotency_key_conflict");
    expect(tasks()).toBe(before);
  });

  test("a description becomes the goal with a criterion the plan can change; without planning it waits for its terms' approval", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const made = await work.call(alex, "task.create", { project: idOf(repo), title: "Round totals", description: "Round to cents, half up.", planFirst: false, idempotencyKey: KEY(2) }) as { task: string; planning: boolean };
    expect(made.planning).toBe(false);
    const scope = store.getScope(made.task)!;
    expect(scope.goal).toBe("Round to cents, half up.");
    expect(scope.acceptance.map(one => one.statement)).toEqual([PHONE_ACCEPTANCE]);
    expect(approved(made.task)).toBe(false);
  });

  test("a mode that approves its signer's filings doesn't approve a phone filing", async () => {
    store.handle.prepare("INSERT INTO operating_mode (repo, name, terms_json, digest, signed_by, signed_at, absolute_expiry) VALUES (?, 'hands-off', ?, 'd', 'alex', ?, ?)")
      .run(repo, JSON.stringify({ autoApproveFiling: true, planAuto: true }), T0.toISOString(), new Date(T0.getTime() + 86_400_000).toISOString());
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    for (const [n, description] of [[3, "Add a unit test for totals."], [4, ""]] as const) {
      const made = await work.call(alex, "task.create", { project: idOf(repo), title: `Mode case ${n}`, description, planFirst: n === 4, idempotencyKey: KEY(n) }) as { task: string };
      expect(approved(made.task)).toBe(false);
      expect(store.handle.prepare("SELECT count(*) AS n FROM plan_authorization WHERE task_id = ?").get(made.task)!["n"]).toBe(0);
    }
  });

  test("refusals file nothing: a viewer, a removed phone, a project out of view, made-up ids, secrets, bad params", async () => {
    const work = harness();
    const bea = pairPhone("dev-bea", "bea");
    const ok = { project: idOf(repo), title: "Fix it", planFirst: true };
    const before = tasks();
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, project: idOf(other), idempotencyKey: KEY(10) }))).toBe("not_found");
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, project: "p0123456789abcdef", idempotencyKey: KEY(11) }))).toBe("not_found");
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, project: createHash("sha256").update(repo).digest("hex"), idempotencyKey: KEY(12) }))).toBe("invalid_params");
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, title: "use AKIAIOSFODNN7EXAMPLE and wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", idempotencyKey: KEY(13) }))).toBe("secret_in_message");
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, title: "  ", idempotencyKey: KEY(14) }))).toBe("empty_title");
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, title: "x".repeat(201), idempotencyKey: KEY(15) }))).toBe("too_long");
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, idempotencyKey: "not-a-uuid" }))).toBe("invalid_params");
    // Nothing that would skip the approval is accepted: no fast start, permission, quality, chain or id.
    for (const extra of ["approve", "build", "permissionMode", "qualityMode", "after", "id"]) {
      expect(await codeOf(() => work.call(bea, "task.create", { ...ok, [extra]: true, idempotencyKey: KEY(16) }))).toBe("invalid_params");
    }
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'bea'").run();
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, idempotencyKey: KEY(17) }))).toBe("not_approver");
    store.handle.prepare("UPDATE approver SET role = 'approver' WHERE name = 'bea'").run();
    revokePairedDeviceRecord(store.handle, "dev-bea", clock());
    expect(await codeOf(() => work.call(bea, "task.create", { ...ok, idempotencyKey: KEY(18) }))).toBe("standing_revoked");
    expect(tasks()).toBe(before);
  });

  test("new filings take chat.send's limits per iPhone; a replay doesn't count", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    for (let n = 1; n <= 6; n++) await work.call(alex, "task.create", { project: idOf(repo), title: `Task ${n}`, planFirst: true, idempotencyKey: KEY(n) });
    expect(await work.call(alex, "task.create", { project: idOf(repo), title: "Task 1", planFirst: true, idempotencyKey: KEY(1) })).toMatchObject({ replayed: true });
    expect(await codeOf(() => work.call(alex, "task.create", { project: idOf(repo), title: "Task 7", planFirst: true, idempotencyKey: KEY(7) }))).toBe("rate_limited");
    clockAt += 60_000;
    expect(await work.call(alex, "task.create", { project: idOf(repo), title: "Task 7", planFirst: true, idempotencyKey: KEY(7) })).toMatchObject({ replayed: false });
  });

  test("from a link: read through this Mac's gh against the project's own repository, filed on what was read at the head shown", async () => {
    store.upsertProject(repo, "alpha-project", T0, { remoteUrl: "https://github.com/acme/alpha.git" });
    const asked: string[][] = [];
    let head = "a".repeat(40);
    gh = async (_file, args) => {
      asked.push([...args]);
      const pull = { number: 7, title: "Totals are off by one", body: "Steps to reproduce…", html_url: "https://github.com/acme/alpha/pull/7", user: { login: "sam" },
        base: { repo: { full_name: "acme/alpha" } }, head: { sha: head, repo: { full_name: "acme/alpha", fork: false } } };
      return { code: 0, stdout: JSON.stringify(pull), stderr: "" };
    };
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const read = await work.call(alex, "task.link.read", { project: idOf(repo), url: "https://github.com/acme/alpha/pull/7" }) as { title: string; head: string; kind: string };
    expect(read).toMatchObject({ title: "Totals are off by one", kind: "pull", head });
    expect(asked[0]).toEqual(["api", "--hostname", "github.com", "repos/acme/alpha/pulls/7"]);
    // Another repository's link is refused before gh runs.
    expect(await codeOf(() => work.call(alex, "task.link.read", { project: idOf(repo), url: "https://github.com/evil/other/issues/1" }))).toBe("bad_link");
    expect(asked).toHaveLength(1);
    // The pull request moved since it was read: nothing is filed.
    const shown = read.head;
    head = "b".repeat(40);
    const before = tasks();
    expect(await codeOf(() => work.call(alex, "task.create", { project: idOf(repo), planFirst: false, link: { url: "https://github.com/acme/alpha/pull/7", head: shown }, idempotencyKey: KEY(20) }))).toBe("head_moved");
    expect(tasks()).toBe(before);
    const made = await work.call(alex, "task.create", { project: idOf(repo), planFirst: false, link: { url: "https://github.com/acme/alpha/pull/7", head }, idempotencyKey: KEY(21) }) as { task: string };
    expect(store.handle.prepare("SELECT filed_via, filed_by FROM task_ref WHERE external_id = ?").get(made.task)).toEqual({ filed_via: "issue-import", filed_by: "alex" });
    expect(approved(made.task)).toBe(false);
  });
});

describe("task.create: review round 1", () => {
  const SECRET = "use AKIAIOSFODNN7EXAMPLE and wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
  const linked = (body: string, title = "Totals are off by one") => {
    store.upsertProject(repo, "alpha-project", T0, { remoteUrl: "https://github.com/acme/alpha.git" });
    gh = async () => ({ code: 0, stderr: "", stdout: JSON.stringify({ number: 3, title, body, html_url: "https://github.com/acme/alpha/issues/3", user: { login: "sam" } }) });
  };

  test("a linked issue whose words look like a password or key is refused at the read and at the filing, filing nothing", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const before = tasks();
    linked(`Steps: ${SECRET}`);
    expect(await codeOf(() => work.call(alex, "task.link.read", { project: idOf(repo), url: "https://github.com/acme/alpha/issues/3" }))).toBe("secret_in_message");
    // Read clean, then the issue changes before the filing: the filing reads it again and refuses.
    linked("Steps to reproduce.");
    expect(await work.call(alex, "task.link.read", { project: idOf(repo), url: "https://github.com/acme/alpha/issues/3" })).toMatchObject({ number: 3 });
    linked("Steps to reproduce.", `Rotate ${SECRET}`);
    expect(await codeOf(() => work.call(alex, "task.create", { project: idOf(repo), planFirst: false, link: { url: "https://github.com/acme/alpha/issues/3", head: null }, idempotencyKey: KEY(30) }))).toBe("secret_in_message");
    expect(tasks()).toBe(before);
  });

  test("a filing's receipt outlives the 24-hour retention and the per-phone cap: a late retry is the same task", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const params = { project: idOf(repo), title: "Round totals", planFirst: true, idempotencyKey: KEY(31) };
    const made = await work.call(alex, "task.create", params) as { task: string };
    const before = tasks();
    // A day and a half later, after the sweep and with the phone's other receipts past the cap.
    clockAt += 36 * 60 * 60 * 1000;
    const insert = store.handle.prepare("INSERT INTO device_idempotency (device_id, idempotency_key, method, request_hash, state, outcome_json, updated_at) VALUES (?, ?, 'task.approve', 'h', 'completed', '{}', ?)");
    for (let n = 0; n < IDEMPOTENCY_MAX_PER_DEVICE + 5; n++) insert.run("dev-alex", `k-${n}`, new Date(clockAt).toISOString());
    pruneDeviceIdempotency(store.handle, new Date(clockAt));
    expect(await work.call(alex, "task.create", params)).toMatchObject({ task: made.task, replayed: true });
    expect(tasks()).toBe(before);
  });

  const receipts = (deviceId: string) => Number(store.handle.prepare("SELECT count(*) AS n FROM device_idempotency WHERE device_id = ?").get(deviceId)!["n"]);

  test("a phone's receipts go with its pairing: removed, signed out with its account, or already gone at the sweep", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const bea = pairPhone("dev-bea", "bea");
    await work.call(alex, "task.create", { project: idOf(repo), title: "Round totals", planFirst: true, idempotencyKey: KEY(40) });
    await work.call(bea, "task.create", { project: idOf(repo), title: "Show tax", planFirst: true, idempotencyKey: KEY(41) });
    expect([receipts("dev-alex"), receipts("dev-bea")]).toEqual([1, 1]);
    // Removed from Settings → Phone.
    expect(revokePairedDeviceRecord(store.handle, "dev-alex", clock())).toBe(true);
    expect(receipts("dev-alex")).toBe(0);
    // Signed out with its account (an access change retires the account's phones).
    expect(store.setAccountProjects("bea", [repo, other], "alex", clock())).toEqual({ ok: true });
    expect(receipts("dev-bea")).toBe(0);
    // A phone whose row is already gone (a swept tombstone, a pairing from before this rule): the sweep clears them.
    store.handle.prepare("INSERT INTO device_idempotency (device_id, idempotency_key, method, request_hash, state, outcome_json, updated_at) VALUES ('dev-gone', 'k', 'task.create', 'h', 'completed', '{}', ?)").run(clock().toISOString());
    sweepCompanionRecords(store.handle, clock());
    expect(receipts("dev-gone")).toBe(0);
  });

  test("a phone keeps at most DURABLE_RECEIPTS_PER_DEVICE lasting receipts: past it a new filing is refused, none is evicted", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const params = { project: idOf(repo), title: "Round totals", planFirst: true, idempotencyKey: KEY(42) };
    const made = await work.call(alex, "task.create", params) as { task: string };
    const insert = store.handle.prepare("INSERT INTO device_idempotency (device_id, idempotency_key, method, request_hash, state, outcome_json, updated_at) VALUES ('dev-alex', ?, 'task.revise', 'h', 'completed', '{}', ?)");
    store.transact(() => { for (let n = 1; n < DURABLE_RECEIPTS_PER_DEVICE; n++) insert.run(`k-${n}`, clock().toISOString()); });
    const before = tasks();
    expect(await codeOf(() => work.call(alex, "task.create", { ...params, title: "One more", idempotencyKey: KEY(43) }))).toBe("receipts_full");
    expect(tasks()).toBe(before);
    expect(receipts("dev-alex")).toBe(DURABLE_RECEIPTS_PER_DEVICE);
    // The receipts it holds still answer: a retry of a filing is that filing.
    expect(await work.call(alex, "task.create", params)).toMatchObject({ task: made.task, replayed: true });
  });

  test("without reading code first, a title alone still becomes terms to approve; a link takes no planning choice", async () => {
    const work = harness();
    const alex = pairPhone("dev-alex", "alex");
    const made = await work.call(alex, "task.create", { project: idOf(repo), title: "Show tax on the checkout total", planFirst: false, idempotencyKey: KEY(32) }) as { task: string; planning: boolean };
    expect(made.planning).toBe(false);
    const scope = store.getScope(made.task);
    expect(scope?.goal).toBe("Show tax on the checkout total");
    expect(scope?.acceptance.map(one => one.statement)).toEqual([PHONE_ACCEPTANCE]);
    expect(approved(made.task)).toBe(false);
    linked("Steps to reproduce.");
    expect(await codeOf(() => work.call(alex, "task.create", { project: idOf(repo), planFirst: true, link: { url: "https://github.com/acme/alpha/issues/3", head: null }, idempotencyKey: KEY(33) }))).toBe("invalid_params");
  });
});

describe("task.revise", () => {
  const unlocked = (account: string) => unlockPhone(store, clock, pairPhone("dev-" + account, account));
  const fileTask = (id: string, where: string): number => {
    store.createTask({ id, title: `Work ${id}` }, T0);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, where);
    propose(store, { taskId: id, goal: `do ${id}`, touches: ["src/"], acceptance: [{ id: "c1", statement: "It holds", how: null, evidence: ["manual-review"] }], now: T0 });
    const result = approve(store, id, "alex", T0, store.getScope(id)!.digest, token);
    if (!result.ok) throw new Error(`approval refused: ${result.reason}`);
    return ref;
  };
  const finished = (id: string, ref: number): number => {
    const route = store.routeAuthorityFor(ref, "builder");
    if (!route?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch: `so/${id}`, worktree: `/pool/${id}`, route: route.stamp, now: T0 });
    store.stampRun(run, { scopeDigest: store.getScope(id)!.digest });
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    mkdirSync(join(evidenceRoot, String(run)), { recursive: true });
    store.setTaskState(id, "done", T0);
    const bytes = Buffer.from(PATCH, "utf8");
    writeFileSync(join(evidenceRoot, String(run), "terminal-diff.patch"), bytes);
    store.saveArtifact({ run, kind: "terminal-diff" as Artifact["kind"], key: `${run}/terminal-diff.patch`, bytesOriginal: bytes.length, bytesStored: bytes.length, truncated: false,
      sha256: createHash("sha256").update(bytes).digest("hex"), capture: "terminal-diff capture (exit 0)" }, T0);
    return run;
  };
  const source = (id: string) => revisionSourceOf(store.getScope(id)!.digest);

  test("seals the phone's comments into one unapproved revision that plans afresh; a replay is the same revision", async () => {
    const work = harness();
    const alex = await unlocked("alex");
    const run = finished("alpha", fileTask("alpha", repo));
    const params = { task: "alpha", run, source: source("alpha"), idempotencyKey: KEY(1), note: "Also cover rounding.",
      comments: [{ path: "src/total.ts", line: 2, side: "new", note: "Return the real total." }, { path: "src/total.ts", line: 2, side: "old", note: "Why was this 1?" }] };
    const finding = sendFinding(store, { taskId: "alpha", source: "person", by: "alex", summary: "Check tax." }, T0);
    if (!finding.ok) throw Error(finding.message);
    expect(escalateFindingToPerson(store, finding.id, "alex", "Verify tax.", T0).ok).toBe(true);
    const decision = { finding: finding.id, round: finding.round, head: "b".repeat(40), digest: store.getScope("alpha")!.digest };
    expect(await codeOf(() => work.call(alex, "task.revise", { ...params, decision }))).toBe("stale_task");
    expect(store.revisionsFromRun(run)).toHaveLength(0);
    const revised = await work.call(alex, "task.revise", params) as { task: string; planning: boolean; notes: number; replayed: boolean };
    expect(revised).toMatchObject({ planning: true, notes: 3, replayed: false });
    expect(store.revisionsFromRun(run)).toHaveLength(1);
    expect(approved(revised.task)).toBe(false);
    expect(store.handle.prepare("SELECT revision_origin FROM task_ref WHERE external_id = ?").get(revised.task)?.["revision_origin"]).toBe("person");
    const lineage = store.revisionSourceOf(store.lookupRef(revised.task)!.id)!;
    const brief = JSON.parse(readFileSync(join(evidenceRoot, lineage.briefArtifact.key), "utf8")) as { comments: Array<{ path: string | null; line: number | null; note: string }> };
    expect(brief.comments.map(one => [one.path, one.line, one.note])).toEqual([
      ["src/total.ts", 2, "Return the real total."], ["src/total.ts", null, "On the removed line 2: Why was this 1?"], [null, null, "Also cover rounding."],
    ]);
    expect(await work.call(alex, "task.revise", params)).toEqual({ ...revised, replayed: true });
    expect(store.revisionsFromRun(run)).toHaveLength(1);
    expect(await codeOf(() => work.call(alex, "task.revise", { ...params, note: "Other words" }))).toBe("idempotency_key_conflict");
    // The revision is current now: a new send-back of the old result is refused.
    expect(await codeOf(() => work.call(alex, "task.revise", { ...params, idempotencyKey: KEY(2) }))).toBe("stale_result");
  });

  test("under a mode that approves its signer's filings, the phone's revision still waits for its approval", async () => {
    store.handle.prepare("INSERT INTO operating_mode (repo, name, terms_json, digest, signed_by, signed_at, absolute_expiry) VALUES (?, 'hands-off', ?, 'd', 'alex', ?, ?)")
      .run(repo, JSON.stringify({ autoApproveFiling: true, planAuto: true }), T0.toISOString(), new Date(T0.getTime() + 86_400_000).toISOString());
    const work = harness();
    const alex = await unlocked("alex");
    const run = finished("alpha", fileTask("alpha", repo));
    const revised = await work.call(alex, "task.revise", { task: "alpha", run, source: source("alpha"), idempotencyKey: KEY(1), comments: [], note: "Tighten it." }) as { task: string };
    expect(approved(revised.task)).toBe(false);
  });

  test("refusals seal nothing: a viewer, a removed phone, a task out of view, changed terms, a file the result didn't change", async () => {
    const work = harness();
    const bea = await unlocked("bea");
    const run = finished("alpha", fileTask("alpha", repo));
    const hiddenRun = finished("beta", fileTask("beta", other));
    const ok = { task: "alpha", run, source: source("alpha"), comments: [{ path: "src/total.ts", line: 2, side: "new", note: "Fix it." }] };
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, task: "beta", run: hiddenRun, source: source("beta"), idempotencyKey: KEY(1) }))).toBe("not_found");
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, task: "nope", idempotencyKey: KEY(2) }))).toBe("not_found");
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, run: hiddenRun, idempotencyKey: KEY(3) }))).toBe("not_found");
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, source: "f".repeat(64), idempotencyKey: KEY(4) }))).toBe("stale_result");
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, comments: [{ path: "../../etc/passwd", line: 1, side: "new", note: "x" }], idempotencyKey: KEY(5) }))).toBe("invalid_params");
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, comments: [], idempotencyKey: KEY(6) }))).toBe("empty_message");
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, approve: true, idempotencyKey: KEY(7) }))).toBe("invalid_params");
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'bea'").run();
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, idempotencyKey: KEY(8) }))).toBe("not_approver");
    store.handle.prepare("UPDATE approver SET role = 'approver' WHERE name = 'bea'").run();
    revokePairedDeviceRecord(store.handle, "dev-bea", clock());
    expect(await codeOf(() => work.call(bea, "task.revise", { ...ok, idempotencyKey: KEY(9) }))).toBe("standing_revoked");
    expect(store.revisionsFromRun(run)).toEqual([]);
    expect(store.allDiffComments(run)).toEqual([]);
  });
});

test("personal list changes never select another account or authorize a task operation", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex"), bea = pairPhone("dev-bea", "bea");
  const item = "a".repeat(64), change = { item, state: "pinned", idempotencyKey: KEY(1) };
  expect(await codeOf(() => work.call(bea, "list.set", { ...change, account: "alex" }))).toBe("invalid_params");
  expect(await codeOf(() => work.call(bea, "list.set", { ...change, state: "approve" }))).toBe("invalid_params");
  expect(await work.call(bea, "list.set", change)).toMatchObject({ ok: true });
  expect(await work.call(alex, "list.preferences", {})).toEqual({ items: {} });
  expect(await work.call(bea, "list.preferences", {})).toEqual({ items: { [item]: "pinned" } });
  for (const [i, state] of ["archived", "deleted", "normal"].entries()) {
    await work.call(bea, "list.set", { ...change, state, idempotencyKey: KEY(i + 2) });
    expect(await work.call(bea, "list.preferences", {})).toEqual({ items: state === "normal" ? {} : { [item]: state } });
  }
  store.createTask({ id: "private", title: "Private" }, clock());
  store.placeTask(store.lookupRef("private")!.id, other, {}, clock());
  for (const method of ["task.archive", "task.restore", "task.delete"]) {
    expect(await codeOf(() => work.call(bea, method, { task: "private", stamp: item, idempotencyKey: KEY(5) }))).toBe("not_found");
  }
  revokePairedDeviceRecord(store.handle, bea.deviceId, clock(), "removed");
  expect(await codeOf(() => work.call(bea, "list.set", change))).toBe("standing_revoked");
});

test("clearing a long list is never told to slow down, and starting work still is", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex");
  for (let i = 0; i < 40; i++)
    expect(await work.call(alex, "list.set", { item: i.toString(16).padStart(64, "0"), state: "archived", idempotencyKey: KEY(i) })).toMatchObject({ ok: true });
  expect(Object.keys((await work.call(alex, "list.preferences", {}) as { items: object }).items)).toHaveLength(40);
  const create = (n: number) => work.call(alex, "task.create", { project: idOf(repo), title: `Task ${n}`, planFirst: true, idempotencyKey: KEY(n) });
  for (let n = 101; n <= 106; n++) await create(n);
  expect(await codeOf(() => create(107))).toBe("rate_limited");
});

test("task.create with a workflow starts that workflow once, and files no task beside it", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex");
  const ask = { project: idOf(repo), title: "Offline Thread Sync", description: "Keep recent threads readable offline.", planFirst: false };
  expect(await codeOf(() => work.call(alex, "task.create", { ...ask, preset: "no-such-preset", idempotencyKey: KEY(200) }))).toBe("invalid_params");
  // It has its own steps: a plan of its own, or a link's text, would be dropped, so they are refused instead.
  expect(await codeOf(() => work.call(alex, "task.create", { ...ask, planFirst: true, preset: "new-feature", idempotencyKey: KEY(204) }))).toBe("invalid_params");

  const tasks = store.listTasks().length;
  const first = await work.call(alex, "task.create", { ...ask, preset: "new-feature", idempotencyKey: KEY(201) }) as { task?: string; preset?: string; flow?: number; card?: number; flowHref?: string };
  expect(first).toMatchObject({ preset: "new-feature", flowHref: `/flows/${first.flow}?card=${first.card}` });
  expect(first.task).toBeUndefined();
  expect(store.listTasks()).toHaveLength(tasks);
  const replay = await work.call(alex, "task.create", { ...ask, preset: "new-feature", idempotencyKey: KEY(201) });
  expect(replay).toMatchObject({ replayed: true, flow: first.flow, card: first.card });
  const second = await work.call(alex, "task.create", { ...ask, title: "Passkey rotation", preset: "new-feature", idempotencyKey: KEY(202) }) as { flow?: number };
  expect(second.flow).toBe(first.flow);
  expect(store.flowCards(first.flow!, false)).toHaveLength(2);
});

test("New task choices belong to one operator, require an unlocked phone and compare both scopes before saving", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex"), bea = pairPhone("dev-bea", "bea");
  const project = idOf(repo);
  const read = (p = alex, id = project) => work.call(p, "task.workflows", { project: id }) as Promise<ReturnType<typeof newTaskWorkflows>>;
  const original = await read();
  const start = original.choices.find(c => c.id === "refactor")!.start!;
  const write = { project, all: true, digest: original.digest, starts: [start, "single"], idempotencyKey: KEY(501) };
  const save = (params: typeof write) => work.call(alex, "task.workflows.save", params);
  expect(original.defaults).toEqual(["single", "new-feature", "bug-fix", "refactor"]);
  expect(await codeOf(() => save(write))).toBe("passkey_step_up_required");
  expect(await codeOf(() => work.call(bea, "task.workflows.save", write))).toBe("not_operator");
  expect(await codeOf(() => read(bea, idOf(other)))).toBe("not_found");
  expect((await read()).digest).toBe(original.digest);
  await unlockPhone(store, clock, alex);
  expect(await save(write)).toMatchObject({ ok: true, replayed: false });
  expect(await save(write)).toMatchObject({ ok: true, replayed: true });
  expect(await read(bea)).toMatchObject({ canChange: false, all: [], project: [] });
  expect(await read(alex, idOf(other))).toMatchObject({ all: ["refactor", "single"], project: [] });
  expect(await codeOf(() => save({ ...write, all: false, idempotencyKey: KEY(502) }))).toBe("stale");
  const local = { ...write, digest: (await read()).digest, all: false, starts: ["single"], idempotencyKey: KEY(503) };
  expect(await codeOf(() => save({ ...local, starts: ["single", "single"] }))).toBe("invalid_params");
  await save(local);
  expect(await read()).toMatchObject({ all: ["refactor", "single"], project: ["single"] });
  await save({ ...local, digest: (await read()).digest, starts: [], idempotencyKey: KEY(504) });
  expect(await read()).toMatchObject({ all: ["refactor", "single"], project: [] });
  const plain = await work.call(alex, "task.create", { project, planFirst: true, title: "Read the logs", idempotencyKey: KEY(505) }) as { task: string };
  expect(approved(plain.task)).toBe(false);
  expect(tasks()).toBe(1);
});

test("a saved workflow keeps its own choices when a person overrides them for one task", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex"), project = idOf(repo), chats: boolean[] = [];
  connectJobChat(store, job => { chats.push(job.enabled); });
  const definitionJson = JSON.stringify(flowFromSteps(["fix", "check"].map(id => ({ id, title: id, kind: "task" as const, instructions: "Fix {{card.title}}" })), null));
  const id = "saved-" + store.createFlow({ repo, name: "Totals", by: "alex", definitionJson }, T0);
  const read = () => work.call(alex, "task.workflows", { project }) as Promise<ReturnType<typeof newTaskWorkflows>>;
  const before = await read(), start = before.choices.find(c => c.id === id)!.start!;
  await unlockPhone(store, clock, alex);
  const projectSetup = { planning: "preset", communication: "isolated" }, own = { planning: "auto", communication: "crew" };
  await work.call(alex, "task.workflows.save", { project, all: false, starts: [start], digest: before.digest,
    setups: { project: projectSetup, workflows: [{ start, setup: own }] }, idempotencyKey: KEY(601) });
  const saved = await read(), shown = saved.choices.find(c => c.id === id)!;
  expect(shown).toMatchObject({ name: "Totals", setup: own, setupFrom: "Totals" });
  const file = (n: number, choice = {}) => work.call(alex, "task.create", { project, title: "Round totals " + n, planFirst: false, preset: shown.start, idempotencyKey: KEY(n), ...choice });
  // Nothing chosen for this task: the workflow's own choice beats the project's, which fills in only what it leaves open.
  expect(await file(602)).toMatchObject({ setup: { planning: "preset", planningBy: "project", communication: "crew", communicationBy: "workflow" } });
  expect(chats).toEqual([true]);
  const mine = await file(603, { communication: "isolated" }) as { setup: Record<string, unknown> };
  expect(mine.setup).toMatchObject({ planning: "preset", planningBy: "project", communication: "isolated" });
  expect(mine.setup).not.toHaveProperty("communicationBy");
  expect(chats).toEqual([true]);
  const after = await read();
  expect(after.choices.find(c => c.id === id)).toEqual(shown);
  expect(after.projectSetup).toEqual(projectSetup);
  expect(await file(604)).toMatchObject({ setup: { communication: "crew", communicationBy: "workflow" } });
});

test("only the displayed workflow and version can start, even with duplicated names, edits and lost access", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex"), project = idOf(repo);
  const create = (name: string, path = repo) => store.createFlow({ repo: path, name, by: "alex", definitionJson }, T0);
  const definitionJson = JSON.stringify(flowFromSteps([{ id: "fix", title: "Just fix it", kind: "task", instructions: "Fix {{card.title}}" }], null));
  const first = create("Bug Fix"), duplicate = create("Bug Fix");
  create("Other project only", other);
  const read = (path = repo) => work.call(alex, "task.workflows", { project: idOf(path) }) as Promise<ReturnType<typeof newTaskWorkflows>>;
  const special = create("Collect team details");
  store.addFlowTrigger({ flow: special, kind: "button", configJson: JSON.stringify({ kind: "button", label: "Join", questions: ["Which team?"] }),
    hookHash: null, cursor: null, nextAt: null, by: "alex" }, T0);
  const before = await read(), id = "saved-" + first;
  const questions = before.choices.find(c => c.id === "saved-" + special)!;
  expect(questions.start).toBeUndefined();
  expect(questions.problem).toContain("questions");
  expect(before.defaults[2]).toBe("saved-" + duplicate);
  const item = before.choices.find(c => c.id === id)!;
  expect(item).toMatchObject({ warning: "No approval step", summary: "Just fix it" });
  expect(JSON.stringify(before)).not.toContain("Other project only");
  const ask = { project, title: "Round totals", description: "Use cents", planFirst: false, preset: item.start, idempotencyKey: KEY(506) };
  const start = (params = ask) => work.call(alex, "task.create", params);
  expect(await codeOf(() => start())).toBe("passkey_step_up_required");
  await unlockPhone(store, clock, alex);
  await work.call(alex, "task.workflows.save", { project, all: true, digest: before.digest, starts: [item.start, "single"], idempotencyKey: KEY(507) });
  expect((await read(other)).choices.find(c => c.id === id)).toMatchObject({ name: "Unavailable workflow" });
  expect(await codeOf(() => start({ ...ask, project: idOf(other) }))).toBe("not_filed");
  expect(await start()).toMatchObject({ flow: first, replayed: false });
  expect(store.flowCards(first, false)).toHaveLength(1);
  expect(store.flowCards(duplicate, false)).toHaveLength(0);
  expect(store.saveFlow(first, { name: "Renamed", by: "alex", definitionJson, sawRevision: 1 }, T0)).toBe(true);
  expect(await start()).toMatchObject({ flow: first, replayed: true });
  expect(await codeOf(() => start({ ...ask, idempotencyKey: KEY(508) }))).toBe("not_filed");
  const renamed = await read();
  const savedStart = renamed.choices.find(c => c.id === id)!.start!;
  const projectSetup = { planning: "dynamic", communication: "isolated" };
  const setup = { planning: "preset", communication: "auto" };
  await work.call(alex, "task.workflows.save", { project, all: false, digest: renamed.digest, starts: [savedStart],
    setups: { project: projectSetup, workflows: [{ start: savedStart, setup }] }, idempotencyKey: KEY(601) });
  const edited = await read();
  expect(edited.projectSetup).toEqual(projectSetup);
  expect(edited.choices.find(c => c.id === id)).toMatchObject({ name: "Renamed", setup, setupFrom: "Renamed" });
  expect(await start({ ...ask, preset: savedStart, idempotencyKey: KEY(602) })).toMatchObject({
    flow: first, setup: { planning: "preset", planningBy: "workflow", from: "Renamed", communicationBy: "project" },
  });
  expect(await codeOf(() => work.call(alex, "task.create", { ...ask, preset: savedStart, planning: "dynamic", idempotencyKey: KEY(603) }))).toBe("not_filed");
  expect((await read()).choices.find(c => c.id === id)?.setup).toEqual(setup);
  expect(await codeOf(() => work.call(alex, "task.workflows.save", { project, all: false, digest: edited.digest, starts: [item.start], idempotencyKey: KEY(509) }))).toBe("stale");
  for (let i = 0; i < 101; i++) create("Other project only", other);
  const page = await read();
  expect(page.choices.find(c => c.id === id)?.start).toBeTruthy();
  expect(page.next).toBeDefined();
  const older = await work.call(alex, "task.workflows", { project, before: page.next }) as typeof page;
  expect(older.choices.some(c => c.id === "saved-" + duplicate)).toBe(true);
  store.archiveFlow(first, "alex", T0);
  const missing = await read();
  expect(missing.all).toEqual([id, "single"]);
  expect(missing.choices.find(c => c.id === id)?.start).toBeUndefined();
  expect(await codeOf(() => start({ ...ask, preset: edited.choices.find(c => c.id === id)?.start, idempotencyKey: KEY(510) }))).toBe("not_filed");
  expect(tasks()).toBe(0);
});

test.each([["auto", "auto"], ["auto", "crew"], ["dynamic", "auto"], ["dynamic", "crew"]] as const)(
  "a saved default of %s planning and %s chat never refuses a task or a workflow from a phone that sends neither", async (planning, communication) => {
    const work = harness(), alex = pairPhone("dev-alex", "alex"), project = idOf(repo);
    const read = () => work.call(alex, "task.workflows", { project }) as Promise<ReturnType<typeof newTaskWorkflows>>;
    const two = "saved-" + store.createFlow({ repo, name: "Totals", by: "alex", definitionJson: JSON.stringify(flowFromSteps(
      ["fix", "check"].map(id => ({ id, title: id, kind: "task" as const, instructions: "Fix {{card.title}}" })), null)) }, T0);
    await unlockPhone(store, clock, alex);
    await work.call(alex, "task.workflows.save", { project, all: false, digest: (await read()).digest, starts: [], setups: { project: { planning, communication } }, idempotencyKey: KEY(630) });
    const ask = { project, title: "Round totals", planFirst: false, idempotencyKey: KEY(631) };
    const made = await work.call(alex, "task.create", ask) as { task: string; planning: boolean };
    expect(made).toMatchObject({ planning: false, replayed: false });
    expect(await work.call(alex, "task.create", ask)).toMatchObject({ task: made.task, replayed: true });
    expect(tasks()).toBe(1);
    const start = (id: string) => read().then(page => page.choices.find(c => c.id === id)!.start!);
    const crewed = await work.call(alex, "task.create", { ...ask, preset: await start(two), idempotencyKey: KEY(632) }) as { card: number };
    expect(await work.call(alex, "task.create", { ...ask, preset: await start("bug-fix"), idempotencyKey: KEY(636) })).toMatchObject({ preset: "bug-fix", flow: expect.any(Number) });
    expect(await work.call(alex, "task.create", { ...ask, preset: "bug-fix", idempotencyKey: KEY(633) })).toMatchObject({ flow: expect.any(Number) });
    // Asked for by name, it is still refused.
    expect(await codeOf(() => work.call(alex, "task.create", { ...ask, planning: "dynamic", idempotencyKey: KEY(634) }))).not.toBe("ok");
    expect(await codeOf(() => work.call(alex, "task.create", { ...ask, communication: "crew", idempotencyKey: KEY(635) }))).toBe("not_filed");
    expect(tasks()).toBe(1);
    // The default of crew chat isn't only allowed: the workflow with two agents really got one. One agent has nobody to message.
    expect(store.handle.prepare("SELECT card FROM crew_board WHERE enabled = 1").all().map(row => row["card"])).toEqual(communication === "crew" ? [crewed.card] : []);
  });

test("a project's workflow default leaves plan first and links alone; asking for a workflow with either is refused", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex"), project = idOf(repo);
  store.recordInstallationFact(setupKey("alex", repo), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "isolated" } } }), T0);
  const ask = { project, title: "Round totals for each file", planFirst: true, idempotencyKey: KEY(620) };
  const { task } = await work.call(alex, "task.create", ask) as { task: string };
  expect(store.getTask(task)).not.toBeNull();
  expect(await codeOf(() => work.call(alex, "task.create", { ...ask, planning: "dynamic", idempotencyKey: KEY(621) }))).toBe("invalid_params");
  const link = { project, planFirst: false, link: { url: "https://github.com/acme/none/issues/7", head: null } };
  expect(await codeOf(() => work.call(alex, "task.create", { ...link, idempotencyKey: KEY(622) }))).toBe("bad_link");
  expect(await codeOf(() => work.call(alex, "task.create", { ...link, planning: "dynamic", idempotencyKey: KEY(623) }))).toBe("invalid_params");
});

test("a saved workflow with one agent starts without a default crew chat, one with two agents starts with it, and a person can ask for it either way", async () => {
  const work = harness(), alex = pairPhone("dev-one", "alex"), project = idOf(repo);
  store.createFlow({ repo, name: "Totals", by: "alex", definitionJson: JSON.stringify(flowFromSteps([
    { id: "fix", title: "Fix", kind: "task", instructions: "Fix {{card.title}}" }], null)) }, T0);
  await unlockPhone(store, clock, alex);
  const read = await work.call(alex, "task.workflows", { project }) as ReturnType<typeof newTaskWorkflows>;
  await work.call(alex, "task.workflows.save", { project, all: false, digest: read.digest, starts: [], setups: { project: { planning: "auto", communication: "crew" } }, idempotencyKey: KEY(639) });
  const preset = read.choices.find(c => c.name === "Totals")!.start!;
  const start = async (n: number, more = {}) => await work.call(alex, "task.create", { project, title: "Round totals", planFirst: false, preset, idempotencyKey: KEY(n), ...more }) as { card: number; setup: object };
  const boards = () => store.handle.prepare("SELECT card FROM crew_board").all().map(row => row["card"]);
  const made = await start(640);
  expect(boards()).toEqual([]);
  expect(made.setup).toMatchObject({ communication: "auto" });
  expect(JSON.parse(store.getFlowCard(made.card)!.outputs["__setup"]!)).toMatchObject({ communication: "auto" });
  const asked = await start(641, { planning: "preset", communication: "crew" });
  expect(boards()).toEqual([asked.card]);
  store.createFlow({ repo, name: "Totals and tests", by: "alex", definitionJson: JSON.stringify(flowFromSteps(["Fix", "Test"].map(title =>
    ({ id: title.toLowerCase(), title, kind: "task" as const, instructions: title + " {{card.title}}" })), null)) }, T0);
  const pair = (await work.call(alex, "task.workflows", { project }) as ReturnType<typeof newTaskWorkflows>).choices.find(c => c.name === "Totals and tests")!.start!;
  const two = await start(642, { preset: pair });
  expect(two.setup).toMatchObject({ communication: "crew" });
  expect(boards()).toEqual([asked.card, two.card]);
});

test("a saved workflow started with crew chat has one crew, and the phone's switch is the same switch", async () => {
  const work = harness(), alex = pairPhone("dev-crew", "alex"), project = idOf(repo);
  store.createFlow({ repo, name: "Totals", by: "alex", definitionJson: JSON.stringify(flowFromSteps([
    { id: "fix", title: "Fix", kind: "task", instructions: "Fix {{card.title}}" }], null)) }, T0);
  await unlockPhone(store, clock, alex);
  const preset = (await work.call(alex, "task.workflows", { project }) as ReturnType<typeof newTaskWorkflows>).choices.find(c => c.name === "Totals")!.start!;
  const ask = { project, title: "Round totals", planFirst: false, preset, planning: "preset", communication: "crew", idempotencyKey: KEY(620) };
  const made = await work.call(alex, "task.create", ask) as { card: number };
  expect(await work.call(alex, "task.create", ask)).toMatchObject({ card: made.card, replayed: true });
  const board = () => store.handle.prepare("SELECT id,card,enabled,title,lead_thread_id AS thread FROM crew_board").all();
  expect(board()).toEqual([{ id: 1, card: made.card, enabled: 1, title: "Totals", thread: store.liveLeadThreadFor("alex")!.id }]);
  const [task] = advanceFlows(store, repo, T0).filed;
  expect(new Crew(store).boardOf({ lane: task! })).toBe(1);
  await work.call(alex, "crew.board.configure", { board: 1, enabled: false, idempotencyKey: KEY(621) });
  expect(board()).toMatchObject([{ enabled: 0 }]);
  expect(new Crew(store).boardOf({ card: made.card })).toBeNull();
  expect(store.getFlowCard(made.card)).toMatchObject({ state: "active", task });
});

test("an older phone must prove a customized preset, including a fresh passkey for a protected project", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex");
  const definition = flowFromSteps([{ title: "Check totals", kind: "report", instructions: "Read the receipt" }]);
  const flow = store.createFlow({ repo, by: "alex", name: "Bug Fix", definitionJson: JSON.stringify(definition) }, T0);
  const start = (key: number, preset = "bug-fix") => work.call(alex, "task.create",
    { project: idOf(repo), planFirst: false, title: "Tax discrepancy", preset, idempotencyKey: KEY(key) });
  expect(await codeOf(() => start(601))).toBe("passkey_step_up_required");
  expect(store.flowCards(flow, false)).toHaveLength(0);
  await unlockPhone(store, clock, alex);
  expect(await start(601)).toMatchObject({ flow, replayed: false });
  store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
  expect(await codeOf(() => start(602, "t-bug-fix"))).toBe("passkey_step_up_required");
  expect(store.flowCards(flow, false)).toHaveLength(1);
});

test("a hidden namesake neither displaces the built-in nor starts through an old phone", async () => {
  const work = harness(), bea = pairPhone("dev-bea", "bea"), project = idOf(repo);
  const definition = flowFromSteps([{ title: "Private change", kind: "task", repo: other, instructions: "Check totals" }]);
  const flow = store.createFlow({ repo, by: "alex", name: "Bug Fix", definitionJson: JSON.stringify(definition) }, T0);
  const restricted = flowFromSteps([{ title: "Check request", kind: "report", instructions: "Authorization: private" }]);
  const hidden = store.createFlow({ repo, by: "alex", name: "Refactor", definitionJson: JSON.stringify(restricted) }, T0);
  const read = await work.call(bea, "task.workflows", { project }) as ReturnType<typeof newTaskWorkflows>;
  expect(read.defaults[3]).toBe("refactor");
  expect(read.choices.some(c => c.id === "saved-" + hidden)).toBe(false);
  expect(read.defaults[2]).toBe("bug-fix");
  expect(JSON.stringify(read)).not.toContain("saved-" + flow);
  await unlockPhone(store, clock, bea);
  const start = (preset: string, key: number) => work.call(bea, "task.create",
    { project, planFirst: false, title: "Tax discrepancy", preset, idempotencyKey: KEY(key) });
  expect(await codeOf(() => start("bug-fix", 603))).toBe("not_filed");
  expect(store.flowCards(flow, false)).toHaveLength(0);
  expect(await codeOf(() => start("refactor", 605))).toBe("not_filed");
  expect(store.flowCards(hidden, false)).toHaveLength(0);
  const result = await start(read.choices.find(one => one.id === "bug-fix")!.start!, 604) as { flow: number };
  expect(result.flow).not.toBe(flow);
  expect(store.getFlow(result.flow)?.name).toBe("Bug Fix");
});

test("a workflow the Lead drafted is never a New task choice, for its owner or another approver", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex"), bea = pairPhone("dev-bea", "bea"), project = idOf(repo);
  const target = { id: "claude", name: "Claude", model: "sonnet", models: ["sonnet"] };
  const draft = presetDraft("bug-fix", target);
  draft.steps[0]!.title = "Trace the payroll gap";
  const compiled = compileWorkflowDraft(draft, [target]);
  if (!compiled.ok) throw Error(JSON.stringify(compiled.errors));
  const drafted = ["Payroll rescue", "Bug Fix"].map(name =>
    store.createFlow({ repo, by: "bea", name, definitionJson: JSON.stringify(compiled.definition) }, T0));
  const ordinary = store.createFlow({ repo, by: "bea", name: "Weekly totals",
    definitionJson: JSON.stringify(flowFromSteps([{ title: "Check totals", kind: "report", instructions: "Read the receipt" }])) }, T0);
  const id = "saved-" + drafted[0];
  for (const actor of ["alex", "bea"]) store.recordInstallationFact(setupKey(actor, repo), JSON.stringify({ ids: [id] }), T0);
  for (const phone of [alex, bea]) {
    const read = await work.call(phone, "task.workflows", { project }) as ReturnType<typeof newTaskWorkflows>;
    expect.soft(read.choices.find(c => c.id === id)).toEqual({ id, name: "Unavailable workflow", summary: "", problem: "A saved workflow is unavailable in this project." });
    expect.soft(read.choices.some(c => c.id === "saved-" + drafted[1])).toBe(false);
    expect.soft(read.defaults[2]).toBe("bug-fix");
    expect.soft(JSON.stringify(read)).not.toMatch(/Payroll rescue|Trace the payroll gap/);
    const shared = read.choices.find(c => c.id === "saved-" + ordinary);
    expect(shared).toMatchObject({ name: "Weekly totals", summary: "Check totals" });
    expect(shared?.start).toBeDefined();
  }
  const viewer = verifyApproverByPassword(store, "alex", token, [repo]);
  if (!viewer.ok) throw Error("alex");
  expect(legacyWorkflowPresets(store, viewer.who, repo)).toEqual(workflowPresetSummaries());
});

test("a draft that shares a built-in's name replaces it neither as the New Task default nor for an older phone", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex"), project = idOf(repo);
  await unlockPhone(store, clock, alex);
  const target = { id: "claude", name: "Claude", model: "sonnet", models: ["sonnet"] };
  const compiled = compileWorkflowDraft(presetDraft("bug-fix", target), [target]);
  if (!compiled.ok) throw Error(JSON.stringify(compiled.errors));
  const draft = (name: string) => store.createFlow({ repo, by: "bea", name, definitionJson: JSON.stringify(compiled.definition) }, new Date(T0.getTime() + 60_000));
  const customized = store.createFlow({ repo, by: "alex", name: "Bug Fix", definitionJson: JSON.stringify(flowFromSteps([
    { title: "Check totals", kind: "task", instructions: "Read the receipt" }])) }, T0);
  const drafts = [draft("Bug Fix"), draft("New Feature")];
  const read = await work.call(alex, "task.workflows", { project }) as ReturnType<typeof newTaskWorkflows>;
  expect.soft(read.defaults[2]).toBe("saved-" + customized);
  const start = (preset: string, key: number) => work.call(alex, "task.create",
    { project, planFirst: false, title: "Tax discrepancy", preset, idempotencyKey: KEY(key) }).catch((error: { code?: string }) => ({ flow: error.code })) as Promise<{ flow: number }>;
  expect.soft((await start("bug-fix", 610)).flow).toBe(customized);
  const made = (await start("new-feature", 611)).flow;
  expect.soft(store.getFlow(Number(made) || 0)).toMatchObject({ name: "New Feature", owner: "alex" });
  for (const id of drafts) expect(store.flowCards(id, true)).toHaveLength(0);
});

test("New task warns when a card can finish or take action without a person deciding", async () => {
  const work = harness(), alex = pairPhone("dev-alex", "alex");
  const review = { id: "review", title: "Review", kind: "approval" };
  const done = { id: "done", title: "Done", kind: "done" };
  const cases = [
    ["Required review", [review], false],
    ["Reminder only", [{ ...review, remindAfter: "1 day" }], false],
    ["Delegated", [{ ...review, subagent: "staff" }], true],
    ["Automatic timeout", [{ ...review, remindAfter: "1 day", thenMoveTo: "done" }], true],
    ["Failure branch", [{ title: "Check totals", kind: "report", instructions: "Read totals", ifFails: "done" }, review], true],
    ["Early message", [{ title: "Send totals", kind: "notify", message: "Totals ready" }, review], true],
    ["Reviewed message", [review, { title: "Send totals", kind: "notify", message: "Totals ready" }], false],
  ] as const;
  const ids = cases.map(([name, steps]) => store.createFlow({ name, by: "alex", repo,
    definitionJson: JSON.stringify(flowFromSteps([...steps, done])) }, T0));
  const read = await work.call(alex, "task.workflows", { project: idOf(repo) }) as ReturnType<typeof newTaskWorkflows>;
  for (const [i, [name, , warn]] of cases.entries()) {
    const item = read.choices.find(one => one.id === "saved-" + ids[i])!;
    expect(item.start, name).toBeDefined();
    expect.soft(!!item.warning, name).toBe(warn);
  }
});
