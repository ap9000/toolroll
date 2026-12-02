import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../canonical-json.js";
import { CHECK_RECOVERY_HELD } from "../check-recovery-hold.js";
import { recordRunCheckLevel } from "../check-levels.js";
import { run } from "../exec.js";
import { asLocalOwner, type LocalPrincipal } from "../local-owner.js";
import { taskBranch } from "../names.js";
import { runOperate } from "../operate.js";
import { storeEvidence } from "../evidence.js";
import { followPullRequests, mergePullRequest, savePublishing } from "../pull-request-flow.js";
import { publishPass, sweepMerges, type PublishExec } from "../publish.js";
import { register } from "../runner.js";
import { addApprover, approvalOf, APPROVAL_PROOF, hashPassword, propose } from "../scope.js";
import { initLocalMode, localModeOf, type Store } from "../store.js";
import { withActor } from "../actor.js";
import { sealVerificationReceipt } from "../verification-evidence.js";
import { tgit, threadWorld, type ThreadWorld } from "../../test/flexible-thread-world.js";
import { allowWhereUnfenced } from "../../test/unfenced-test-support.js";
import { commitRepoFiles, holdCheckRun } from "./_test-kit.js";
import * as gw from "./git-workspace.js";
import { FLEXIBLE_CANDIDATE_FIXED, enableFlexible, flexibleAdoption, laptopShipProblem, proposedFlexibleTerms, setFlexibleSetting, turnFlexibleOff } from "./guards.js";
import { flexibleThreadRecords } from "./session.js";
import * as sh from "./ship.js";

const during = vi.hoisted(() => ({ import: null as (() => void) | null }));
vi.mock("./git-workspace.js", async orig => { const real = await orig<typeof import("./git-workspace.js")>(); return { ...real, importFlexibleCandidate: async (...a: Parameters<typeof real.importFlexibleCandidate>) => { const d = await real.importFlexibleCandidate(...a), h = during.import; during.import = null; h?.(); return d; } }; });

const NOW = new Date("2026-11-15T12:00:00.000Z");
let world: ThreadWorld, store: Store, root: string, thread: gw.FlexibleThreadRow, paths: gw.FlexibleThreadPaths;
function initThread(laptop: boolean, publishing: boolean) {
  during.import = null; world = threadWorld(); store = allowWhereUnfenced(world.store); root = join(world.dir, "evidence"); mkdirSync(root);
  let tok = "", samTok = "";
  if (laptop) { const i = initLocalMode(store, { owner: "alex", fenceAvailable: true, now: NOW }); if (!i.ok) throw new Error(i.reason); }
  else { const a = addApprover(store, "alex", NOW); if (!a.ok) throw new Error("alex"); tok = a.token; const s = addApprover(store, "sam", NOW, { name: "alex", token: a.token }); if (!s.ok) throw new Error("sam"); samTok = s.token; }
  setFlexibleSetting(store, true, "alex", NOW);
  if (publishing) {
    register(store, { name: "worker-1", host: "test", capacity: 4, repos: [world.project], now: NOW, newToken: () => "tok-worker-1" });
    for (const p of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", p, "claude", "sonnet", "alex", NOW);
    store.setVerifyCommand({ repo: world.project, command: "test -f README.md", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
    savePublishing(store, { repo: world.project, githubRepo: "alex/shop", remote: "origin", base: "main", account: "alex" }, "alex", { mergeMethod: "squash", mergeWhenGreen: true }, NOW);
  }
  const prop = proposedFlexibleTerms(store, world.project, "alex"); if (!prop.ok) throw new Error(prop.message);
  const on = enableFlexible(store, { repo: world.project, by: "alex", proof: "password-now", shownDigest: prop.digest, now: NOW }); if (!on.ok) throw new Error(on.message);
  return { tok, samTok };
}
afterEach(() => { store.close(); rmSync(world.dir, { recursive: true, force: true }); });
const commitFiles = (files: Record<string, string>) => commitRepoFiles(paths.repo, files);
const projectRefs = () => tgit(world.project, "for-each-ref", "--format=%(refname) %(objectname)");
const ships = (cols = "seq, state, reason, task_id") => store.handle.prepare(`SELECT ${cols} FROM flexible_ship ORDER BY seq`).all().map(r => ({ ...r }));
const shipState = (id: string) => store.handle.prepare("SELECT state FROM flexible_ship WHERE id = ?").get(id)?.["state"];
const rollup = [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/alex/shop/actions/runs/1/job/1" }];
function github(head: string, d: { view?: () => void; merge?: () => void; mergeDies?: "before" | "after"; base?: string; baseAfterDeath?: string; alreadyMerged?: boolean; mergedHead?: string; baseOnMerge?: string } = {}) {
  let died = false, merged = d.alreadyMerged === true, mergedByCall = false; const calls: string[] = [];
  const exec: PublishExec = async (file, args) => {
    const line = [file, ...args].join(" "), ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false, notFound: false }); calls.push(line);
    if (line.startsWith("gh pr list")) return ok("[]"); if (line.startsWith("gh pr create")) return ok("https://github.com/alex/shop/pull/7\n");
    if (line.startsWith("gh pr merge")) { d.merge?.(); if (d.mergeDies === "before") { died = true; throw new Error("died"); } merged = true; mergedByCall = true; if (d.mergeDies === "after") { died = true; throw new Error("died"); } return ok(); }
    if (line.startsWith("gh pr view")) {
      if (!merged && line.includes("statusCheckRollup")) { const h = d.view; delete d.view; h?.(); }
      const base = died && d.baseAfterDeath !== undefined ? d.baseAfterDeath : mergedByCall && d.baseOnMerge !== undefined ? d.baseOnMerge : d.base ?? "main";
      return ok(JSON.stringify({ state: merged ? "MERGED" : "OPEN", isDraft: false, headRefOid: d.alreadyMerged ? d.mergedHead ?? head : head, statusCheckRollup: rollup, mergeCommit: merged ? { oid: "c".repeat(40) } : null, baseRefName: base, url: "https://github.com/alex/shop/pull/7" }));
    }
    return line.startsWith("gh api") ? { code: 1, stdout: "", stderr: "HTTP 404", timedOut: false, notFound: false } : ok();
  };
  return { exec, calls, merges: () => calls.filter(o => o.startsWith("gh pr merge")) };
}
function built(taskId: string, head: string, status: "passed" | "failed" = "passed"): number {
  const ref = store.lookupRef(taskId)!.id, auth = store.routeAuthorityFor(ref, "builder"); if (!auth?.ok) throw new Error("route");
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${taskId}-${head.slice(0, 6)}-${status}`, runner: "worker-1", branch: taskBranch(taskId), worktree: `/pool/${taskId}`, route: auth.stamp, now: NOW });
  store.stampRun(runId, { scopeDigest: store.getScope(taskId)!.digest, baseRevision: world.second });
  store.recordOutcomeFacts(runId, { headRevision: head, handoff: "Installed and checked." }); store.finishRun(runId, { outcome: "built", committed: true, now: NOW });
  store.setTaskState(taskId, "done", NOW); store.saveProofVerdict(runId, "verified", [], NOW, [{ id: "c1", statement: "Checks pass.", requiredEvidence: ["check"], state: "pass", detail: [], answered: [], review: null }] as never, "verified");
  storeEvidence(store, root, runId, "terminal-diff", "diff.patch", Buffer.from("--- a/a.txt\n+++ b/a.txt\n"), "git diff (exit 0)", NOW, { captureStatus: "ok" });
  storeEvidence(store, root, runId, "check-log", "checks.txt", Buffer.from("ok"), "test -f README.md", NOW, { captureStatus: "ok" });
  sealVerificationReceipt(store, root, runId, head, store.liveVerifyCommand(world.project)!, { configured: true, ran: true, exitCode: status === "passed" ? 0 : 1 }, NOW);
  recordRunCheckLevel(store, { id: runId, taskId, repo: world.project }, "full", "project", NOW); store.recordRunCheck(runId, { status, exitCode: status === "passed" ? 0 : 1, suites: [] }, NOW);
  return runId;
}
const pass = (exec?: PublishExec, at = NOW) => sh.flexibleArmedPass(store, { root, clock: () => at, ...(exec ? { exec } : {}) });
const step = (taskId: string, exec?: PublishExec) => sh.mergeArmedFlexible(store, { taskId, root, clock: () => NOW, ...(exec ? { exec } : {}) });
const actions = (taskId: string) => store.handle.prepare("SELECT action FROM action_ledger WHERE (task_id = ? OR action = 'flexible ship approved') AND action LIKE 'flexible%' ORDER BY id").all(taskId).map(r => r["action"]);
const shipRow = (id: string) => store.handle.prepare("SELECT * FROM flexible_ship WHERE id=?").get(id);
const who = (n: string) => ({ name: n, generation: store.accountOf(n)!.generation });

describe("Ship (team & armed merge)", () => {
  let token = "", samToken = "";
  beforeEach(async () => { ({ tok: token, samTok: samToken } = initThread(false, true)); const made = await gw.prepareFlexibleThread(store, { repo: world.project, base: "HEAD", by: "alex", now: NOW }); if (!made.ok) throw new Error(made.message); ({ thread, paths } = made); });
  const terms = async (by = "alex") => { const s = await sh.flexibleShipTerms(store, { thread: thread.id, by }); if (!s.ok) throw new Error(s.message); return s; };
  const press = (shown: { digest: string; summary: { key: string } }, as: { by?: string; token?: string } = {}) => sh.shipFlexible(store, { thread: thread.id, by: as.by ?? "alex", proof: { kind: "password-now", password: as.token ?? token }, shownDigest: shown.digest, shownKey: shown.summary.key, now: NOW });
  const shipped = async (files: Record<string, string> = { "a.txt": "one\n" }) => { commitFiles(files); const done = await press(await terms()); if (!done.ok) throw new Error(done.message); return { candidate: tgit(paths.repo, "rev-parse", "HEAD"), taskId: done.taskId, ship: done.ship }; };

  test("one press imports, files, seals, and arms; stale press fails", async () => {
    const c1 = commitFiles({ "src/feature.js": "export const feature = 1;\n" }), shown = await terms();
    expect(shown.terms).toMatchObject({ kind: "flexible-ship", seq: 1, base: world.second, candidate: c1, changedPaths: ["src/feature.js"], check: { command: "test -f README.md" }, merge: "when-checks-pass", history: "beyond-base" });
    expect(shown.summary.decisions.find(r => r.label === "Merges")?.words).toBe(sh.MERGE_WORDS);
    expect(shown.summary.warnings.map(o => o.words)).toContain(sh.HISTORY_WORDS);
    const done = await press(shown);
    expect(done).toMatchObject({ ok: true, ship: shown.digest, seq: 1, taskId: sh.flexibleShipTaskId(shown.digest), importRef: gw.flexibleImportRef(thread.id, 1) }); if (!done.ok) return;
    expect(ships()).toEqual([{ seq: 1, state: "armed", reason: null, task_id: done.taskId }]);
    expect(store.filedViaOf(done.taskId)).toBe(`flexible:${shown.digest}`);
    const scope = store.getScope(done.taskId)!; expect(scope).toMatchObject({ candidate: c1, outOfScope: shown.terms.outOfScope, approvedBy: "alex" });
    expect(approvalOf(scope)).toMatchObject({ approved: true, by: "alex" });
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id = ? AND action = ?").all(done.taskId, APPROVAL_PROOF).map(r => r["outcome"])).toEqual(["password-now"]);
    expect(tgit(world.project, "rev-parse", `refs/heads/${taskBranch(done.taskId)}`)).toBe(world.second);
    expect(tgit(world.project, "rev-parse", `refs/heads/toolroll/code-${thread.id}`)).toBe(c1);
    expect(tgit(world.project, "rev-parse", "refs/heads/main")).toBe(world.second);
    expect(actions(done.taskId)).toEqual(["flexible ship approved", "flexible ship armed"]);
    expect(await press(shown)).toMatchObject({ ok: false, reason: "changed" });
  });

  test("stale keys/commits/title, wrong proof/owner/machine, and quarantine or handoff/seal failures", async () => {
    commitFiles({ "a.txt": "one\n" }); const s1 = await terms(), before = projectRefs();
    expect(await sh.shipFlexible(store, { thread: thread.id, by: "alex", proof: { kind: "password-now", password: token }, shownDigest: s1.digest, shownKey: "0".repeat(32), now: NOW })).toMatchObject({ ok: false, reason: "changed" });
    expect(await sh.shipFlexible(store, { thread: thread.id, by: "alex", proof: { kind: "password-now", password: token }, shownDigest: "0".repeat(32), shownKey: s1.summary.key, now: NOW })).toMatchObject({ ok: false, reason: "changed" });
    commitFiles({ "a.txt": "two\n" }); expect(await press(s1)).toMatchObject({ ok: false, reason: "changed" });
    const fresh = await terms();
    expect(await sh.shipFlexible(store, { thread: thread.id, by: "alex", proof: { kind: "password-now", password: token }, shownDigest: fresh.digest, shownKey: fresh.summary.key, text: { title: "Another title" }, now: NOW })).toMatchObject({ ok: false, reason: "changed" });
    expect(await press(fresh, { token: "" })).toMatchObject({ ok: false, reason: "proof-refused" });
    expect(await press(fresh, { token: "nope" })).toMatchObject({ ok: false, reason: "proof-refused" });
    expect(await press(fresh, { by: "sam", token: samToken })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(await withActor({ account: "alex", lead: true }, () => press(fresh))).toMatchObject({ ok: false, reason: "machine-proof" });
    expect(ships()).toEqual([]); expect(projectRefs()).toBe(before);
    commitFiles({ ".envrc": "echo hi\n" }); expect(await press(await terms())).toMatchObject({ ok: false, reason: "import-refused", check: "protected" });
    expect(ships()).toEqual([{ seq: 1, state: "refused", reason: "protected", task_id: null }]); expect(projectRefs()).toBe(before);
    store.clearVerifyCommand(world.project, "alex", NOW); expect(await sh.flexibleShipTerms(store, { thread: thread.id, by: "alex" })).toMatchObject({ ok: false, reason: "no-check" });
  });

  test("post-import collision leaves removable import; seal failure rolls back task; switch-off stops before arming", async () => {
    const first = commitFiles({ "a.txt": "one\n" }), shown = await terms();
    store.createTask({ id: sh.flexibleShipTaskId(shown.digest), title: "in the way" }, NOW);
    expect(await press(shown)).toMatchObject({ ok: false, reason: "handoff-failed" });
    const listed = sh.flexibleShipsOf(store, thread.id);
    expect(listed.ok && listed.ships.map(o => ({ seq: o.seq, state: o.state, taskId: o.taskId, detail: o.detail }))).toEqual([{ seq: 1, state: "imported", taskId: null, detail: expect.stringContaining("already exists") }]);
    expect(tgit(world.project, "rev-parse", `refs/heads/toolroll/code-${thread.id}`)).toBe(first);
    expect(await sh.removeFlexibleImport(store, { ship: shown.digest, by: { name: "sam", generation: store.accountOf("sam")!.generation }, now: NOW })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(await sh.removeFlexibleImport(store, { ship: shown.digest, by: { name: "alex", generation: store.accountOf("alex")!.generation }, now: NOW })).toEqual({ ok: true });
    expect(projectRefs()).not.toMatch(/toolroll\/code-|refs\/toolroll\/import\//);
    store.setOrgPolicy({ providers: ["codex"], models: null, tools: null, ceiling: "escalated" }, "alex", NOW);
    const s2 = await terms(), refused = await press(s2);
    expect(["approval-refused", "handoff-failed"]).toContain(refused.ok === false ? refused.reason : "");
    expect(store.lookupRef(sh.flexibleShipTaskId(s2.digest))).toBeNull(); expect(projectRefs()).not.toContain(taskBranch(sh.flexibleShipTaskId(s2.digest)));
    store.setOrgPolicy({ providers: null, models: null, tools: null, ceiling: "escalated" }, "alex", NOW);
    const c3 = commitFiles({ "a.txt": "off\n" }); setFlexibleSetting(store, false, "alex", NOW); const s3 = await terms(); expect(s3.terms.candidate).toBe(c3);
    expect(await press(s3)).toMatchObject({ ok: false, reason: "not-available" }); expect(projectRefs()).toContain(`${gw.flexibleImportRef(thread.id, 3)} ${c3}`);
    expect(store.lookupRef(sh.flexibleShipTaskId(s3.digest))).toBeNull(); setFlexibleSetting(store, true, "alex", NOW);
    expect(await press(await terms())).toMatchObject({ ok: true, seq: 4 });
  });

  test("armed merge: waits unbuilt/red, completes and merges green exact candidate, blocks all non-Ship merge roads", async () => {
    const { candidate, taskId, ship } = await shipped(), gh = github(candidate);
    expect(await step(taskId, gh.exec)).toMatchObject({ ok: true, state: "waiting", why: expect.stringContaining("hasn't finished") });
    built(taskId, candidate); expect(await pass(gh.exec)).toMatchObject({ ok: true, completed: 1, merged: 0 });
    expect(shipState(ship)).toBe("completed"); expect(store.pendingPublications()).toHaveLength(1);
    expect(await step(taskId, gh.exec)).toMatchObject({ ok: true, state: "waiting", why: expect.stringContaining("isn't open yet") });
    await publishPass(store, { repo: world.project, exec: gh.exec, clock: () => NOW, evidenceRoot: root }); expect(gh.merges()).toEqual([]);
    const runId = store.runsFor(store.lookupRef(taskId)!.id).at(-1)!.id;
    expect(await mergePullRequest(store, { runId, by: "alex", anyway: true, exec: gh.exec, clock: () => NOW })).toMatchObject({ ok: false, reason: "flexible" });
    expect(await mergePullRequest(store, { runId, by: "alex", exec: gh.exec, clock: () => NOW })).toMatchObject({ ok: false, reason: "flexible" });
    expect(await mergePullRequest(store, { runId, by: "alex", flexibleShip: "f".repeat(32), exec: gh.exec, clock: () => NOW })).toMatchObject({ ok: false, reason: "flexible" });
    const pub = store.publicationForRun(runId)!;
    expect(await followPullRequests(store, [{ publication: pub, state: "passing", headOid: candidate, rollup, remoteState: null } as never], { evidenceRoot: root, exec: gh.exec, clock: () => NOW })).toMatchObject({ merged: 0, ready: 0 });
    store.savePublicationGrant({ repo: world.project, githubRepo: "alex/shop", remote: "origin", headPrefix: "toolroll/", base: "main", capabilities: ["push-branch", "open-pr"], selector: "ours", draft: false, grantedBy: "alex", merge: true, mergeMethod: "squash", mergeDeleteBranch: true, publishOn: "complete", mergeWhenGreen: true }, NOW);
    expect(await sweepMerges(store, { repo: world.project, exec: gh.exec, clock: () => NOW })).toMatchObject({ merged: 0, skipped: 1 });
    const lines: string[] = []; expect(await runOperate("publish", ["merge", "7", "--as", "alex", "--token", token, "--json"], l => lines.push(l), { databaseFile: world.databaseFile, publishExec: gh.exec })).not.toBe(0);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, reason: "flexible" });
    expect(await pass(gh.exec)).toMatchObject({ ok: true, merged: 1 });
    expect(gh.merges()).toEqual([`gh pr merge 7 --repo alex/shop --squash --match-head-commit ${candidate} --delete-branch`]);
    expect(shipState(ship)).toBe("merged"); expect(actions(taskId)).toEqual(["flexible ship approved", "flexible ship armed", "flexible ship completed", "flexible merge reserved", "flexible merged"]);
  });

  test("red checks never merge; head/twin-tree/method/check-command changes stop Ship permanently", async () => {
    const r0 = await shipped({ "r0.txt": "0\n" }), gh0 = github(r0.candidate); built(r0.taskId, r0.candidate, "failed");
    for (let i = 0; i < 3; i++) expect(await step(r0.taskId, gh0.exec)).toMatchObject({ ok: true, state: "waiting", why: expect.stringContaining("hasn't passed") });
    expect(shipState(r0.ship)).toBe("armed"); expect(store.pendingPublications()).toEqual([]); expect(gh0.merges()).toEqual([]);
    const one = await shipped(); built(one.taskId, world.first);
    expect(await step(one.taskId)).toMatchObject({ ok: false, reason: "cancelled" }); expect(await step(one.taskId)).toMatchObject({ ok: false, reason: "wrong-state" });
    const two = await shipped({ "a.txt": "two\n" }), gh2 = github(two.candidate); built(two.taskId, two.candidate);
    expect(await step(two.taskId, gh2.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: gh2.exec, clock: () => NOW, evidenceRoot: root });
    built(two.taskId, world.first); expect(await step(two.taskId, gh2.exec)).toMatchObject({ ok: false, reason: "cancelled", message: expect.stringContaining("shipped commit itself") });
    const twinShip = await shipped({ "a.txt": "twin\n" });
    built(twinShip.taskId, tgit(world.project, "commit-tree", `${twinShip.candidate}^{tree}`, "-p", world.second, "-m", "twin"));
    expect(await step(twinShip.taskId)).toMatchObject({ ok: false, reason: "cancelled", message: expect.stringContaining("shipped commit itself") });
    const cMeth = await shipped({ "a.txt": "m\n" }); built(cMeth.taskId, cMeth.candidate);
    savePublishing(store, { repo: world.project, githubRepo: "alex/shop", remote: "origin", base: "main", account: "alex" }, "alex", { mergeMethod: "rebase", mergeWhenGreen: true }, NOW);
    expect(await step(cMeth.taskId)).toMatchObject({ ok: false, reason: "cancelled", message: expect.stringContaining("where it merges") });
    savePublishing(store, { repo: world.project, githubRepo: "alex/shop", remote: "origin", base: "main", account: "alex" }, "alex", { mergeMethod: "squash", mergeWhenGreen: true }, NOW);
    const cChk = await shipped({ "a.txt": "c\n" }); built(cChk.taskId, cChk.candidate);
    store.setVerifyCommand({ repo: world.project, command: "true", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
    expect(await step(cChk.taskId)).toMatchObject({ ok: false, reason: "cancelled", message: expect.stringContaining("check command changed") });
  });

  test.each([
    ["account rotation", () => { store.saveApprover("alex", "rotated", NOW); }],
    ["terms turned off", () => { turnFlexibleOff(store, { repo: world.project, by: "sam", now: NOW }); }],
    ["owner cancel", (t: string) => { expect(sh.cancelFlexibleShip(store, { taskId: t, by: { name: "sam", generation: store.accountOf("sam")!.generation }, now: NOW })).toMatchObject({ ok: false, reason: "not-owner" }); expect(sh.cancelFlexibleShip(store, { taskId: t, by: { name: "alex", generation: store.accountOf("alex")!.generation }, now: NOW })).toEqual({ ok: true }); }],
  ] as const)("revocation or cancel via %s ends Ship permanently", async (_n, trigger) => {
    const one = await shipped(); built(one.taskId, one.candidate); trigger(one.taskId);
    expect(shipState(one.ship)).toBe("cancelled"); expect(await pass()).toMatchObject({ ok: true, completed: 0, merged: 0 }); expect(store.pendingPublications()).toEqual([]);
  });

  test("turning Flexible off and back on does not revive cancelled Ships", async () => {
    const one = await shipped(); built(one.taskId, one.candidate);
    expect(turnFlexibleOff(store, { repo: world.project, by: "sam", now: NOW })).toMatchObject({ ok: true, changed: true });
    const prop = proposedFlexibleTerms(store, world.project, "alex"); if (!prop.ok) throw new Error(prop.message);
    expect(enableFlexible(store, { repo: world.project, by: "alex", proof: "password-now", shownDigest: prop.digest, now: NOW })).toMatchObject({ ok: true });
    expect(await pass()).toMatchObject({ ok: true, completed: 0, merged: 0 }); expect(shipState(one.ship)).toBe("cancelled");
  });

  test.each([
    ["cancel during gh view", (t: string) => { sh.cancelFlexibleShip(store, { taskId: t, by: { name: "alex", generation: store.accountOf("alex")!.generation }, now: NOW }); }],
    ["terms off during gh view", () => { turnFlexibleOff(store, { repo: world.project, by: "sam", now: NOW }); }],
    ["account rotation during gh view", () => { store.saveApprover("alex", "rotated", NOW); }],
  ] as const)("change landing during pre-merge gh view (%s) cancels instead of merging", async (_n, mutate) => {
    const one = await shipped(), gh = github(one.candidate, { view: () => mutate(one.taskId) }); built(one.taskId, one.candidate);
    expect(await step(one.taskId, gh.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: gh.exec, clock: () => NOW, evidenceRoot: root });
    expect(await step(one.taskId, gh.exec)).toMatchObject({ ok: false, reason: "cancelled" });
    expect(shipState(one.ship)).toBe("cancelled"); expect(gh.merges()).toEqual([]);
  });

  test("switch off during git merge-base or gh view pauses without merging; late cancel loses", async () => {
    const one = await shipped(); built(one.taskId, one.candidate);
    const runner: typeof run = async (f, a, o) => { if (a.includes("merge-base")) setFlexibleSetting(store, false, "alex", NOW); return run(f, a, o); };
    expect(await sh.mergeArmedFlexible(store, { taskId: one.taskId, root, clock: () => NOW, runner })).toMatchObject({ ok: true, state: "waiting" });
    expect(shipState(one.ship)).toBe("armed"); expect(store.pendingPublications()).toEqual([]);
    setFlexibleSetting(store, true, "alex", NOW);
    const ghView = github(one.candidate, { view: () => { setFlexibleSetting(store, false, "alex", NOW); } });
    expect(await step(one.taskId, ghView.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: ghView.exec, clock: () => NOW, evidenceRoot: root });
    expect(await step(one.taskId, ghView.exec)).toMatchObject({ ok: true, state: "waiting" });
    expect(await step(one.taskId, ghView.exec)).toMatchObject({ ok: false, reason: "not-available" });
    setFlexibleSetting(store, true, "alex", NOW);
    let cancelRes: unknown; const ghMerge = github(one.candidate, { merge: () => { cancelRes = sh.cancelFlexibleShip(store, { taskId: one.taskId, by: { name: "alex", generation: store.accountOf("alex")!.generation }, now: NOW }); } });
    expect(await step(one.taskId, ghMerge.exec)).toMatchObject({ ok: true, state: "merged" }); expect(cancelRes).toMatchObject({ ok: false, reason: "merging" });
  });

  test.each([
    ["died after merge -> settles merged", "after", {}, 1, 0, "merged", undefined],
    ["died before merge -> releases & merges on retry", "before", {}, 1, 1, "merged", undefined],
    ["died before merge & PR retargeted -> settles cancelled without release", "before", { baseAfterDeath: "release" }, 1, 0, "cancelled", "targets release"],
  ] as const)("uncertain merge recovery: %s", async (_n, dies, opts, expectedReconciled, expectedMerged, finalState, detailText) => {
    const one = await shipped(), diesGh = github(one.candidate, { mergeDies: dies, ...opts }); built(one.taskId, one.candidate);
    expect(await step(one.taskId, diesGh.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: diesGh.exec, clock: () => NOW, evidenceRoot: root });
    expect(await pass(diesGh.exec)).toMatchObject({ ok: true, merged: 0 }); expect(shipState(one.ship)).toBe("merging");
    expect(await pass(diesGh.exec)).toMatchObject({ ok: true, reconciled: 0 });
    const later = new Date(NOW.getTime() + 16 * 60_000), secondGh = dies === "before" && !("baseAfterDeath" in opts) ? github(one.candidate) : diesGh;
    expect(await pass(secondGh.exec, later)).toMatchObject({ ok: true, reconciled: expectedReconciled, merged: expectedMerged }); expect(shipState(one.ship)).toBe(finalState);
    if (detailText) expect(store.handle.prepare("SELECT detail FROM flexible_ship WHERE id = ?").get(one.ship)?.["detail"]).toEqual(expect.stringContaining(detailText));
    if ("baseAfterDeath" in opts) expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE action = 'flexible merge released'").get()!["n"]).toBe(0);
  });

  test.each([
    ["open PR retargeted", { base: "release" }, "targets release", false], ["already merged into another branch", { alreadyMerged: true, base: "release" }, "targets release", false],
    ["already merged onto another commit", { alreadyMerged: true, mergedHead: "d".repeat(40) }, "another commit", false], ["retargeted during merge call", { baseOnMerge: "release" }, "targets release", true],
  ] as const)("GitHub base/head mismatch (%s) cancels without recording Ship merge", async (_n, opts, words, isDuringMerge) => {
    const one = await shipped(); built(one.taskId, one.candidate);
    const openGh = github(one.candidate, isDuringMerge ? opts : {}); expect(await step(one.taskId, openGh.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: openGh.exec, clock: () => NOW, evidenceRoot: root });
    if (!isDuringMerge && "alreadyMerged" in opts) store.handle.prepare("UPDATE pull_request_follow SET merge_commit = ? WHERE publication = ?").run("e".repeat(40), store.publicationForRun(store.runsFor(store.lookupRef(one.taskId)!.id).at(-1)!.id)!.id);
    const gh = isDuringMerge ? openGh : github(one.candidate, opts);
    expect(await step(one.taskId, gh.exec)).toMatchObject({ ok: false, reason: "cancelled", message: expect.stringContaining(words) }); expect(shipState(one.ship)).toBe("cancelled");
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE action IN ('pull request merged', 'flexible merged')").get()!["n"]).toBe(0);
    if (!isDuringMerge) expect(gh.merges()).toEqual([]);
  });

  test("fixed candidate guard blocks propose/CLI/adoption on descendant; send-back reopens thread for n+1", async () => {
    const one = await shipped(); tgit(world.project, "checkout", "-q", "-b", "sneak", one.candidate);
    writeFileSync(join(world.project, ".envrc"), "bad\n"); tgit(world.project, "add", "-f", ".envrc"); tgit(world.project, "commit", "-qm", "f");
    tgit(world.project, "rm", "-q", ".envrc"); tgit(world.project, "commit", "-qm", "clean");
    const desc = tgit(world.project, "rev-parse", "HEAD"); tgit(world.project, "checkout", "-q", "main");
    const sc = store.getScope(one.taskId)!;
    expect(() => propose(store, { taskId: one.taskId, goal: sc.goal, outOfScope: sc.outOfScope, acceptance: sc.acceptance, candidate: desc, now: NOW })).toThrow(FLEXIBLE_CANDIDATE_FIXED);
    const lines: string[] = []; expect(await runOperate("task", ["scope", one.taskId, "--goal", "x", "--acceptance", "x|check", "--candidate", desc, "--json"], l => lines.push(l), { databaseFile: world.databaseFile })).not.toBe(0);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, reason: "flexible" });
    expect(flexibleAdoption(store, one.taskId, desc, sc.digest)).toMatchObject({ refuse: expect.stringContaining("isn't exactly the commit its Ship imported") });
    expect(flexibleAdoption(store, one.taskId, one.candidate, "0".repeat(32))).toMatchObject({ refuse: expect.any(String) });
    expect(flexibleAdoption(store, one.taskId, one.candidate, sc.digest)).toEqual({ adopt: { importRef: gw.flexibleImportRef(thread.id, 1), candidate: one.candidate } });
    expect(flexibleAdoption(store, "not-flexible-task", one.candidate, sc.digest)).toBeNull();
    expect(sh.sendBackFlexible(store, { taskId: one.taskId, by: { name: "sam", generation: store.accountOf("sam")!.generation }, feedback: "Rename", now: NOW })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(sh.sendBackFlexible(store, { taskId: one.taskId, by: { name: "alex", generation: store.accountOf("alex")!.generation }, feedback: "Rename helper.", now: NOW })).toEqual({ ok: true, thread: thread.id, feedback: "Rename helper." });
    expect(shipState(one.ship)).toBe("sent-back"); expect(store.getTask(one.taskId)?.state).toBe("cancelled");
    built(one.taskId, one.candidate); expect(await step(one.taskId)).toMatchObject({ ok: false, reason: "wrong-state" });
    const second = commitFiles({ "a.txt": "renamed\n" }), s2 = await terms();
    expect(s2.terms).toMatchObject({ seq: 2, importRef: gw.flexibleImportRef(thread.id, 2), candidate: second });
    expect(await press(s2)).toMatchObject({ ok: true, seq: 2 }); expect(tgit(world.project, "rev-parse", gw.flexibleImportRef(thread.id, 1))).toBe(one.candidate);
  });

  test("crash recovery mid-import (respecting lock) and before import, and removeFlexibleThread cleanup", async () => {
    const before = projectRefs(), c1 = commitFiles({ "a.txt": "one\n" });
    expect(await gw.importFlexibleCandidate(store, { thread: thread.id, seq: 1, expected: c1, branchBefore: null, by: "alex", now: NOW })).toMatchObject({ ok: true });
    const plant = (id: string, seq = 1) => store.handle.prepare("INSERT INTO flexible_ship (id, thread, seq, repo, base_sha, candidate, import_ref, branch, terms_json, digest, summary_key, approved_by, approved_generation, proof, approved_at, delegation_id, state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'alex', 1, 'password-now', ?, 1, 'approved', ?)").run(id, thread.id, seq, world.project, world.second, c1, gw.flexibleImportRef(thread.id, seq), `toolroll/code-${thread.id}`, id, "e".repeat(32), NOW.toISOString(), NOW.toISOString());
    plant("9".repeat(32), 1); let release!: () => void; const held = gw.withFlexibleThreadLock(thread.id, () => new Promise<void>(d => { release = d; }));
    await vi.waitFor(() => expect(release).toBeDefined()); const busy = await new Promise<unknown>(d => { setImmediate(() => { void sh.reconcileFlexibleShips(store, { now: NOW, lockWaitMs: 50 }).then(d); }); });
    release(); await held; expect(busy).toEqual({ ok: true, settled: 0 }); expect(await pass()).toMatchObject({ ok: true, reconciled: 1 });
    expect(store.handle.prepare("SELECT state, reason, detail FROM flexible_ship WHERE id = ?").get("9".repeat(32))).toMatchObject({ state: "failed", reason: "interrupted", detail: expect.stringContaining("import ref removed, thread branch restored") });
    expect(projectRefs()).toBe(before); plant("8".repeat(32), 2); expect(await sh.reconcileFlexibleShips(store, { now: NOW })).toEqual({ ok: true, settled: 1 });
    expect(store.handle.prepare("SELECT detail FROM flexible_ship WHERE id = ?").get("8".repeat(32))!["detail"]).toContain("import ref absent, thread branch untouched");
    const s2 = await shipped({ "b.txt": "two\n" }); expect(await gw.removeFlexibleThread(store, { id: thread.id, by: "alex", now: NOW })).toMatchObject({ ok: false, reason: "thread-shipping" });
    sh.sendBackFlexible(store, { taskId: s2.taskId, by: { name: "alex", generation: store.accountOf("alex")!.generation }, feedback: "Drop", now: NOW });
    expect(await gw.removeFlexibleThread(store, { id: thread.id, by: "alex", now: NOW })).toMatchObject({ ok: true, keepRef: "removed" });
    expect(store.handle.prepare("SELECT detail FROM action_ledger WHERE action = 'flexible thread repository removed'").get()!["detail"]).toContain("ship refs removed");
  });

  test.each(["armed", "completed", "invalid"] as const)("CH2b initially held %s bound Ship performs zero calls", async phase => {
    const one = await shipped(), runId = built(one.taskId, one.candidate), gh = github(one.candidate);
    if (phase === "completed") expect(await step(one.taskId, gh.exec)).toMatchObject({ ok: true, state: "completed" });
    holdCheckRun(store, one.taskId, runId, NOW, phase === "invalid"); const before = shipRow(one.ship), calls: string[] = [];
    expect(await sh.mergeArmedFlexible(store, { taskId: one.taskId, root, clock: () => NOW, runner: async f => { calls.push(f); throw Error("held"); }, exec: async f => { calls.push(f); throw Error("held"); } })).toMatchObject({ ok: false, reason: "recovery-held" });
    expect(calls).toEqual([]); expect(shipRow(one.ship)).toEqual(before);
  });

  test.each(["missing-ref", "missing-run"] as const)("CH2b global hold plus %s refuses", async missing => {
    const one = await shipped(), taskId = one.taskId;
    if (missing === "missing-ref") { const orig = store.lookupRef.bind(store); vi.spyOn(store, "lookupRef").mockImplementation(id => id === taskId ? null : orig(id)); }
    store.recordAction({ at: NOW.toISOString(), actor: "toolroll", repo: null, taskId: null, runId: null, source: "work", action: CHECK_RECOVERY_HELD, outcome: "unrelated", detail: "{}" });
    const before = shipRow(one.ship), calls: string[] = [];
    expect(await sh.mergeArmedFlexible(store, { taskId, root, clock: () => NOW, runner: async f => { calls.push(f); throw Error("u"); }, exec: async f => { calls.push(f); throw Error("u"); } })).toMatchObject({ ok: false, reason: "recovery-held" });
    expect(calls).toEqual([]); expect(shipRow(one.ship)).toEqual(before);
  });

  test("CH2b mid-flight holds roll back atomically and preserve held custody", async () => {
    const a = await shipped({ "a.txt": "1\n" }), ra = built(a.taskId, world.first), ba = shipRow(a.ship); let ins = false;
    expect(await sh.mergeArmedFlexible(store, { taskId: a.taskId, root, clock: () => { if (!ins) { ins = true; holdCheckRun(store, a.taskId, ra, NOW); } return NOW; }, exec: async () => { throw Error("u"); } })).toMatchObject({ ok: false, reason: "recovery-held" });
    expect(shipRow(a.ship)).toEqual(ba); expect(actions(a.taskId)).not.toContain("flexible merge cancelled");
    const b = await shipped({ "b.txt": "2\n" }), rb = built(b.taskId, b.candidate), bb = shipRow(b.ship); ins = false;
    expect(await sh.mergeArmedFlexible(store, { taskId: b.taskId, root, clock: () => NOW, runner: async (f, ar, o) => { const ans = await run(f, ar, o); if (ar.includes("merge-base") && !ins) { ins = true; holdCheckRun(store, b.taskId, rb, NOW); } return ans; } })).toMatchObject({ ok: false, reason: "recovery-held" });
    expect(shipRow(b.ship)).toEqual(bb); expect(store.publicationForRun(rb)).toBeNull(); ins = false;
    expect(await sh.mergeArmedFlexible(store, { taskId: b.taskId, root, clock: () => { if (!ins && store.publicationForRun(rb) !== null && shipState(b.ship) === "armed") { ins = true; holdCheckRun(store, b.taskId, rb, NOW); } return NOW; } })).toMatchObject({ ok: false, reason: "recovery-held" });
    expect(shipRow(b.ship)).toEqual(bb); expect(store.publicationForRun(rb)).toBeNull();
    const c = await shipped({ "c.txt": "3\n" }), rc = built(c.taskId, c.candidate), ghC = github(c.candidate);
    expect(await step(c.taskId, ghC.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: ghC.exec, clock: () => NOW, evidenceRoot: root });
    const bc2 = shipRow(c.ship); ins = false;
    await sh.mergeArmedFlexible(store, { taskId: c.taskId, root, exec: ghC.exec, clock: () => { if (!ins && shipState(c.ship) === "merging") { ins = true; holdCheckRun(store, c.taskId, rc, NOW); } return NOW; } });
    expect(ghC.merges()).toEqual([]); expect(shipRow(c.ship)).toEqual(bc2); expect(store.handle.prepare("SELECT * FROM merge_in_flight").all()).toEqual([]);
    let reserved: unknown; const ghD = github(c.candidate, { baseOnMerge: "other-base", merge: () => { reserved = shipRow(c.ship); holdCheckRun(store, c.taskId, rc, NOW); } });
    expect(await step(c.taskId, ghD.exec)).toMatchObject({ ok: true, state: "waiting" });
    expect(reserved).toMatchObject({ state: "merging", merge_token: expect.any(String) }); expect(shipRow(c.ship)).toEqual(reserved);
  });

  test.each(["OPEN", "CLOSED", "MOVED", "UNREADABLE", "MERGED-WRONG-HEAD", "MERGED-WRONG-BASE"] as const)("CH2b held uncertain merge retains issued custody on %s", async obs => {
    const one = await shipped(), runId = built(one.taskId, one.candidate), dies = github(one.candidate, { mergeDies: "before" });
    expect(await step(one.taskId, dies.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: dies.exec, clock: () => NOW, evidenceRoot: root });
    await pass(dies.exec); const before = shipRow(one.ship), calls: string[][] = []; holdCheckRun(store, one.taskId, runId, NOW);
    const exec: PublishExec = async (f, a) => { calls.push([f, ...a]); return { code: obs === "UNREADABLE" ? 1 : 0, stdout: JSON.stringify({ state: obs.startsWith("MERGED-") ? "MERGED" : obs === "CLOSED" ? "CLOSED" : "OPEN", headRefOid: obs === "MOVED" || obs === "MERGED-WRONG-HEAD" ? "f".repeat(40) : one.candidate, baseRefName: obs === "MERGED-WRONG-BASE" ? "other-base" : "main", url: "https://github.com/alex/shop/pull/7" }), stderr: "", timedOut: false, notFound: false }; };
    await pass(exec, new Date(NOW.getTime() + 16 * 60_000)); expect(shipRow(one.ship)).toEqual(before); expect(calls.some(c => c.includes("merge"))).toBe(false);
  });

  test("CH2b held uncertain merge settles genuine MERGED at signed destination/head without retry", async () => {
    const one = await shipped(), runId = built(one.taskId, one.candidate), dies = github(one.candidate, { mergeDies: "after" });
    expect(await step(one.taskId, dies.exec)).toMatchObject({ ok: true, state: "completed" });
    await publishPass(store, { repo: world.project, exec: dies.exec, clock: () => NOW, evidenceRoot: root });
    await pass(dies.exec); holdCheckRun(store, one.taskId, runId, NOW); const issued = dies.merges().length;
    await pass(dies.exec, new Date(NOW.getTime() + 16 * 60_000)); expect(shipState(one.ship)).toBe("merged"); expect(dies.merges()).toHaveLength(issued);
  });
});

describe("Ship (laptop road)", () => {
  beforeEach(async () => { initThread(true, true); const made = await gw.prepareFlexibleThread(store, { repo: world.project, base: "HEAD", by: "alex", now: NOW }); if (!made.ok) throw new Error(made.message); ({ thread, paths } = made); });
  const owner = (act: LocalPrincipal["act"] = "ship-thread"): LocalPrincipal => ({ account: "alex", localGeneration: localModeOf(store)!.generation, accountGeneration: store.accountOf("alex")!.generation, transport: "terminal", act, sessionHash: null, request: null });
  async function press(proof: sh.ShipProof, as: LocalPrincipal | null = owner()) {
    const shown = await sh.flexibleShipTerms(store, { thread: thread.id, by: "alex" }); if (!shown.ok) throw new Error(shown.message);
    const go = () => sh.shipFlexible(store, { thread: thread.id, by: "alex", proof, shownDigest: shown.digest, shownKey: shown.summary.key, now: NOW });
    return as === null ? go() : asLocalOwner(as, go);
  }
  const laptop: sh.ShipProof = { kind: "local-owner", held: () => true };

  test("local owner ship-thread on password-free solo laptop arms and binds generations; wrong acts/proofs/passwords refuse", async () => {
    expect(laptopShipProblem(store, { owner: "alex" })).toBeNull(); commitFiles({ "src/feature.js": "export const f = 1;\n" });
    const done = await press(laptop); expect(done).toMatchObject({ ok: true, seq: 1 });
    if (done.ok) {
      expect(ships("seq, state, proof, task_id, detail")).toEqual([{ seq: 1, state: "armed", proof: "local-owner", task_id: done.taskId, detail: null }]);
      expect(store.handle.prepare("SELECT owner, local_generation, account_generation FROM flexible_ship_laptop WHERE ship = ?").get(done.ship)).toEqual({ owner: "alex", local_generation: localModeOf(store)!.generation, account_generation: store.accountOf("alex")!.generation });
      expect(approvalOf(store.getScope(done.taskId)!)).toMatchObject({ approved: true, by: "alex" });
    }
    expect(await press(laptop, owner("approve-plan"))).toMatchObject({ ok: false, reason: "proof-refused" });
    expect(await press(laptop, null)).toMatchObject({ ok: false, reason: "proof-refused" });
    expect(await press({ kind: "password-now", password: "anything" })).toMatchObject({ ok: false, reason: "proof-refused" });
    expect(await press({ kind: "password-now", password: "" }, null)).toMatchObject({ ok: false, reason: "proof-refused" });
    expect(await press({ kind: "nonsense" } as unknown as sh.ShipProof, null)).toMatchObject({ ok: false, reason: "proof-refused" });
    let asked = 0; expect(await press({ kind: "local-owner", held: () => ++asked === 1 })).toMatchObject({ ok: false, reason: "proof-refused" }); expect(asked).toBeGreaterThan(1);
  });

  test.each([
    ["password added", () => store.saveApprover("bob", hashPassword("bob-password-333"), NOW), () => store.revokeAccount("bob", "alex", NOW), false, /has a password now/],
    ["SSO linked", () => store.handle.prepare("INSERT INTO sso_identity (issuer, subject, account, email, created_at, last_seen_at) VALUES ('https://id.example', 'alex-1', 'alex', NULL, ?, ?)").run(NOW.toISOString(), NOW.toISOString()), () => store.handle.prepare("DELETE FROM sso_identity").run(), true, /identity provider/],
  ] as const)("leaving solo laptop (%s) refuses upfront, mid-import, and cancels armed without revival", async (_n, change, undo, standsAgain, why) => {
    commitFiles({ "a.txt": "one\n" }); const refsBefore = projectRefs(); during.import = change;
    expect(await press(laptop)).toMatchObject({ ok: false, reason: "laptop", message: expect.stringMatching(why) });
    expect(ships("seq, state, proof, task_id, detail")).toEqual([expect.objectContaining({ seq: 1, state: "removed", proof: "local-owner", task_id: null })]);
    expect(projectRefs()).toBe(refsBefore); expect(flexibleThreadRecords(store, { owner: "alex" }).find(o => o.id === thread.id)).toMatchObject({ ship: "refused", shipWords: expect.stringMatching(/^Ship refused: .+/) });
    undo(); if (!standsAgain) return;
    const done = await press(laptop); expect(done).toMatchObject({ ok: true, seq: 2 }); if (!done.ok) return;
    change(); expect(await step(done.taskId)).toMatchObject({ ok: false, reason: "cancelled" }); undo();
    expect(laptopShipProblem(store, { owner: "alex" }) === null).toBe(true); expect(await step(done.taskId)).toMatchObject({ ok: false, reason: "wrong-state" });
  });
});

describe("Save as branch", () => {
  let token = "";
  beforeEach(async () => { ({ tok: token } = initThread(false, false)); const made = await gw.prepareFlexibleThread(store, { repo: world.project, base: "HEAD", by: "alex", now: NOW }); if (!made.ok) throw new Error(made.message); ({ thread, paths } = made); });
  const branch = () => `toolroll/code-${thread.id}`, branchAt = () => { try { return tgit(world.project, "rev-parse", "--verify", "--quiet", `refs/heads/${branch()}`); } catch { return null; } };
  const gen = (n = "alex") => store.accountOf(n)!.generation;
  const save = (as: { name?: string; generation?: number; prove?: () => boolean } = {}) => sh.saveFlexibleBranch(store, { thread: thread.id, by: { name: as.name ?? "alex", generation: as.generation ?? gen(as.name ?? "alex") }, now: NOW, prove: as.prove ?? (() => true) });
  const rows = () => store.handle.prepare("SELECT seq, state, reason, json_extract(terms_json, '$.kind') AS kind FROM flexible_ship ORDER BY seq").all().map(r => ({ ...r }));

  test("saves branch ff-only & non-ff, handles already-saved/deleted/moved/refused, survives remove, and rejects forged Ship", async () => {
    const c1 = commitFiles({ "math.js": "export const sq = n => n * n;\n" }), s1 = await save(), head = tgit(world.project, "symbolic-ref", "--short", "HEAD");
    expect(s1).toMatchObject({ ok: true, already: false, branch: branch(), candidate: c1, seq: 1, changedPaths: ["math.js"] });
    if (s1.ok) expect(s1.next).toBe(`To put it on ${head}: \`git -C '${world.project}' merge --ff-only ${branch()}\`.`);
    expect(await save()).toMatchObject({ ok: true, already: true, seq: null });
    const c2 = commitFiles({ "math.js": "export const sq = n => n * n;\nexport const cu = n => n ** 3;\n" });
    expect(await save()).toMatchObject({ ok: true, already: false, seq: 2, candidate: c2 });
    tgit(world.project, "merge", "--ff-only", branch()); tgit(world.project, "commit", "-q", "--allow-empty", "-m", "later");
    expect(await save()).toMatchObject({ ok: true, already: true, next: `It's already in ${head}: nothing to merge.` });
    commitFiles({ "math.js": "x\n" }); tgit(world.project, "commit", "-q", "--allow-empty", "-m", "moved on");
    const nonFf = await save(); if (nonFf.ok) expect(nonFf.next).toMatch(/won't fast-forward\. To merge it: `git -C .* merge toolroll\/code-/);
    expect(await save({ name: "sam" })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(await save({ generation: gen() + 1 })).toMatchObject({ ok: false, reason: "stale-generation" });
    expect(await save({ prove: () => false })).toMatchObject({ ok: false, reason: "stale-generation" });
    tgit(world.project, "update-ref", "-d", `refs/heads/${branch()}`); expect(await save()).toMatchObject({ ok: false, reason: "branch-gone" });
    tgit(world.project, "update-ref", `refs/heads/${branch()}`, world.second); expect(await save()).toMatchObject({ ok: false, reason: "branch-moved" });
    tgit(world.project, "update-ref", "-d", `refs/heads/${branch()}`);
    const digest = String(store.handle.prepare("SELECT digest FROM flexible_ship WHERE seq = 1").get()!["digest"]);
    store.setVerifyCommand({ repo: world.project, command: "test -f README.md", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
    savePublishing(store, { repo: world.project, githubRepo: "alex/shop", remote: "origin", base: "main", account: "alex" }, "alex", { mergeMethod: "squash", mergeWhenGreen: true }, NOW);
    expect(await sh.shipFlexible(store, { thread: thread.id, by: "alex", proof: { kind: "password-now", password: token }, shownDigest: digest, shownKey: digest, now: NOW })).toMatchObject({ ok: false, reason: "changed" });
    expect(sh.flexibleShipsOf(store, thread.id)).toEqual({ ok: true, ships: [] });
    expect(await sh.removeFlexibleImport(store, { ship: digest, by: { name: "alex", generation: gen() }, now: NOW })).toMatchObject({ ok: false, reason: "not-found" });
    store.handle.prepare("UPDATE flexible_ship SET state = 'armed', task_id = ?, scope_digest = 'forged' WHERE id = ?").run(`flexible-${digest}`, digest);
    expect(await sh.mergeArmedFlexible(store, { taskId: `flexible-${digest}`, root })).toMatchObject({ ok: false, reason: "not-found" });
  });

  test("running-turn block, secret refusal, works with switch off, crash reconciliation, and thread removal keeps saved branch", async () => {
    const at = NOW.toISOString();
    store.handle.prepare("INSERT INTO thread_turn (id, thread, seq, repo, owner, owner_generation, terms_id, terms_digest, level, provider, model, billing, request_key, holder, admitted_at, utc_day, status, started_at) VALUES (?, ?, 1, ?, 'alex', 1, 1, 'd', 'supervised', 'claude', 'sonnet', 'subscription', 'k', 'h', ?, ?, 'running', ?)").run("c".repeat(32), thread.id, world.project, at, at.slice(0, 10), at);
    commitFiles({ "a.txt": "1\n" }); expect(await save()).toMatchObject({ ok: false, reason: "thread-running" }); store.handle.prepare("DELETE FROM thread_turn").run();
    commitFiles({ "config.js": `const key = "${["AKIA", "Q7ZK", "M3XW", "P9TR", "B2NV"].join("")}";\n` });
    expect(await save()).toMatchObject({ ok: false, reason: "import-refused", check: "secret" }); expect(branchAt()).toBeNull(); expect(rows()).toEqual([{ seq: 1, state: "refused", reason: "secret", kind: "flexible-save" }]);
    tgit(paths.repo, "reset", "--hard", world.second); const c1 = commitFiles({ "a.txt": "one\n" });
    setFlexibleSetting(store, false, "alex", NOW); expect(await save()).toMatchObject({ ok: true, seq: 2 });
    const c2 = commitFiles({ "a.txt": "two\n" }), t3 = { kind: "flexible-save" as const, version: 1 as const, thread: thread.id, repo: world.project, owner: "alex", ownerGeneration: gen(), seq: 3, base: thread.baseSha, candidate: c2, branch: branch(), importRef: `refs/toolroll/import/${thread.id}/3`, changedPaths: ["a.txt"] }, d3 = sh.flexibleSaveDigestOf(t3);
    store.handle.prepare("INSERT INTO flexible_ship (id, thread, seq, repo, base_sha, candidate, import_ref, branch, branch_before, terms_json, digest, summary_key, approved_by, approved_generation, proof, approved_at, delegation_id, state, state_at) VALUES (?, ?, 3, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'alex', ?, 'session', ?, 0, 'approved', ?)").run(d3, thread.id, world.project, thread.baseSha, c2, t3.importRef, branch(), c1, canonicalJson(t3), d3, d3, gen(), at, at);
    tgit(world.project, "fetch", "-q", "--no-tags", paths.repo, `HEAD:${t3.importRef}`); tgit(world.project, "update-ref", `refs/heads/${branch()}`, c2, c1);
    expect(await sh.reconcileFlexibleShips(store, { now: NOW })).toMatchObject({ ok: true, settled: 1 }); expect(branchAt()).toBe(c1);
    expect(() => tgit(world.project, "rev-parse", "--verify", "--quiet", t3.importRef)).toThrow();
    expect(await gw.removeFlexibleThread(store, { id: thread.id, by: "alex", now: NOW })).toMatchObject({ ok: true }); expect(branchAt()).toBe(c1);
    expect(await save()).toMatchObject({ ok: false, reason: "thread-removed" });
  });

  test("uncommitted edits: committed cleanly, skipped when running/filter/secret/proof-lapse, handles assume-unchanged and MERGE_HEAD", async () => {
    const leave = (files: Record<string, string>) => { for (const [n, t] of Object.entries(files)) writeFileSync(join(paths.repo, n), t); };
    tgit(world.project, "config", "user.name", "Sam Stranger"); tgit(world.project, "config", "user.email", "sam@example.com");
    leave({ "app.js": "console.log(1);\n" }); const first = await save();
    expect(first).toMatchObject({ ok: true, already: false, changedPaths: ["app.js"], leftover: "committed" }); if (!first.ok) return;
    expect(tgit(world.project, "show", "-s", "--format=%an <%ae>|%cn <%ce>|%B", first.candidate)).toBe(`Sam Stranger <sam@example.com>|Sam Stranger <sam@example.com>|${gw.LEFTOVER_COMMIT_MESSAGE.trim()}`);
    expect(await sh.flexibleUncommittedFiles(store, { thread: thread.id })).toEqual([]);
    const again = await save(); expect(again).toMatchObject({ ok: true, already: true, leftover: "none", uncommitted: null });
    if (again.ok) expect(sh.flexibleSavedWords(again)).toBe(`Already saved as ${branch()} (commit ${first.candidate.slice(0, 12)}).`);
    const marker = join(world.dir, "ran"); writeFileSync(join(paths.repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    for (const n of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) writeFileSync(join(paths.repo, ".git", n), `${world.first}\n`);
    tgit(paths.repo, "update-index", "--assume-unchanged", "app.js"); leave({ "app.js": "console.log(2);\n", "extra.js": "1\n" });
    expect(await sh.flexibleUncommittedFiles(store, { thread: thread.id })).toEqual(["app.js", "extra.js"]);
    let asked = 0; expect(await save({ prove: () => ++asked === 1 })).toMatchObject({ ok: false, reason: "stale-generation" }); expect(asked).toBe(2);
    const saved2 = await save(); expect(saved2).toMatchObject({ ok: true, already: false, leftover: "committed", changedPaths: ["app.js", "extra.js"] });
    if (saved2.ok) expect(tgit(world.project, "rev-list", "--parents", "-n", "1", saved2.candidate)).toBe(`${saved2.candidate} ${first.candidate}`);
    expect(existsSync(marker)).toBe(false);
    tgit(paths.repo, "config", "filter.evil.clean", `touch '${marker}'; cat`); leave({ ".gitattributes": "* filter=evil\n", "app.js": "3\n" });
    const fRes = await save(); expect(fRes).toMatchObject({ ok: true, already: true, leftover: "unknown" }); if (fRes.ok) expect(sh.flexibleSavedWords(fRes)).not.toMatch(/^Already saved/);
    expect(existsSync(marker)).toBe(false); tgit(paths.repo, "config", "--unset", "filter.evil.clean"); rmSync(join(paths.repo, ".gitattributes")); tgit(paths.repo, "checkout", "--", "app.js");
    leave({ "secret.js": `const key = "${["AKIA", "Q7ZK", "M3XW", "P9TR", "B2NV"].join("")}";\n` });
    expect(await save()).toMatchObject({ ok: true, already: true, leftover: "kept" }); rmSync(join(paths.repo, "secret.js"));
    leave({ "app.js": "running\n" });
    store.handle.prepare("INSERT INTO flexible_thread_launch (id, thread, provider, level, fence_digest, holder, host, marker, state, started_at) VALUES (?, ?, 'claude', 'full', ?, 'h', 'here', ?, 'spawning', ?)").run("d".repeat(32), thread.id, "f".repeat(32), "9".repeat(32), NOW.toISOString());
    const running = await save(); expect(running).toMatchObject({ ok: true, already: true, leftover: "found" });
    if (running.ok) expect(sh.flexibleSavedWords(running)).toMatch(/^Its committed work is already saved as toolroll\/code-/);
  });
});
