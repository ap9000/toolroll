/** Unified shipping & save-branch engine (`flexible-ship.ts` + `direct-chat-ship.ts` + `flexible-save.ts`). */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { shipSummaryOf, type ApprovalSummary, type SummaryNote, type SummaryRow } from "../approval-summary.js";
import { assignmentOf } from "../assignment.js";
import { canonicalJson } from "../canonical-json.js";
import { runCheckLevel } from "../check-levels.js";
import { CHECK_RECOVERY_HELD, readCheckRecoveryHoldsForRun } from "../check-recovery-hold.js";
import { readVerificationView } from "../contracts/verification-view.js";
import { run } from "../exec.js";
import { ownerMode } from "../owner-mode.js";
import { gitCommand, UNSAFE_FOLDER } from "../local-landing.js";
import { localActNow } from "../local-owner.js";
import { taskBranch } from "../names.js";
import { personProof } from "../person-proof.js";
import { verifyApproverStanding } from "../principal.js";
import { fileTaskProposal } from "../proposal.js";
import { completeAndOpenPullRequest, mergePullRequest, type PullRequestSeen } from "../pull-request-flow.js";
import type { PublishExec } from "../publish.js";
import { fullCheckGate } from "../result-follow-ups.js";
import { approvalOf, approve, authenticateApprover, machineActing, parseAcceptanceCriteria, proposeGuarded, type AcceptanceCriterion } from "../scope.js";
import type { Store } from "../store.js";
import { validateTaskText } from "../task-text.js";
import { hardenedGit } from "../teardown-git.js";
import { verificationEvidence } from "../verification-evidence.js";
import { taskBranchHeld, type Runner } from "../worktree.js";
import { MOVE_HELD, moveHeld } from "./chat-move.js";
import { unsettledLaunch } from "./custody.js";
import {
  assertTrustedCloneGit, fetchTrustedSnapshotIntoMainRepo, flexibleImportRef, flexibleLeftover, flexibleTaskBranch, flexibleThread, flexibleThreadBranch,
  importFlexibleCandidate, projectMergeHint, projectThreadBranch, readFlexibleCandidate, removeFlexibleImportRefs, runHardenedMainGit, runTrustedCloneGit,
  settleInterruptedImport, withFlexibleThreadLock, type FlexibleImportRefusal, type FlexibleLeftover, type FlexibleThreadRow, type TrustedCloneBinding,
} from "./git-workspace.js";
import {
  FLEXIBLE_FILED_PREFIX, FLEXIBLE_UNAVAILABLE, directChatShipSealAllowed, flexibleAvailable, flexibleNetworkOf, flexibleStanding, flexibleTwoPerson,
  laptopShipBinding, laptopShipProblem, type FlexibleNetwork,
} from "./guards.js";

export { directChatShipSealAllowed };

// ---------------------------------------------------------------------------
// 1. Shared Helpers
// ---------------------------------------------------------------------------

type ShipDestination = { repo: string; remote: string; base: string; method: "squash" | "merge" | "rebase"; capabilities: string[]; draft: boolean };

function publicationDestinationOf(store: Store, repo: string): ShipDestination | null {
  const g = store.publicationGrantFor(repo);
  if (g === null || !g.capabilities.includes("push-branch") || !g.capabilities.includes("open-pr")) return null;
  return { repo: g.githubRepo, remote: g.remote, base: g.base, method: g.mergeMethod ?? "squash", capabilities: [...g.capabilities].sort(), draft: g.draft };
}

function newestBuilderRun(store: Store, taskId: string) {
  const ref = store.lookupRef(taskId);
  const runs = ref === null ? [] : store.runsFor(ref.id).filter(one => one.role !== "reviewer");
  return runs.reduce<(typeof runs)[number] | null>((best, one) => (best === null || one.id > best.id ? one : best), null);
}

function passingCheckDigest(store: Store, root: string, runId: number, candidate: string, checkDigest: string, now: Date): string | null {
  if (runCheckLevel(store, runId) === null || fullCheckGate(store, runId, now).state !== "clear") return null;
  const ev = verificationEvidence(store, root, runId);
  if (!ev.ok || ev.bytes === null) return null;
  const view = readVerificationView(ev.bytes);
  if (!view.ok) return null;
  const result = view.value.result as { exitCode?: unknown };
  return view.value.head === candidate && view.value.command.digest === checkDigest && result.exitCode === 0 ? ev.digest : null;
}

function pullRequestDestinationMismatch(expected: { repo: string; base: string }, prNumber: number, seen: { base: string | null; url: string | null }): string | null {
  const address = `https://github.com/${expected.repo}/pull/${prNumber}`;
  if (seen.base !== expected.base || seen.url === null || seen.url.toLowerCase() !== address.toLowerCase()) {
    return `its pull request on GitHub targets ${seen.base ?? "an unknown branch"}${seen.url !== null && seen.url.toLowerCase() !== address.toLowerCase() ? ` at ${seen.url}` : ""}, not the signed ${expected.repo} ${expected.base}`;
  }
  return null;
}

function fileAndSealVerifyTask(store: Store, input: {
  taskId: string; title: string; repo: string; goal: string; outOfScope: string; acceptance: readonly AcceptanceCriterion[];
  filedVia: string; actor: string; candidate: string; token: string; now: Date;
}): { ok: true; taskId: string; scopeDigest: string } | { ok: false; kind: "handoff" | "approval"; message: string } {
  const made = fileTaskProposal(store, { id: input.taskId, title: input.title, repo: input.repo, goal: input.goal, outOfScope: input.outOfScope, acceptance: [...input.acceptance],
    filedVia: input.filedVia, filedBy: { name: input.actor, kind: "person" as const }, planning: "skip", admittedRepos: [input.repo] }, input.now);
  if (!made.ok) return { ok: false, kind: "handoff", message: made.message };
  const ref = store.lookupRef(made.id)!;
  const proposed = proposeGuarded(store, { taskId: made.id, author: input.actor, taskRef: ref.id, sawDigest: store.getScope(made.id)!.digest,
    goal: input.goal, outOfScope: input.outOfScope, acceptance: [...input.acceptance], candidate: input.candidate, now: input.now });
  if (!proposed.ok) return { ok: false, kind: "handoff", message: proposed.message || "its scope couldn't be saved" };
  const yes = approve(store, made.id, input.actor, input.now, proposed.scope.digest, input.token);
  if (!yes.ok) return { ok: false, kind: "approval", message: "message" in yes && typeof yes.message === "string" ? yes.message : yes.reason };
  const sealed = store.getScope(made.id)!;
  if (!approvalOf(sealed).approved || sealed.candidate !== input.candidate) return { ok: false, kind: "approval", message: "its seal didn't hold" };
  return { ok: true, taskId: made.id, scopeDigest: sealed.digest };
}

// ---------------------------------------------------------------------------
// 2. Flexible Ship (`flexible_ship` + `flexible_ship_laptop`)
// ---------------------------------------------------------------------------

const FLEXIBLE_SHIP_VERSION = 1;
const SHIP_OUT_OF_SCOPE = "Verify the imported candidate only. Further code changes need a new Ship.";
export const HISTORY_WORDS = "This thread could read your repository's full history, not just the commit it started from: it reads your repository's stored objects, read-only.";
const OPEN_HISTORY_WORDS = "This project's network is open, so the thread could have sent what it read, that history included, to any website.";
export const MERGE_WORDS = "Toolroll merges it by itself once the project's checks pass on this exact commit. A failed or missing check never merges it. A change to the result, your cancel, or your access changing stops the merge.";
const DEFAULT_TITLE = "Changes from a Flexible thread", DEFAULT_GOAL = "Ship the thread's committed changes once the project's checks pass on them.";
const DEFAULT_ACCEPTANCE: readonly AcceptanceCriterion[] = Object.freeze([{ id: "c1", statement: "The project's checks pass on this exact commit.", how: null, evidence: ["check"] }]);

export type FlexibleShipTerms = {
  kind: "flexible-ship"; version: 1; thread: string; repo: string; owner: string; ownerGeneration: number; seq: number;
  base: string; candidate: string; branch: string; importRef: string; changedPaths: string[]; title: string; goal: string;
  acceptance: AcceptanceCriterion[]; outOfScope: string; check: { command: string; digest: string }; merge: "when-checks-pass";
  github: ShipDestination; delegation: string; network: FlexibleNetwork; history: "beyond-base";
};

const flexibleShipDigestOf = (terms: FlexibleShipTerms): string =>
  createHash("sha256").update(`standing-orders:flexible-ship:${canonicalJson(terms)}`, "utf8").digest("hex").slice(0, 32);
export const flexibleShipTaskId = (digest: string): string => `flexible-${digest}`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function flexibleShipSummary(terms: FlexibleShipTerms, digest: string): ApprovalSummary {
  const shown = terms.changedPaths.slice(0, 50);
  const decisions: SummaryRow[] = [
    { label: "Task", words: terms.title, fields: ["ship.title"] },
    { label: "Ships", words: `${plural(terms.changedPaths.length, "changed file")} from this thread, as commit ${terms.candidate.slice(0, 12)}`,
      lines: terms.changedPaths.length > shown.length ? [...shown, `and ${terms.changedPaths.length - shown.length} more`] : shown, fields: ["ship.candidate", "ship.changedPaths"] },
    { label: "Starts from", words: `commit ${terms.base.slice(0, 12)}, where the thread started`, fields: ["ship.base"] },
    { label: "Goal", words: terms.goal, fields: ["goal"] },
    { label: "Done when", words: terms.acceptance.map(one => one.statement).join(" "), fields: ["acceptance"] },
    { label: "Checks", words: `${terms.check.command} runs on this exact commit. It can't be skipped.`, fields: ["ship.check"] },
    { label: "Merges", words: MERGE_WORDS, fields: ["ship.merge"] },
    { label: "Merges into", words: `${terms.github.repo}, branch ${terms.github.base}, by ${terms.github.method}`,
      lines: [`Toolroll may ${terms.github.capabilities.map(one => one.replace(/-/g, " ")).join(", ")} there${terms.github.draft ? ", as a draft" : ""}, through ${terms.github.remote}.`], fields: ["ship.github"] },
    { label: "Further changes", words: "Need a new Ship.", fields: ["outOfScope"] },
  ];
  const warnings: SummaryNote[] = [{ words: HISTORY_WORDS, fields: ["ship.history"] }, ...(terms.network === "open" ? [{ words: OPEN_HISTORY_WORDS, fields: ["ship.network"] as SummaryNote["fields"] }] : [])];
  return shipSummaryOf(digest, decisions, warnings);
}

type FlexibleShipReason = "not-available" | "thread-unknown" | "not-owner" | "not-an-approver" | "stale-generation" | "two-person" | "not-flexible"
  | "no-check" | "thread-running" | "invalid-request" | "changed" | "machine-proof" | "proof-refused" | "handoff-failed" | "approval-refused"
  | "recovery-held" | "not-found" | "wrong-state" | "cancelled" | "no-publishing" | "merging" | "laptop";
export type FlexibleShipRefusal = { ok: false; reason: FlexibleShipReason; message: string };

const SHIP_WORDS: Readonly<Record<FlexibleShipReason, string>> = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE, "thread-unknown": "There's no such thread.", "not-owner": "Only the person who started this thread can do that. Nothing changed.",
  "not-an-approver": "Only an approver for this project can do that. Nothing changed.", "stale-generation": "Your account changed since this started. Sign in again and retry. Nothing changed.",
  "two-person": "This project needs two people to approve work, so a Flexible thread can't ship from it. Nothing changed.", "not-flexible": "This project's Flexible terms don't count right now, so nothing was shipped.",
  "no-check": "This project has no check command, and a Flexible thread's work ships only after its checks pass. Set one in the project's settings first. Nothing changed.",
  "thread-running": "The thread's agent is still working. Stop it, then ship. Nothing changed.", "invalid-request": "The title, goal or what done means isn't valid. Nothing changed.",
  "changed": "These terms changed since they were shown, or were already used. Read them again first. Nothing changed.", "machine-proof": "Only a person can ship a thread's work. Nothing changed.",
  "proof-refused": "That didn't prove it's you, or you can't approve work in this project. Nothing changed.", "handoff-failed": "The changes were imported, but their check task couldn't be made. The import is kept: ship again, or remove it.",
  "approval-refused": "The changes were imported, but their check task couldn't be approved. The import is kept: ship again, or remove it.", "recovery-held": "Checks are on hold after recovery. Earlier execution is unverified.",
  "not-found": "There's no such Ship.", "wrong-state": "This Ship can't do that now.", "cancelled": "The merge was stopped for good.",
  "no-publishing": "This project can't publish pull requests, so a Flexible thread's work can't merge from it. Set up pull requests first. Nothing changed.",
  "merging": "Too late: the merge is already happening. Its outcome is read back from GitHub.",
  "laptop": "Shipping from the workbench without a password works only on a laptop install where nobody has a password. Ship with your password instead: `toolroll thread ship`. Nothing was shipped.",
});
const refuse = (reason: FlexibleShipReason, detail?: string): FlexibleShipRefusal =>
  ({ ok: false, reason, message: detail === undefined ? SHIP_WORDS[reason] : `${SHIP_WORDS[reason]} (${detail})` });

function ownerStanding(store: Store, thread: FlexibleThreadRow, by: string): { generation: number; termsId: number; termsDigest: string } | FlexibleShipRefusal {
  if (thread.createdBy !== by) return refuse("not-owner");
  const account = store.accountOf(by);
  if (account === null || account.revokedAt !== null || account.role !== "approver" || !store.accountCanAccess(by, thread.repo)) return refuse("not-an-approver");
  if (flexibleTwoPerson(store, thread.repo)) return refuse("two-person");
  const standing = flexibleStanding(store, thread.repo);
  return standing.state === "on" ? { generation: account.generation, termsId: standing.id, termsDigest: standing.digest } : refuse("not-flexible", standing.state);
}

export type ShipProof = { kind: "password-now"; password: string } | { kind: "local-owner"; held: () => boolean };
type ShipProved = { method: "password-now" } | { method: "local-owner"; localGeneration: number; accountGeneration: number };

function shipProofNow(store: Store, by: string, proof: ShipProof, repo: string): FlexibleShipRefusal | ShipProved {
  if (machineActing()) return refuse("machine-proof");
  if (proof?.kind === "password-now") {
    if (typeof proof.password !== "string" || proof.password === "") return refuse("proof-refused");
    const proved = authenticateApprover(store, by, proof.password, repo);
    return !proved.ok || !personProof(proved.method) || proved.method !== "password-now" ? refuse("proof-refused") : { method: "password-now" };
  }
  if (proof?.kind !== "local-owner" || typeof proof.held !== "function" || !proof.held()) return refuse("proof-refused");
  const local = localActNow(store, "ship-thread");
  if (local === null || local.account !== by) return refuse("proof-refused");
  const problem = laptopShipProblem(store, { owner: by, localGeneration: local.localGeneration });
  return problem !== null ? refuse("laptop", problem) : { method: "local-owner", localGeneration: local.localGeneration, accountGeneration: local.accountGeneration };
}

const turnRunning = (store: Store, thread: string): boolean => sqlGet(store, "SELECT 1 FROM thread_turn WHERE thread = ? AND status IN ('admitted', 'running')", thread) !== undefined;
export function branchHeld(store: Store, thread: string): string | null {
  const r = sqlGet(store, "SELECT candidate FROM flexible_ship WHERE thread = ? AND state IN ('imported', 'armed', 'completed', 'merged', 'cancelled', 'sent-back') ORDER BY seq DESC LIMIT 1", thread);
  return r === undefined ? null : String(r["candidate"]);
}
export const nextSeq = (store: Store, thread: string): number => Number(sqlGet(store, "SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM flexible_ship WHERE thread = ?", thread)!["n"]);
const shellWord = (text: string): string => (/^[A-Za-z0-9_./~+@%=:,-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`);
const sqlRun = (s: Store, q: string, ...a: unknown[]) => Number(s.handle.prepare(q).run(...a).changes);
const sqlGet = (s: Store, q: string, ...a: unknown[]) => s.handle.prepare(q).get(...a) as Record<string, unknown> | undefined;
const sqlAll = (s: Store, q: string, ...a: unknown[]) => s.handle.prepare(q).all(...a) as Record<string, unknown>[];
export function flexibleShipNeeds(store: Store, repo: string): { reason: "no-check" | "no-publishing"; short: string; message: string } | null {
  const noCheck = store.liveVerifyCommand(repo) === null, noPr = publicationDestinationOf(store, repo) === null;
  if (!noCheck && !noPr) return null;
  const setCheck = `toolroll verify set --repo ${shellWord(repo)} --command "<your test command>"`, setPr = `toolroll publish setup --repo ${shellWord(repo)} --yes`;
  if (noCheck && noPr) return { reason: "no-check", short: "Needs a check command and pull requests, which this project doesn't have yet.", message: `This project has no check command and can't open pull requests yet, and Ship needs both. Set a check with \`${setCheck}\`, then turn on pull requests with \`${setPr}\` (or both in Settings → Projects). Nothing was shipped.` };
  return noCheck
    ? { reason: "no-check", short: "Needs a check command, which this project doesn't have yet.", message: `This project has no check command yet, and Ship needs one: Toolroll merges only once it passes. Set one with \`${setCheck}\` (or in Settings → Projects). Nothing was shipped.` }
    : { reason: "no-publishing", short: "Needs pull requests, which this project can't open yet.", message: `This project can't open pull requests yet, and Ship needs them: the merge goes through one. Turn them on with \`${setPr}\` (or in Settings → Projects). Nothing was shipped.` };
}
export type FlexibleShipText = { title?: string; goal?: string; acceptance?: unknown };
export async function flexibleShipTerms(store: Store, input: { thread: string; by: string; text?: FlexibleShipText; runner?: Runner }):
  Promise<{ ok: true; terms: FlexibleShipTerms; digest: string; summary: ApprovalSummary } | FlexibleShipRefusal | FlexibleImportRefusal> {
  const thread = flexibleThread(store, input.thread); if (thread === null) return refuse("thread-unknown");
  const standing = ownerStanding(store, thread, input.by); if ("ok" in standing) return standing;
  const check = store.liveVerifyCommand(thread.repo); if (check === null) return refuse("no-check");
  const title = (input.text?.title ?? DEFAULT_TITLE).trim(), goal = (input.text?.goal ?? DEFAULT_GOAL).trim();
  if (validateTaskText({ title, goal }) !== null || goal === "") return refuse("invalid-request");
  const parsed = parseAcceptanceCriteria(input.text?.acceptance ?? DEFAULT_ACCEPTANCE); if (parsed.problems.length > 0 || parsed.criteria.length === 0) return refuse("invalid-request");
  const destination = publicationDestinationOf(store, thread.repo); if (destination === null) return refuse("no-publishing");
  const read = await readFlexibleCandidate(store, { thread: thread.id, ...optRunner(input.runner) }); if (!read.ok) return read;
  const seq = nextSeq(store, thread.id), terms: FlexibleShipTerms = { kind: "flexible-ship", version: FLEXIBLE_SHIP_VERSION, thread: thread.id, repo: thread.repo, owner: input.by, ownerGeneration: standing.generation, seq, base: read.base, candidate: read.candidate, branch: flexibleThreadBranch(thread.id), importRef: flexibleImportRef(thread.id, seq), changedPaths: read.changedPaths, title, goal, acceptance: parsed.criteria, outOfScope: SHIP_OUT_OF_SCOPE, check: { command: check.command, digest: check.digest }, merge: "when-checks-pass", github: destination, delegation: standing.termsDigest, network: flexibleNetworkOf(store, thread.repo), history: "beyond-base" };
  const digest = flexibleShipDigestOf(terms);
  return { ok: true, terms, digest, summary: flexibleShipSummary(terms, digest) };
}
export type FlexibleShipped = { ok: true; ship: string; seq: number; taskId: string; scopeDigest: string; importRef: string; refsChanged: string[] | null };
class ShipStop extends Error { constructor(readonly refusal: FlexibleShipRefusal) { super(refusal.message); } }
function insertFlexibleShipRow(store: Store, i: { id: string; thread: string; seq: number; repo: string; base: string; candidate: string; importRef: string; branch: string; branchBefore: string | null; terms: unknown; digest: string; summaryKey: string; by: string; generation: number; proof: string; at: string; delegationId: number; action: string; outcome: string; detail: string }): void {
  sqlRun(store, "INSERT INTO flexible_ship (id, thread, seq, repo, base_sha, candidate, import_ref, branch, branch_before, terms_json, digest, summary_key, approved_by, approved_generation, proof, approved_at, delegation_id, state, state_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)", i.id, i.thread, i.seq, i.repo, i.base, i.candidate, i.importRef, i.branch, i.branchBefore, canonicalJson(i.terms), i.digest, i.summaryKey, i.by, i.generation, i.proof, i.at, i.delegationId, i.at);
  store.recordAction({ at: i.at, actor: i.by, repo: i.repo, taskId: null, runId: null, source: "work", action: i.action, outcome: i.outcome, detail: i.detail });
}
async function importOrRefuseShip(store: Store, i: { digest: string; thread: string; seq: number; repo: string; expected: string; branchBefore: string | null; by: string; now: Date; runner?: Runner; recordRefusalAction?: boolean }): Promise<{ ok: true; refsChanged: string[] | null } | FlexibleImportRefusal> {
  const at = i.now.toISOString(), imported = await importFlexibleCandidate(store, { thread: i.thread, seq: i.seq, expected: i.expected, branchBefore: i.branchBefore, by: i.by, now: i.now, ...optRunner(i.runner) });
  store.transact(() => {
    if (!imported.ok) {
      const outcome = "check" in imported ? imported.check : imported.reason;
      sqlRun(store, "UPDATE flexible_ship SET state = 'refused', reason = ?, detail = ?, state_at = ? WHERE id = ? AND state = 'approved'", outcome, imported.message.slice(0, 2000), at, i.digest);
      if (i.recordRefusalAction) store.recordAction({ at, actor: i.by, repo: i.repo, taskId: null, runId: null, source: "work", action: "flexible ship refused", outcome, detail: `thread ${i.thread} · ship ${i.seq} · ${imported.message}`.slice(0, 2000) });
    } else sqlRun(store, "UPDATE flexible_ship SET state = 'imported', state_at = ? WHERE id = ? AND state = 'approved'", at, i.digest);
  });
  return imported.ok ? { ok: true, refsChanged: imported.refsChanged } : imported;
}
export async function shipFlexible(store: Store, input: { thread: string; by: string; proof: ShipProof; shownDigest: string; shownKey: string; text?: FlexibleShipText; now: Date; runner?: Runner }): Promise<FlexibleShipped | FlexibleShipRefusal | FlexibleImportRefusal> {
  const first = flexibleThread(store, input.thread); if (first === null) return refuse("thread-unknown");
  const proved = shipProofNow(store, input.by, input.proof, first.repo); if ("ok" in proved) return proved;
  const locked = await withFlexibleThreadLock(input.thread, () => shipLocked(store, input));
  return locked.ok === false && (locked.reason === "not-available" || locked.reason === "thread-unknown") ? refuse(locked.reason) : locked as FlexibleShipped | FlexibleShipRefusal | FlexibleImportRefusal;
}
async function shipLocked(store: Store, input: { thread: string; by: string; proof: ShipProof; shownDigest: string; shownKey: string; text?: FlexibleShipText; now: Date; runner?: Runner }): Promise<FlexibleShipped | FlexibleShipRefusal | FlexibleImportRefusal> {
  if (turnRunning(store, input.thread) || unsettledLaunch(store, input.thread) !== null) return refuse("thread-running");
  const shown = await flexibleShipTerms(store, { thread: input.thread, by: input.by, ...(input.text === undefined ? {} : { text: input.text }), ...optRunner(input.runner) });
  if (!shown.ok) return shown;
  if (shown.digest !== input.shownDigest || shown.summary.key !== input.shownKey) return refuse("changed");
  const { terms, digest } = shown, now = input.now.toISOString();
  const recorded = store.transact((): FlexibleShipRefusal | { branchBefore: string | null } => {
    const thread = flexibleThread(store, input.thread); if (thread === null || thread.state !== "ready") return refuse("thread-unknown");
    const again = shipProofNow(store, input.by, input.proof, thread.repo); if ("ok" in again) return again;
    const standing = ownerStanding(store, thread, input.by); if ("ok" in standing) return standing;
    if (standing.generation !== terms.ownerGeneration || (again.method === "local-owner" && again.accountGeneration !== standing.generation)) return refuse("stale-generation");
    if (standing.termsDigest !== terms.delegation || nextSeq(store, thread.id) !== terms.seq || sqlGet(store, "SELECT 1 FROM flexible_ship WHERE id = ?", digest) !== undefined) return refuse("changed");
    const branchBefore = branchHeld(store, thread.id);
    insertFlexibleShipRow(store, { id: digest, thread: thread.id, seq: terms.seq, repo: thread.repo, base: terms.base, candidate: terms.candidate, importRef: terms.importRef, branch: terms.branch, branchBefore, terms, digest, summaryKey: shown.summary.key, by: input.by, generation: standing.generation, proof: again.method, at: now, delegationId: standing.termsId, action: "flexible ship approved", outcome: "flexible-ship", detail: `thread ${thread.id} · ship ${terms.seq} · terms ${digest} · candidate ${terms.candidate} · ${again.method} · generation ${standing.generation}` });
    if (again.method === "local-owner") sqlRun(store, "INSERT INTO flexible_ship_laptop (ship, owner, local_generation, account_generation, consented_at) VALUES (?, ?, ?, ?, ?)", digest, input.by, again.localGeneration, again.accountGeneration, now);
    return { branchBefore };
  });
  if ("ok" in recorded) return recorded;
  const imported = await importOrRefuseShip(store, { digest, thread: input.thread, seq: terms.seq, repo: terms.repo, expected: terms.candidate, branchBefore: recorded.branchBefore, by: input.by, now: input.now, recordRefusalAction: true, ...optRunner(input.runner) });
  return !imported.ok ? imported : fileAndSeal(store, { terms, digest, by: input.by, token: input.proof.kind === "password-now" ? input.proof.password : "", now: input.now, refsChanged: imported.refsChanged, ...optRunner(input.runner) });
}
async function fileAndSeal(store: Store, input: { terms: FlexibleShipTerms; digest: string; by: string; token: string; now: Date; refsChanged: string[] | null; runner?: Runner }): Promise<FlexibleShipped | FlexibleShipRefusal> {
  const { terms, digest } = input, taskId = flexibleShipTaskId(digest), branch = taskBranch(taskId), runner = optRunner(input.runner);
  const kept = (refusal: FlexibleShipRefusal) => { store.transact(() => { sqlRun(store, "UPDATE flexible_ship SET detail = ?, state_at = ? WHERE id = ? AND state = 'imported'", refusal.message.slice(0, 2000), input.now.toISOString(), digest); }); return refusal; };
  if (store.lookupRef(taskId) !== null) return kept(refuse("handoff-failed", "its task already exists"));
  if (!await flexibleTaskBranch(store, { thread: terms.thread, branch, at: terms.base, make: true, ...runner })) return kept(refuse("handoff-failed", "its task's branch couldn't be made"));
  try {
    return store.transact(() => {
      // Interactive agent threads still on, read in this same arming transaction.
      if (!flexibleAvailable(store)) throw new ShipStop(refuse("not-available"));
      if (sqlGet(store, "SELECT state FROM flexible_ship WHERE id = ?", digest)?.["state"] !== "imported") throw new ShipStop(refuse("wrong-state"));
      const laptop = laptopShipBinding(store, digest);
      if (laptop !== null) { const p = laptopShipProblem(store, { owner: laptop.owner, localGeneration: laptop.localGeneration }); if (p !== null) throw new ShipStop(refuse("laptop", p)); }
      const sealed = fileAndSealVerifyTask(store, { taskId, title: terms.title, repo: terms.repo, goal: terms.goal, outOfScope: terms.outOfScope, acceptance: terms.acceptance, filedVia: `${FLEXIBLE_FILED_PREFIX}${digest}`, actor: input.by, candidate: terms.candidate, token: input.token, now: input.now });
      if (!sealed.ok) throw new ShipStop(refuse(sealed.kind === "handoff" ? "handoff-failed" : "approval-refused", sealed.message));
      if (sqlRun(store, "UPDATE flexible_ship SET state = 'armed', task_id = ?, scope_digest = ?, detail = NULL, state_at = ? WHERE id = ? AND state = 'imported'", sealed.taskId, sealed.scopeDigest, input.now.toISOString(), digest) !== 1) throw new ShipStop(refuse("wrong-state"));
      store.recordAction({ at: input.now.toISOString(), actor: input.by, repo: terms.repo, taskId: sealed.taskId, runId: null, source: "work", action: "flexible ship armed", outcome: "flexible-ship", detail: `thread ${terms.thread} · ship ${terms.seq} · terms ${digest} · scope ${sealed.scopeDigest} · candidate ${terms.candidate}` });
      return { ok: true as const, ship: digest, seq: terms.seq, taskId: sealed.taskId, scopeDigest: sealed.scopeDigest, importRef: terms.importRef, refsChanged: input.refsChanged };
    });
  } catch (error) {
    await flexibleTaskBranch(store, { thread: terms.thread, branch, at: terms.base, make: false, ...runner });
    if (error instanceof ShipStop && error.refusal.reason === "laptop") return endedAtSeal(store, { terms, digest, by: input.by, now: input.now, refusal: error.refusal, ...runner });
    return error instanceof ShipStop ? kept(error.refusal) : kept(refuse("handoff-failed", error instanceof Error ? error.message.slice(0, 300) : undefined));
  }
}
async function endedAtSeal(store: Store, input: { terms: FlexibleShipTerms; digest: string; by: string; now: Date; refusal: FlexibleShipRefusal; runner?: Runner }): Promise<FlexibleShipRefusal> {
  const { terms, digest, refusal } = input, at = input.now.toISOString(), row = sqlGet(store, "SELECT branch_before FROM flexible_ship WHERE id = ? AND state = 'imported' AND task_id IS NULL", digest);
  const putBack = row === undefined ? null : await removeFlexibleImportRefs(store, { thread: terms.thread, seq: terms.seq, candidate: terms.candidate, branchBefore: row["branch_before"] === null ? null : String(row["branch_before"]), ...optRunner(input.runner) });
  store.transact(() => {
    if (putBack?.ok === true) sqlRun(store, "UPDATE flexible_ship SET state = 'removed', reason = ?, detail = ?, state_at = ? WHERE id = ? AND state = 'imported' AND task_id IS NULL", refusal.reason, refusal.message.slice(0, 2000), at, digest);
    else sqlRun(store, "UPDATE flexible_ship SET detail = ?, state_at = ? WHERE id = ? AND state = 'imported'", refusal.message.slice(0, 2000), at, digest);
    store.recordAction({ at, actor: input.by, repo: terms.repo, taskId: null, runId: null, source: "policy", action: "flexible ship ended at seal", outcome: refusal.reason, detail: `ship ${digest} · ${refusal.message}`.slice(0, 2000) });
  });
  return refusal;
}
export type FlexibleShipRow = { id: string; thread: string; seq: number; repo: string; base: string; candidate: string; importRef: string; branch: string; branchBefore: string | null; terms: FlexibleShipTerms; approvedBy: string; approvedGeneration: number; state: string; reason: string | null; detail: string | null; taskId: string | null; scopeDigest: string | null; feedback: string | null; mergeHead: string | null; checkReceipt: string | null; mergeToken: string | null; mergeReservedAt: string | null; delegationId: number; stateAt: string; proof: string };
function readFlexibleShipRow(row: Record<string, unknown> | undefined): FlexibleShipRow | null {
  if (row === undefined) return null;
  let terms: FlexibleShipTerms; try { terms = JSON.parse(String(row["terms_json"])) as FlexibleShipTerms; } catch { return null; }
  if (canonicalJson(terms) !== row["terms_json"] || flexibleShipDigestOf(terms) !== row["digest"] || row["id"] !== row["digest"] || terms.kind !== "flexible-ship" || terms.version !== FLEXIBLE_SHIP_VERSION || terms.thread !== row["thread"] || terms.seq !== row["seq"] || terms.repo !== row["repo"] || terms.base !== row["base_sha"] || terms.candidate !== row["candidate"] || terms.importRef !== row["import_ref"] || terms.branch !== row["branch"] || terms.owner !== row["approved_by"] || terms.ownerGeneration !== row["approved_generation"]) return null;
  const text = (k: string) => (row[k] === null || row[k] === undefined ? null : String(row[k]));
  return { id: String(row["id"]), thread: terms.thread, seq: terms.seq, repo: terms.repo, base: terms.base, candidate: terms.candidate, importRef: terms.importRef, branch: terms.branch, branchBefore: text("branch_before"), terms, approvedBy: String(row["approved_by"]), approvedGeneration: Number(row["approved_generation"]), state: String(row["state"]), reason: text("reason"), detail: text("detail"), taskId: text("task_id"), scopeDigest: text("scope_digest"), feedback: text("feedback"), mergeHead: text("merge_head"), checkReceipt: text("check_receipt"), mergeToken: text("merge_token"), mergeReservedAt: text("merge_reserved_at"), delegationId: Number(row["delegation_id"]), stateAt: String(row["state_at"]), proof: String(row["proof"]) };
}
export function flexibleShipsOf(store: Store, thread: string): { ok: true; ships: FlexibleShipRow[] } | FlexibleShipRefusal {
  return { ok: true, ships: sqlAll(store, "SELECT * FROM flexible_ship WHERE thread = ? ORDER BY seq DESC", thread).map(readFlexibleShipRow).filter((one): one is FlexibleShipRow => one !== null) };
}
const rowOfTask = (store: Store, taskId: string) => readFlexibleShipRow(sqlGet(store, "SELECT * FROM flexible_ship WHERE task_id = ?", taskId));
function shipOfTask(store: Store, taskId: string): FlexibleShipRow | null {
  const via = store.filedViaOf(taskId); if (via === null || !via.startsWith(FLEXIBLE_FILED_PREFIX)) return null;
  const ship = rowOfTask(store, taskId); if (ship === null || via !== `${FLEXIBLE_FILED_PREFIX}${ship.id}` || taskId !== flexibleShipTaskId(ship.id)) return null;
  const scope = store.getScope(taskId);
  return scope === null || scope.digest !== ship.scopeDigest || scope.candidate !== ship.candidate || !approvalOf(scope).approved ? null : ship;
}
const inFlight = new Set<string>(); const FLEXIBLE_STALE_MERGE_MS = 15 * 60_000;
function shipCheckRecoveryHeld(store: Store, taskId: string | null): boolean {
  if (taskId === null || sqlGet(store, "SELECT 1 FROM action_ledger WHERE action = ? LIMIT 1", CHECK_RECOVERY_HELD) === undefined) return false;
  const ref = store.lookupRef(taskId), seed = ref === null ? undefined : sqlGet(store, "SELECT id FROM run WHERE task_ref = ? ORDER BY id DESC LIMIT 1", ref.id);
  return seed === undefined || readCheckRecoveryHoldsForRun(store, Number(seed["id"])).kind !== "no-evidence";
}
const proveShipCheckRecovery = (store: Store, taskId: string | null) => { if (shipCheckRecoveryHeld(store, taskId)) throw new ShipStop(refuse("recovery-held")); };
function cancelArmed(store: Store, ship: Pick<FlexibleShipRow, "id" | "repo" | "taskId">, why: string, now: Date, actor = "toolroll", recoveryGuard = false): boolean {
  return store.transact(() => {
    if (recoveryGuard) proveShipCheckRecovery(store, ship.taskId);
    if (sqlRun(store, "UPDATE flexible_ship SET state = 'cancelled', detail = ?, state_at = ? WHERE id = ? AND state IN ('armed', 'completed')", why.slice(0, 2000), now.toISOString(), ship.id) !== 1) return false;
    store.recordAction({ at: now.toISOString(), actor, repo: ship.repo, taskId: ship.taskId, runId: null, source: actor === "toolroll" ? "policy" : "work", action: "flexible merge cancelled", outcome: "cancelled", detail: why.slice(0, 2000) });
    return true;
  });
}
function authorityProblem(store: Store, ship: FlexibleShipRow): string | null {
  const thread = flexibleThread(store, ship.thread); if (thread === null) return "its thread is gone";
  const standing = ownerStanding(store, thread, ship.approvedBy); if ("ok" in standing) return `the person's authority ended: ${standing.message}`;
  if (standing.generation !== ship.approvedGeneration) return "the person's account changed since they shipped it";
  if (standing.termsId !== ship.delegationId || standing.termsDigest !== ship.terms.delegation) return "the project's Flexible terms it was shipped under ended";
  if (ship.taskId === null || shipOfTask(store, ship.taskId) === null) return "its task's sealed terms no longer hold";
  if (store.getTask(ship.taskId)?.state === "cancelled") return "its task was cancelled";
  const destination = publicationDestinationOf(store, ship.repo);
  if (destination === null || canonicalJson(destination) !== canonicalJson(ship.terms.github)) return "where it merges, or what Toolroll may do there, changed since it was shipped";
  if (store.liveVerifyCommand(ship.repo)?.digest !== ship.terms.check.digest) return "the project's check command changed since it was shipped";
  if (ship.proof === "local-owner") {
    const laptop = laptopShipBinding(store, ship.id); if (laptop === null) return "its laptop consent can't be read";
    const problem = laptopShipProblem(store, { owner: laptop.owner, localGeneration: laptop.localGeneration });
    if (problem !== null) return `it was shipped without a password from the workbench, and ${problem}`;
  }
  return null;
}
export type FlexibleArmedStep = { ok: true; state: "waiting" | "completed" | "merged"; why?: string } | FlexibleShipRefusal;
export async function mergeArmedFlexible(store: Store, input: { taskId: string; root: string; exec?: PublishExec; clock?: () => Date; runner?: Runner }): Promise<FlexibleArmedStep> {
  if (!flexibleAvailable(store)) return refuse("not-available");
  const clock = input.clock ?? (() => new Date()), found = rowOfTask(store, input.taskId);
  if (found === null) return refuse("not-found");
  if (found.state === "merging") return { ok: true, state: "waiting", why: "its merge is under way; its outcome is read back from GitHub" };
  if (found.state !== "armed" && found.state !== "completed") return refuse("wrong-state", found.state);
  if (shipCheckRecoveryHeld(store, found.taskId)) return refuse("recovery-held");
  const stop = (why: string): FlexibleShipRefusal => { try { cancelArmed(store, found, why, clock(), "toolroll", true); } catch (e) { if (e instanceof ShipStop) return e.refusal; throw e; } return refuse("cancelled", why); };
  const lapsed = authorityProblem(store, found); if (lapsed !== null) return stop(lapsed);
  let project: string; try { project = realpathSync(found.repo); } catch { return { ok: true, state: "waiting", why: "the project can't be read" }; }
  let based: Awaited<ReturnType<typeof run>>;
  try { based = await hardenedGit((f, a, o) => { proveShipCheckRecovery(store, found.taskId); return (input.runner ?? run)(f, a, o); }, "read", { repo: project })("git", ["--no-replace-objects", "merge-base", "--is-ancestor", found.base, `refs/heads/${found.terms.github.base}`], { cwd: project, timeoutMs: 30_000 }); }
  catch (e) { if (e instanceof ShipStop) return e.refusal; throw e; }
  if (shipCheckRecoveryHeld(store, found.taskId)) return refuse("recovery-held");
  if (based.code === 1) return stop(`its starting commit is no longer on ${found.terms.github.base}`);
  if (based.code !== 0) return { ok: true, state: "waiting", why: `${found.terms.github.base} couldn't be read` };
  const newest = newestBuilderRun(store, input.taskId);
  if (newest === null || newest.headRevision === null || newest.finishedAt == null) return { ok: true, state: "waiting", why: "its check task hasn't finished" };
  const head = newest.headRevision;
  if (head !== found.candidate) return stop("the result isn't the shipped commit itself; another commit, even with identical files, needs a new Ship");
  const check = passingCheckDigest(store, input.root, newest.id, found.candidate, found.terms.check.digest, clock());
  if (found.state === "armed") {
    if (check === null) return { ok: true, state: "waiting", why: "the check hasn't passed on this exact commit" };
    const receipt = assignmentOf(store, input.taskId, clock(), { principal: "operator", repos: [found.repo] }, input.root)?.receipt ?? null;
    if (receipt === null || receipt.runId !== newest.id || (receipt.head !== null && receipt.head !== head)) return { ok: true, state: "waiting", why: "its result isn't ready to complete yet" };
    let cancelled: FlexibleShipRefusal | null = null;
    try {
      store.transact(() => {
        cancelled = null;
        if (!flexibleAvailable(store)) throw new ShipStop(refuse("not-available"));
        const again = rowOfTask(store, input.taskId); if (again === null || again.state !== "armed") throw new ShipStop(refuse("wrong-state"));
        proveShipCheckRecovery(store, again.taskId);
        const problem = authorityProblem(store, again);
        if (problem !== null) { cancelArmed(store, again, problem, clock(), "toolroll", true); cancelled = refuse("cancelled", problem); return; }
        openPrForShip(store, { taskId: input.taskId, receiptDigest: receipt.digest, runId: newest.id, by: again.approvedBy, approvedGeneration: again.approvedGeneration, repo: again.repo, root: input.root, now: clock(), beforeOpen: () => proveShipCheckRecovery(store, again.taskId), afterOpen: pub => {
          if (pub.headSha !== head || pub.githubRepo !== again.terms.github.repo || pub.base !== again.terms.github.base) throw new ShipStop(refuse("wrong-state", "its pull request would go somewhere other than the shipped commit and destination"));
          const at = clock().toISOString(); proveShipCheckRecovery(store, again.taskId);
          sqlRun(store, "UPDATE flexible_ship SET state = 'completed', merge_head = ?, merge_at = ?, check_receipt = ?, state_at = ? WHERE id = ? AND state = 'armed'", head, at, check, at, again.id);
          store.recordAction({ at, actor: again.approvedBy, repo: again.repo, taskId: input.taskId, runId: newest.id, source: "work", action: "flexible ship completed", outcome: head, detail: `ship ${again.id} · checked head ${head} · check receipt ${check} · pull request owed to ${again.terms.github.repo} ${again.terms.github.base}` });
        } });
      });
    } catch (e) { if (e instanceof ShipStop) return e.refusal.reason === "cancelled" || e.refusal.reason === "recovery-held" ? e.refusal : { ok: true, state: "waiting", why: e.refusal.message }; throw e; }
    return cancelled ?? { ok: true, state: "completed" };
  }
  const publication = store.publicationForRun(newest.id);
  if (head !== found.mergeHead || publication === null || publication.headSha !== found.mergeHead) return stop("the result's head changed since its check passed");
  if (publication.githubRepo !== found.terms.github.repo || publication.base !== found.terms.github.base) return stop("its pull request goes somewhere other than the signed destination");
  if (check === null || check !== found.checkReceipt) return { ok: true, state: "waiting", why: "the check no longer stands on this exact commit" };
  if (publication.prNumber === null) return { ok: true, state: "waiting", why: "its pull request isn't open yet" };
  const prNumber = publication.prNumber, token = randomBytes(16).toString("hex");
  const destination = (seen: PullRequestSeen) => pullRequestDestinationMismatch(found.terms.github, prNumber, seen) ?? (seen.head !== found.mergeHead ? "its pull request on GitHub shows another commit than the one whose check passed" : null);
  if (shipCheckRecoveryHeld(store, found.taskId)) return refuse("recovery-held");
  inFlight.add(token);
  let merged: Awaited<ReturnType<typeof mergePullRequest>>;
  try {
    merged = await mergePullRequest(store, { runId: newest.id, by: found.approvedBy, flexibleShip: found.id, flexibleToken: token, clock, destination, ...(input.exec === undefined ? {} : { exec: input.exec }), proceed: seen => reserveMerge(store, { ship: found.id, token, runId: newest.id, root: input.root, now: clock(), seen, prNumber }) });
  } catch (e) { if (e instanceof ShipStop) return e.refusal; throw e; } finally { inFlight.delete(token); }
  const landedElsewhere = merged.ok ? (merged.seen === undefined ? "GitHub didn't say where it merged" : destination(merged.seen)) : merged.reason === "elsewhere" ? merged.message : null;
  if (landedElsewhere !== null) {
    let held = false;
    store.transact(() => {
      if (shipCheckRecoveryHeld(store, found.taskId)) { held = true; return; }
      if (sqlRun(store, "UPDATE flexible_ship SET state = 'cancelled', merge_token = NULL, merge_reserved_at = NULL, detail = ?, state_at = ? WHERE id = ? AND state IN ('completed', 'merging')", `${landedElsewhere} (GitHub reports it merged there, not as this Ship's merge)`.slice(0, 2000), clock().toISOString(), found.id) === 1)
        store.recordAction({ at: clock().toISOString(), actor: "toolroll", repo: found.repo, taskId: input.taskId, runId: newest.id, source: "policy", action: "flexible merge cancelled", outcome: "merged-elsewhere", detail: `ship ${found.id} · ${landedElsewhere}`.slice(0, 2000) });
    });
    return held ? { ok: true, state: "waiting", why: SHIP_WORDS["recovery-held"] } : refuse("cancelled", landedElsewhere);
  }
  const after = rowOfTask(store, input.taskId);
  if (merged.ok) {
    recordMergedShip(store, { table: "flexible_ship", id: found.id, actor: found.approvedBy, repo: found.repo, taskId: input.taskId, runId: newest.id, action: "flexible merged", outcome: merged.commit ?? "merged", detail: `ship ${found.id} · head ${head}${after?.state === "completed" ? " · found already merged on GitHub" : ""}`, at: clock().toISOString() });
    return { ok: true, state: "merged" };
  }
  if (after?.state === "cancelled") return refuse("cancelled", after.detail ?? merged.message);
  return after?.state === "merging" && after.mergeToken === token ? settleMerging(store, after, input.exec, clock) : { ok: true, state: "waiting", why: merged.message };
}
function reserveMerge(store: Store, input: { ship: string; token: string; runId: number; root: string; now: Date; seen: { base: string | null; url: string | null; head: string | null }; prNumber: number }): boolean {
  if (!flexibleAvailable(store)) return false;
  const ship = readFlexibleShipRow(sqlGet(store, "SELECT * FROM flexible_ship WHERE id = ?", input.ship));
  if (ship === null || ship.state !== "completed" || ship.taskId === null) return false;
  proveShipCheckRecovery(store, ship.taskId);
  const problem = pullRequestDestinationMismatch(ship.terms.github, input.prNumber, input.seen) ?? authorityProblem(store, ship);
  if (problem !== null) { cancelArmed(store, ship, problem, input.now, "toolroll", true); return false; }
  const newest = newestBuilderRun(store, ship.taskId);
  if (newest === null || newest.id !== input.runId || newest.headRevision !== ship.candidate || ship.mergeHead !== ship.candidate) return false;
  if (passingCheckDigest(store, input.root, newest.id, ship.candidate, ship.terms.check.digest, input.now) !== ship.checkReceipt) return false;
  const at = input.now.toISOString(); proveShipCheckRecovery(store, ship.taskId);
  if (sqlRun(store, "UPDATE flexible_ship SET state = 'merging', merge_token = ?, merge_reserved_at = ?, state_at = ? WHERE id = ? AND state = 'completed'", input.token, at, at, ship.id) !== 1) return false;
  store.recordAction({ at, actor: ship.approvedBy, repo: ship.repo, taskId: ship.taskId, runId: newest.id, source: "work", action: "flexible merge reserved", outcome: ship.candidate, detail: `ship ${ship.id}` });
  return true;
}
async function settleMerging(store: Store, ship: FlexibleShipRow, exec: PublishExec | undefined, clock: () => Date): Promise<FlexibleArmedStep> {
  const newest = ship.taskId === null ? null : newestBuilderRun(store, ship.taskId), publication = newest === null ? null : store.publicationForRun(newest.id);
  if (publication === null || publication.prNumber === null) return { ok: true, state: "waiting", why: "its merge's outcome can't be read yet" };
  const viewed = await (exec ?? run)("gh", ["pr", "view", String(publication.prNumber), "--repo", ship.terms.github.repo, "--json", "state,headRefOid,mergeCommit,baseRefName,url"], { timeoutMs: 60_000 });
  let state = "", headOid: string | null = null, commit: string | null = null, base: string | null = null, url: string | null = null;
  try {
    const p = JSON.parse(viewed.stdout) as { state?: unknown; headRefOid?: unknown; mergeCommit?: { oid?: unknown } | null; baseRefName?: unknown; url?: unknown };
    state = String(p.state ?? "").toUpperCase(); headOid = typeof p.headRefOid === "string" ? p.headRefOid : null; commit = typeof p.mergeCommit?.oid === "string" ? p.mergeCommit.oid : null;
    base = typeof p.baseRefName === "string" ? p.baseRefName : null; url = typeof p.url === "string" ? p.url : null;
  } catch { state = ""; }
  if (viewed.code !== 0 || state === "") return { ok: true, state: "waiting", why: "GitHub couldn't be read to settle the merge" };
  const at = clock().toISOString(), elsewhere = pullRequestDestinationMismatch(ship.terms.github, publication.prNumber, { base, url });
  const outcome: "merged" | "completed" | "cancelled" = elsewhere !== null ? "cancelled" : state === "MERGED" ? "merged" : state === "OPEN" && headOid === ship.mergeHead ? "completed" : "cancelled";
  const why = elsewhere !== null ? `${elsewhere}${state === "MERGED" ? " (GitHub merged it there)" : ""}` : `its pull request is ${state.toLowerCase()} on GitHub${headOid !== ship.mergeHead ? " on another commit" : ""}`;
  let held = false;
  store.transact(() => {
    if (shipCheckRecoveryHeld(store, ship.taskId) && !(state === "MERGED" && elsewhere === null && headOid === ship.mergeHead)) { held = true; return; }
    if (sqlRun(store, `UPDATE flexible_ship SET state = ?, merge_token = NULL, merge_reserved_at = NULL, state_at = ?${outcome === "cancelled" ? ", detail = ?" : ""} WHERE id = ? AND state = 'merging' AND merge_token = ?`, ...(outcome === "cancelled" ? [outcome, at, why.slice(0, 2000), ship.id, ship.mergeToken] : [outcome, at, ship.id, ship.mergeToken])) === 1)
      store.recordAction({ at, actor: "toolroll", repo: ship.repo, taskId: ship.taskId, runId: newest?.id ?? null, source: "policy", action: outcome === "merged" ? "flexible merged" : outcome === "completed" ? "flexible merge released" : "flexible merge cancelled", outcome: outcome === "merged" ? commit ?? "merged" : outcome, detail: `ship ${ship.id} · read back from GitHub: ${state.toLowerCase()}` });
  });
  return held ? { ok: true, state: "waiting", why: SHIP_WORDS["recovery-held"] } : outcome === "merged" ? { ok: true, state: "merged" } : outcome === "completed" ? { ok: true, state: "waiting", why: "the merge didn't happen; it will be tried again once everything still holds" } : refuse("cancelled", why);
}
export async function reconcileFlexibleShips(store: Store, input: { now: Date; runner?: Runner; lockWaitMs?: number }): Promise<{ ok: true; settled: number } | FlexibleShipRefusal> {
  let settled = 0;
  for (const raw of sqlAll(store, "SELECT * FROM flexible_ship WHERE state = 'approved' ORDER BY thread, seq")) {
    const id = String(raw["id"]), thread = String(raw["thread"]);
    try {
      const done = await withFlexibleThreadLock(thread, async () => {
        const row = sqlGet(store, "SELECT * FROM flexible_ship WHERE id = ? AND state = 'approved'", id); if (row === undefined) return false;
        const put = await settleInterruptedImport(store, { thread, seq: Number(row["seq"]), candidate: String(row["candidate"]), branchBefore: row["branch_before"] === null ? null : String(row["branch_before"]), ...optRunner(input.runner) });
        const words = put.ok ? `interrupted before it finished; import ref ${put.importRef}, thread branch ${put.branch}` : `interrupted before it finished; its refs couldn't be checked: ${put.message}`;
        return store.transact(() => {
          if (sqlRun(store, "UPDATE flexible_ship SET state = 'failed', reason = 'interrupted', detail = ?, state_at = ? WHERE id = ? AND state = 'approved'", words.slice(0, 2000), input.now.toISOString(), id) !== 1) return false;
          store.recordAction({ at: input.now.toISOString(), actor: "toolroll", repo: String(row["repo"]), taskId: null, runId: null, source: "policy", action: "flexible ship interrupted", outcome: "failed", detail: `ship ${id} · ${words}`.slice(0, 2000) });
          return true;
        });
      }, input.lockWaitMs ?? 200);
      if (done === true) settled++;
    } catch { continue; }
  }
  return { ok: true, settled };
}
export type FlexibleArmedReport = { ok: true; reconciled: number; completed: number; merged: number; cancelled: number; waiting: number };
export async function flexibleArmedPass(store: Store, input: { root: string; exec?: PublishExec; clock?: () => Date; runner?: Runner }): Promise<FlexibleArmedReport | FlexibleShipRefusal> {
  const clock = input.clock ?? (() => new Date()), runner = optRunner(input.runner), reconciled = await reconcileFlexibleShips(store, { now: clock(), ...runner });
  const before = new Date(clock().getTime() - FLEXIBLE_STALE_MERGE_MS).toISOString();
  let uncertain = 0;
  for (const raw of sqlAll(store, "SELECT * FROM flexible_ship WHERE state = 'merging' AND merge_reserved_at < ?", before)) {
    const ship = readFlexibleShipRow(raw); if (ship === null || ship.mergeToken === null || inFlight.has(ship.mergeToken)) continue;
    const step = await settleMerging(store, ship, input.exec, clock);
    if (!step.ok || step.state !== "waiting" || rowOfTask(store, ship.taskId!)?.state !== "merging") uncertain++;
  }
  const report: FlexibleArmedReport = { ok: true, reconciled: (reconciled.ok ? reconciled.settled : 0) + uncertain, completed: 0, merged: 0, cancelled: 0, waiting: 0 };
  for (const row of sqlAll(store, "SELECT task_id FROM flexible_ship WHERE state IN ('armed', 'completed') ORDER BY approved_at")) {
    let step: FlexibleArmedStep;
    try { step = await mergeArmedFlexible(store, { taskId: String(row["task_id"]), root: input.root, clock, ...runner, ...(input.exec === undefined ? {} : { exec: input.exec }) }); } catch { report.waiting++; continue; }
    if (!step.ok) { if (step.reason === "cancelled") report.cancelled++; continue; }
    report[step.state]++;
  }
  return report;
}
function ownersShip(store: Store, taskId: string, by: { name: string; generation: number }): FlexibleShipRow | FlexibleShipRefusal {
  const ship = shipOfTask(store, taskId) ?? rowOfTask(store, taskId);
  if (ship === null) return refuse("not-found");
  if (ship.approvedBy !== by.name) return refuse("not-owner");
  if (ship.state === "merging") return refuse("merging");
  if (ship.state !== "armed" && ship.state !== "completed") return refuse("wrong-state", ship.state);
  const account = store.accountOf(by.name);
  return account === null || account.revokedAt !== null || account.generation !== by.generation ? refuse("stale-generation") : ship;
}
export function cancelFlexibleShip(store: Store, input: { taskId: string; by: { name: string; generation: number }; now: Date }): { ok: true } | FlexibleShipRefusal {
  if (machineActing()) return refuse("machine-proof");
  return store.transact(() => {
    const ship = ownersShip(store, input.taskId, input.by); if ("ok" in ship) return ship;
    if (!cancelArmed(store, ship, `cancelled by ${input.by.name}`, input.now, input.by.name)) return refuse("wrong-state");
    store.cancelTask(input.taskId, input.now, "its Flexible Ship was cancelled");
    return { ok: true as const };
  });
}
export function sendBackFlexible(store: Store, input: { taskId: string; by: { name: string; generation: number }; feedback: string; now: Date }): { ok: true; thread: string; feedback: string } | FlexibleShipRefusal {
  if (machineActing()) return refuse("machine-proof");
  const feedback = input.feedback.trim();
  if (feedback === "" || feedback.length > 20_000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(feedback)) return refuse("invalid-request");
  return store.transact(() => {
    const ship = ownersShip(store, input.taskId, input.by); if ("ok" in ship) return ship;
    const at = input.now.toISOString();
    sqlRun(store, "UPDATE flexible_ship SET state = 'sent-back', feedback = ?, state_at = ? WHERE id = ? AND state IN ('armed', 'completed')", feedback, at, ship.id);
    const cancelled = store.cancelTask(input.taskId, input.now, "sent back to its Flexible thread");
    store.recordAction({ at, actor: input.by.name, repo: ship.repo, taskId: input.taskId, runId: null, source: "work", action: "flexible sent back", outcome: "sent-back", detail: `ship ${ship.id} · thread ${ship.thread}${cancelled.ok ? " · task cancelled" : ` · task ${cancelled.reason}`}` });
    return { ok: true as const, thread: ship.thread, feedback };
  });
}
export async function removeFlexibleImport(store: Store, input: { ship: string; by: { name: string; generation: number }; now: Date; runner?: Runner }): Promise<{ ok: true } | FlexibleShipRefusal | FlexibleImportRefusal> {
  if (machineActing()) return refuse("machine-proof");
  const ship = readFlexibleShipRow(sqlGet(store, "SELECT * FROM flexible_ship WHERE id = ?", input.ship));
  if (ship === null) return refuse("not-found");
  if (ship.state !== "imported" || ship.taskId !== null) return refuse("wrong-state", ship.state);
  if (ship.approvedBy !== input.by.name) return refuse("not-owner");
  const account = store.accountOf(input.by.name);
  if (account === null || account.revokedAt !== null || account.generation !== input.by.generation) return refuse("stale-generation");
  if (branchHeld(store, ship.thread) !== ship.candidate) return refuse("wrong-state", "a later Ship holds the branch");
  const runner = optRunner(input.runner), removed = await removeFlexibleImportRefs(store, { thread: ship.thread, seq: ship.seq, candidate: ship.candidate, branchBefore: ship.branchBefore, ...runner });
  if (!removed.ok) return removed;
  await flexibleTaskBranch(store, { thread: ship.thread, branch: taskBranch(flexibleShipTaskId(ship.id)), at: ship.base, make: false, ...runner });
  store.transact(() => {
    sqlRun(store, "UPDATE flexible_ship SET state = 'removed', state_at = ? WHERE id = ? AND state = 'imported'", input.now.toISOString(), ship.id);
    store.recordAction({ at: input.now.toISOString(), actor: input.by.name, repo: ship.repo, taskId: null, runId: null, source: "work", action: "flexible import removed", outcome: "removed", detail: `ship ${ship.id} · ${ship.importRef}` });
  });
  return { ok: true };
}
// 3. Direct Chat Ship (`direct_chat_ship`)
const DIRECT_CHAT_FILED_PREFIX = "direct-chat:", DIRECT_CHAT_SHIP_OUT_OF_SCOPE = "Verify the frozen Direct Chat snapshot commit only. Further changes need a new Ship.", DIRECT_CHAT_STALE_MERGE_MS = 15 * 60_000;
const DC_ACCEPTANCE: readonly AcceptanceCriterion[] = Object.freeze([{ id: "c1", statement: "The project's checks pass on this exact snapshot commit.", how: null, evidence: ["check"] }]);
export type DirectChatShipMode = "ship" | "keep-branch";
export type DirectChatShipState = "kept" | "imported" | "armed" | "completed" | "merging" | "merged" | "cancelled" | "failed";
type DirectChatShipDestination = { repo: string; remote: string; base: string; method: "squash" | "merge" | "rebase"; draft: boolean };
type DirectChatShipTerms = { kind: "direct-chat-ship"; version: 1; threadId: string; repo: string; owner: string; ownerGeneration: number; seq: number; mode: DirectChatShipMode; baseSha: string; worktreeDigest: string; branch: string; changedFiles: string[]; title: string; goal: string; check: { command: string; digest: string } | null; github: DirectChatShipDestination | null };
export type DirectChatShipRow = { id: string; threadId: string; seq: number; repo: string; mode: DirectChatShipMode; baseSha: string; candidateSha: string; branch: string; terms: DirectChatShipTerms; approvedBy: string; approvedGeneration: number; localGeneration: number | null; proof: "password-now" | "local-owner" | "solo-session"; state: DirectChatShipState; taskId: string | null; scopeDigest: string | null; prUrl: string | null; mergeToken: string | null; mergeReservedAt: string | null; detail: string | null; createdAt: string; stateAt: string };
export type DirectChatShipPreview = { threadId: string; mode: DirectChatShipMode; canAutoMerge: boolean; autoMergeReason: string | null; termsDigest: string; title: string; goal: string; baseSha: string; branch: string; changedFiles: string[]; checkCommand: string | null; githubRepo: string | null; githubBase: string | null; mergeSummary: string; terms: DirectChatShipTerms };
const directChatShipTaskId = (digest: string): string => `dc-${digest}`;
const directChatShipDigestOf = (terms: DirectChatShipTerms): string => createHash("sha256").update(`toolroll:direct-chat-ship:${canonicalJson(terms)}`, "utf8").digest("hex").slice(0, 32);
function dcDestinationOf(store: Store, repo: string): DirectChatShipDestination | null { const d = publicationDestinationOf(store, repo); return d === null ? null : { repo: d.repo, remote: d.remote, base: d.base, method: d.method, draft: d.draft }; }
function bindingFromThreadRow(stateRoot: string, thread: Record<string, unknown>): TrustedCloneBinding | null {
  const clonePath = String(thread["clone_path"] ?? ""), gitDir = typeof thread["git_dir"] === "string" ? thread["git_dir"] : "", configSha256 = typeof thread["config_sha256"] === "string" ? thread["config_sha256"] : "";
  return !clonePath || !gitDir || !configSha256 ? null : { stateRoot, clonePath, gitDir, configSha256 };
}
class ShipUnreadable extends Error {}
const SHIP_UNREADABLE = "A changed file in this chat couldn't be read, so nothing was shipped. Check the chat's files and try again.", SHIP_CHANGED = "The chat's files changed while shipping, so nothing was shipped. Review the updated Ship preview first.";
const dcFail = (status: number, error: string, code?: string) => ({ ok: false as const, status, error, ...(code === undefined ? {} : { code }) });
const nulPaths = (raw: string): string[] => raw.split("\0").filter(Boolean);
function cloneContentOf(binding: TrustedCloneBinding, realClone: string, rel: string): string {
  let info; try { info = lstatSync(join(realClone, rel)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return "deleted"; throw new ShipUnreadable(SHIP_UNREADABLE); }
  if (info.isSymbolicLink()) { try { return `link:${createHash("sha256").update(readlinkSync(join(realClone, rel))).digest("hex")}`; } catch { throw new ShipUnreadable(SHIP_UNREADABLE); } }
  if (!info.isFile()) throw new ShipUnreadable(SHIP_UNREADABLE);
  let blob: string; try { blob = runTrustedCloneGit(binding, ["hash-object", "--", rel]).trim(); } catch { throw new ShipUnreadable(SHIP_UNREADABLE); }
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(blob)) throw new ShipUnreadable(SHIP_UNREADABLE);
  return `blob:${(info.mode & 0o100) !== 0 ? "100755" : "100644"}:${blob}`;
}

type CloneInspection = { changedFiles: string[]; worktreeDigest: string; headSha: string; dirty: boolean; working: Map<string, string> };

function inspectCloneForShip(binding: TrustedCloneBinding, baseSha: string): CloneInspection {
  const verified = assertTrustedCloneGit(binding); if (!verified.ok) throw new Error(verified.error);
  const headSha = runTrustedCloneGit(binding, ["rev-parse", "HEAD"]).trim(), status = runTrustedCloneGit(binding, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  const committed = nulPaths(runTrustedCloneGit(binding, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", "--name-only", baseSha, "HEAD"]));
  const tracked = nulPaths(runTrustedCloneGit(binding, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", "--name-only", "HEAD"]));
  const untracked = nulPaths(runTrustedCloneGit(binding, ["ls-files", "-z", "--others", "--exclude-standard"]));
  const working = new Map<string, string>();
  for (const rel of [...new Set([...tracked, ...untracked])].sort()) working.set(rel, cloneContentOf(binding, verified.realClone, rel));
  const changedFiles = [...new Set([...committed, ...working.keys()])].sort(), diffRaw = runTrustedCloneGit(binding, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", baseSha]);
  const manifest = createHash("sha256"); for (const [rel, content] of working) manifest.update(`${rel}\0${content}\n`);
  return { changedFiles, worktreeDigest: createHash("sha256").update(`${headSha}\n${status}\n${diffRaw}\n${manifest.digest("hex")}`).digest("hex").slice(0, 32), headSha, dirty: working.size > 0, working };
}

function freezeSnapshotCommit(binding: TrustedCloneBinding, title: string, baseSha: string, previewed: CloneInspection): string {
  const verified = assertTrustedCloneGit(binding); if (!verified.ok) throw new Error(verified.error);
  if (runTrustedCloneGit(binding, ["rev-parse", "HEAD"]).trim() !== previewed.headSha) throw new ShipUnreadable(SHIP_CHANGED);
  if (previewed.working.size > 0) {
    const paths = [...previewed.working.keys()]; runTrustedCloneGit(binding, ["reset", "-q"]);
    try {
      try { runTrustedCloneGit(binding, ["--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], `${paths.join("\0")}\0`); } catch { throw new ShipUnreadable(SHIP_CHANGED); }
      const staged = new Map<string, string>(), raw = nulPaths(runTrustedCloneGit(binding, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "--no-abbrev", "-z", "HEAD"]));
      for (let i = 0; i < raw.length; i += 2) {
        const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ ([0-9a-f]{40,64}) ([A-Z])$/.exec(raw[i]!), rel = raw[i + 1];
        if (m === null || rel === undefined) throw new ShipUnreadable(SHIP_CHANGED);
        staged.set(rel, m[4] === "D" ? "deleted" : m[2] === "120000" ? `link:${createHash("sha256").update(runTrustedCloneGit(binding, ["cat-file", "blob", m[3]!])).digest("hex")}` : `blob:${m[2]}:${m[3]}`);
      }
      if (staged.size !== previewed.working.size) throw new ShipUnreadable(SHIP_CHANGED);
      for (const [rel, content] of previewed.working) if (staged.get(rel) !== content) throw new ShipUnreadable(SHIP_CHANGED);
    } catch (error) { try { runTrustedCloneGit(binding, ["reset", "-q"]); } catch {} throw error; }
    runTrustedCloneGit(binding, ["-c", "user.name=Toolroll Direct Chat", "-c", "user.email=direct-chat@toolroll.local", "commit", "-q", "--no-verify", "-m", `Direct chat snapshot: ${title.slice(0, 72)}`]);
  }
  const sha = runTrustedCloneGit(binding, ["rev-parse", "HEAD"]).trim();
  if (sha === baseSha) throw new Error("No changes to ship compared to base commit.");
  return sha;
}

export function directChatShipReadiness(store: Store, repo: string): { canAutoMerge: boolean; autoMergeReason: string | null; checkCommand: string | null; githubRepo: string | null; githubBase: string | null; recommendedMode: DirectChatShipMode } {
  const github = dcDestinationOf(store, repo), check = store.liveVerifyCommand(repo), canAutoMerge = github !== null && check !== null;
  const autoMergeReason = github === null ? "This project isn't connected to GitHub pull requests yet, so Save the branch instead." : check === null ? "Set a project check command in Settings before auto-merging, or Save the branch." : null;
  return { canAutoMerge, autoMergeReason, checkCommand: check?.command ?? null, githubRepo: github?.repo ?? null, githubBase: github?.base ?? null, recommendedMode: canAutoMerge ? "ship" : "keep-branch" };
}

type DcPreviewInput = { stateRoot: string; owner: string; threadId: string; mode?: DirectChatShipMode | undefined; title?: string | undefined; goal?: string | undefined };
export function previewDirectChatShip(store: Store, input: DcPreviewInput): { ok: true; preview: DirectChatShipPreview } | { ok: false; status: number; error: string } {
  const read = previewWithInspection(store, input);
  return read.ok ? { ok: true, preview: read.preview } : read;
}

function previewWithInspection(store: Store, input: DcPreviewInput): { ok: true; preview: DirectChatShipPreview; inspected: CloneInspection } | { ok: false; status: number; error: string } {
  if (!/^[0-9a-f]{32}$/.test(input.threadId)) return dcFail(400, "Invalid thread id.");
  const thread = sqlGet(store, "SELECT * FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL", input.threadId, input.owner);
  if (!thread) return dcFail(404, "Chat thread not found.");
  if (Number(thread["is_legacy"] ?? 0) === 1) return dcFail(409, "Imported chats are read-only history and cannot be shipped.");
  if (moveHeld(sqlGet(store, "SELECT request_id FROM direct_chat_turn WHERE thread_id = ? AND seq = 1", input.threadId)?.["request_id"] as string | null | undefined)) return dcFail(409, MOVE_HELD);
  if (sqlGet(store, "SELECT 1 FROM direct_chat_turn WHERE thread_id = ? AND (status = 'running' OR EXISTS (SELECT 1 FROM direct_chat_custody c WHERE c.turn_id = direct_chat_turn.id AND c.settled_at IS NULL)) LIMIT 1", input.threadId) !== undefined) return dcFail(409, "Wait for the running or stopping turn to finish before shipping this chat.");
  const account = store.accountOf(input.owner); if (account === null || account.revokedAt !== null || account.role !== "approver") return dcFail(403, "Approver standing is required to ship.");
  const binding = bindingFromThreadRow(input.stateRoot, thread); if (binding === null) return dcFail(409, "This chat has no trusted isolated clone workspace.");
  const verified = assertTrustedCloneGit(binding); if (!verified.ok) return dcFail(409, verified.error);
  const repo = String(thread["repo"]), baseSha = String(thread["base_sha"]), baseBranch = String(thread["branch"]);
  let inspected: CloneInspection;
  try { inspected = inspectCloneForShip(binding, baseSha); }
  catch (error) { return error instanceof ShipUnreadable ? dcFail(409, error.message) : dcFail(500, `Could not inspect chat clone: ${error instanceof Error ? error.message : String(error)}`); }
  if (inspected.changedFiles.length === 0) return dcFail(409, "There are no changes to ship in this chat yet.");
  const rdy = directChatShipReadiness(store, repo), github = dcDestinationOf(store, repo), check = store.liveVerifyCommand(repo);
  const mode: DirectChatShipMode = input.mode ?? rdy.recommendedMode, nextSeqVal = Number(sqlGet(store, "SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM direct_chat_ship WHERE thread_id = ?", input.threadId)!["n"]);
  const branch = mode === "keep-branch" ? `${baseBranch}-${nextSeqVal}` : baseBranch, title = (input.title?.trim() || String(thread["title"]) || "Changes from Direct Chat").slice(0, 120), goal = (input.goal?.trim() || `Ship verified changes from Direct Chat (${title}).`).slice(0, 400);
  const terms: DirectChatShipTerms = { kind: "direct-chat-ship", version: 1, threadId: input.threadId, repo, owner: input.owner, ownerGeneration: account.generation, seq: nextSeqVal, mode, baseSha, worktreeDigest: inspected.worktreeDigest, branch, changedFiles: inspected.changedFiles, title, goal, check: check ? { command: check.command, digest: check.digest } : null, github };
  const termsDigest = directChatShipDigestOf(terms), mergeSummary = mode === "ship" && rdy.canAutoMerge && github && check ? `Freezes a snapshot commit, runs ${check.command}, opens a PR into ${github.repo} (${github.base}), and merges automatically once checks pass on this exact commit.` : `Freezes a snapshot commit and saves local branch ${branch} in your main repo without pushing.`;
  return { ok: true, inspected, preview: { threadId: input.threadId, mode, canAutoMerge: rdy.canAutoMerge, autoMergeReason: rdy.autoMergeReason, termsDigest, title, goal, baseSha, branch, changedFiles: inspected.changedFiles, checkCommand: rdy.checkCommand, githubRepo: rdy.githubRepo, githubBase: rdy.githubBase, mergeSummary, terms } };
}
export function executeDirectChatShip(store: Store, input: { stateRoot: string; owner: string; threadId: string; mode: DirectChatShipMode; termsDigest: string; title?: string | undefined; goal?: string | undefined; password?: string | undefined; localOwner?: { localGeneration: number } | null | undefined; now?: Date | undefined }): { ok: true; ship: DirectChatShipRow } | { ok: false; status: number; error: string; code?: string } {
  if (machineActing()) return dcFail(403, "Only a person can ship a chat's changes.");
  if (ownerMode(store) !== "fast") return dcFail(403, "Direct chat shipping is only available on solo local installs.");
  const previewRes = previewWithInspection(store, { stateRoot: input.stateRoot, owner: input.owner, threadId: input.threadId, mode: input.mode, title: input.title, goal: input.goal });
  if (!previewRes.ok) return previewRes;
  const { preview, inspected } = previewRes;
  if (preview.termsDigest !== input.termsDigest) return dcFail(409, "Changes occurred since this preview was generated. Review the updated Ship preview first.", "terms_changed");
  if (input.mode === "ship" && !preview.canAutoMerge) return dcFail(409, preview.autoMergeReason ?? "Auto-merge isn't available for this project; Save the branch instead.", "auto_merge_unavailable");
  const thread = sqlGet(store, "SELECT * FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL", input.threadId, input.owner), binding = thread ? bindingFromThreadRow(input.stateRoot, thread) : null;
  if (!thread || binding === null) return dcFail(thread ? 409 : 404, thread ? "This chat has no trusted isolated clone workspace." : "Chat thread not found.");
  const repo = String(thread["repo"]), baseSha = String(thread["base_sha"]), now = input.now ?? new Date(), stamp = now.toISOString();
  let candidateSha: string;
  try { candidateSha = freezeSnapshotCommit(binding, preview.title, baseSha, inspected); }
  catch (error) { return error instanceof ShipUnreadable ? dcFail(409, error.message, "terms_changed") : dcFail(409, error instanceof Error ? error.message : String(error)); }
  const shipId = preview.termsDigest, termsJson = canonicalJson(preview.terms), proof: DirectChatShipRow["proof"] = input.localOwner != null ? "local-owner" : input.password && input.password !== "" ? "password-now" : "solo-session";
  const insertShipSql = "INSERT INTO direct_chat_ship (id, thread_id, seq, repo, mode, base_sha, candidate_sha, branch, terms_json, approved_by, approved_generation, local_generation, proof, state, task_id, scope_digest, pr_url, merge_token, merge_reserved_at, detail, created_at, state_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)";
  if (input.mode === "keep-branch") {
    try { fetchTrustedSnapshotIntoMainRepo({ binding, repo, candidateSha, targetRef: `refs/heads/${preview.branch}` }); } catch (e) {
      const rawMsg = e instanceof Error ? e.message : String(e);
      return dcFail(409, rawMsg.includes("checked out") || rawMsg.includes("non-fast-forward") || rawMsg.includes("rejected") ? `Branch ${preview.branch} already exists or is checked out in your main repo. Preview again to create the next snapshot branch.` : `Could not import branch into main repo: ${rawMsg}`);
    }
    store.transact(() => {
      sqlRun(store, insertShipSql, shipId, input.threadId, preview.terms.seq, repo, "keep-branch", baseSha, candidateSha, preview.branch, termsJson, input.owner, preview.terms.ownerGeneration, input.localOwner?.localGeneration ?? null, proof, "kept", stamp, stamp);
      store.recordAction({ at: stamp, actor: input.owner, repo, taskId: null, runId: null, source: "work", action: "direct chat keep-branch", outcome: candidateSha.slice(0, 12), detail: `thread ${input.threadId} · branch ${preview.branch} · commit ${candidateSha}` });
    });
    return { ok: true, ship: readDcShipRow(sqlGet(store, "SELECT * FROM direct_chat_ship WHERE id = ?", shipId))! };
  }
  if (proof === "local-owner") { const laptopErr = laptopShipProblem(store, { owner: input.owner, localGeneration: input.localOwner!.localGeneration }); if (laptopErr !== null) return dcFail(403, `Password-free Ship is unavailable: ${laptopErr}.`); }
  const taskId = directChatShipTaskId(shipId); if (store.lookupRef(taskId) !== null) return dcFail(409, "This snapshot was already shipped.");
  const branch = taskBranch(taskId);
  try { fetchTrustedSnapshotIntoMainRepo({ binding, repo, candidateSha, targetRef: `refs/heads/${branch}` }); } catch (e) { return dcFail(500, `Could not import snapshot commit into main repo: ${e instanceof Error ? e.message : String(e)}`); }
  try {
    const sealedShip = store.transact(() => {
      if (ownerMode(store, now) !== "fast") throw new Error("Direct chat shipping requires solo mode.");
      sqlRun(store, insertShipSql, shipId, input.threadId, preview.terms.seq, repo, "ship", baseSha, candidateSha, branch, termsJson, input.owner, preview.terms.ownerGeneration, input.localOwner?.localGeneration ?? null, proof, "imported", stamp, stamp);
      const sealed = fileAndSealVerifyTask(store, { taskId, title: preview.title, repo, goal: preview.goal, outOfScope: DIRECT_CHAT_SHIP_OUT_OF_SCOPE, acceptance: DC_ACCEPTANCE, filedVia: `${DIRECT_CHAT_FILED_PREFIX}${shipId}`, actor: input.owner, candidate: candidateSha, token: input.password ?? "", now });
      if (!sealed.ok) throw new Error(sealed.kind === "approval" ? `Approval refused: ${sealed.message}` : sealed.message);
      sqlRun(store, "UPDATE direct_chat_ship SET state = 'armed', task_id = ?, scope_digest = ?, state_at = ? WHERE id = ? AND state = 'imported'", sealed.taskId, sealed.scopeDigest, stamp, shipId);
      store.recordAction({ at: stamp, actor: input.owner, repo, taskId: sealed.taskId, runId: null, source: "work", action: "direct chat ship armed", outcome: "direct-chat-ship", detail: `thread ${input.threadId} · ship ${shipId} · commit ${candidateSha} · scope ${sealed.scopeDigest}` });
      return readDcShipRow(sqlGet(store, "SELECT * FROM direct_chat_ship WHERE id = ?", shipId))!;
    });
    return { ok: true, ship: sealedShip };
  } catch (e) {
    try { if (!taskBranchHeld(store, repo, branch)) runHardenedMainGit(["branch", "-D", branch], repo, { write: true }); } catch { /* keep the original failure */ }
    return dcFail(409, e instanceof Error ? e.message : String(e));
  }
}
function cancelDcShipRow(store: Store, i: { id: string; repo: string; taskId: string | null; actor: string; source: "work" | "policy"; detail: string; actionDetail: string; taskReason: string; states: string; now: Date; cancelTask?: boolean }) {
  const stamp = i.now.toISOString();
  store.transact(() => {
    sqlRun(store, `UPDATE direct_chat_ship SET state = 'cancelled', merge_token = NULL, merge_reserved_at = NULL, detail = ?, state_at = ? WHERE id = ? AND state IN (${i.states})`, i.detail.slice(0, 1000), stamp, i.id);
    store.recordAction({ at: stamp, actor: i.actor, repo: i.repo, taskId: i.taskId, runId: null, source: i.source, action: "direct chat ship cancelled", outcome: "cancelled", detail: i.actionDetail.slice(0, 1000) });
    if (i.cancelTask !== false && i.taskId !== null) { try { store.cancelTask(i.taskId, i.now, i.taskReason); } catch {} }
  });
}
export function cancelDirectChatShip(store: Store, input: { owner: string; threadId: string; shipId: string; now?: Date }): { ok: true } | { ok: false; status: number; error: string } {
  if (!/^[0-9a-f]{32}$/.test(input.threadId) || !/^[0-9a-f]{32}$/.test(input.shipId)) return { ok: false, status: 400, error: "Invalid thread or ship id." };
  const row = sqlGet(store, "SELECT * FROM direct_chat_ship WHERE id = ? AND thread_id = ? AND approved_by = ?", input.shipId, input.threadId, input.owner);
  if (!row) return { ok: false, status: 404, error: "Ship record not found." };
  const state = String(row["state"]); if (state !== "armed" && state !== "completed") return { ok: false, status: 409, error: `Cannot cancel a ship in state '${state}'.` };
  const now = input.now ?? new Date(), taskId = typeof row["task_id"] === "string" ? row["task_id"] : null;
  cancelDcShipRow(store, { id: input.shipId, repo: String(row["repo"]), taskId, actor: input.owner, source: "work", detail: "Cancelled by owner.", actionDetail: `thread ${input.threadId} · ship ${input.shipId}`, taskReason: "Direct Chat Ship cancelled by owner.", states: "'armed', 'completed'", now });
  return { ok: true };
}
export function listDirectChatShips(store: Store, threadId: string): DirectChatShipRow[] { return sqlAll(store, "SELECT * FROM direct_chat_ship WHERE thread_id = ? ORDER BY seq DESC", threadId).map(readDcShipRow).filter((one): one is DirectChatShipRow => one !== null); }
function readDcShipRow(raw: Record<string, unknown> | undefined): DirectChatShipRow | null {
  if (!raw) return null;
  let terms: DirectChatShipTerms; try { terms = JSON.parse(String(raw["terms_json"])) as DirectChatShipTerms; } catch { return null; }
  const opt = (k: string) => (typeof raw[k] === "string" ? raw[k] as string : null);
  return { id: String(raw["id"]), threadId: String(raw["thread_id"]), seq: Number(raw["seq"]), repo: String(raw["repo"]), mode: raw["mode"] === "keep-branch" ? "keep-branch" : "ship", baseSha: String(raw["base_sha"]), candidateSha: String(raw["candidate_sha"]), branch: String(raw["branch"]), terms, approvedBy: String(raw["approved_by"]), approvedGeneration: Number(raw["approved_generation"]), localGeneration: typeof raw["local_generation"] === "number" ? raw["local_generation"] : null, proof: raw["proof"] === "local-owner" ? "local-owner" : raw["proof"] === "password-now" ? "password-now" : "solo-session", state: String(raw["state"]) as DirectChatShipState, taskId: opt("task_id"), scopeDigest: opt("scope_digest"), prUrl: opt("pr_url"), mergeToken: opt("merge_token"), mergeReservedAt: opt("merge_reserved_at"), detail: opt("detail"), createdAt: String(raw["created_at"]), stateAt: String(raw["state_at"]) };
}
function directChatShipAuthorityProblem(store: Store, ship: DirectChatShipRow): string | null {
  if (ownerMode(store) !== "fast") return "install is no longer solo";
  if (!verifyApproverStanding(store, ship.approvedBy, ship.approvedGeneration, [ship.repo]).ok) return "approver standing or account generation changed";
  if (ship.proof === "local-owner") { const err = ship.localGeneration === null ? "laptop consent missing" : laptopShipProblem(store, { owner: ship.approvedBy, localGeneration: ship.localGeneration }); if (err !== null) return err; }
  return shipTaskDestinationProblem(store, { taskId: ship.taskId, scopeDigest: ship.scopeDigest, candidate: ship.candidateSha, repo: ship.repo, github: ship.terms.github, checkDigest: ship.terms.check?.digest ?? null });
}
const cancelDcArmedRow = (store: Store, ship: DirectChatShipRow, why: string, now: Date) => cancelDcShipRow(store, { id: ship.id, repo: ship.repo, taskId: ship.taskId, actor: "toolroll", source: "policy", detail: why, actionDetail: `ship ${ship.id} · ${why}`, taskReason: `Direct Chat Ship cancelled: ${why}`, states: "'armed', 'completed', 'merging'", now });
export function baseStillAncestor(repo: string, baseSha: string, remote: string, targetBranch: string): "yes" | "no" | "unknown" {
  if (!existsSync(repo)) return "unknown";
  const remoteRef = `refs/remotes/${remote}/${targetBranch}`; let targetRef = `refs/heads/${targetBranch}`;
  try { runHardenedMainGit(["rev-parse", "--verify", "--quiet", remoteRef], repo); targetRef = remoteRef; } catch {}
  try { runHardenedMainGit(["--no-replace-objects", "merge-base", "--is-ancestor", baseSha, targetRef], repo); return "yes"; } catch (e) { return (e as { status?: number }).status === 1 ? "no" : "unknown"; }
}
export type DirectChatArmedReport = { ok: true; completed: number; merged: number; cancelled: number; waiting: number };
const dcInFlightMerges = new Set<string>();
export async function directChatArmedPass(store: Store, input: { root: string; exec?: PublishExec; clock?: () => Date }): Promise<DirectChatArmedReport> {
  const clock = input.clock ?? (() => new Date()), report: DirectChatArmedReport = { ok: true, completed: 0, merged: 0, cancelled: 0, waiting: 0 };
  for (const raw of sqlAll(store, "SELECT * FROM direct_chat_ship WHERE state IN ('armed', 'completed', 'merging') ORDER BY created_at ASC")) {
    const ship = readDcShipRow(raw); if (ship === null || ship.taskId === null) continue;
    if (ship.state === "merging") {
      if (ship.mergeToken !== null && dcInFlightMerges.has(ship.mergeToken)) { report.waiting += 1; continue; }
      const reservedMs = ship.mergeReservedAt ? Date.parse(ship.mergeReservedAt) : 0;
      if (Number.isFinite(reservedMs) && clock().getTime() - reservedMs < DIRECT_CHAT_STALE_MERGE_MS) { report.waiting += 1; continue; }
      const runRow = newestBuilderRun(store, ship.taskId), pub = runRow ? store.publicationForRun(runRow.id) : null;
      if (pub?.remoteState === "MERGED") { sqlRun(store, "UPDATE direct_chat_ship SET state = 'merged', merge_token = NULL, merge_reserved_at = NULL, pr_url = ?, state_at = ? WHERE id = ? AND state = 'merging'", pub.prUrl ?? null, clock().toISOString(), ship.id); report.merged += 1; }
      else { cancelDcArmedRow(store, ship, "Merge outcome was uncertain after a restart; inspect the pull request on GitHub.", clock()); report.cancelled += 1; }
      continue;
    }
    const problem = directChatShipAuthorityProblem(store, ship); if (problem !== null) { cancelDcArmedRow(store, ship, problem, clock()); report.cancelled += 1; continue; }
    if (ship.terms.github !== null && baseStillAncestor(ship.repo, ship.baseSha, ship.terms.github.remote, ship.terms.github.base) === "no") { cancelDcArmedRow(store, ship, `Base commit is no longer an ancestor of ${ship.terms.github.remote}/${ship.terms.github.base}.`, clock()); report.cancelled += 1; continue; }
    const newest = newestBuilderRun(store, ship.taskId); if (newest === null || newest.headRevision === null || newest.finishedAt == null) { report.waiting += 1; continue; }
    if (newest.headRevision !== ship.candidateSha) { cancelDcArmedRow(store, ship, "Result commit moved away from the shipped snapshot commit.", clock()); report.cancelled += 1; continue; }
    if (ship.terms.check === null || passingCheckDigest(store, input.root, newest.id, ship.candidateSha, ship.terms.check.digest, clock()) === null) { report.waiting += 1; continue; }
    if (ship.state === "armed") {
      const receipt = assignmentOf(store, ship.taskId, clock(), { principal: "operator", repos: [ship.repo] }, input.root)?.receipt ?? null;
      if (receipt === null || receipt.runId !== newest.id) { report.waiting += 1; continue; }
      try {
        store.transact(() => openPrForShip(store, { taskId: ship.taskId!, receiptDigest: receipt.digest, runId: newest.id, by: ship.approvedBy, approvedGeneration: ship.approvedGeneration, repo: ship.repo, root: input.root, now: clock(), afterOpen: () => { sqlRun(store, "UPDATE direct_chat_ship SET state = 'completed', state_at = ? WHERE id = ? AND state = 'armed'", clock().toISOString(), ship.id); } }));
        report.completed += 1;
      } catch (e) { if (e instanceof ShipStop && e.refusal.reason === "not-an-approver") { cancelDcArmedRow(store, ship, "Approver standing ended.", clock()); report.cancelled += 1; } else report.waiting += 1; }
      continue;
    }
    const pub = store.publicationForRun(newest.id); if (pub === null || pub.prNumber === null) { report.waiting += 1; continue; }
    if (pub.headSha !== ship.candidateSha || pub.githubRepo !== ship.terms.github?.repo || pub.base !== ship.terms.github?.base) { cancelDcArmedRow(store, ship, "Pull request head or destination no longer matches shipped terms.", clock()); report.cancelled += 1; continue; }
    const token = randomBytes(16).toString("hex"); dcInFlightMerges.add(token);
    let merged: Awaited<ReturnType<typeof mergePullRequest>>;
    try {
      merged = await mergePullRequest(store, { runId: newest.id, by: ship.approvedBy, clock, ...(input.exec === undefined ? {} : { exec: input.exec }),
        proceed: seen => {
          const fail = directChatShipAuthorityProblem(store, ship) !== null ? "Authority changed before merge." : seen.head !== null && seen.head !== ship.candidateSha ? "PR head changed on GitHub." : seen.base !== null && ship.terms.github !== null && seen.base !== ship.terms.github.base ? "PR base changed on GitHub." : seen.url !== null && ship.terms.github !== null && pub.prNumber !== null && seen.url.toLowerCase() !== `https://github.com/${ship.terms.github.repo}/pull/${pub.prNumber}`.toLowerCase() ? "PR repository or number changed on GitHub." : null;
          if (fail !== null) { cancelDcArmedRow(store, ship, fail, clock()); return false; }
          const at = clock().toISOString();
          return sqlRun(store, "UPDATE direct_chat_ship SET state = 'merging', merge_token = ?, merge_reserved_at = ?, state_at = ? WHERE id = ? AND state = 'completed'", token, at, at, ship.id) === 1;
        } });
    } finally { dcInFlightMerges.delete(token); }
    if (merged.ok) {
      recordMergedShip(store, { table: "direct_chat_ship", id: ship.id, actor: ship.approvedBy, repo: ship.repo, taskId: ship.taskId, runId: newest.id, action: "direct chat merged", outcome: merged.commit ?? "merged", detail: `ship ${ship.id} · commit ${ship.candidateSha}`, prUrl: pub.prUrl ?? null, at: clock().toISOString() });
      report.merged += 1;
    } else if (merged.reason === "closed" || merged.reason === "moved" || merged.reason === "elsewhere") { cancelDcArmedRow(store, ship, merged.message, clock()); report.cancelled += 1; }
    else { sqlRun(store, "UPDATE direct_chat_ship SET state = 'completed', merge_token = NULL, merge_reserved_at = NULL, detail = ?, state_at = ? WHERE id = ? AND state = 'merging' AND merge_token = ?", merged.message.slice(0, 1000), clock().toISOString(), ship.id, token); report.waiting += 1; }
  }
  return report;
}

// 4. Flexible Save as Branch (`flexible-save.ts`)
export type FlexibleSaveTerms = { kind: "flexible-save"; version: 1; thread: string; repo: string; owner: string; ownerGeneration: number; seq: number; base: string; candidate: string; branch: string; importRef: string; changedPaths: string[] };
type FlexibleSaveReason = "machine-proof" | "thread-unknown" | "not-owner" | "not-an-approver" | "stale-generation" | "thread-running" | "thread-removed" | "changed" | "branch-gone" | "branch-moved";
export type FlexibleSaveRefusal = { ok: false; reason: FlexibleSaveReason; message: string };
export type FlexibleSaved = { ok: true; already: boolean; branch: string; candidate: string; seq: number | null; changedPaths: string[]; next: string; command: string | null; leftover: "none" | "committed" | "found" | "kept" | "unknown"; uncommitted: string | null };
const SAVE_WORDS: Readonly<Record<FlexibleSaveReason, string>> = Object.freeze({
  "machine-proof": "Only a person can save a thread's work. Nothing was saved.", "thread-unknown": "There's no such thread.",
  "not-owner": "Only the person who started this thread can save its work. Nothing was saved.", "not-an-approver": "Only an approver for this project can save a thread's work. Nothing was saved.",
  "stale-generation": "Your account changed since you signed in. Sign in again and retry. Nothing was saved.", "thread-running": "The agent is still working on your last message. Wait for it, or stop its turn, then save. Nothing was saved.",
  "thread-removed": "This thread's working copy was removed, so there's nothing left to save.", "changed": "The thread changed while it was being saved. Try again. Nothing was saved.",
  "branch-gone": "Toolroll saved this work before, but its branch was deleted from your repository since. Toolroll doesn't make it again by itself. Nothing was changed.",
  "branch-moved": "This thread's branch in your repository was changed by someone else since Toolroll saved it. Toolroll won't overwrite it. Nothing was changed.",
});
const refuseSave = (reason: FlexibleSaveReason): FlexibleSaveRefusal => ({ ok: false, reason, message: SAVE_WORDS[reason] });
export const flexibleSaveDigestOf = (terms: FlexibleSaveTerms): string => createHash("sha256").update(`standing-orders:flexible-save:${canonicalJson(terms)}`, "utf8").digest("hex").slice(0, 32);
function saverStanding(store: Store, thread: { createdBy: string; repo: string }, by: { name: string; generation: number }): FlexibleSaveRefusal | null {
  if (thread.createdBy !== by.name) return refuseSave("not-owner");
  const account = store.accountOf(by.name);
  if (account === null || account.revokedAt !== null || account.role !== "approver" || !store.accountCanAccess(by.name, thread.repo)) return refuseSave("not-an-approver");
  return account.generation !== by.generation ? refuseSave("stale-generation") : null;
}
async function saveNextWords(store: Store, thread: string, candidate: string, branch: string, runner?: Runner): Promise<{ next: string; command: string | null }> {
  const hint = await projectMergeHint(store, { thread, candidate, ...optRunner(runner) });
  if (hint === null) return { next: `To use it: merge ${branch} in your repository.`, command: null };
  const ff = gitCommand(hint.repo, ["merge", "--ff-only", branch]), merge = gitCommand(hint.repo, ["merge", branch]);
  if (hint.branch === null) return { next: `To use it: check out the branch you want it on, then ${ff === null ? UNSAFE_FOLDER(`git merge --ff-only ${branch}`) : `run \`${ff}\`.`}`, command: ff };
  if (hint.contained) return { next: `It's already in ${hint.branch}: nothing to merge.`, command: null };
  if (hint.fastForward) return { next: ff === null ? `To put it on ${hint.branch}: ${UNSAFE_FOLDER(`git merge --ff-only ${branch}`)}` : `To put it on ${hint.branch}: \`${ff}\`.`, command: ff };
  return { next: `${hint.branch} moved since the thread started, so it won't fast-forward. ${merge === null ? UNSAFE_FOLDER(`git merge ${branch}`) : `To merge it: \`${merge}\`.`}`, command: merge };
}
const filesWord = (n: number): string => `${n} file${n === 1 ? "" : "s"}`;
function leftoverNote(leftover: FlexibleLeftover): string | null {
  switch (leftover.state) {
    case "none": case "refused": return null;
    case "committed": return `It includes the edits the agent hadn't committed (${filesWord(leftover.paths.length)}).`;
    case "found": return `The agent's uncommitted edits (${filesWord(leftover.paths.length)}) aren't in it while its agent is running: end the thread, then save again.`;
    case "kept": return `The agent's uncommitted edits (${filesWord(leftover.paths.length)}) weren't saved: ${leftover.why}. They stay in the thread's copy.`;
    case "unknown": return `Toolroll couldn't check the thread's copy for uncommitted edits: ${leftover.why}.`;
  }
}
export async function saveFlexibleBranch(store: Store, input: { thread: string; by: { name: string; generation: number }; now: Date; prove: () => boolean; runner?: Runner }): Promise<FlexibleSaved | FlexibleSaveRefusal | FlexibleImportRefusal> {
  if (machineActing()) return refuseSave("machine-proof");
  const first = flexibleThread(store, input.thread); if (first === null) return refuseSave("thread-unknown");
  const early = saverStanding(store, first, input.by); if (early !== null) return early;
  if (first.state !== "ready") return refuseSave("thread-removed");
  const runner = optRunner(input.runner);
  const locked = await withFlexibleThreadLock(input.thread, async (): Promise<FlexibleSaved | FlexibleSaveRefusal | FlexibleImportRefusal> => {
    if (turnRunning(store, input.thread)) return refuseSave("thread-running");
    const standingNow = () => store.transact(() => { const t = flexibleThread(store, input.thread); return t === null ? refuseSave("thread-unknown") : t.state !== "ready" ? refuseSave("thread-removed") : saverStanding(store, t, input.by) ?? (input.prove() ? null : refuseSave("stale-generation")); });
    const standing = standingNow(); if (standing !== null) return standing;
    let late: FlexibleSaveRefusal | null = null;
    const leftover = await flexibleLeftover(store, { thread: input.thread, commit: unsettledLaunch(store, input.thread) === null, allowed: () => { late = turnRunning(store, input.thread) || unsettledLaunch(store, input.thread) !== null ? refuseSave("changed") : standingNow(); return late === null; }, ...runner });
    if (leftover.state === "refused") return late ?? refuseSave("changed");
    const uncommitted = leftoverNote(leftover), read = await readFlexibleCandidate(store, { thread: input.thread, ...runner });
    if (!read.ok) return uncommitted !== null && "check" in read && read.check === "nothing-to-send" ? { ...read, message: `${read.message} ${uncommitted}` } : read;
    const branch = flexibleThreadBranch(input.thread), held = branchHeld(store, input.thread);
    if (held === read.candidate) {
      const actual = await projectThreadBranch(store, { thread: input.thread, ...runner });
      if (actual === null) return refuseSave("branch-gone");
      if (actual !== read.candidate) return refuseSave("branch-moved");
      return { ok: true, already: true, branch, candidate: read.candidate, seq: null, changedPaths: read.changedPaths, leftover: leftover.state, uncommitted, ...await saveNextWords(store, input.thread, read.candidate, branch, input.runner) };
    }
    const at = input.now.toISOString();
    const recorded = store.transact((): FlexibleSaveRefusal | { seq: number; digest: string; repo: string } => {
      const t = flexibleThread(store, input.thread); if (t === null) return refuseSave("thread-unknown");
      if (t.state !== "ready") return refuseSave("thread-removed");
      const s = saverStanding(store, t, input.by); if (s !== null) return s;
      if (!input.prove()) return refuseSave("stale-generation");
      if (branchHeld(store, t.id) !== held) return refuseSave("changed");
      const seq = nextSeq(store, t.id);
      const terms: FlexibleSaveTerms = { kind: "flexible-save", version: 1, thread: t.id, repo: t.repo, owner: input.by.name, ownerGeneration: input.by.generation, seq, base: read.base, candidate: read.candidate, branch, importRef: flexibleImportRef(t.id, seq), changedPaths: read.changedPaths };
      const digest = flexibleSaveDigestOf(terms), live = flexibleStanding(store, t.repo);
      insertFlexibleShipRow(store, { id: digest, thread: t.id, seq, repo: t.repo, base: terms.base, candidate: terms.candidate, importRef: terms.importRef, branch, branchBefore: held, terms, digest, summaryKey: digest, by: input.by.name, generation: input.by.generation, proof: "session", at, delegationId: live.state === "on" ? live.id : 0, action: "flexible branch saved", outcome: "flexible-save", detail: `thread ${t.id} · save ${seq} · candidate ${read.candidate} · ${branch}` });
      return { seq, digest, repo: t.repo };
    });
    if ("ok" in recorded) return recorded;
    const imported = await importOrRefuseShip(store, { digest: recorded.digest, thread: input.thread, seq: recorded.seq, repo: recorded.repo, expected: read.candidate, branchBefore: held, by: input.by.name, now: input.now, ...runner });
    return !imported.ok ? imported : { ok: true, already: false, branch, candidate: read.candidate, seq: recorded.seq, changedPaths: read.changedPaths, leftover: leftover.state, uncommitted, ...await saveNextWords(store, input.thread, read.candidate, branch, input.runner) };
  });
  return locked.ok === false && (locked.reason === "not-available" || locked.reason === "thread-unknown") ? refuseSave("thread-unknown") : locked as FlexibleSaved | FlexibleSaveRefusal | FlexibleImportRefusal;
}
export function isFlexibleSave(termsJson: unknown): boolean { try { return (JSON.parse(String(termsJson)) as { kind?: unknown }).kind === "flexible-save"; } catch { return false; } }
export function latestFlexibleSave(store: Store, thread: string): { seq: number; candidate: string; at: string } | null {
  const newest = sqlAll(store, "SELECT seq, candidate, terms_json, state_at FROM flexible_ship WHERE thread = ? AND state = 'imported' AND task_id IS NULL ORDER BY seq DESC", thread)[0];
  return newest !== undefined && isFlexibleSave(newest["terms_json"]) ? { seq: Number(newest["seq"]), candidate: String(newest["candidate"]), at: String(newest["state_at"]) } : null;
}
export async function flexibleUncommittedFiles(store: Store, input: { thread: string; runner?: Runner }): Promise<string[]> {
  if (unsettledLaunch(store, input.thread) !== null) return [];
  const found = await flexibleLeftover(store, { thread: input.thread, commit: false, ...optRunner(input.runner) });
  return found.state === "found" ? found.paths : [];
}
export function flexibleSavedWords(saved: FlexibleSaved): string {
  const commit = saved.candidate.slice(0, 12);
  if (!saved.already) return `Saved as ${saved.branch} (commit ${commit}, ${filesWord(saved.changedPaths.length)}).${saved.uncommitted === null ? "" : ` ${saved.uncommitted}`}`;
  return saved.uncommitted === null ? `Already saved as ${saved.branch} (commit ${commit}).` : `Its committed work is already saved as ${saved.branch} (commit ${commit}). ${saved.uncommitted}`;
}
function shipTaskDestinationProblem(store: Store, i: { taskId: string | null; scopeDigest: string | null; candidate: string; repo: string; github: DirectChatShipDestination | null; checkDigest: string | null }): string | null {
  if (i.taskId === null || i.scopeDigest === null) return "verify task missing";
  const task = store.getTask(i.taskId); if (task === null || task.state === "cancelled") return "verify task was cancelled";
  const scope = store.getScope(i.taskId); if (scope === null || scope.digest !== i.scopeDigest || scope.candidate !== i.candidate || !approvalOf(scope).approved) return "sealed task scope changed";
  const dest = dcDestinationOf(store, i.repo); if (dest === null || i.github === null || canonicalJson(dest) !== canonicalJson(i.github)) return "GitHub destination changed";
  const check = store.liveVerifyCommand(i.repo); return check === null || i.checkDigest === null || check.digest !== i.checkDigest ? "project check command changed" : null;
}
function openPrForShip(store: Store, i: { taskId: string; receiptDigest: string; runId: number; by: string; approvedGeneration: number; repo: string; root: string; now: Date; beforeOpen?: () => void; afterOpen: (pub: NonNullable<ReturnType<typeof store.publicationForRun>>) => void }) {
  const who = verifyApproverStanding(store, i.by, i.approvedGeneration, [i.repo]); if (!who.ok) throw new ShipStop(refuse("not-an-approver"));
  i.beforeOpen?.();
  const opened = completeAndOpenPullRequest(store, { taskId: i.taskId, digest: i.receiptDigest, runId: i.runId, who: who.who, root: i.root }, i.now);
  if (!opened.ok) throw new ShipStop(refuse("wrong-state", opened.message));
  i.afterOpen(opened.publication);
}
function recordMergedShip(store: Store, i: { table: "flexible_ship" | "direct_chat_ship"; id: string; actor: string; repo: string; taskId: string; runId: number; action: string; outcome: string; detail: string; prUrl?: string | null; at: string }) {
  store.transact(() => {
    if (i.table === "flexible_ship") sqlRun(store, "UPDATE flexible_ship SET state = 'merged', merge_token = NULL, merge_reserved_at = NULL, state_at = ? WHERE id = ? AND state IN ('merging', 'completed')", i.at, i.id);
    else sqlRun(store, "UPDATE direct_chat_ship SET state = 'merged', merge_token = NULL, merge_reserved_at = NULL, pr_url = ?, state_at = ? WHERE id = ? AND state IN ('merging', 'completed')", i.prUrl ?? null, i.at, i.id);
    store.recordAction({ at: i.at, actor: i.actor, repo: i.repo, taskId: i.taskId, runId: i.runId, source: "work", action: i.action, outcome: i.outcome, detail: i.detail });
  });
}
const optRunner = (runner?: Runner) => (runner === undefined ? {} : { runner });
