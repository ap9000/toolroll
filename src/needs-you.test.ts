/** Every Needs you says what it needs in one plain sentence and leads with
 * the action that resolves it (needs-you.ts). Seen Oct 1 on a phone: a
 * finished build Toolroll couldn't prove stopped read "run #2175 has an
 * incomplete spawn witness; exit is unproven" with only Request changes. */
import { listenLocal } from "../test/test-world.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { lingeringRun, settleLeftoverRecords } from "./update-primitives.js";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { bannedWordsIn, CODE_NEED, NEEDS, WAITS, hasInternalWords, leadNeedWords, needSentence, processNeedOf, type NeedKey, type WaitKey } from "./needs-you.js";
import { stageOfCode, taskStatusOf } from "./task-status.js";
import { assignmentActionHref, assignmentPresentationOf } from "./assignment-presentation.js";
import { browserWorkActionHref } from "./browser-crew.js";
import { openStore, type Store } from "./store.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { storeEvidence } from "./evidence.js";
import { MARKER } from "./worktree.js";
import { createDecisionServer, needActionOf } from "./serve.js";
import { assignmentOf, type AssignmentSnapshot } from "./assignment.js";
import { workIndexPage } from "./work-index.js";
import { assignmentCatchUp } from "./assignment-brief.js";
import { leadBriefHtml } from "./lead-context.js";
import { htmlString } from "./html.js";
import type { WorkAction } from "./work-summary.js";
import type { WorkIndexItem } from "./work-index.js";
import type { BrowserWorkspace } from "./browser-workspace.js";
import { taskMovedSince } from "./chat-ask.js";
import { leadBrowserMessages } from "./server/chat-projection.js";
import { approvalIdentity } from "./browser/views/task-view.js";
import { proveFinishedRunsStopped, proveRunStopped } from "./stop-proof.js";

const NEED_KEYS = Object.keys(NEEDS) as NeedKey[];
const WAIT_KEYS = Object.keys(WAITS) as WaitKey[];

/** The action as each surface links it: the task page's own anchor or route, never nothing. */
function hrefsFor(code: string): { assignment: string | null; index: string | null } {
  const action = { code, label: "x", target: { taskId: "t-1", runId: 7, decisionId: null }, access: "read", retry: "read-again" } as unknown as WorkAction;
  const assignment = { rootId: "t-1", repo: "/r", publication: null, primaryAction: action } as unknown as AssignmentSnapshot;
  const item = { rootId: "t-1", repo: "/r", publicationUrl: null, primaryAction: action } as unknown as WorkIndexItem;
  return { assignment: assignmentActionHref(assignment), index: browserWorkActionHref(item) };
}

describe("every reason", () => {
  test("each Needs you reason has one plain sentence and an action that leads somewhere", () => {
    const routes = JSON.parse(readFileSync(new URL("../test/fixtures/lead-needs.json", import.meta.url), "utf8")) as Record<string, string[]>;
    expect(Object.keys(routes).sort()).toEqual([...NEED_KEYS].sort());
    expect(leadNeedWords("sign-in", "Sign in", { canCheckAgents: false })).toMatchObject({ action: "", destination: "waiting" });
    for (const key of NEED_KEYS) {
      const original = needSentence(key, null);
      const mac = leadNeedWords(key, original), phone = leadNeedWords(key, original, { canCheckAgents: true });
      expect([mac.destination, phone.destination], key).toEqual(routes[key]);
      for (const words of [mac, phone]) {
        if (words.destination === "waiting") {
          expect(words.action, key).toBe("");
          expect(words.sentence, key).not.toBe(original);
          expect(words.sentence, key).toMatch(/^[A-Z].+[.]$/);
          expect(bannedWordsIn(words.sentence), key).toEqual([]);
        } else {
          expect(words.action, key).toBe(words === phone && key === "sign-in" ? "Check again" : NEEDS[key].action.label);
        }
      }
      for (const context of [{}, { build: 2175 }, { build: 2175, provider: "Claude" }]) {
        const status = taskStatusOf({ stage: "needs-you", need: key, needContext: context });
        expect(status.headline, key).toBe("Needs you");
        expect(hasInternalWords(status.sentence), `${key}: ${status.sentence}`).toBe(false);
        expect(bannedWordsIn(status.sentence), key).toEqual([]);
        expect(status.sentence, key).toMatch(/^[A-Z].*[.]$/);
        expect(status.need, key).toEqual({ key, action: NEEDS[key].action });
        expect(status.primaryAction?.label, key).toBe(NEEDS[key].action.label);
      }
      // A flow card's approval is its own button on the card; every other action is a link.
      if (key === "card") continue;
      const { assignment, index } = hrefsFor(NEEDS[key].action.code);
      expect(assignment, key).toMatch(/^\//);
      expect(index, key).toMatch(/^\//);
    }
  });

  test("a recorded reason with internal words never becomes the sentence", () => {
    const leaked = "run #2175 has an incomplete spawn witness; exit is unproven";
    for (const key of NEED_KEYS) expect(taskStatusOf({ stage: "needs-you", need: key, reason: leaked }).sentence, key).not.toBe(leaked);
    expect(taskStatusOf({ stage: "needs-you", need: "answer", reason: "Which port should the API use?" }).sentence).toBe("Which port should the API use?");
    expect(taskStatusOf({ stage: "waiting", reason: "the scope digest moved" }).sentence).not.toContain("digest");
  });

  test("a reason no person can act on reads Waiting, with what it waits for", () => {
    for (const key of WAIT_KEYS) {
      const status = taskStatusOf({ stage: "waiting", wait: key, needContext: { build: 2175 } });
      expect(status.headline, key).toBe("Waiting");
      expect(status.tone, key).toBe("neutral");
      expect(status.need, key).toBeNull();
      expect(hasInternalWords(status.sentence), key).toBe(false);
      expect(status.sentence, key).toMatch(key === "build-finishing" ? /^Finishing up; this clears on its own\.$/
        : key === "build-checking" ? /^Making sure build #2175 stopped\. This clears on its own\.$/ : /^Waiting[ :]/);
    }
  });

  test("every dispatch code that waits on a person names its need", () => {
    for (const [code, key] of Object.entries(CODE_NEED)) {
      const read = stageOfCode(code, { needsPerson: true });
      if (read.stage !== "needs-you") continue;
      expect(read.need, code).toBe(key);
    }
    expect(stageOfCode("held", { operatorHold: false })).toEqual({ stage: "needs-you", need: "hold" });
  });

  test("nobody is ever asked to confirm a build stopped: Toolroll proves it, and only a stop it can't look at is held", () => {
    // Toolroll's own look (stop-proof.ts) settles it: a wait, never a person's act.
    expect(processNeedOf({ run: 9, kind: "unprovable" })).toEqual({ wait: "build-checking", build: 9 });
    expect(processNeedOf({ run: 9, kind: "alive" })).toEqual({ wait: "build-stopping", build: 9 });
    expect(processNeedOf({ run: 9, kind: "open" })).toEqual({ wait: "build-stopping", build: 9 });
    expect(processNeedOf({ run: 9, kind: "settling" })).toEqual({ wait: "build-finishing", build: 9 });
    expect(processNeedOf({ run: 9, kind: "elsewhere" })).toEqual({ wait: "other-computer", build: 9 });
    // This computer can't look: held, with Check again, never a vouch; it never says nothing is running.
    expect(processNeedOf({ run: 9, kind: "unknown" })).toEqual({ need: "stop-unproven", build: 9 });
    expect(taskStatusOf({ stage: "needs-you", need: "stop-unproven", needContext: { build: 2175 } }).sentence)
      .toBe("Toolroll can't prove build #2175 stopped from this computer, so the work is held. Close anything of yours that is using its folder, then check again.");
    expect(NEEDS["stop-unproven"].action).toEqual({ code: "recheck-stopped", label: "Check again" });
    expect(processNeedOf(null)).toBeNull();
    for (const key of NEED_KEYS) expect(`${NEEDS[key].action.label} ${NEEDS[key].sentence({ build: 1 })}`, key).not.toMatch(/confirm it stopped|nothing from it is running|make sure nothing/i);
  });
});

describe("Toolroll proves a build stopped itself, end to end", () => {
  const NOW = new Date();
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  let dir: string, REPO: string, HEAD: string, root: string, password: string, cookie: string, base: string;
  let store: Store;
  let server: Server;
  const runs: Record<string, number> = {};

  const workspaceOf = (html: string): BrowserWorkspace => JSON.parse(/<script type="application\/json" id="standing-orders-workspace-data"[^>]*>([\s\S]*?)<\/script>/.exec(html)![1]!);
  const page = async (path: string) => (await fetch(`${base}${path}`, { headers: { cookie } })).text();
  const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const post = async (path: string, fields: Record<string, string>) =>
    fetch(`${base}${path}`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields), redirect: "manual" });
  const assignment = (id: string) => assignmentOf(store, id, NOW, { principal: "operator", repos: [REPO] }, root)!;
  const witness = (run: number, pid: number | null) => store.raw().prepare("INSERT INTO run_process (run, pid, host, process_group, observed_at) VALUES (?, ?, ?, 0, ?)").run(run, pid, hostname(), NOW.toISOString());
  const ended = (run: number) => store.raw().prepare("INSERT INTO run_process (run, pid, host, process_group, observed_at, exited_at) VALUES (?, NULL, ?, 0, ?, ?)").run(run, hostname(), NOW.toISOString(), NOW.toISOString());
  const listed = (view: "all" | "needs-you" = "all") => workIndexPage(store, NOW, { principal: "operator", repos: [REPO] }, { view });

  const worktreeFor = (id: string) => { const path = join(dir, `wt-${id}`); execFileSync("mkdir", ["-p", path]); return path; };
  /** A finished build whose project check passed: Ready once Toolroll knows it stopped. */
  function built(id: string, title: string): number {
    store.createTask({ id, title }, NOW);
    const ref = store.refFor("built-in", id).id;
    store.placeTask(ref, REPO, {}, NOW);
    const proposed = propose(store, { taskId: id, goal: title, touches: ["src/"], acceptance: [{ id: "c1", statement: title, how: null, evidence: ["changed-path"] }], now: NOW });
    const ok = approve(store, id, "sam", NOW, proposed.digest, password);
    if (!ok.ok) throw new Error(ok.reason);
    const authority = store.routeAuthorityFor(ref, "builder");
    if (!authority?.ok) throw new Error("route");
    const run = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "builder-1", branch: `toolroll/${id}`, worktree: worktreeFor(id), route: authority.stamp, now: NOW });
    store.stampRun(run, { scopeDigest: store.getScope(id)!.digest, baseRevision: "1".repeat(40) });
    store.recordOutcomeFacts(run, { headRevision: HEAD, handoff: `${title}.` });
    store.raw().prepare("UPDATE run SET provider_started_at = ? WHERE id = ?").run(NOW.toISOString(), run);
    store.finishRun(run, { outcome: "built", committed: true, now: NOW });
    store.setTaskState(id, "done", NOW);
    store.saveProofVerdict(run, "attested", [], NOW, [{ id: "c1", statement: title, requiredEvidence: ["changed-path"], state: "pass", detail: [], answered: [{ kind: "changed-path", ref: "src/app.ts" }], review: null }] as never, "attested");
    storeEvidence(store, root, run, "terminal-diff", "diff.patch", Buffer.from(`diff --git a/src/${id}.ts b/src/${id}.ts\n--- a/src/${id}.ts\n+++ b/src/${id}.ts\n@@ -1 +1 @@\n-a\n+b\n`), "git diff (exit 0)", NOW, { captureStatus: "ok" });
    store.recordRunCheck(run, { status: "not-run", exitCode: null, suites: [] }, NOW);
    runs[id] = run;
    return run;
  }

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "needs-you-")));
    REPO = join(dir, "storefront");
    execFileSync("mkdir", ["-p", REPO]);
    git(REPO, "init", "-q", "-b", "main");
    writeFileSync(join(REPO, "app.txt"), "v1\n");
    git(REPO, "add", ".");
    git(REPO, "commit", "-q", "-m", "first");
    HEAD = git(REPO, "rev-parse", "HEAD");
    root = join(dir, "evidence");
    store = openStore(join(dir, "orders.db"));
    register(store, { name: "builder-1", host: "test", capacity: 4, repos: [REPO], now: NOW, newToken: () => "tok-builder-1" });
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", NOW);
    const sam = addApprover(store, "sam", NOW);
    if (!sam.ok) throw new Error("approver");
    password = sam.token;
    // The incident: a spawn witness reserved, its pid never written.
    witness(built("spawn-gap", "Release check"), null);
    // Spawned before any witness was written at all.
    built("no-record", "Rotate the log format");
    // Something of it may still be running: this very test process.
    witness(built("still-alive", "Cache the product list"), process.pid);
    // Toolroll can't look: its workspace note can't be read, or its OS object never finished being recorded.
    const unreadable = built("unreadable", "Trim the image cache");
    ended(unreadable);
    mkdirSync(join(store.getRun(unreadable)!.worktree!, MARKER));
    const halfContained = built("half-contained", "Resize the thumbnails");
    store.raw().prepare("INSERT INTO run_process (run, pid, host, process_group, observed_at, containment) VALUES (?, NULL, ?, 0, ?, 'job-object')").run(halfContained, hostname(), NOW.toISOString());
    // Its process is gone but its exit was never written down: the store settles it on reading, so must the list.
    witness(built("exited-quietly", "Bump the font size"), spawnSync("true").pid!);
    // Stopped, but no verdict was recorded and it was built to an earlier plan: building again resolves it, accepting would not.
    const unverified = built("unverified", "Rename the checkout button");
    ended(unverified);
    store.raw().prepare("DELETE FROM proof_verdict WHERE run = ?").run(unverified);
    store.raw().prepare("UPDATE run SET scope_digest = ? WHERE id = ?").run("0".repeat(32), unverified);
    server = createDecisionServer({ store, evidenceRoot: root, repo: REPO, clock: () => new Date() });
    base = await listenLocal(server);
    const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "sam", token: password }), redirect: "manual" });
    cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  });

  afterAll(async () => {
    if (server !== undefined) await new Promise<void>(done => server.close(() => done()));
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("an unrecorded spawn reads Waiting on Toolroll's own check: nobody is asked to confirm it stopped", async () => {
    for (const id of ["spawn-gap", "no-record"]) {
      const read = assignment(id);
      const presentation = assignmentPresentationOf(read);
      expect(read.state, id).toBe("working");
      expect(presentation.taskStatus.headline, id).toBe("Waiting");
      expect(presentation.taskStatus.sentence, id).toBe(`Making sure build #${runs[id]} stopped. This clears on its own.`);
      expect(read.primaryAction, id).toMatchObject({ code: "inspect-run", target: { runId: runs[id] } });
      expect(read.attention.some(hasInternalWords), id).toBe(false);
      expect(listed("needs-you").items.some(one => one.rootId === id), id).toBe(false);
    }
    const result = { selected: (workspaceOf(await page(`/t/spawn-gap?tab=result&run=${runs["spawn-gap"]}`)).view as Extract<BrowserWorkspace["view"], { kind: "task" }>).result!.selected };
    const panel = result.selected!.panel!;
    expect(panel.status?.headline).toBe("Waiting");
    expect(panel.need?.confirm ?? null).toBeNull();
    const task = workspaceOf(await page("/t/spawn-gap")).view as Extract<BrowserWorkspace["view"], { kind: "task" }>;
    expect(task.status?.status.headline).toBe("Waiting");
    expect(task.recheckStopped).toBeNull();
  });

  test("a build Toolroll can't check says so: Check again has Toolroll look, with no password and nothing to tick", async () => {
    for (const id of ["unreadable", "half-contained"]) {
      expect(store.stopQuiescenceFact(runs[id]!)?.kind, id).toBe("unknown");
      const status = assignmentPresentationOf(assignment(id)).taskStatus;
      expect(status.headline, id).toBe("Needs you");
      expect(status.sentence, id).toBe(`Toolroll can't prove build #${runs[id]} stopped from this computer, so the work is held. Close anything of yours that is using its folder, then check again.`);
      expect(status.sentence, id).not.toContain("Nothing from it is running");
      const task = workspaceOf(await page(`/t/${id}`)).view as Extract<BrowserWorkspace["view"], { kind: "task" }>;
      expect(task.recheckStopped, id).toEqual({ action: `/t/${id}/recheck-stopped`, run: runs[id] });
      const result = { selected: (workspaceOf(await page(`/t/${id}?tab=result&run=${runs[id]}`)).view as Extract<BrowserWorkspace["view"], { kind: "task" }>).result!.selected };
      expect(result.selected!.panel!.need).toMatchObject({ label: "Check again", confirm: { action: `/t/${id}/recheck-stopped`, run: runs[id] } });
      expect(listed("needs-you").items.find(one => one.rootId === id)?.status.detail, id).toContain("can't prove");
    }
    // Inside the grace after it finished, Toolroll doesn't look yet: refused, nothing changed.
    let html = await page("/t/unreadable");
    const early = await post("/t/unreadable/recheck-stopped", { csrf: csrfOf(html), run: String(runs["unreadable"]) });
    expect(early.status).toBe(409);
    expect(store.stopQuiescenceFact(runs["unreadable"]!)?.kind).toBe("unknown");
    // Past it, Toolroll looks at this computer's processes itself: nothing works in the folder, so it is proven.
    store.raw().prepare("UPDATE run SET finished_at = ? WHERE id = ?").run(new Date(Date.now() - 2 * 60_000).toISOString(), runs["unreadable"]!);
    html = await page("/t/unreadable");
    const looked = await post("/t/unreadable/recheck-stopped", { csrf: csrfOf(html), run: String(runs["unreadable"]) });
    expect(looked.status).toBe(303);
    expect(store.stopQuiescenceFact(runs["unreadable"]!)).toBeNull();
    expect(store.raw().prepare("SELECT actor FROM action_ledger WHERE run_id = ? AND action = 'run stop proven automatically'").get(runs["unreadable"]!)).toMatchObject({ actor: "system" });
    expect(assignmentPresentationOf(assignment("unreadable")).taskStatus.headline).toBe("Ready");
    expect(listed().items.find(one => one.rootId === "unreadable")?.status.label).toBe("Ready");
    // A sandbox object it never finished recording can't be looked into: still held, and still nothing to vouch for.
    store.raw().prepare("UPDATE run SET finished_at = ? WHERE id = ?").run(new Date(Date.now() - 2 * 60_000).toISOString(), runs["half-contained"]!);
    html = await page("/t/half-contained");
    const held = await post("/t/half-contained/recheck-stopped", { csrf: csrfOf(html), run: String(runs["half-contained"]) });
    expect(held.status).toBe(409);
    expect(await held.text()).toMatch(/still can(?:'|&#39;|&#x27;)t prove/);
    expect(store.stopQuiescenceFact(runs["half-contained"]!)?.kind).toBe("unknown");
  });

  test("a workspace still held by a live process is never proven stopped", async () => {
    const run = built("held-workspace", "Compress the logs");
    ended(run);
    writeFileSync(join(store.getRun(run)!.worktree!, MARKER), `${process.pid} builder-1 group\n`);
    expect(store.stopQuiescenceFact(run)?.kind).toBe("alive");
    store.raw().prepare("UPDATE run SET finished_at = ? WHERE id = ?").run(new Date(Date.now() - 2 * 60_000).toISOString(), run);
    expect((await proveRunStopped(store, run, () => new Date())).outcome).not.toBe("settled");
    expect(store.stopQuiescenceFact(run)?.kind).toBe("alive");
    store.setTaskState("held-workspace", "cancelled", NOW);
  });

  test.each([false, true])("an exited witness permits completion without changing a passed check (group=%s)", async group => {
    const id = group ? "reused-group" : "reused-process", run = built(id, "Verify the release candidate");
    // This live PID represents an unrelated process. Its historical witness
    // exited before the run ended; no birth lookup or permission is needed.
    witness(run, process.pid);
    store.raw().prepare("UPDATE run_process SET exited_at=?, process_group=? WHERE run=?").run(NOW.toISOString(), group ? 1 : 0, run);
    store.recordRunCheck(run, { status: "passed", exitCode: 0, suites: [] }, NOW);
    expect(store.stopQuiescenceFact(run)).toBeNull();
    const read = assignment(id);
    expect(read.state).toBe("ready-to-check");
    expect(read.primaryAction?.code).not.toBe("recheck-stopped");
    const checks = store.raw().prepare("SELECT * FROM run_check WHERE run=?").all(run);
    const completed = await post(`/t/${id}/complete`, { csrf: csrfOf(await page(`/t/${id}`)), run: String(run), receipt: read.receipt!.digest, accept: "1" });
    expect(completed.status).toBe(303);
    expect(assignment(id).state).toBe("complete");
    expect(store.raw().prepare("SELECT * FROM run_check WHERE run=?").all(run)).toEqual(checks);
  });

  test("a self-clearing gap reads Finishing up across task, result, list and catch-up without confirmation", async () => {
    const id = "finishing-check", run = built(id, "Verify the prepared release");
    witness(run, process.pid);
    store.raw().prepare("UPDATE run_process SET exited_at=? WHERE run=?").run(NOW.toISOString(), run);
    witness(run, null);
    const sentence = "Finishing up; this clears on its own.";
    expect(store.stopQuiescenceFact(run)?.kind).toBe("settling");
    expect(assignmentPresentationOf(assignment(id)).taskStatus.sentence).toBe(sentence);
    expect(listed("needs-you").items.some(one => one.rootId === id)).toBe(false);
    expect(listed().items.find(one => one.rootId === id)?.status.detail).toBe(sentence);
    const task = workspaceOf(await page(`/t/${id}`)).view as Extract<BrowserWorkspace["view"], { kind: "task" }>;
    expect(task.status?.status.sentence).toBe(sentence);
    expect(task.recheckStopped).toBeNull();
    const result = { selected: (workspaceOf(await page(`/t/${id}?tab=result&run=${run}`)).view as Extract<BrowserWorkspace["view"], { kind: "task" }>).result!.selected };
    expect(result.selected!.panel!.status?.sentence).toBe(sentence);
    expect(result.selected!.panel!.need?.confirm).toBeFalsy();
    // Catch-up lists human actions; this wait must never become a request.
    expect(htmlString(leadBriefHtml(assignmentCatchUp(store, NOW, { principal: "operator", repos: [REPO] }, { limit: 50 }, root)))).not.toContain(`/t/${id}#recheck-stopped`);
    expect(store.settleUnspawnedWitnesses(NOW, run)).toBe(1);
    expect(assignment(id).state).toBe("ready-to-check");
  });

  test("an update settles leftover records on a database still before v150, with no machine id column", () => {
    const id = "before-machine-id", run = built(id, "Settle on the older database");
    witness(run, spawnSync("true").pid);
    witness(run, null);
    const older = join(dir, "before-v150.db");
    store.raw().exec(`VACUUM INTO '${older}'`);
    const db = new DatabaseSync(older);
    try {
      db.exec("DROP TABLE machine_host_alias; ALTER TABLE run_process DROP COLUMN machine_id");
      db.prepare("UPDATE run_process SET exited_at = ? WHERE run <> ?").run(NOW.toISOString(), run);
      expect(settleLeftoverRecords(db, NOW)).toBe(1);
      expect(db.prepare("SELECT count(*) AS open FROM run_process WHERE run = ? AND exited_at IS NULL").get(run)?.["open"]).toBe(0);
      expect(lingeringRun(db)).toBeNull();
    } finally { db.close(); }
  });

  test("Waiting rows are not counted as Needs you, and settled custody leaves it", () => {
    const all = listed();
    const needsView = listed("needs-you");
    expect(needsView.items.map(one => one.rootId)).not.toContain("still-alive");
    expect(all.totals["needs-you"]).toBe(all.items.filter(one => one.status.views.includes("needs-you")).length);
    expect(all.totals["needs-you"]).toBe(needsView.items.length);
    // The process exited without a recorded exit: the store reads it stopped, so the list reads it Ready, as the task page does.
    expect(store.stopQuiescenceFact(runs["exited-quietly"]!)).toBeNull();
    const quiet = all.items.find(one => one.rootId === "exited-quietly")!;
    expect(quiet.status.label).toBe("Ready");
    expect(quiet.primaryAction?.code).not.toBe("recheck-stopped");
    expect(assignmentPresentationOf(assignment("exited-quietly")).taskStatus.headline).toBe("Ready");
  });

  /** Built and not accepted (its check failed), then its plan rewritten and not approved yet: the yes comes first and
   * builds again, never the old result. Cancelled after its test, so it never crowds the shared lists below. */
  const replanned = (id: string): number => {
    const run = built(id, "Release check");
    ended(run);
    store.raw().prepare("DELETE FROM proof_verdict WHERE run = ?").run(run);
    propose(store, { taskId: id, goal: "Release check on the newer commit", touches: ["src/"], acceptance: [{ id: "c1", statement: "The check passes", how: null, evidence: ["check"] }], now: NOW });
    return run;
  };

  test("a plan rewritten after its build leads with Review plan, shown open, and the one yes builds again", async () => {
    const id = "replanned", run = replanned(id);
    const read = assignment(id);
    expect(read.need).toEqual({ key: "replan", build: run });
    expect(read.primaryAction).toMatchObject({ code: "approve-scope", label: "Review plan" });
    expect(assignmentPresentationOf(read).taskStatus).toMatchObject({ headline: "Needs you",
      sentence: `The plan changed after build #${run}. Approve the new plan, then retry it.` });
    // The Tasks list says the same, under Decide with the Plan changed chip.
    const row = listed().items.find(one => one.rootId === id)!;
    expect(row.status.detail).toBe("The plan changed after this was built. Approve the new plan, then build it again.");
    // On the page: the approval is open under the status (never folded as "Updated approval terms"), its yes names the rebuild.
    const html = await page(`/t/${id}`);
    const task = workspaceOf(html).view as Extract<BrowserWorkspace["view"], { kind: "task" }>;
    expect(task.approve?.heading).toBe("The plan changed");
    expect(task.approval?.leads).toBe(true);
    expect(task.approve?.label).toBe("Approve and retry");
    expect(task.approve?.fields["rebuild"]).toBe(String(run));
    expect(task.status?.action).toBeNull();
    const field = (name: string) => task.approve?.fields[name] ?? "";
    expect(approvalIdentity(task.approval)).toBe(task.approval?.key ?? "");
    expect(field("digest")).not.toBe("");
    const yes = await post(`/t/${id}/approve`, { csrf: csrfOf(html), nonce: field("nonce"), digest: field("digest"), token: password, rebuild: String(run) });
    expect(yes.status).toBe(303);
    expect(store.getTask(id)?.state).toBe("queued");
    expect(assignment(id).need ?? null).not.toMatchObject({ key: "replan" });
    store.setTaskState(id, "cancelled", NOW);
  });

  test("replan never outranks an open question, and the store requeues only the exact build under the approved plan", () => {
    const asked = "replanned-asked", run = replanned(asked);
    store.raw().prepare("INSERT INTO decision (run, urgency, state, recap, question, options, recommendation, created_at) VALUES (?, 'blocking', 'open', ?, ?, '[]', 'one', ?)")
      .run(run, "Two commits fit.", "Which commit?", NOW.toISOString());
    expect(assignment(asked).need ?? null).not.toMatchObject({ key: "replan" });
    store.setTaskState(asked, "cancelled", NOW);
    // A scout's report is never built again: no Approve & build again for it.
    const scout = "replanned-scout", report = replanned(scout);
    store.raw().prepare("UPDATE run SET role = 'scout' WHERE id = ?").run(report);
    expect(assignment(scout).need ?? null).not.toMatchObject({ key: "replan" });
    store.setTaskState(scout, "cancelled", NOW);

    const id = "replanned-exact", built = replanned(id);
    const scope = store.getScope(id)!;
    // Not approved yet: the expectation refuses ("moved"), and so does a different build or a different plan.
    expect(store.requeueTask(id, "sam", NOW, { run: built, scopeDigest: scope.digest })).toMatchObject({ ok: false, reason: "moved" });
    expect(approve(store, id, "sam", NOW, scope.digest, password).ok).toBe(true);
    expect(store.requeueTask(id, "sam", NOW, { run: built + 1000, scopeDigest: scope.digest })).toMatchObject({ ok: false, reason: "moved" });
    expect(store.requeueTask(id, "sam", NOW, { run: built, scopeDigest: "f".repeat(32) })).toMatchObject({ ok: false, reason: "moved" });
    expect(store.getTask(id)?.state).toBe("done");
    expect(store.requeueTask(id, "sam", NOW, { run: built, scopeDigest: scope.digest })).toMatchObject({ ok: true, rejectedRun: built });
    store.setTaskState(id, "cancelled", NOW);
  });

  test("Approve & build again approves but never rebuilds a build the page didn't offer", async () => {
    const id = "replanned-moved", run = replanned(id);
    const html = await page(`/t/${id}`);
    const task = workspaceOf(html).view as Extract<BrowserWorkspace["view"], { kind: "task" }>;
    const field = (name: string) => task.approve?.fields[name] ?? "";
    // A forged or stale build number: the yes stands, the task is not requeued.
    const yes = await post(`/t/${id}/approve`, { csrf: csrfOf(html), nonce: field("nonce"), digest: field("digest"), token: password, rebuild: String(run + 1000) });
    expect(yes.status).toBe(200);
    expect(await yes.text()).toMatch(/so it wasn(?:'|&#39;|&#x27;)t built again/);
    expect(store.getTask(id)?.state).toBe("done");
    expect(assignment(id).need).toMatchObject({ key: "rebuild", build: run });
    store.setTaskState(id, "cancelled", NOW);
  });

  test("a lead's question about a task goes out of date once the task moves: its words stay, its buttons go", () => {
    const id = "asked-about";
    const run = built(id, "Pick the release");
    const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000).toISOString();
    // Asked after everything the task did: still current.
    expect(taskMovedSince(store, id, minutes(1))).toBe(false);
    // Asked before its attempt started (or its plan was written): the task moved past it.
    expect(taskMovedSince(store, id, minutes(-1))).toBe(true);
    // A run that merely finishes after the question answers nothing.
    store.raw().prepare("UPDATE run SET finished_at = ? WHERE id = ?").run(minutes(3), run);
    expect(taskMovedSince(store, id, minutes(1))).toBe(false);
    // The plan rewritten after the question: out of date.
    propose(store, { taskId: id, goal: "Pick the newer release", touches: ["src/"], acceptance: [{ id: "c1", statement: "Picked", how: null, evidence: ["changed-path"] }], now: new Date(minutes(2)) });
    expect(taskMovedSince(store, id, minutes(1))).toBe(true);
    expect(taskMovedSince(store, "no-such-task", minutes(1))).toBe(false);
    expect(taskMovedSince(store, id, "not a time")).toBe(false);
    store.setTaskState(id, "cancelled", NOW);
    expect(run).toBeGreaterThan(0);

    const ask = { turn: 7, thread: 1, question: "What should happen with this release check?", options: ["Run the checks again", "Fix the CI failure first"], createdAt: minutes(0) };
    const messages = [{ id: 1, thread: 1, turn: 7, role: "assistant" as const, text: "The check failed.", activity: null, createdAt: minutes(0) }];
    const rows = { messages, proposals: [], decisions: new Map(), pending: null, asks: new Map([[7, ask]]) };
    // (An open question's buttons are posting forms, drawn only inside a console request.)
    const stale = leadBrowserMessages({ ...rows, ask: null, staleAsk: 7 }, null, { task: id, project: null })[0]!.blocks;
    expect(stale.find(one => one.kind === "ask")).toEqual({
      kind: "ask",
      turn: 7,
      question: "What should happen with this release check?",
      options: ["Run the checks again", "Fix the CI failure first"],
      open: false,
      stale: true,
      composerId: "task-message",
      task: id,
      project: null,
    });
  });

  test("on the result itself, the action is never a link back to the same page", async () => {
    // Built to an earlier plan: accepting would leave it stuck. Both pages lead with Build again, in place.
    const stale = assignment("unverified");
    const words = assignmentPresentationOf(stale).taskStatus;
    expect(words).toMatchObject({ headline: "Needs you", sentence: `Build #${runs["unverified"]} was made to an earlier plan. Retry it on the current plan.` });
    expect(stale.primaryAction).toMatchObject({ code: "retry-task", label: "Retry" });
    // Build again is the task's status card itself, at the top of its page: no anchor into Task options.
    expect(assignmentActionHref(stale)).toBe("/t/unverified?version=unverified");
    const result = ({ selected: (workspaceOf(await page(`/t/unverified?tab=result&run=${runs["unverified"]}`)).view as Extract<BrowserWorkspace["view"], { kind: "task" }>).result!.selected }).selected!.panel!;
    expect(result.status?.headline).toBe("Needs you");
    expect(result.need).toMatchObject({ label: "Retry", href: null, rebuild: { action: "/t/unverified/requeue" } });
    expect(result.canRequest).toBe(true);
    const task = workspaceOf(await page("/t/unverified")).view as Extract<BrowserWorkspace["view"], { kind: "task" }>;
    expect(task.rebuild).toEqual({ action: "/t/unverified/requeue", pins: { run: expect.any(Number), digest: expect.stringMatching(/^[a-f0-9]{32}$/) } });
    expect(task.status?.action?.label).toBe("Retry");
    expect(task.status?.action?.href).not.toContain("/review");

    // A result to review leads with Accept, the act this page holds; once accepted, no act here at all (never a link back to the task).
    const here = { ...stale, primaryAction: { ...stale.primaryAction!, code: "open-result" as const } };
    const facts = { humanReview: false, run: runs["unverified"]!, action: "/t/unverified/accept-proof" };
    const review = taskStatusOf({ stage: "needs-you", need: "review-result" });
    expect(needActionOf(here, review, "csrf", "/back", { ...facts, accepted: false }))
      .toMatchObject({ label: "Accept with exception", href: null, accept: { action: "/t/unverified/accept-proof", run: runs["unverified"], note: "Why is this safe to accept?" } });
    expect(needActionOf(here, review, "csrf", "/back", { ...facts, humanReview: true, accepted: false })?.accept?.note).toBeNull();
    expect(needActionOf(here, review, "csrf", "/back", { ...facts, accepted: true })).toBeNull();
    // A verified, current result owes no exception by the completion's own rule: plain Accept, no reason (everyday-9 A5).
    expect(needActionOf(here, review, "csrf", "/back", { ...facts, accepted: false, exception: false })).toMatchObject({ label: "Accept result", accept: { note: null } });
    expect(needActionOf(here, review, "csrf", "/back", { ...facts, accepted: false, exception: true })).toMatchObject({ label: "Accept with exception", accept: { note: "Why is this safe to accept?" } });
    // Whatever else the task page sends the person here for, this page leads with what it can do, never a link back:
    // Accept a check only a person can make, or Build again a result that may run again.
    const other = taskStatusOf({ stage: "needs-you", need: "other" });
    expect(needActionOf(here, other, "csrf", "/back", { ...facts, humanReview: true, accepted: false })).toMatchObject({ label: "Accept result", accept: { note: null } });
    expect(needActionOf(here, other, "csrf", "/back", { ...facts, accepted: false, rebuildable: true })).toMatchObject({ label: "Retry", href: null, rebuild: { action: "/t/unverified/requeue" } });
    // A report that doesn't match its saved changes (a refuted proof): Accept with a reason stays allowed here, never "Open the task".
    expect(needActionOf(here, other, "csrf", "/back", { ...facts, accepted: false, refuted: true })).toMatchObject({ label: "Accept with exception", href: null, accept: { note: "Why is this safe to accept?" } });
    expect(needActionOf(here, other, "csrf", "/back", { ...facts, accepted: false })).toBeNull();

    const rebuilt = await post("/t/unverified/requeue", { csrf: csrfOf(await page("/t/unverified")) });
    expect(rebuilt.status).toBe(303);
    expect(store.getTask("unverified")?.state).toBe("queued");
  });

  test("a build that may still be running is Waiting, never Needs you, and Check again settles nothing", async () => {
    const read = assignment("still-alive");
    const presentation = assignmentPresentationOf(read);
    expect(presentation.taskStatus.headline).toBe("Waiting");
    expect(presentation.taskStatus.sentence).toBe(`Waiting: Toolroll is stopping build #${runs["still-alive"]}.`);
    expect(presentation.status.views).not.toContain("needs-you");
    expect(read.state).not.toBe("needs-decision");
    const index = workIndexPage(store, NOW, { principal: "operator", repos: [REPO] }, { view: "all" }).items.find(one => one.rootId === "still-alive")!;
    expect(index.status.label).toBe("Waiting");
    expect(index.status.views).not.toContain("needs-you");
    expect(index.assignmentState).toBe("working");
    const html = await page("/t/still-alive");
    const refused = await post("/t/still-alive/recheck-stopped", { csrf: csrfOf(html), run: String(runs["still-alive"]) });
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("may still be running");
    expect(store.stopQuiescenceFact(runs["still-alive"]!)?.kind).toBe("alive");
  });

  test("the task list and Catch up lead with the same action", async () => {
    const index = workIndexPage(store, NOW, { principal: "operator", repos: [REPO] }, { view: "needs-you" }).items.find(one => one.rootId === "half-contained")!;
    expect(index.status.label).toBe("Needs you");
    expect(hasInternalWords(index.status.detail)).toBe(false);
    expect(index.primaryAction).toMatchObject({ code: "recheck-stopped", label: "Check again", target: { runId: runs["half-contained"] } });
    expect(browserWorkActionHref(index)).toBe("/t/half-contained#recheck-stopped");
    const workRows = (workspaceOf(await page("/?view=needs-you")).view as Extract<BrowserWorkspace["view"], { kind: "work" }>).list.rows;
    const item = workRows.find(one => one.id === "half-contained")!;
    expect(item.action).toEqual({ label: "Check again", href: "/t/half-contained#recheck-stopped" });
    expect(workRows.some(one => one.id === "still-alive")).toBe(false);
    expect(workRows.some(one => one.id === "spawn-gap")).toBe(false);
    // The saved catch-up shown before the lead is on: the same button under the same sentence.
    const brief = htmlString(leadBriefHtml(assignmentCatchUp(store, NOW, { principal: "operator", repos: [REPO] }, { limit: 8 }, root)));
    expect(brief).toContain(`href="/t/half-contained#recheck-stopped" data-catch-up-action>Check again</a>`);
    expect(brief).not.toContain("Confirm it stopped");
    expect(bannedWordsIn(brief.replace(/<[^>]*>/g, " ")), brief).toEqual([]);
  });

  test("the reconcile pass proves an unrecorded spawn stopped with nobody asked, and the result becomes Ready", async () => {
    const past = new Date(Date.now() - 2 * 60_000).toISOString();
    for (const id of ["spawn-gap", "no-record"]) store.raw().prepare("UPDATE run SET finished_at = ? WHERE id = ?").run(past, runs[id]!);
    const results = await proveFinishedRunsStopped(store, () => new Date());
    for (const id of ["spawn-gap", "no-record"]) {
      expect(results.find(one => one.run === runs[id]), id).toMatchObject({ outcome: "settled" });
      expect(store.stopQuiescenceProblem(runs[id]!), id).toBeNull();
      expect(assignmentPresentationOf(assignment(id)).taskStatus.headline, id).toBe("Ready");
      const ledger = store.raw().prepare("SELECT actor, detail FROM action_ledger WHERE run_id = ? AND action = 'run stop proven automatically'").get(runs[id]!);
      expect(ledger, id).toMatchObject({ actor: "system" });
    }
    expect(store.raw().prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE action LIKE '%by approver%'").get()).toMatchObject({ n: 0 });
  });
});

test("shared dependency notices keep the failure without offering operator actions", () => {
  const once = "design-tokens was cancelled before it finished.";
  expect(needSentence("fix-dependency", once + " Fix or remove it so this one can start.")).toBe(once);
  expect(needSentence("fix-dependency", "design-tokens was cancelled before it finished")).toBe(once);
});

test("a retry names the task's own attempt with the build, as the workbench does", () => {
  expect(WAITS["retry-later"]({ build: 5, attempt: 2, retry: "in 4 minutes" })).toBe("Waiting: Toolroll tries attempt 3 in 4 minutes, after attempt 2 (build #5).");
  // No attempt known: the build alone; no build: the last build.
  expect(WAITS["retry-later"]({ build: 5, retry: "soon" })).toBe("Waiting: Toolroll retries build #5 soon.");
  expect(WAITS["retry-later"]({ retry: "soon" })).toBe("Waiting: Toolroll retries the last build soon.");
});
