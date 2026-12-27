/** Compatibility facade for legacy Codex-coding catalog, handoff, and update mechanics (zero-cycle: no runtime import of providers/fence). */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { currentBootId, provenDeadByBootChange } from "../boot-identity.js";
import { containerEmptiness } from "../container-state.js";
import { parseCodingHandoffReceipt, type CodingHandoffReceipt } from "../contracts/coding-handoff.js";
import { run } from "../exec.js";
import { isRecord } from "../is-record.js";
import { isThisMachine } from "../machine-identity.js";
import { BRANCH_PREFIXES, taskBranch } from "../names.js";
import { readPreparedEvidence } from "../prepared-evidence.js";
import { processMayBeAlive } from "../process-liveness.js";
import { KNOWLEDGE_GUIDANCE, selectProjectKnowledge } from "../project-knowledge.js";
import { acceptedIdentities, identityMatches, learningIdentity, learningSha } from "../project-learning.js";
import { materializeProjectSkills, PROJECT_SKILLS_GUIDANCE, PROJECT_SKILLS_READ, selectProjectSkills } from "../project-skills.js";
import { PROOF_LIMITS } from "../proof.js";
import { fileTaskProposal } from "../proposal.js";
import { parseAcceptanceCriteria, proposeGuarded } from "../scope.js";
import type { SkillsManifest } from "../skills-manifest.js";
import { sqliteRuntime } from "../sqlite-runtime.js";
import type { Database, Store } from "../store.js";
import { validateTaskText } from "../task-text.js";
import { checkoutGit, checkoutGitSync, noLazyFetch, viewedGitSync } from "../teardown-git.js";
import { updateAdmissionPaused } from "../update-gate.js";
import type { CodingPermissions } from "./fence.js";
import type { GuardPaths } from "../toolroll-guard.js";
import type { CodingCustody, CodingProvider, CodingProviderEvent } from "./providers.js";

export type { CodingHandoffReceipt } from "../contracts/coding-handoff.js";
export type { CodingPermissions } from "./fence.js";

const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const nowIso = () => new Date().toISOString();
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const KEY_RE = /^[a-zA-Z0-9_-]{16,100}$/, SHA_RE = /^[a-f0-9]{40}$/;

function connectExistingCatalog(file: string, readOnly: boolean, tables: readonly string[], incompleteMsg: string, requireOwner = false): DatabaseSync {
  if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw Error("The coding catalog is linked or not a regular database. No app was replaced.");
  const db = new (sqliteRuntime().DatabaseSync)(file, { readOnly });
  try {
    db.exec(`PRAGMA busy_timeout=${requireOwner ? 1000 : 3000}`);
    for (const t of tables) if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)) throw Error(incompleteMsg);
    if (requireOwner && !db.prepare("SELECT 1 FROM coding_owner WHERE singleton=1").get()) throw Error("The coding catalog has no process ownership record. Preserve it and resolve its state before updating.");
    return db;
  } catch (e) { db.close(); throw e; }
}

// 1. Coding Update Catalog & Stale-Owner Recovery
const GATE_PREFIX = "so_coding_update_", PAUSED_MSG = "Toolroll is updating. Current work can finish; new coding work will resume after the update.";
const UPDATE_TABLES = ["coding_owner", "coding_session", "coding_item", "coding_request", "coding_submission"] as const;
const ACTIVE_SESSION_SQL = "json_extract(document,'$.status') IN ('starting','working','needs-input','stopping','uncertain') OR json_extract(document,'$.turnId') IS NOT NULL";
const ACTIVE_SUBMISSION_SQL = "status IN ('preparing','pending','uncertain')";

export const codingCatalogPath = (orders: Database): string | null => { const f = orders.prepare("PRAGMA database_list").all().find(r => r["name"] === "main")?.["file"]; return typeof f === "string" && f !== "" ? `${f}.coding.sqlite` : null; };
export function codingCatalogExists(file: string): boolean { try { lstatSync(file); return true; } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; } }
function withCatalog<T>(orders: Database, absent: T, readOnly: boolean, action: (db: DatabaseSync) => T): T {
  const file = codingCatalogPath(orders); if (file === null || !codingCatalogExists(file)) return absent;
  const db = connectExistingCatalog(file, readOnly, UPDATE_TABLES, "The coding catalog is incomplete. Preserve it and resolve its state before updating.", true);
  try { return action(db); } finally { db.close(); }
}
function changeGate(db: DatabaseSync, id: string, install: boolean): void {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid coding update identity.");
  const refusal = `SELECT RAISE(ABORT, '${PAUSED_MSG} [${id}]');`, wanted = [`CREATE TRIGGER ${GATE_PREFIX}session BEFORE INSERT ON coding_session WHEN NOT EXISTS (SELECT 1 FROM coding_session WHERE id=NEW.id) BEGIN ${refusal} END`, `CREATE TRIGGER ${GATE_PREFIX}submission BEFORE INSERT ON coding_submission BEGIN ${refusal} END`];
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_coding_update_*' ORDER BY name").all();
    if (rows.some(r => !wanted.includes(String(r["sql"]))) || (rows.length > 0 && rows.length !== wanted.length)) throw Error("Another or unrecognized update owns coding admission. Its gate was preserved.");
    if (install && rows.length === 0) for (const sql of wanted) db.exec(sql);
    if (!install) for (const r of rows) db.exec(`DROP TRIGGER "${String(r["name"])}"`);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}
export const installCodingUpdateGate = (orders: Database, id: string) => withCatalog(orders, undefined, false, db => changeGate(db, id, true));
export const removeCodingUpdateGate = (orders: Database, id: string) => withCatalog(orders, undefined, false, db => changeGate(db, id, false));
export const activeCodingUpdateWork = (orders: Database): { coding: number; codingDeliveries: number } => withCatalog(orders, { coding: 0, codingDeliveries: 0 }, true, db => ({
  coding: Number(db.prepare(`SELECT count(*) n FROM coding_session WHERE ${ACTIVE_SESSION_SQL}`).get()?.["n"]),
  codingDeliveries: Number(db.prepare(`SELECT count(*) n FROM coding_submission WHERE ${ACTIVE_SUBMISSION_SQL}`).get()?.["n"]),
}));
export const assertCodingUpdateStopped = (orders: Database) => withCatalog(orders, undefined, true, db => {
  const o = db.prepare("SELECT token,pid,native_pid,clean FROM coding_owner WHERE singleton=1").get();
  if (!o || o["clean"] !== 1 || o["token"] !== "" || o["pid"] !== 0 || o["native_pid"] !== null) throw Error("The coding server has not verified agent and tool shutdown. No app was replaced.");
});
export type ReleasedCodingOwner = { pid: number; nativePid: number | null };
export function releaseStaleCodingOwner(orders: Database, stoppedPids: readonly number[], alive: (pid: number, group: boolean) => boolean = processMayBeAlive): ReleasedCodingOwner | null {
  return withCatalog(orders, null, false, db => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const owner = db.prepare("SELECT token,pid,native_pid,clean FROM coding_owner WHERE singleton=1").get()!;
      const pid = Number(owner["pid"]), nativePid = owner["native_pid"] === null ? null : Number(owner["native_pid"]);
      if (owner["token"] === "" && pid === 0 && nativePid === null && owner["clean"] === 1) { db.exec("ROLLBACK"); return null; }
      const refuse = (why: string): never => { throw Error(`The coding server has not verified agent and tool shutdown (${why}). No app was replaced.`); };
      if (owner["token"] === "" || !Number.isSafeInteger(pid) || pid <= 0) refuse("its saved record needs a recovery check");
      if (!stoppedPids.includes(pid)) refuse(`process ${pid} is not one this update stopped`);
      if (alive(pid, false)) refuse(`process ${pid} is still running`);
      if (nativePid !== null && alive(nativePid, true)) refuse(`the agent process ${nativePid} is still running`);
      const custody = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='coding_custody'").get() ? db.prepare("SELECT payload FROM coding_custody WHERE singleton=1").get() : undefined;
      if (custody) {
        let c: { pid?: unknown; group?: unknown; descendants?: unknown; observationUnknown?: unknown; container?: unknown; host?: unknown; machineId?: unknown };
        try { c = JSON.parse(String(custody["payload"])); } catch { c = {}; }
        const procs = Array.isArray(c.descendants) ? (c.descendants as { pid: unknown; group: unknown }[]) : null;
        if (typeof c.host !== "string" || (c.machineId !== undefined && c.machineId !== null && typeof c.machineId !== "string") || !isThisMachine({ host: c.host, machineId: (c.machineId ?? null) as string | null }) || c.container || c.observationUnknown !== false || procs === null) refuse("the agent's tool processes could not be accounted for");
        for (const one of [...(c.pid === null ? [] : [{ pid: c.pid, group: c.group }]), ...procs!]) {
          if (!Number.isSafeInteger(one.pid) || Number(one.pid) <= 0) refuse("the agent's tool processes could not be accounted for");
          if (alive(Number(one.pid), one.group === true)) refuse(`the agent's process ${String(one.pid)} is still running`);
        }
      }
      const sessions = Number(db.prepare(`SELECT count(*) n FROM coding_session WHERE ${ACTIVE_SESSION_SQL}`).get()?.["n"]), deliveries = Number(db.prepare(`SELECT count(*) n FROM coding_submission WHERE ${ACTIVE_SUBMISSION_SQL}`).get()?.["n"]);
      if (sessions > 0 || deliveries > 0) refuse(`${sessions} coding session(s) and ${deliveries} unconfirmed message(s) were still active`);
      db.prepare("UPDATE coding_owner SET token='',pid=0,native_pid=NULL,clean=1 WHERE singleton=1 AND token=?").run(owner["token"] as string);
      db.exec("COMMIT"); return { pid, nativePid };
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  });
}
function catalogSnapshot(db: DatabaseSync): string {
  const data: Record<string, unknown> = {};
  for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) { const n = String(r["name"]); data[n] = db.prepare(`SELECT * FROM "${n.replaceAll('"', '""')}" ORDER BY rowid`).all(); }
  return sha256(JSON.stringify(data));
}
export async function backupCodingCatalog(sourceFile: string, target: string, updateId: string): Promise<void> {
  const openUpdateDb = (file: string, ro: boolean) => connectExistingCatalog(file, ro, UPDATE_TABLES, "The coding catalog is incomplete. Preserve it and resolve its state before updating.", true);
  const reservation = openUpdateDb(sourceFile, false);
  try {
    reservation.exec("BEGIN IMMEDIATE");
    const source = openUpdateDb(sourceFile, true); let before: string;
    try { before = catalogSnapshot(source); await sqliteRuntime().backup(source, target); } finally { source.close(); }
    chmodSync(target, 0o600);
    const copied = openUpdateDb(target, false);
    try {
      if (copied.prepare("PRAGMA integrity_check").get()?.["integrity_check"] !== "ok" || copied.prepare("PRAGMA foreign_key_check").all().length !== 0 || catalogSnapshot(copied) !== before) throw Error("Coding catalog backup verification failed. The installed app is unchanged.");
      changeGate(copied, updateId, false);
    } finally { copied.close(); }
    reservation.exec("COMMIT"); const fd = openSync(target, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
  } finally { reservation.close(); }
}

// 2. Coding Handoff Receipts & Review Filing
const HANDOFF_PREFIX = "coding:", HANDOFF_EXCLUSIONS = "Verify the saved candidate only. Further code changes need a new review task.";
const HANDOFF_SCHEMA = `CREATE TABLE IF NOT EXISTS coding_handoff (id TEXT PRIMARY KEY, payload TEXT NOT NULL, sha TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS coding_handoff_scope (id TEXT PRIMARY KEY REFERENCES coding_handoff(id), payload TEXT NOT NULL, sha TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS coding_handoff_no_update BEFORE UPDATE ON coding_handoff BEGIN SELECT RAISE(ABORT,'Coding handoff receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS coding_handoff_no_delete BEFORE DELETE ON coding_handoff BEGIN SELECT RAISE(ABORT,'Coding handoff receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS coding_handoff_scope_no_update BEFORE UPDATE ON coding_handoff_scope BEGIN SELECT RAISE(ABORT,'Coding handoff seals are immutable'); END;
CREATE TRIGGER IF NOT EXISTS coding_handoff_scope_no_delete BEFORE DELETE ON coding_handoff_scope BEGIN SELECT RAISE(ABORT,'Coding handoff seals are immutable'); END;`;
export type CodingHandoffPreview = Pick<CodingHandoffReceipt, "sessionId" | "repo" | "base" | "candidate" | "title" | "originalPrompt" | "changedPaths">;
export type CodingHandoffInput = { sessionId: string; repo: string; base: string; candidate: string; title: string; goal: string; acceptance: unknown; actor: string };
type Handoff = { taskId: string; scopeDigest: string; receipt: CodingHandoffReceipt };

function handoffCatalog(store: Store, readOnly: boolean): DatabaseSync {
  const path = codingCatalogPath(store.handle); if (path === null) throw Error("This installation has no saved coding catalog.");
  try { const st = lstatSync(path); if (!st.isFile() || st.isSymbolicLink()) throw Error("Not a regular catalog."); } catch { throw Error("The coding catalog is missing or linked. Preserve the session and restore its catalog."); }
  const db = connectExistingCatalog(path, readOnly, ["coding_session", "coding_item", "coding_submission", "coding_request"], "The coding catalog is incomplete.");
  if (!readOnly) db.exec(HANDOFF_SCHEMA);
  return db;
}
const handoffGit = (repo: string, args: string[]): string => { try { return checkoutGitSync(repo, ["--no-replace-objects", ...noLazyFetch(), ...args]).trimEnd(); } catch { throw Error("The committed coding result could not be verified in Git. Check the project and try again."); } };
export function branchHead(repo: string, branch: string): string | null {
  let ran: { status: number | null; stdout: string };
  try { ran = viewedGitSync(repo, ["--no-replace-objects", ...noLazyFetch(), "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { timeoutMs: 30_000 }); } catch { throw Error("The review branch could not be inspected."); }
  if (ran.status === 1) return null;
  const head = ran.stdout.trim();
  if (ran.status !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head)) throw Error("The review branch could not be inspected.");
  return head;
}
function handoffActorGeneration(store: Store, actor: string, repo: string): number {
  const account = store.accountOf(actor);
  if (!store.schemaCurrent() || !account || !store.isInstanceOperator(actor) || !store.accountCanAccess(actor, repo)) throw Error("An installation operator must review this coding result.");
  if (updateAdmissionPaused(store.handle)) throw Error("Toolroll is updating. Create the review task after the update finishes.");
  return account.generation;
}
function previewHandoff(db: DatabaseSync, store: Store, sessionId: string, actor: string): CodingHandoffPreview {
  if (!/^[a-f0-9]{32}$/.test(sessionId)) throw Error("Choose a saved coding session.");
  const row = db.prepare("SELECT owner,generation,repo,document FROM coding_session WHERE id=?").get(sessionId);
  if (!row || row["owner"] !== actor) throw Error("This coding session is not available to your account.");
  const session = parseCodingSessionDocument(String(row["document"])), generation = handoffActorGeneration(store, actor, String(row["repo"]));
  if (row["generation"] !== generation || session.id !== sessionId || session.owner !== actor || session.generation !== generation || session.repo !== row["repo"]) throw Error("The coding session no longer matches your account or project.");
  if (!["ready", "interrupted", "failed"].includes(session.status) || session.turnId !== null || session.deliveryReviewRequired || db.prepare(`SELECT 1 FROM coding_submission WHERE session=? AND ${ACTIVE_SUBMISSION_SQL}`).get(sessionId) || db.prepare("SELECT 1 FROM coding_request WHERE session=? AND status='pending'").get(sessionId)) throw Error("Finish the current coding action and resolve uncertain delivery before creating a review task.");
  if (!SHA_RE.test(session.base)) throw Error("The coding session has no exact starting commit.");
  learningIdentity(session.repo);
  if (handoffGit(session.worktree, ["symbolic-ref", "--short", "HEAD"]) !== session.branch || realpathSync(handoffGit(session.worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"])) !== realpathSync(handoffGit(session.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))) throw Error("The coding checkout no longer matches its saved project and branch.");
  if (handoffGit(session.worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]) !== "") throw Error("Commit the coding changes before creating a review task. Uncommitted work stays in the coding session.");
  const candidate = handoffGit(session.worktree, ["rev-parse", "--verify", "HEAD^{commit}"]); if (!SHA_RE.test(candidate)) throw Error("The coding result has no exact commit.");
  handoffGit(session.repo, ["merge-base", "--is-ancestor", session.base, candidate]);
  const changedPaths = handoffGit(session.repo, ["diff", "--name-only", "--no-renames", "-z", session.base, candidate]).split("\0").filter(Boolean);
  if (!changedPaths.length) throw Error("There are no committed changes to review.");
  if (changedPaths.length > PROOF_LIMITS.changed || changedPaths.some(p => Buffer.byteLength(p) > PROOF_LIMITS.changedPath || /[\x00-\x1f\x7f]/.test(p))) throw Error("The complete coding change exceeds the current evidence limits. Split it into explicitly scoped changes before review.");
  const first = db.prepare("SELECT payload FROM coding_item WHERE session=? AND json_extract(payload,'$.type')='userMessage' ORDER BY position LIMIT 1").get(sessionId);
  const originalPrompt: unknown = first ? JSON.parse(String(first["payload"])).text : null;
  if (typeof originalPrompt !== "string" || !originalPrompt.trim()) throw Error("The session’s original request is unavailable. Restore its conversation before creating a review task.");
  return { sessionId, repo: session.repo, base: session.base, candidate, title: session.title, originalPrompt, changedPaths };
}
export function codingHandoffPreview(store: Store, input: { sessionId: string; actor: string }): CodingHandoffPreview { const db = handoffCatalog(store, true); try { return previewHandoff(db, store, input.sessionId, input.actor); } finally { db.close(); } }
const makeReceipt = (terms: Omit<CodingHandoffReceipt, "id" | "taskId" | "branch">): CodingHandoffReceipt => { const id = learningSha(JSON.stringify(terms)).slice(0, 32), taskId = `coding-review-${id}`; return { ...terms, id, taskId, branch: taskBranch(taskId) }; };
export function parseReceipt(row: Record<string, unknown>): CodingHandoffReceipt {
  const payload = String(row["payload"]); if (learningSha(payload) !== row["sha"]) throw Error("The coding handoff receipt could not be verified.");
  const read = parseCodingHandoffReceipt(payload); if (!read.ok) throw Error(`The coding handoff receipt could not be read: ${read.issues.map(i => i.line).join("; ")}`);
  const receipt = read.value, { id, taskId, branch, ...terms } = receipt, expected = makeReceipt(terms);
  if (row["id"] !== id || id !== expected.id || taskId !== expected.taskId || !BRANCH_PREFIXES.some(p => branch === `${p}${taskId}`) || !SHA_RE.test(receipt.base) || !SHA_RE.test(receipt.candidate)) throw Error("The coding handoff receipt identity could not be verified.");
  return receipt;
}
export const sealPayload = (receipt: CodingHandoffReceipt, scopeDigest: string) => JSON.stringify({ version: 1, id: receipt.id, receiptSha256: learningSha(JSON.stringify(receipt)), scopeDigest });
function verifySeal(db: DatabaseSync, receipt: CodingHandoffReceipt, digest: string): void {
  const seal = db.prepare("SELECT payload,sha FROM coding_handoff_scope WHERE id=?").get(receipt.id);
  if (!seal || seal["payload"] !== sealPayload(receipt, digest) || learningSha(String(seal["payload"])) !== seal["sha"]) throw Error("The coding review scope changed or its saved receipt is missing. Create a new review task for the current terms.");
}
export function readCodingHandoff(store: Store, taskId: string): Handoff | null {
  const provenance = store.filedViaOf(taskId); if (!provenance?.startsWith(HANDOFF_PREFIX)) return null;
  if (!/^coding:[a-f0-9]{32}$/.test(provenance)) throw Error("The coding handoff identity is invalid.");
  const db = handoffCatalog(store, true);
  try {
    const row = db.prepare("SELECT * FROM coding_handoff WHERE id=?").get(provenance.slice(HANDOFF_PREFIX.length)); if (!row) throw Error("The coding handoff receipt is missing. Restore it before review.");
    const receipt = parseReceipt(row), scope = store.getScope(taskId), ref = store.lookupRef(taskId);
    if (receipt.taskId !== taskId || ref?.repo !== receipt.repo || !acceptedIdentities(store, receipt.repo).has(receipt.identity) || !scope || scope.termsProblem != null || scope.candidate !== receipt.candidate) throw Error("The coding review no longer matches its saved project, candidate or scope.");
    verifySeal(db, receipt, scope.digest); return { taskId, scopeDigest: scope.digest, receipt };
  } finally { db.close(); }
}
export function createCodingHandoff(store: Store, input: CodingHandoffInput): Handoff {
  const invalid = validateTaskText({ title: input.title, goal: input.goal }); if (invalid) throw Error(invalid.message);
  if (!input.goal.trim()) throw Error("Describe what this result should achieve.");
  const parsed = parseAcceptanceCriteria(input.acceptance); if (parsed.problems.length || !parsed.criteria.length) throw Error(parsed.problems.map(p => p.message).join(" ") || "Add at least one acceptance criterion.");
  const db = handoffCatalog(store, false);
  try {
    const shown = previewHandoff(db, store, input.sessionId, input.actor);
    if (shown.repo !== input.repo || shown.base !== input.base || shown.candidate !== input.candidate) throw Error("The coding result changed. Review the current committed result before creating its task.");
    if (parsed.criteria.some(c => c.evidence.includes("screenshot"))) readPreparedEvidence(shown.repo, shown.candidate, true);
    const receipt = makeReceipt({ ...shown, version: 1, identity: learningIdentity(input.repo), actor: input.actor, generation: handoffActorGeneration(store, input.actor, input.repo), title: input.title.trim(), goal: input.goal.trim(), acceptance: parsed.criteria, outOfScope: HANDOFF_EXCLUSIONS });
    const payload = JSON.stringify(receipt), sha = learningSha(payload), before = branchHead(input.repo, receipt.branch);
    db.exec("BEGIN IMMEDIATE"); let reserved = false;
    try {
      const prior = db.prepare("SELECT * FROM coding_handoff WHERE id=?").get(receipt.id);
      if (prior) { if (JSON.stringify(parseReceipt(prior)) !== payload) throw Error("This coding handoff conflicts with its saved receipt."); reserved = true; }
      else { if (store.lookupRef(receipt.taskId) || before !== null) throw Error("The review task or branch already exists. It has been preserved."); db.prepare("INSERT INTO coding_handoff VALUES(?,?,?,?)").run(receipt.id, payload, sha, nowIso()); }
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    if (store.lookupRef(receipt.taskId)) {
      const existing = readCodingHandoff(store, receipt.taskId); if (!reserved || !existing || JSON.stringify(existing.receipt) !== payload) throw Error("This task belongs to another handoff. It has been preserved.");
      const head = branchHead(input.repo, receipt.branch); if (head === null) throw Error("The saved review branch is missing. Restore it before continuing.");
      verifyCodingHandoffBase(store, { taskId: receipt.taskId, taskRef: store.lookupRef(receipt.taskId)!.id, repo: receipt.repo, branch: receipt.branch, head });
      return existing;
    }
    const current = branchHead(input.repo, receipt.branch), refMessage = `Toolroll coding handoff ${sha}`;
    if (current === null) handoffGit(input.repo, ["update-ref", "--create-reflog", "-m", refMessage, `refs/heads/${receipt.branch}`, input.base, "0".repeat(40)]);
    else if (!reserved || current !== input.base || handoffGit(input.repo, ["reflog", "show", "-1", "--format=%gs", `refs/heads/${receipt.branch}`]) !== refMessage) throw Error("The reserved review branch changed. It has been preserved; create a new handoff.");
    if (handoffGit(input.repo, ["worktree", "list", "--porcelain"]).split("\n").includes(`branch refs/heads/${receipt.branch}`)) throw Error("The review branch is already checked out. Its work has been preserved.");
    if (branchHead(input.repo, receipt.branch) !== shown.base) throw Error("The review branch moved before filing. Its work has been preserved.");
    return store.transact(() => {
      if (handoffActorGeneration(store, input.actor, input.repo) !== receipt.generation) throw Error("Your account changed. Sign in again.");
      const made = fileTaskProposal(store, { id: receipt.taskId, title: receipt.title, repo: receipt.repo, goal: receipt.goal, outOfScope: receipt.outOfScope, acceptance: receipt.acceptance, filedVia: HANDOFF_PREFIX + receipt.id, filedBy: { name: input.actor, kind: "person" as const }, planning: "skip", admittedRepos: [receipt.repo] }, new Date());
      if (!made.ok) throw Error(made.message);
      const ref = store.lookupRef(made.id)!, proposed = proposeGuarded(store, { taskId: made.id, author: input.actor, taskRef: ref.id, sawDigest: store.getScope(made.id)!.digest, goal: receipt.goal, outOfScope: receipt.outOfScope, acceptance: receipt.acceptance, candidate: receipt.candidate, now: new Date() });
      if (!proposed.ok) throw Error(proposed.message || "The prepared review scope could not be saved.");
      const seal = sealPayload(receipt, proposed.scope.digest);
      if (db.prepare("SELECT 1 FROM coding_handoff_scope WHERE id=?").get(receipt.id)) verifySeal(db, receipt, proposed.scope.digest);
      else db.prepare("INSERT INTO coding_handoff_scope VALUES(?,?,?)").run(receipt.id, seal, learningSha(seal));
      return { taskId: made.id, scopeDigest: proposed.scope.digest, receipt };
    });
  } finally { db.close(); }
}
export function verifyCodingHandoffBase(store: Store, input: { taskId: string; taskRef: number; repo: string; branch: string; head: string }): void {
  const handoff = readCodingHandoff(store, input.taskId); if (!handoff) return;
  const { receipt } = handoff;
  if (store.lookupRef(input.taskId)?.id !== input.taskRef || input.repo !== receipt.repo || input.branch !== receipt.branch) throw Error("The coding review is assigned to a different task, project or branch.");
  const pinned = store.firstBuilderBase(input.taskRef, input.branch);
  if (!SHA_RE.test(input.head) || (pinned ?? input.head) !== receipt.base) throw Error("The review branch no longer starts at the coding session’s original commit. Its work has been preserved; create a new review task.");
  if (pinned !== null) handoffGit(receipt.repo, ["merge-base", "--is-ancestor", receipt.base, input.head]);
}

// 3. Coding Workspace & Context
export type CodingStatus = "starting" | "ready" | "working" | "needs-input" | "stopping" | "interrupted" | "failed" | "uncertain" | "closed";
export type CodingContextMetadata = { version: 1; repo: string; identity: string; baseRevision: string; knowledge: { revision: number; selectionSha256: string; references: { id: string; title: string; path: string | null; sourceSha: string | null; sourceRevision: string | null }[]; omitted: { title: string; reason: string }[] }; skills: { revision: number; packages: { name: string; sha256: string; skillFile: string }[] }; directory: string | null; files: { path: string; sha256: string }[] };
export type CodingContext = { version: 1; text: string; metadata: CodingContextMetadata; sha256: string };
export type CodingSession = { id: string; owner: string; generation: number; repo: string; title: string; provider: "codex"; model: string | null; branch: string; base: string; worktree: string; nativeThreadId: string | null; turnId: string | null; status: CodingStatus; error: string | null; createdAt: string; updatedAt: string; deliveryReviewRequired?: boolean; initialRequest?: { requestId: string; prompt: string }; context?: CodingContext };
export type CodingItem = { id: string; type: string; text: string; status: string | null; clientId?: string };
export type CodingQuestion = { id: string; header: string; question: string; options: { label: string; description: string }[] };
export type CodingRequest = { id: string; kind: "command" | "files" | "questions"; method: string; title: string; detail: string; questions: CodingQuestion[] };
export type CodingSnapshot = { session: CodingSession; items: CodingItem[]; requests: CodingRequest[]; revision: number };
export type CodingChanges = { head: string; status: string; diff: string; truncated: boolean };
export type CodingActor = { name: string; generation: number };
export type CodingDelivery = "rejected" | "pending" | "unknown";
export type CodingCommandReceipt = { status: "accepted" | "pending" | "rejected" | "uncertain"; sessionId: string | null; message: string | null };
export class CodingActionError extends Error { constructor(message: string, readonly delivery: CodingDelivery, readonly sessionId?: string) { super(message); this.name = "CodingActionError"; } }
export class CodingStateConflictError extends CodingActionError { constructor(id: string) { super("This session changed. Inspect its latest activity before acting again.", "rejected", id); } }

function freezeDeep<T>(value: T): T { if (value !== null && typeof value === "object" && !Object.isFrozen(value)) { for (const c of Object.values(value)) freezeDeep(c); Object.freeze(value); } return value; }
const contextDigest = (text: string, metadata: CodingContextMetadata) => learningSha(JSON.stringify({ text, metadata }));
export function prepareCodingContext(store: Store, args: { repo: string; actor: string; baseRevision: string; prompt: string; root: string }): CodingContext {
  const captured = store.transact(() => ({ identity: learningIdentity(args.repo), knowledge: selectProjectKnowledge(store, { repo: args.repo, actor: args.actor, query: args.prompt, baseRevision: args.baseRevision }), skills: selectProjectSkills(store, args.repo, args.actor) }));
  let existing = resolve(args.root); const suffix: string[] = [];
  while (!existsSync(existing)) { suffix.unshift(basename(existing)); existing = dirname(existing); }
  if (!statSync(existing).isDirectory()) throw Error("Choose a directory for managed coding context.");
  const root = resolve(realpathSync(existing), ...suffix), fromRepo = relative(args.repo, root);
  if (!fromRepo || (!fromRepo.startsWith(".." + sep) && !isAbsolute(fromRepo) && fromRepo !== "..")) throw Error("Store managed coding context outside the project worktree.");
  const supplied = materializeProjectSkills(captured.skills, root, "coding"), directory = supplied.directory === null ? null : realpathSync(supplied.directory), parts: string[] = [];
  if (captured.knowledge.revision > 0) parts.push(KNOWLEDGE_GUIDANCE, JSON.stringify(captured.knowledge));
  if (supplied.catalog.length) parts.push("Project skills supplied for this coding session. " + PROJECT_SKILLS_GUIDANCE + PROJECT_SKILLS_READ, JSON.stringify(supplied.catalog));
  const text = parts.length ? "\nToolroll project context, frozen when this coding session started. Native repository and home instructions, tools, and MCP configuration still apply.\n" + parts.join("\n") + "\n" : "";
  const metadata: CodingContextMetadata = { version: 1, repo: args.repo, identity: captured.identity, baseRevision: args.baseRevision,
    knowledge: { revision: captured.knowledge.revision, selectionSha256: learningSha(JSON.stringify(captured.knowledge)), references: captured.knowledge.references.map(({ id, title, path, sourceSha, sourceRevision }) => ({ id, title, path, sourceSha, sourceRevision })), omitted: captured.knowledge.omitted },
    skills: { revision: captured.skills.revision, packages: supplied.catalog.map(s => ({ name: s.name, sha256: s.version, skillFile: s.skillFile })) },
    directory, files: captured.skills.packages.flatMap(s => s.files.map(f => ({ path: `${s.name}/${f.path}`, sha256: sha256(Buffer.from(f.base64, "base64")) }))) };
  return freezeDeep({ version: 1 as const, text, metadata, sha256: contextDigest(text, metadata) });
}
export function verifyCodingContext(context: CodingContext, repo: string, baseRevision: string): void {
  if (context.metadata.version !== 1 || context.metadata.repo !== repo || context.metadata.baseRevision !== baseRevision || !identityMatches(repo, context.metadata.identity) || context.sha256 !== contextDigest(context.text, context.metadata)) throw Error("The coding session context could not be verified.");
  if (context.metadata.files.length && context.metadata.directory === null) throw Error("The coding session skill files are unavailable.");
  try { for (const f of context.metadata.files) { const p = join(context.metadata.directory!, f.path); if (f.path.split("/").some(seg => !seg || seg === "." || seg === "..") || isAbsolute(f.path) || realpathSync(p) !== p || !statSync(p).isFile() || sha256(readFileSync(p)) !== f.sha256) throw Error("Changed skill file."); } }
  catch (cause) { throw Error("A coding session skill file changed or is unavailable.", { cause }); }
}
export function parseCodingSessionDocument(document: string): CodingSession {
  let body: unknown; try { body = JSON.parse(document); } catch { throw Error("A saved coding session could not be read: payload: not JSON"); }
  if (!isRecord(body)) throw Error("A saved coding session could not be read: payload: invalid");
  if (typeof body["version"] === "number" && body["version"] > 1) throw Error("A saved coding session could not be read: version: made by a newer Toolroll");
  const { version: _v, ...session } = body; return session as CodingSession;
}

type CodingWorkspaceOptions = { database: string; worktreeRoot: string; permissions: (input: { repo: string; worktree: string; skills?: SkillsManifest | null }) => CodingPermissions | Promise<CodingPermissions>; provider?: (options: { guard?: GuardPaths }) => CodingProvider; skillsManifest?: (context: CodingContext | undefined) => SkillsManifest | null; admissionPaused?: () => boolean; authorize?: (actor: CodingActor, repo: string) => boolean; context?: (input: { repo: string; actor: string; baseRevision: string; prompt: string }) => CodingContext };
const CODING_INSTRUCTIONS = "Work in this dedicated project checkout. Keep the conversation concise, inspect the result, and run focused checks for changed behavior. Do not publish, push, merge, deploy, or change other projects unless the user explicitly asks. Report unverified behavior honestly.";
const BUSY_STATES = new Set(["starting", "working", "needs-input", "stopping"]);
const toActionError = (error: unknown, fallback: CodingDelivery, sessionId?: string): CodingActionError => error instanceof CodingActionError ? error : new CodingActionError(error instanceof Error ? error.message : "The coding action could not finish.", obj(error)["outcomeUnknown"] === true ? "unknown" : obj(error)["outcomeUnknown"] === false ? "rejected" : fallback, sessionId);

export class CodingWorkspace {
  private db: DatabaseSync; private owner = randomUUID(); private provider: CodingProvider | null = null; private unsubscribe: (() => void) | null = null;
  private operations = new Set<string>(); private commands = new Set<string>(); private commandWaiters = new Set<() => void>(); private operationWaiters = new Set<() => void>();
  private loaded = new Set<string>(); private closed = false; private closing = false; private closePromise: Promise<void> | null = null;
  private recoveryRequired = false; private recovering = false; private persistenceFailed = false;
  private pendingItems = new Map<string, { session: string; item: CodingItem }>(); private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private options: CodingWorkspaceOptions) {
    mkdirSync(dirname(options.database), { recursive: true, mode: 0o700 });
    this.db = new (sqliteRuntime().DatabaseSync)(options.database); chmodSync(options.database, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS coding_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), token TEXT NOT NULL, pid INTEGER NOT NULL, native_pid INTEGER, clean INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS coding_session (id TEXT PRIMARY KEY, owner TEXT NOT NULL, generation INTEGER NOT NULL, repo TEXT NOT NULL, document TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS coding_item (session TEXT NOT NULL, id TEXT NOT NULL, position INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, UNIQUE(session,id));
      CREATE TABLE IF NOT EXISTS coding_request (token TEXT PRIMARY KEY, session TEXT NOT NULL, rpc_id TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS coding_submission (session TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, error TEXT, PRIMARY KEY(session,key));
      CREATE TABLE IF NOT EXISTS coding_custody (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS coding_command (owner TEXT NOT NULL, generation INTEGER NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, session TEXT, message TEXT, PRIMARY KEY(owner,generation,key));
      CREATE INDEX IF NOT EXISTS coding_native_thread ON coding_session(json_extract(document,'$.nativeThreadId'));`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.db.prepare("SELECT * FROM coding_owner WHERE singleton=1").get();
      if (prior && prior["token"] !== "" && processMayBeAlive(Number(prior["pid"]), false)) throw Error("Another Toolroll server owns the coding workspace. Use that server or stop it first.");
      const clean = !prior || prior["clean"] === 1; this.recoveryRequired = !clean;
      this.db.prepare("INSERT OR REPLACE INTO coding_owner VALUES(1,?,?,?,?)").run(this.owner, process.pid, (prior?.["native_pid"] as number) ?? null, clean ? 1 : 0);
      for (const row of this.db.prepare("SELECT * FROM coding_session").all()) {
        const { session, usable } = this.catalogRow(row);
        if (usable && session.status !== "closed" && (!clean || BUSY_STATES.has(session.status))) this.save({ ...session, status: clean ? "interrupted" : "uncertain", turnId: null, error: clean ? null : "The previous server stopped without a verified process exit. Work is preserved; session recovery needs a process check before resuming." });
      }
      this.db.prepare("UPDATE coding_request SET status='withdrawn' WHERE status='pending'").run(); this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); this.db.close(); throw e; }
  }

  private authorize(actor: CodingActor, repo: string) { if (this.options.authorize && !this.options.authorize(actor, repo)) throw Error("Your access to this project changed. Sign in again."); }
  private qGet = (sql: string, ...a: (string | number | null)[]) => this.db.prepare(sql).get(...a) as Record<string, unknown> | undefined;
  private qAll = (sql: string, ...a: (string | number | null)[]) => this.db.prepare(sql).all(...a) as Record<string, unknown>[];
  private qRun = (sql: string, ...a: (string | number | null)[]) => this.db.prepare(sql).run(...a);
  private read(id: string): CodingSession { const r = this.qGet("SELECT document FROM coding_session WHERE id=?", id); if (!r) throw Error("Coding session unavailable."); return parseCodingSessionDocument(String(r["document"])); }
  private catalogRow(row: Record<string, unknown>): { session: CodingSession; usable: boolean } {
    try { const s = parseCodingSessionDocument(String(row["document"])); return { session: s, usable: s.id === row["id"] && s.owner === row["owner"] && s.generation === row["generation"] && s.repo === row["repo"] }; }
    catch (e) { return { usable: false, session: { id: String(row["id"]), owner: String(row["owner"]), generation: Number(row["generation"]), repo: String(row["repo"]), title: "Unreadable coding session", provider: "codex", model: null, branch: "", base: "", worktree: "", nativeThreadId: null, turnId: null, status: "failed", createdAt: "", updatedAt: "", error: e instanceof Error ? e.message : "The saved coding session could not be read." } }; }
  }
  private admit() {
    if (this.closed || this.closing || this.persistenceFailed) throw new CodingActionError("The coding server is closing or cannot save activity. Reopen it after recovery.", "rejected");
    if (this.options.admissionPaused?.()) throw new CodingActionError("Toolroll is preparing an update. Finish or stop current work; new coding turns can start after the update.", "rejected");
  }
  private releaseOperation(id: string) { this.operations.delete(id); if (!this.operations.size) { for (const d of this.operationWaiters) d(); this.operationWaiters.clear(); } }
  list(actor: CodingActor): CodingSession[] { return this.qAll("SELECT * FROM coding_session WHERE owner=? AND generation=? ORDER BY rowid DESC", actor.name, actor.generation).map(r => this.catalogRow(r).session); }
  get(id: string, actor: CodingActor): CodingSession {
    const r = this.qGet("SELECT document FROM coding_session WHERE id=? AND owner=? AND generation=?", id, actor.name, actor.generation);
    if (!r) throw Error("This coding session is not available to your account.");
    const session = parseCodingSessionDocument(String(r["document"])); this.authorize(actor, session.repo); return session;
  }
  snapshot(id: string, actor: CodingActor): CodingSnapshot {
    const session = this.get(id, actor);
    return { session, items: this.qAll("SELECT payload FROM coding_item WHERE session=? ORDER BY position", id).map(r => JSON.parse(String(r["payload"])) as CodingItem), requests: this.qAll("SELECT payload FROM coding_request WHERE session=? AND status='pending' ORDER BY rowid", id).map(r => JSON.parse(String(r["payload"])) as CodingRequest), revision: Number(this.qGet("SELECT revision FROM coding_session WHERE id=?", id)?.["revision"]) };
  }
  revision(id: string, actor: CodingActor): number { this.get(id, actor); return Number(this.qGet("SELECT revision FROM coding_session WHERE id=?", id)?.["revision"]); }
  async command(actor: CodingActor, key: string, request: string, check: () => void, perform: () => Promise<string>): Promise<CodingCommandReceipt> {
    if (!KEY_RE.test(key)) throw Error("This operation needs a valid request ID."); check();
    const fp = sha256(request), active = `${actor.name}:${actor.generation}:${key}`, row = this.qGet("SELECT * FROM coding_command WHERE owner=? AND generation=? AND key=?", actor.name, actor.generation, key);
    if (row) {
      if (row["digest"] !== fp) throw Error("This request ID was already used for a different operation.");
      const st = String(row["status"]) as CodingCommandReceipt["status"];
      return { status: st === "pending" && !this.commands.has(active) ? "uncertain" : st, sessionId: row["session"] === null ? null : String(row["session"]), message: row["message"] === null ? null : String(row["message"]) };
    }
    if (this.closed || this.closing || this.persistenceFailed) throw Error("The coding server cannot save activity.");
    this.qRun("INSERT INTO coding_command VALUES(?,?,?,?,'pending',NULL,NULL)", actor.name, actor.generation, key, fp); this.commands.add(active);
    try { const sessionId = await perform(); this.qRun("UPDATE coding_command SET status='accepted',session=?,message=NULL WHERE owner=? AND generation=? AND key=?", sessionId, actor.name, actor.generation, key); return { status: "accepted", sessionId, message: null }; }
    catch (e) { const f = toActionError(e, "unknown"), status = f.delivery === "rejected" ? "rejected" : "uncertain"; this.qRun("UPDATE coding_command SET status=?,session=?,message=? WHERE owner=? AND generation=? AND key=?", status, f.sessionId ?? null, f.message, actor.name, actor.generation, key); return { status, sessionId: f.sessionId ?? null, message: f.message }; }
    finally { this.commands.delete(active); if (!this.commands.size) { for (const d of this.commandWaiters) d(); this.commandWaiters.clear(); } }
  }
  private save(session: CodingSession): void {
    session.updatedAt = nowIso(); const rec: Record<string, unknown> = { version: 1, ...session };
    if (isRecord(rec["context"]) && !Object.prototype.hasOwnProperty.call(rec["context"], "version")) rec["context"] = { ...rec["context"], version: 1 };
    this.qRun("INSERT INTO coding_session(id,owner,generation,repo,document) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document,revision=revision+1", session.id, session.owner, session.generation, session.repo, JSON.stringify(rec));
  }
  private byThread(thread: unknown): CodingSession | null {
    if (typeof thread !== "string") return null;
    const row = this.qGet("SELECT * FROM coding_session WHERE json_extract(document,'$.nativeThreadId')=?", thread);
    if (!row) return null; const { session, usable } = this.catalogRow(row); return usable ? session : null;
  }
  private putItem(session: string, item: CodingItem): void {
    const saved = this.qRun("INSERT INTO coding_item(session,id,payload) VALUES(?,?,?) ON CONFLICT(session,id) DO UPDATE SET payload=excluded.payload WHERE coding_item.payload <> excluded.payload", session, item.id, JSON.stringify(item));
    if (saved.changes) this.qRun("UPDATE coding_session SET revision=revision+1 WHERE id=?", session);
    if (item.type === "userMessage" && item.clientId) this.qRun("UPDATE coding_submission SET status='accepted',error=NULL WHERE session=? AND key=? AND digest=?", session, item.clientId, sha256(item.text));
  }
  private flush() { if (this.flushTimer !== null) clearTimeout(this.flushTimer); this.flushTimer = null; for (const { session, item } of this.pendingItems.values()) this.putItem(session, item); this.pendingItems.clear(); }
  private item(raw: unknown): CodingItem | null {
    const it = obj(raw), id = str(it["id"]), type = str(it["type"]); if (!id || !type || type === "reasoning") return null;
    let text = str(it["text"]);
    if (type === "userMessage") text = (Array.isArray(it["content"]) ? it["content"] : []).map(p => str(obj(p)["text"])).filter(Boolean).join("\n");
    else if (type === "commandExecution") text = [str(it["command"]), str(it["aggregatedOutput"])].filter(Boolean).join("\n\n");
    else if (type === "fileChange") text = (Array.isArray(it["changes"]) ? it["changes"] : []).map(c => str(obj(c)["path"])).join("\n");
    if (!text) text = str(it["summary"]) || type.replace(/([a-z])([A-Z])/g, "$1 $2");
    if (text.length > 100_000) text = text.slice(0, 100_000) + "\n[More output is available in the native session.]";
    const clientId = str(it["clientId"]) || str(it["clientUserMessageId"]);
    return { id, type, text, status: str(it["status"]) || null, ...(type === "userMessage" && clientId ? { clientId } : {}) };
  }
  private guard: GuardPaths | undefined;
  private switching = false;
  private async turnConfig(s: { repo: string; worktree: string; model: string | null; context?: CodingContext }, extra: Record<string, unknown> = {}) {
    const perms = await this.options.permissions({ repo: s.repo, worktree: s.worktree, skills: this.options.skillsManifest?.(s.context) ?? null });
    if ("problem" in perms) throw Error(perms.problem);
    // The app server is long-lived. Never give it the parent of all coding sessions
    // or reuse a process that has access to a different checkout.
    const guard = "guard" in perms ? perms.guard : undefined;
    if (this.switching) throw Error("The coding session is changing. Try again when it opens.");
    if (guard && this.guard?.checkout !== s.worktree) {
      if (this.guard) {
        const active = this.qAll("SELECT * FROM coding_session").some(row => {
          const prior = this.catalogRow(row);
          return !prior.usable || (prior.session.worktree === this.guard?.checkout &&
            (BUSY_STATES.has(prior.session.status) || this.operations.has(prior.session.id)));
        });
        if (active) throw Error("Wait for the current coding turn to finish before switching projects.");
        this.switching = true;
        this.unsubscribe?.();
        this.unsubscribe = null;
        try { await this.provider?.close(); } catch (error) { this.recoveryRequired = true; throw error; }
        finally { this.switching = false; }
        this.provider = null;
        this.loaded.clear();
      }
      this.guard = guard;
    }
    const permissions = "config" in perms ? { config: perms.config } : perms;
    return { ...extra, cwd: s.worktree, approvalPolicy: "on-request", approvalsReviewer: "user", ...permissions, ...(s.model ? { model: s.model } : {}), developerInstructions: CODING_INSTRUCTIONS + (s.context?.text ?? ""), persistExtendedHistory: true };
  }
  private native(): CodingProvider {
    if (this.closed || this.closing || this.persistenceFailed) throw Error("The coding server cannot save activity. Reopen the workspace after the server recovers.");
    if (this.recoveryRequired) throw Error("The previous agent process needs a recovery check before starting more coding work. Its saved process record has been preserved.");
    if (this.provider === null) { if (!this.options.provider) throw Error("Coding provider was not configured."); this.provider = this.options.provider(this.guard ? { guard: this.guard } : {}); this.unsubscribe = this.provider.subscribe(e => this.event(e)); }
    return this.provider;
  }
  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const provider = this.native(); this.qRun("UPDATE coding_owner SET clean=0 WHERE token=?", this.owner);
    try { const p = provider.request(method, params); this.qRun("UPDATE coding_owner SET native_pid=? WHERE token=?", provider.processId(), this.owner); return await p; }
    catch (e) { if (e instanceof Error && /^thread [a-f0-9-]+ already has an active writer$/.test(e.message)) throw Error("This conversation is open in another Codex app. Close it there, then resume here. Your changes and draft are preserved.", { cause: e }); throw e; }
    finally { this.qRun("UPDATE coding_owner SET native_pid=? WHERE token=?", provider.processId(), this.owner); }
  }
  private event(event: CodingProviderEvent): void {
    if (this.closed) return;
    this.qRun("UPDATE coding_owner SET native_pid=? WHERE token=?", this.provider?.processId() ?? null, this.owner);
    if (event.kind === "exit") {
      this.flush(); this.loaded.clear();
      for (const row of this.qAll("SELECT * FROM coding_session")) { const { session, usable } = this.catalogRow(row); if (usable && BUSY_STATES.has(session.status)) this.save({ ...session, status: "uncertain", error: "The agent connection closed. Work is preserved; delivery and process exit need to be checked before continuing." }); }
      this.qRun("UPDATE coding_request SET status='withdrawn' WHERE status='pending'"); return;
    }
    if (event.kind === "custody") { this.qRun("INSERT OR REPLACE INTO coding_custody VALUES(1,?)", JSON.stringify(event.custody)); return; }
    const p = event.params, session = this.byThread(p["threadId"]);
    if (event.kind === "request") {
      if (!session) { this.native().reject(event.id, -32602, "The requested coding session is not registered."); return; }
      const kind = event.method === "item/commandExecution/requestApproval" ? "command" : event.method === "item/fileChange/requestApproval" ? "files" : event.method === "item/tool/requestUserInput" ? "questions" : null;
      if (kind === null) { this.native().reject(event.id, -32601, "This interaction is not supported by the coding workspace."); this.save({ ...session, error: `This agent requested an unsupported interaction: ${event.method}.` }); return; }
      const token = randomUUID(), questions: CodingQuestion[] = (Array.isArray(p["questions"]) ? p["questions"] : []).map(raw => { const q = obj(raw); return { id: str(q["id"]), header: str(q["header"]), question: str(q["question"]), options: (Array.isArray(q["options"]) ? q["options"] : []).map(ro => ({ label: str(obj(ro)["label"]), description: str(obj(ro)["description"]) })) }; });
      const req: CodingRequest = { id: token, kind, method: event.method, title: kind === "command" ? "Allow this command?" : kind === "files" ? "Allow these file changes?" : "The agent needs your answer", detail: kind === "questions" ? "" : JSON.stringify(p, null, 2), questions };
      this.qRun("INSERT INTO coding_request VALUES(?,?,?,?,'pending')", token, session.id, JSON.stringify(event.id), JSON.stringify(req));
      this.save({ ...session, status: "needs-input" }); return;
    }
    if (!session) return;
    if (event.method === "serverRequest/resolved") {
      this.qRun("UPDATE coding_request SET status='withdrawn' WHERE session=? AND rpc_id=? AND status='pending'", session.id, JSON.stringify(p["requestId"]));
      this.save({ ...session, status: session.status === "needs-input" && !this.qGet("SELECT 1 FROM coding_request WHERE session=? AND status='pending'", session.id) ? "working" : session.status });
    } else if (event.method === "turn/started") this.save({ ...session, turnId: str(obj(p["turn"])["id"]) || session.turnId, status: "working", error: null });
    else if (event.method === "turn/completed") {
      this.flush(); const turn = obj(p["turn"]), st = str(turn["status"]);
      this.qRun("UPDATE coding_request SET status='withdrawn' WHERE session=? AND status='pending'", session.id);
      this.save({ ...session, turnId: null, status: st === "completed" ? "ready" : st === "interrupted" ? "interrupted" : "failed", error: st === "failed" ? str(obj(turn["error"])["message"]) || "The agent could not finish this turn." : null });
    } else if (event.method === "item/started" || event.method === "item/completed") {
      const it = this.item(p["item"]); if (it) { this.pendingItems.delete(`${session.id}:${it.id}`); this.putItem(session.id, it); }
    } else if (event.method === "item/agentMessage/delta") {
      const id = str(p["itemId"]), key = `${session.id}:${id}`;
      const prior = this.pendingItems.get(key)?.item ?? (() => { const r = this.qGet("SELECT payload FROM coding_item WHERE session=? AND id=?", session.id, id); return r ? (JSON.parse(String(r["payload"])) as CodingItem) : { id, type: "agentMessage", text: "", status: "inProgress" }; })();
      prior.text += str(p["delta"]); if (prior.text.length > 100_000) prior.text = prior.text.slice(0, 100_000);
      this.pendingItems.set(key, { session: session.id, item: prior });
      if (this.flushTimer === null) this.flushTimer = setTimeout(() => { try { this.flush(); } catch { this.persistenceFailed = true; this.recoveryRequired = true; void this.provider?.close().catch(() => {}); } }, 50);
    }
  }
  private async git(repo: string, args: string[], project: string = repo): Promise<string> {
    const r = await checkoutGit(run, "build", { repo: project })("git", ["--no-optional-locks", ...args], { cwd: repo, timeoutMs: 60_000, maxBuffer: 1_048_576 });
    if (r.code !== 0) throw Error("Git could not complete this workspace operation. Check the repository and try again."); return r.stdout;
  }
  private validateMessage(prompt: string, key: string) {
    if (!prompt.trim() || Buffer.byteLength(prompt) > 64_000) throw new CodingActionError("Write a request of up to 64 KB.", "rejected");
    if (!KEY_RE.test(key)) throw new CodingActionError("This message needs a valid submission ID. Reload the page.", "rejected");
  }
  private receiptError(id: string, receipt: Record<string, unknown> | undefined): CodingActionError {
    const st = receipt?.["status"];
    if (st === "failed") return new CodingActionError(str(receipt?.["error"]) || "The agent rejected this request. Retry explicitly with a new message ID.", "rejected", id);
    if ((st === "pending" || st === "preparing") && this.operations.has(id)) return new CodingActionError("This request is still in progress. Check its delivery again shortly.", "pending", id);
    return new CodingActionError(str(receipt?.["error"]) || "Delivery has not been confirmed. Inspect the saved session before continuing; this request will not be sent again automatically.", "unknown", id);
  }
  private settleTurnFail(error: unknown, id: string, requestId: string, sent: boolean, initial: boolean) {
    const accepted = this.qGet("SELECT 1 FROM coding_submission WHERE session=? AND key=? AND status='accepted'", id, requestId);
    const failure = accepted ? new CodingActionError(error instanceof Error ? error.message : "The response could not be confirmed. Check the saved session.", "unknown", id)
      : toActionError(error, sent ? "unknown" : "rejected", initial && !accepted ? id : undefined);
    const uncertain = failure.delivery !== "rejected", message = uncertain && !accepted && !initial ? "The connection closed before delivery was confirmed. Your message may have reached the agent; it will not be sent again automatically." : failure.message;
    this.qRun("UPDATE coding_submission SET status=?,error=? WHERE session=? AND key=? AND status!='accepted'", uncertain ? "uncertain" : "failed", message, id, requestId);
    const cur = this.read(id);
    this.save({ ...cur, status: accepted || (!initial && !sent && !uncertain) ? cur.status : uncertain || cur.status === "uncertain" ? "uncertain" : initial || !cur.turnId ? "failed" : cur.status, error: message });
    return new CodingActionError(message, failure.delivery, id);
  }
  async start(actor: CodingActor, input: { repo: string; title: string; model: string | null; prompt: string; requestId: string }): Promise<CodingSession> {
    this.validateMessage(input.prompt, input.requestId);
    if (input.model !== null && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(input.model)) throw new CodingActionError("Enter a valid model name or leave the model blank.", "rejected");
    const title = input.title.trim().slice(0, 160) || input.prompt.trim().split("\n")[0]!.slice(0, 100), id = sha256(`${actor.name}:${actor.generation}:${input.requestId}`).slice(0, 32), previous = this.list(actor).find(s => s.id === id);
    if (previous) {
      this.authorize(actor, previous.repo); const receipt = this.qGet("SELECT * FROM coding_submission WHERE session=? AND key=?", id, input.requestId);
      if (previous.repo !== realpathSync(input.repo) || previous.title !== title || previous.model !== input.model || receipt?.["digest"] !== sha256(input.prompt)) throw new CodingActionError("This submission ID was already used for a different request.", "rejected", id);
      if (receipt["status"] === "accepted") return previous; throw this.receiptError(id, receipt);
    }
    if (this.operations.has(id)) throw new CodingActionError("This session is still starting. Check its delivery again shortly.", "pending");
    this.admit(); if (this.recoveryRequired || this.recovering) throw new CodingActionError("The coding workspace needs recovery before another session can start. Existing work is preserved.", "unknown");
    this.operations.add(id); let session: CodingSession | null = null, saved = false, nativeStartup = false;
    try {
      const repo = realpathSync(input.repo); this.authorize(actor, repo);
      if (realpathSync((await this.git(repo, ["rev-parse", "--show-toplevel"])).trim()) !== repo) throw Error("Choose the root of a Git project.");
      const base = (await this.git(repo, ["rev-parse", "--verify", "HEAD^{commit}"])).trim(), branch = `toolroll/code-${id}`, worktree = join(this.options.worktreeRoot, id);
      session = { id, owner: actor.name, generation: actor.generation, repo, title, provider: "codex", model: input.model, branch, base, worktree, nativeThreadId: null, turnId: null, status: "starting", error: null, createdAt: nowIso(), updatedAt: nowIso(), initialRequest: { requestId: input.requestId, prompt: input.prompt } };
      this.authorize(actor, repo); const context = this.options.context?.({ repo, actor: actor.name, baseRevision: base, prompt: input.prompt });
      if (context) { verifyCodingContext(context, repo, base); session.context = context; }
      this.save(session); saved = true; this.qRun("INSERT INTO coding_submission VALUES(?,?,?,'preparing',NULL)", id, input.requestId, sha256(input.prompt));
      mkdirSync(this.options.worktreeRoot, { recursive: true, mode: 0o700 }); await this.git(repo, ["worktree", "add", "-b", branch, "--", worktree, base]);
      this.authorize(actor, repo); this.admit(); nativeStartup = true;
      const result = obj(await this.request("thread/start", await this.turnConfig({ repo, worktree, model: input.model, ...(context === undefined ? {} : { context }) })));
      const nativeThreadId = str(obj(result["thread"])["id"]); if (!nativeThreadId) throw Error("The agent did not return a session identity.");
      session = { ...session, nativeThreadId, status: "ready" }; this.save(session); this.loaded.add(id);
      await this.sendMessage(id, actor, input.prompt, input.requestId, true); return this.get(id, actor);
    } catch (error) {
      if (!saved) throw toActionError(error, "rejected");
      throw this.settleTurnFail(error, id, input.requestId, nativeStartup && !session?.nativeThreadId, true);
    } finally { this.releaseOperation(id); }
  }
  private async verifyWorktree(s: CodingSession): Promise<void> {
    const [branch, common, original] = await Promise.all([this.git(s.worktree, ["symbolic-ref", "--short", "HEAD"], s.repo), this.git(s.worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"], s.repo), this.git(s.repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])]);
    if (branch.trim() !== s.branch || realpathSync(common.trim()) !== realpathSync(original.trim())) throw Error("This checkout no longer matches the saved project and branch. Restore that checkout before resuming.");
    await this.git(s.worktree, ["merge-base", "--is-ancestor", s.base, "HEAD"], s.repo);
  }
  private importHistory(id: string, thread: Record<string, unknown>) { for (const rt of Array.isArray(thread["turns"]) ? thread["turns"] : []) for (const raw of Array.isArray(obj(rt)["items"]) ? (obj(rt)["items"] as unknown[]) : []) { const it = this.item(raw); if (it) this.putItem(id, it); } }
  private async load(s: CodingSession): Promise<void> {
    if (s.status === "uncertain") throw Error(s.error || "Resolve the uncertain delivery before continuing.");
    if (this.switching) throw Error("The coding session is changing. Try again when it opens.");
    if (this.loaded.has(s.id)) return;
    if (!s.nativeThreadId) throw Error("This session has no native conversation to resume. Start a new session.");
    await this.verifyWorktree(s); this.authorize({ name: s.owner, generation: s.generation }, s.repo);
    if (s.context) verifyCodingContext(s.context, s.repo, s.base);
    const result = obj(await this.request("thread/resume", await this.turnConfig(s, { threadId: s.nativeThreadId }))), thread = obj(result["thread"]);
    if (thread["id"] !== s.nativeThreadId) throw Error("The agent returned a different conversation. Continuity could not be verified.");
    this.importHistory(s.id, thread); this.authorize({ name: s.owner, generation: s.generation }, s.repo); this.loaded.add(s.id);
  }
  private priorProcessesGone(): boolean {
    const row = this.qGet("SELECT payload FROM coding_custody WHERE singleton=1"); if (!row) return false;
    try {
      const v: unknown = JSON.parse(String(row["payload"]));
      if (!isRecord(v) || typeof v["host"] !== "string" || !Array.isArray(v["descendants"]) || typeof v["observationUnknown"] !== "boolean") return false;
      const c = v as unknown as CodingCustody; if (!isThisMachine(c)) return false;
      if (provenDeadByBootChange(c, { host: c.host, bootId: currentBootId() })) return true;
      if (c.container) return containerEmptiness(c.container.backend, c.container.id, process.platform, c.container.identity) === "empty";
      return !c.observationUnknown && Number.isSafeInteger(c.pid) && Number(c.pid) > 0 && !processMayBeAlive(Number(c.pid), c.group) && c.descendants.every(p => !processMayBeAlive(p.pid, p.group));
    } catch { return false; }
  }
  async recover(id: string, actor: CodingActor): Promise<void> {
    this.admit(); const session = this.get(id, actor);
    if (session.status !== "uncertain" || this.operations.size || this.recovering || this.closed || this.closing || this.persistenceFailed) throw new CodingActionError("Recovery is not available while another session operation is active.", "rejected", id);
    this.recovering = true; this.operations.add(id);
    try {
      if (this.provider) {
        const active = this.qAll("SELECT * FROM coding_session").some(r => { const { session: s, usable } = this.catalogRow(r); if (!usable) throw new CodingActionError("A saved coding session could not be checked. Repair its record before reconnecting the agent.", "rejected", id); return BUSY_STATES.has(s.status); });
        if (active) throw new CodingActionError("Another coding turn is still active. Wait for it to finish or stop it before reconnecting the agent.", "rejected", id);
        await this.provider.close(); this.unsubscribe?.(); this.unsubscribe = null; this.provider = null; this.loaded.clear();
      } else if (this.recoveryRequired && !this.priorProcessesGone()) throw Error("The previous agent may still be running. Its process exit could not be verified; work remains preserved.");
      this.recoveryRequired = false; this.qRun("UPDATE coding_owner SET clean=1,native_pid=NULL WHERE token=?", this.owner);
      await this.verifyWorktree(session); this.authorize(actor, session.repo);
      if (!session.nativeThreadId) { this.save({ ...this.get(id, actor), turnId: null, status: "uncertain", deliveryReviewRequired: true, error: "Codex startup could not be confirmed. Its processes are stopped. Inspect Changes, then keep the work and close this session. The original request will not be resent." }); return; }
      await this.turnConfig(session);
      const thread = obj(obj(await this.request("thread/read", { threadId: session.nativeThreadId, includeTurns: true }))["thread"]);
      if (thread["id"] !== session.nativeThreadId) throw Error("The saved conversation could not be verified.");
      this.importHistory(id, thread);
      const unresolved = this.qGet(`SELECT 1 FROM coding_submission WHERE session=? AND ${ACTIVE_SUBMISSION_SQL}`, id);
      this.save({ ...this.get(id, actor), turnId: null, status: unresolved ? "uncertain" : "interrupted", deliveryReviewRequired: Boolean(unresolved), error: unresolved ? "The saved conversation is loaded, but the last message has no matching delivery receipt. Review the activity before continuing. It will not be resent." : null });
    } finally { this.recovering = false; this.releaseOperation(id); }
  }
  async continueSaved(id: string, actor: CodingActor): Promise<void> {
    this.admit(); const s = this.get(id, actor);
    if (!s.deliveryReviewRequired || s.status !== "uncertain" || this.recoveryRequired || this.recovering) throw Error("Check the saved conversation before continuing.");
    this.qRun(`UPDATE coding_submission SET status='not-retried',error=NULL WHERE session=? AND ${ACTIVE_SUBMISSION_SQL}`, id);
    if (!s.nativeThreadId) { this.save({ ...s, status: "closed", turnId: null, deliveryReviewRequired: false, error: "Session closed without confirming startup. Your original request and checkout are preserved; nothing was resent." }); return; }
    this.save({ ...s, status: "interrupted", deliveryReviewRequired: false, error: null }); await this.resume(id, actor);
  }
  send(id: string, actor: CodingActor, prompt: string, requestId: string) { return this.sendMessage(id, actor, prompt, requestId, false); }
  private async sendMessage(id: string, actor: CodingActor, prompt: string, requestId: string, initial: boolean): Promise<void> {
    this.validateMessage(prompt, requestId); let session = this.get(id, actor);
    const receipt = this.qGet("SELECT * FROM coding_submission WHERE session=? AND key=?", id, requestId);
    if (receipt) { if (receipt["digest"] !== sha256(prompt)) throw new CodingActionError("This message ID was already used with different text.", "rejected", id); if (receipt["status"] === "accepted") return; if (!(initial && receipt["status"] === "preparing")) throw this.receiptError(id, receipt); }
    this.admit();
    if ((!initial && this.operations.has(id)) || this.recovering) throw new CodingActionError("A session operation is still in progress. Your draft is preserved.", "rejected", id);
    if (session.status === "uncertain") throw new CodingActionError(session.error || "Resolve the uncertain delivery before continuing.", "unknown", id);
    if (session.status === "closed") throw new CodingActionError("This session is closed. Its request and checkout are preserved; start a new session to continue.", "rejected", id);
    if (session.status === "stopping" || session.status === "needs-input") throw new CodingActionError(session.error || "Finish the current action before sending another message.", "rejected", id);
    this.operations.add(id); let sent = false;
    try {
      await this.load(session); this.admit(); session = this.get(id, actor);
      const steering = session.status === "working" && session.turnId !== null;
      if (initial) this.qRun("UPDATE coding_submission SET status='pending',error=NULL WHERE session=? AND key=? AND status='preparing'", id, requestId);
      else this.qRun("INSERT INTO coding_submission VALUES(?,?,?,'pending',NULL)", id, requestId, sha256(prompt));
      this.save({ ...session, status: "working", error: null }); sent = true;
      const result = obj(await this.request(steering ? "turn/steer" : "turn/start", { threadId: session.nativeThreadId, input: [{ type: "text", text: prompt }], clientUserMessageId: requestId, ...(steering ? { expectedTurnId: session.turnId } : {}) }));
      this.qRun("UPDATE coding_submission SET status='accepted' WHERE session=? AND key=?", id, requestId);
      const cur = this.get(id, actor), turnId = str(result["turnId"]) || str(obj(result["turn"])["id"]);
      if (cur.status === "working" && turnId) this.save({ ...cur, turnId });
    } catch (error) {
      if (error instanceof CodingStateConflictError) throw error;
      throw this.settleTurnFail(error, id, requestId, sent, false);
    } finally { if (!initial) this.releaseOperation(id); }
  }
  async resume(id: string, actor: CodingActor): Promise<void> {
    this.admit(); const s = this.get(id, actor);
    if (s.status === "closed") throw new CodingActionError("This session is closed. Its request and checkout are preserved; start a new session to continue.", "rejected", id);
    if (BUSY_STATES.has(s.status) || this.operations.has(id) || this.recovering) throw new CodingActionError("The session is already active.", "rejected", id);
    this.operations.add(id); try { await this.load(s); this.save({ ...this.get(id, actor), status: "ready", error: null }); } finally { this.releaseOperation(id); }
  }
  async stop(id: string, actor: CodingActor): Promise<void> {
    const s = this.get(id, actor); if (!s.nativeThreadId || !s.turnId || !BUSY_STATES.has(s.status)) throw new CodingActionError("There is no running turn to stop.", "rejected", id);
    for (const r of this.qAll("SELECT token,rpc_id,payload FROM coding_request WHERE session=? AND status='pending'", id)) {
      const req = JSON.parse(String(r["payload"])) as CodingRequest;
      this.native().respond(JSON.parse(String(r["rpc_id"])) as string | number, req.kind === "questions" ? { answers: {} } : { decision: "cancel" });
      this.qRun("UPDATE coding_request SET status='withdrawn' WHERE token=?", String(r["token"]));
    }
    this.save({ ...s, status: "stopping" }); await this.request("turn/interrupt", { threadId: s.nativeThreadId, turnId: s.turnId });
  }
  answer(id: string, actor: CodingActor, token: string, decision: string, answers: unknown): void {
    const s = this.get(id, actor), row = this.qGet("SELECT * FROM coding_request WHERE session=? AND token=? AND status='pending'", id, token);
    if (!row || s.status !== "needs-input" || !this.loaded.has(id)) throw Error("This request is no longer waiting for an answer.");
    const req = JSON.parse(String(row["payload"])) as CodingRequest; if (!["accept", "decline", "cancel"].includes(decision)) throw Error("Choose an available decision.");
    let result: Record<string, unknown> = { decision };
    if (req.kind === "questions") {
      const out: Record<string, { answers: string[] }> = {}, raw = obj(answers);
      if (decision === "accept") for (const q of req.questions) { const vals = obj(raw[q.id])["answers"]; if (!Array.isArray(vals) || vals.length < 1 || vals.length > 10 || vals.some(v => typeof v !== "string" || v.length > 16_000)) throw Error("Answer each question before continuing."); out[q.id] = { answers: vals as string[] }; }
      result = { answers: out };
    }
    this.native().respond(JSON.parse(String(row["rpc_id"])) as string | number, result); this.qRun("UPDATE coding_request SET status='answered' WHERE token=?", token);
    this.save({ ...s, status: this.qGet("SELECT 1 FROM coding_request WHERE session=? AND status='pending'", id) ? "needs-input" : "working" });
  }
  async changes(id: string, actor: CodingActor): Promise<CodingChanges> {
    const s = this.get(id, actor), safe = checkoutGit(run, "read");
    const read = async (args: string[]) => { const r = await safe("git", args, { cwd: s.worktree, timeoutMs: 60_000, maxBuffer: 1_048_576 }); if (r.code !== 0) throw Error("Git could not complete this workspace operation. Check the repository and try again."); return r.stdout; };
    const [head, status, tracked, untracked] = await Promise.all([read(["rev-parse", "HEAD"]), read(["status", "--short"]), safe("git", ["diff", "--no-ext-diff", "--no-textconv", s.base, "--"], { cwd: s.worktree, timeoutMs: 60_000, maxBuffer: 1_048_576 }), read(["ls-files", "--others", "--exclude-standard", "-z"])]);
    let diff = tracked.stdout, truncated = tracked.code !== 0; const paths = untracked.split("\0").filter(Boolean);
    for (let i = 0; i < paths.length; i++) {
      if (i >= 100 || Buffer.byteLength(diff) >= 1_048_576) { truncated = true; break; }
      const part = await safe("git", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--", "/dev/null", paths[i]!], { cwd: s.worktree, timeoutMs: 60_000, maxBuffer: 131_072 });
      diff += part.stdout; if (part.code !== 0 && part.code !== 1) truncated = true;
    }
    if (Buffer.byteLength(diff) > 1_048_576) { diff = Buffer.from(diff).subarray(0, 1_048_576).toString("utf8"); truncated = true; }
    this.authorize(actor, s.repo); return { head: head.trim(), status, diff, truncated };
  }
  close(): Promise<void> { return this.closePromise ??= this.closeOnce(); }
  private async closeOnce(): Promise<void> {
    if (this.closed) return; this.closing = true; let persistenceError: unknown, shutdownError: unknown;
    try { this.flush(); } catch (e) { persistenceError = e; this.persistenceFailed = true; this.recoveryRequired = true; }
    try { if (this.provider) await this.provider.close(); } catch (e) { shutdownError = e; }
    if (this.operations.size) await new Promise<void>(r => this.operationWaiters.add(r));
    if (this.commands.size) await new Promise<void>(r => this.commandWaiters.add(r));
    if (persistenceError || this.persistenceFailed) throw Error("Coding activity could not be saved. Agent cleanup was attempted; preserve the catalog and repair storage before restarting.", { cause: persistenceError });
    if (shutdownError) throw shutdownError;
    if (this.recoveryRequired) { this.qRun("UPDATE coding_owner SET token='',pid=0 WHERE token=?", this.owner); this.closed = true; this.db.close(); return; }
    for (const row of this.qAll("SELECT * FROM coding_session")) { const { session, usable } = this.catalogRow(row); if (usable && !this.qGet(`SELECT 1 FROM coding_submission WHERE session=? AND ${ACTIVE_SUBMISSION_SQL}`, session.id) && (BUSY_STATES.has(session.status) || session.status === "uncertain")) this.save({ ...session, status: "interrupted", turnId: null, error: null }); }
    this.closed = true; this.unsubscribe?.(); this.qRun("UPDATE coding_owner SET token='',pid=0,native_pid=NULL,clean=1 WHERE token=?", this.owner); this.db.close();
  }
}
