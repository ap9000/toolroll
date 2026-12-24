import { cpSync, mkdtempSync, rmSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import { git, useScratch, write } from "./harness.js";
import { openStore, type Store } from "../../src/store.js";
import { addApprover, approve, propose } from "../../src/scope.js";
import { storeEvidence } from "../../src/evidence.js";
import { sealVerificationReceipt } from "../../src/verification-evidence.js";
import { recordRunCheckLevel } from "../../src/check-levels.js";
import { acceptAndCompleteAsOperator, assignmentOf } from "../../src/assignment.js";
import { verifyApproverByPassword, type VerifiedApprover } from "../../src/principal.js";
import { land, LAND_SETTLED, readLanding, type LandAuthority } from "../../src/local-landing.js";
import { run as execRun } from "../../src/exec.js";
import type { Runner } from "../../src/backend.js";
import { tmpdir } from "node:os";

const NOW = new Date("2026-11-25T12:00:00.000Z");
const scratch = useScratch("land");
let store: Store, repo = "", root = "", who: VerifiedApprover, person: LandAuthority, markers = "";
const access = () => ({ repos: [repo] });
// The project folder stands on its own `work` branch (built() leaves it there), so main is unoccupied; the first landing
// names main as its destination.
const options = (extra: { git?: Runner; into?: string } = {}) => ({ root, scratch: scratch(), into: "main", ...extra });
const at = (ref = "main") => git(repo, "rev-parse", ref);

/** A finished, checked build of `id` on branch toolroll/<id>, its commit changing `files`; completed by alex unless `complete` is false. */
function built(id: string, files: Record<string, string>, opts: { complete?: boolean; checked?: boolean } = {}): { head: string; base: string } {
  const base = at();
  const branch = `toolroll/${id}`;
  git(repo, "checkout", "-q", "-b", branch);
  for (const [file, text] of Object.entries(files)) write(join(repo, file), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", `work for ${id}`);
  const head = at("HEAD");
  git(repo, "checkout", "-q", "-B", "work", "main");
  store.createTask({ id, title: id }, NOW);
  const ref = store.refFor("built-in", id).id;
  store.placeTask(ref, repo, {}, NOW);
  const proposed = propose(store, { taskId: id, goal: `Do ${id}`, touches: ["a.txt"], acceptance: [{ id: "c1", statement: "it works", how: null, evidence: ["check"] }], now: NOW });
  if (!approve(store, id, "alex", NOW, proposed.digest, password).ok) throw new Error("approve");
  const authority = store.routeAuthorityFor(ref, "builder");
  if (!authority?.ok) throw new Error("route");
  const runId = store.startRun({ taskRef: ref, leaseId: `l-${id}`, runner: "r", branch, worktree: `/pool/${id}`, route: authority.stamp, now: NOW });
  store.stampRun(runId, { scopeDigest: store.getScope(id)!.digest, baseRevision: base });
  store.recordOutcomeFacts(runId, { headRevision: head, handoff: "Done." });
  store.finishRun(runId, { outcome: "built", committed: true, now: NOW });
  store.setTaskState(id, "done", NOW);
  recordRunCheckLevel(store, { id: runId, taskId: id, repo }, "full", "project", NOW);
  const verdict = opts.checked === false ? "attested" as const : "verified" as const;
  store.saveProofVerdict(runId, verdict, [], NOW, [{ id: "c1", statement: "it works", requiredEvidence: ["check"], state: "pass", detail: [], answered: [{ kind: "check", ref: "true" }], review: null }] as never, verdict);
  storeEvidence(store, root, runId, "terminal-diff", "diff.patch", Buffer.from("diff --git a/a.txt b/a.txt\n"), "git diff (exit 0)", NOW, { captureStatus: "ok" });
  if (opts.checked !== false) {
    storeEvidence(store, root, runId, "check-log", "checks.txt", Buffer.from("1 passed\n"), "true", NOW, { captureStatus: "ok" });
    sealVerificationReceipt(store, root, runId, head, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, NOW);
    store.recordRunCheck(runId, { status: "passed", exitCode: 0, suites: [] }, NOW);
  }
  if (opts.complete !== false) {
    const read = assignmentOf(store, id, NOW, { principal: "operator", repos: [repo] }, root)!.receipt!.digest;
    const done = acceptAndCompleteAsOperator(store, id, { runId, receiptDigest: read, note: opts.checked === false ? "Read it myself" : null }, who, NOW, root);
    if (!done.ok) throw new Error(done.message);
  }
  return { head, base };
}
let password = "";

// Only the initial repository and installation are common. Every attack gets its own
// copy, project path, login proof, build and evidence.
let template: string;
beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "land-template-"));
  const project = join(template, "project");
  mkdirSync(project);
  git(project, "init", "-q", "-b", "main");
  // No background maintenance: the template is copied file by file, and Git's lock can vanish mid-copy.
  git(project, "config", "maintenance.auto", "false");
  write(join(project, "a.txt"), "one\n");
  git(project, "add", "-A");
  git(project, "commit", "-qm", "initial");
  const initial = openStore(join(template, "orders.db"));
  try {
    const alex = addApprover(initial, "alex", NOW);
    if (!alex.ok) throw new Error("alex");
    password = alex.token;
    for (const phase of ["build", "plan", "review"] as const) initial.setPhaseConfig("installation", phase, "claude", "sonnet", "test", NOW);
  } finally { initial.close(); }
});
afterAll(() => rmSync(template, { recursive: true, force: true }));

beforeEach(() => {
  const dir = scratch();
  markers = join(dir, "markers");
  mkdirSync(markers);
  root = join(dir, "evidence");
  repo = join(dir, "project");
  cpSync(template, dir, { recursive: true });
  store = openStore(join(dir, "orders.db"));
  store.setVerifyCommand({ repo, command: "true", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
  const proved = verifyApproverByPassword(store, "alex", password, [repo]);
  if (!proved.ok) throw new Error("alex password");
  who = proved.who;
  person = { kind: "person", who };
});
afterEach(() => store.close());

/** Read the plan and land exactly it. */
async function landNow(id: string, extra: { git?: Runner; undo?: boolean; authority?: LandAuthority } = {}) {
  const read = await readLanding(store, id, access(), NOW, { ...options(extra), ...(extra.undo ? { undo: true } : {}) });
  if (!read.ok || !("plan" in read)) return { read, landed: null };
  const landed = await land(store, id, { key: read.plan.key, into: "main", ...(extra.undo ? { undo: true } : {}) }, extra.authority ?? person, access(), NOW, options(extra));
  return { read, landed };
}
const plain = (path: string) => readFileSync(path, "utf8");
const settles = () => Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action = ?").get(LAND_SETTLED)!["n"]);
/** A runner that does `before` once, right before the `nth` git call naming `verb`. */
const racing = (verb: string, before: () => void, nth = 1): Runner => {
  let seen = 0;
  return (file, args, opts) => {
    if (args.includes(verb) && ++seen === nth) before();
    return execRun(file, args, opts);
  };
};


/** Move the project to a folder named `name` (Toolroll's records follow), with a fresh password proof for it. */
const moveProjectTo = (name: string) => {
  const moved = join(scratch(), name);
  renameSync(repo, moved);
  repo = moved;
  store.setVerifyCommand({ repo, command: "true", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
  const proved = verifyApproverByPassword(store, "alex", password, [repo]);
  if (!proved.ok) throw new Error("alex password");
  who = proved.who;
  person = { kind: "person", who };
};

function reopenStore() { store = openStore(join(scratch(), "orders.db")); }

export { NOW, scratch, store, repo, root, person, markers, access, options, at, built, password, landNow, plain, settles, racing, moveProjectTo, reopenStore };
