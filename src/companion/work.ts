/**
 * Starting work and sending a result back from a paired iPhone (`work.v1`): the phone's New task composer and its
 * diff comments. Each call runs for one paired device's account in this process (never a loopback HTTP request, never
 * as this computer's local owner) and is admitted here, explicitly:
 *
 *  - task.projects {}                      the projects the account may file into (ids keyed by this Mac, as Canvas's)
 *  - task.link.read {project, url}         a GitHub issue or pull request read through this Mac's own gh, quoted
 *  - task.create {project, title, description?, planFirst, link?, idempotencyKey}
 *  - task.revise {task, run, source, comments, note?, idempotencyKey}
 *
 * Authority (Gate 1 + approver, as the console's own doors):
 *  - Filing is the console's `tasks.add` (route-table.ts: scope `act`, no step-up, no password freshness): an approver's
 *    act. A phone filing always waits for a person's approval: it never takes the fast-start road (Build is a yes the
 *    phone doesn't have), never the mode's automatic approval (applyModeToNewFiling is not called), and never an
 *    `after`, a permission mode or a quality choice. With "Read code before planning" it plans first (planning
 *    `required`); without, the plan is written from the words (planning `skip`), as the console's toggle does.
 *  - Sending back is the console's `run.act.comment` with `intent=revise` (no step-up): it seals the notes into ONE
 *    unapproved revision through result-actions.ts createResultRevision, which plans it afresh for its own approval.
 *    The phone never offers "Send back and build" (that is an approval: approve() through a remembered password or the
 *    session), and never the mode's automatic approval (`allowMode: false`). Approving the revision's plan stays on
 *    the passkey verbs (daemon.ts Gate 2).
 *
 * Every call: the device still stands (before, and inside the write's transaction), the account is an approver whose
 * standing verifies over its projects now, the project or task is in the account's view (a hidden one and a missing one
 * answer alike), and a write takes per-iPhone and per-account limits (chat.send's numbers). A write is idempotent per
 * tap: its key and the request's hash are claimed and settled in the same transaction as the filing, so a replay with
 * the same words returns the same task and the same key with other words is refused.
 */
import { createHash } from "node:crypto";
import { canvasProjectId } from "../canvas-reads.js";
import { closedQuestionWords, hasForbiddenControls, validateNote } from "../decision.js";
import { resultDiffOf, resultRunsOf } from "../engine-reads.js";
import { readVerifiedArtifact, scanForSecrets } from "../evidence.js";
import { fileReadGithubItem, parseGithubRef, readGithubItem, type ImportDeps } from "../github-import.js";
import { verifyApproverStanding, type VerifiedApprover } from "../principal.js";
import { projectName } from "../project.js";
import { fileTaskProposal } from "../proposal.js";
import { createResultRevision } from "../result-actions.js";
import { commentSourceKey } from "../result-review.js";
import { requestContext } from "../server/request-context.js";
import type { ServerRuntime } from "../server/runtime.js";
import { steerCapabilityOf } from "../steer-capabilities.js";
import { PLAN_AGAIN_ACTIONS, planAgain, verifiedAuthor, type Store } from "../store.js";
import { requestTaskStop } from "../task-control.js";
import { TASK_TEXT_LIMITS, validateTaskText } from "../task-text.js";
import { canvasIdKey } from "./canvas.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { TokenBucket } from "./framing.js";
import { renewPasskeyLease, verifyPasskeyLease } from "./passkey-gate.js";
import { claimDeviceIdempotency, deviceAccountStands, DURABLE_RECEIPTS_PER_DEVICE, durableReceiptsOf, getDeviceIdempotency, getPairedDevice, settleDeviceIdempotency } from "./store.js";

/** A refusal the phone sees as an RPC error code (daemon.ts sends `{code, message}`). */
export class CompanionWorkError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export interface CompanionWorkHandlers {
  call: (principal: PairedDevicePrincipal, method: string, params: Record<string, unknown>) => Promise<unknown>;
}

export type CompanionWorkRuntime = Pick<ServerRuntime, "store" | "clock" | "evidenceRoot" | "visible" | "managedRepos" | "familyOf" | "runVisible">;

export interface CompanionWorkDeps {
  runtime: CompanionWorkRuntime;
  /** Test seam over the GitHub read (a stand-in gh). */
  github?: ImportDeps;
  nowMs?: () => number;
  /** Called after a mutation commits so live UI subscribers refresh immediately. */
  onMutated?: () => void;
}

/** Write limits (task.create and task.revise together): chat.send's — per iPhone 6 a minute and 60 an hour; per account,
 * across its phones, 10 a minute and 120 an hour. Link reads (a gh call each) have their own buckets of the same size. */
export const WORK_LIMITS = { device: { perMinute: 6, perHour: 60 }, account: { perMinute: 10, perHour: 120 } } as const;
/** Comments one send-back carries at most. */
export const REVISE_MAX_COMMENTS = 50;
/** What a viewer is told instead. */
export const WORK_NOT_APPROVER = "Only approvers start or send back work. Ask an approver to change your role.";
/** The criterion a described filing carries when the person wrote none (the plan they approve can change it). */
export const PHONE_ACCEPTANCE = "What the description asks for is done.";
/** The most of an issue's text the phone gets to show (the filing quotes it whole, as the console's import does). */
const LINK_BODY_CHARS = 6_000;

const IDEMPOTENCY_KEY = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const PROJECT_ID = /^p[0-9a-f]{16}$/;
const SHA = /^[0-9a-f]{40}$/;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
function refuse(code: string, message: string): never {
  throw new CompanionWorkError(code, message);
}

function onlyKeys(params: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(params)) if (!allowed.includes(key)) refuse("invalid_params", `unknown parameter ${key}`);
}

function stringOf(params: Record<string, unknown>, key: string, required: boolean): string | null {
  const value = params[key];
  if (value === undefined || value === null) return required ? refuse("invalid_params", `${key} is required`) : null;
  if (typeof value !== "string") return refuse("invalid_params", `${key} must be a string`);
  return value;
}

function keyOf(params: Record<string, unknown>): string {
  const key = params["idempotencyKey"];
  if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) return refuse("invalid_params", "idempotencyKey must be a UUID");
  return key.toLowerCase();
}

/** Words that look like a password or a key are refused before anything is written, as a phone chat message is. */
function noSecrets(...texts: string[]): void {
  if (texts.some(text => scanForSecrets(text).length > 0)) {
    refuse("secret_in_message", "That looks like it contains a password or key, so it wasn't sent or saved. Remove it and send again.");
  }
}

/** A minute and an hour bucket per device and per account, each its own; a take takes from all four or none. */
class Limits {
  private readonly buckets = new Map<string, TokenBucket>();
  constructor(private readonly name: string) {}
  private bucket(key: string, perMin: number, burst: number, nowMs: number): TokenBucket {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size > 4_096) this.buckets.clear();
      bucket = new TokenBucket(perMin, burst, nowMs);
      this.buckets.set(key, bucket);
    }
    return bucket;
  }
  take(deviceId: string, account: string, nowMs: number): void {
    const { device, account: person } = WORK_LIMITS;
    const minute = [this.bucket(`${this.name}:d:m:${deviceId}`, device.perMinute, device.perMinute, nowMs), this.bucket(`${this.name}:a:m:${account}`, person.perMinute, person.perMinute, nowMs)];
    const hour = [this.bucket(`${this.name}:d:h:${deviceId}`, device.perHour / 60, device.perHour, nowMs), this.bucket(`${this.name}:a:h:${account}`, person.perHour / 60, person.perHour, nowMs)];
    if (minute.some(one => one.available(nowMs) < 1)) refuse("rate_limited", "You're going quickly. Wait a moment, then try again.");
    if (hour.some(one => one.available(nowMs) < 1)) refuse("rate_limited", "You've done a lot this hour. Try again later, or use Toolroll on your Mac.");
    for (const one of [...minute, ...hour]) one.take(1, nowMs);
  }
}

type Stored = { kind: "ok"; value: Record<string, unknown> };

export function createCompanionWork(deps: CompanionWorkDeps): CompanionWorkHandlers {
  const { runtime } = deps;
  const store: Store = runtime.store;
  const nowMs = deps.nowMs ?? (() => runtime.clock().getTime());
  const writes = new Limits("write");
  const links = new Limits("link");

  function stands(principal: PairedDevicePrincipal): boolean {
    const device = getPairedDevice(store.handle, principal.deviceId);
    const identity = store.workspaceIdentity();
    if (device === null || device.revokedAt !== null || device.activatedAt === null || device.recoveryGeneration !== identity.recoveryGeneration
      || device.accountName !== principal.accountName || identity.recoveryGeneration !== principal.recoveryGeneration || identity.id !== principal.workspaceId) return false;
    return deviceAccountStands(device, store.accountOf(principal.accountName));
  }

  /** This phone's approvals are unlocked now (its own setting, or the workspace's): the Mac's in-memory window, re-proved
   * with the account, device and project standing. Inside the write's transaction; anything else refuses. */
  function unlockedOrRefuse(principal: PairedDevicePrincipal, accountName: string, repo: string | null, now: Date): void {
    const leased = verifyPasskeyLease(store, { accountName, repo, proof: { kind: "lease", deviceId: principal.deviceId }, now });
    if (!leased.ok) refuse("passkey_step_up_required", "Unlock approvals with your passkey, then try again.");
  }

  function admit(principal: PairedDevicePrincipal): void {
    if (!stands(principal)) refuse("standing_revoked", "This iPhone is no longer paired.");
  }

  const asAccount = <T>(principal: PairedDevicePrincipal, work: () => T): T =>
    requestContext.run({ csrf: "", returnTo: "/", actor: principal.accountName }, work);

  /** The account as an approver over the projects the console admits for it now (chat.ts's own check), or not_approver. */
  function approverOf(principal: PairedDevicePrincipal): VerifiedApprover {
    const account = store.accountOf(principal.accountName);
    if (account === null || account.revokedAt !== null) return refuse("standing_revoked", "This iPhone is no longer paired.");
    if (account.role !== "approver") return refuse("not_approver", WORK_NOT_APPROVER);
    const repos = asAccount(principal, () => runtime.managedRepos());
    const verified = verifyApproverStanding(store, principal.accountName, account.generation, repos);
    if (!verified.ok) return refuse("not_approver", WORK_NOT_APPROVER);
    return verified.who;
  }

  /** A project the account may see now: the console's guard for the account, and the account's own projects. */
  const canSee = (principal: PairedDevicePrincipal, repo: string): boolean =>
    asAccount(principal, () => runtime.visible(repo)) && store.accountCanAccess(principal.accountName, repo);

  /** The account's projects, each with its id (the same id Canvas uses: keyed by this Mac's host key, never a path). */
  function projectsOf(principal: PairedDevicePrincipal): Array<{ id: string; name: string; repo: string }> {
    const key = canvasIdKey(store);
    const candidates = [...new Set([...store.listProjects().map(one => one.path), ...asAccount(principal, () => runtime.managedRepos())])];
    return candidates.filter(repo => canSee(principal, repo)).slice(0, 200)
      .map(repo => ({ id: canvasProjectId(repo, key), name: projectName(repo).slice(0, 200), repo }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The project a phone named, proved again by path; a hidden one and a missing one answer alike. */
  function projectNamed(principal: PairedDevicePrincipal, id: string | null): string {
    if (id === null || !PROJECT_ID.test(id)) return refuse("invalid_params", "project is required");
    const repo = projectsOf(principal).find(one => one.id === id)?.repo;
    if (repo === undefined || !canSee(principal, repo)) return refuse("not_found", "No such project.");
    return repo;
  }

  /**
   * A receipt for this device's key: null when it was never used; the stored answer (a replay) when it was used for this
   * same request; refused when it was used for anything else.
   */
  function receiptOf(principal: PairedDevicePrincipal, key: string, method: string, hash: string): Record<string, unknown> | null {
    const row = getDeviceIdempotency(store.handle, principal.deviceId, key);
    if (row === null) return null;
    if (row.method !== method || row.requestHash !== hash) return refuse("idempotency_key_conflict", "This was already sent with different details. Check Work on your Mac.");
    if (row.state !== "completed" || row.outcomeJson === null) return refuse("outcome_unknown", "An earlier try didn't finish cleanly. Check Work, then try again.");
    const stored = JSON.parse(row.outcomeJson) as Stored;
    return { ...stored.value, replayed: true };
  }

  /** Inside the write's transaction: the device still stands, the key is claimed for this request and settled with what
   * `file` made. Anything `file` refuses rolls the claim back with everything else. */
  function claimAndFile(principal: PairedDevicePrincipal, key: string, method: string, hash: string, file: () => Record<string, unknown>): Record<string, unknown> {
    const out = store.transact(() => {
      admit(principal);
      const now = runtime.clock();
      // A new receipt only while the phone holds fewer than its cap (none is evicted, so replays keep their answer).
      if (getDeviceIdempotency(store.handle, principal.deviceId, key) === null && durableReceiptsOf(store.handle, principal.deviceId) >= DURABLE_RECEIPTS_PER_DEVICE) {
        refuse("receipts_full", `This iPhone has filed or sent back ${DURABLE_RECEIPTS_PER_DEVICE.toLocaleString("en-US")} times, as many as Toolroll keeps for one phone. Remove it in Settings → Phone on your Mac and pair it again to go on.`);
      }
      const claim = claimDeviceIdempotency(store.handle, { deviceId: principal.deviceId, idempotencyKey: key, method, requestHash: hash, now });
      if (claim.status === "completed") return { ...(JSON.parse(claim.outcomeJson) as Stored).value, replayed: true };
      if (claim.status !== "claimed") return refuse(claim.status === "conflict" ? "idempotency_key_conflict" : "outcome_unknown", "This was already sent with different details. Check Work on your Mac.");
      const value = file();
      settleDeviceIdempotency(store.handle, principal.deviceId, key, "completed", JSON.stringify({ kind: "ok", value } satisfies Stored), now);
      return { ...value, replayed: false };
    });
    if (out["replayed"] !== true) deps.onMutated?.();
    return out;
  }

  const planningOf = (taskId: string): boolean => store.lookupRef(taskId)?.plan === "requested";

  // ---- task.projects -----------------------------------------------------------------------------------------------

  function projects(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, []);
    admit(principal);
    const account = store.accountOf(principal.accountName);
    if (account?.role !== "approver") return { canCreate: false, problem: WORK_NOT_APPROVER, projects: [] };
    approverOf(principal);
    const list = projectsOf(principal).map(({ id, name }) => ({ id, name }));
    return { canCreate: list.length > 0, problem: list.length > 0 ? null : "Add a project in Toolroll on your Mac first.", projects: list };
  }

  // ---- task.link.read ----------------------------------------------------------------------------------------------

  async function linkRead(principal: PairedDevicePrincipal, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    onlyKeys(params, ["project", "url"]);
    const url = stringOf(params, "url", true)!.trim();
    if (url.length > 400) refuse("invalid_params", "That isn't a link to a GitHub issue or pull request.");
    admit(principal);
    approverOf(principal);
    const repo = projectNamed(principal, stringOf(params, "project", true));
    const ref = parseGithubRef(url);
    if ("ok" in ref) refuse("bad_link", ref.message);
    links.take(principal.deviceId, principal.accountName, nowMs());
    const read = await readGithubItem(store, { url, repo }, deps.github);
    if (!read.ok) return refuse("bad_link", read.message);
    // Outside words that look like a password or key are refused as typed ones are: never shown, never filed.
    noSecrets(read.item.title, read.item.body);
    // Read through this Mac's gh as the account: proved again after the await.
    admit(principal);
    if (!canSee(principal, repo)) refuse("not_found", "No such project.");
    const item = read.item;
    return {
      url: item.url, kind: item.kind, number: item.number, title: item.title.slice(0, TASK_TEXT_LIMITS.title * 2),
      body: item.body.length > LINK_BODY_CHARS ? item.body.slice(0, LINK_BODY_CHARS) : item.body, bodyTruncated: item.body.length > LINK_BODY_CHARS,
      author: item.author, head: item.head,
    };
  }

  // ---- task.create -------------------------------------------------------------------------------------------------

  async function create(principal: PairedDevicePrincipal, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    // 1. Parameters and words, before anything is read or written.
    onlyKeys(params, ["project", "title", "description", "planFirst", "link", "idempotencyKey"]);
    const key = keyOf(params);
    const projectId = stringOf(params, "project", true);
    const planFirst = params["planFirst"];
    if (typeof planFirst !== "boolean") refuse("invalid_params", "planFirst must be true or false");
    const linkRaw = params["link"];
    let link: { url: string; head: string | null } | null = null;
    if (linkRaw !== undefined && linkRaw !== null) {
      if (typeof linkRaw !== "object" || Array.isArray(linkRaw)) refuse("invalid_params", "link must be an object");
      const given = linkRaw as Record<string, unknown>;
      onlyKeys(given, ["url", "head"]);
      const url = stringOf(given, "url", true)!.trim();
      const head = stringOf(given, "head", false);
      if (url.length > 400) refuse("invalid_params", "That isn't a link to a GitHub issue or pull request.");
      if (head !== null && !SHA.test(head)) refuse("invalid_params", "head must be a commit id");
      link = { url, head };
    }
    const title = (stringOf(params, "title", link === null) ?? "").trim();
    const description = (stringOf(params, "description", false) ?? "").trim();
    if (link === null) {
      if (title === "") refuse("empty_title", "Say what should change first.");
      if (title.length > TASK_TEXT_LIMITS.title) refuse("too_long", `Keep the title to ${TASK_TEXT_LIMITS.title} characters; put the rest in the description.`);
      const bad = validateTaskText({ title, ...(description === "" ? {} : { goal: description }) });
      if (bad !== null) refuse("invalid_text", bad.message);
      noSecrets(title, description);
    } else if (title !== "" || description !== "") {
      refuse("invalid_params", "A task from a link takes its words from the link.");
    } else if (planFirst) {
      // As the console's import: the link's text is the plan to approve; there is no code-reading choice for it.
      refuse("invalid_params", "A task from a link is planned from its text.");
    }
    // 2. Who and where.
    admit(principal);
    approverOf(principal);
    const repo = projectNamed(principal, projectId);
    const hash = sha256(JSON.stringify({ v: 1, method: "task.create", repo, title, description, planFirst, link }));
    // 3. The receipt: the same key and request is the same task.
    const replay = receiptOf(principal, key, "task.create", hash);
    if (replay !== null) return replay;
    // 4. Limits on new filings only.
    writes.take(principal.deviceId, principal.accountName, nowMs());
    const actor = principal.accountName;

    if (link !== null) {
      // Read (and quoted) through this Mac's own gh, then filed on what was read, in one transaction with the receipt.
      const read = await readGithubItem(store, { url: link.url, repo }, deps.github);
      if (!read.ok) return refuse("bad_link", read.message);
      // Read again for the filing: what it would file is checked, not only what was shown.
      noSecrets(read.item.title, read.item.body);
      if (read.item.kind === "pull" && (link.head === null || link.head !== read.item.head)) {
        refuse("head_moved", "That pull request moved since you read it. Read it again.");
      }
      return claimAndFile(principal, key, "task.create", hash, () => {
        approverOf(principal);
        if (!canSee(principal, repo)) refuse("not_found", "No such project.");
        const filed = fileReadGithubItem(store, read, { repo, actor }, runtime.clock());
        if (!filed.ok) return refuse("not_filed", filed.message);
        store.recordAction({ at: runtime.clock().toISOString(), actor, repo, taskId: filed.taskId, runId: null, action: "task filed from iPhone", outcome: "filed", source: "work", detail: `device ${principal.deviceId}` });
        return { task: filed.taskId, title: filed.item.title, planning: planningOf(filed.taskId) };
      });
    }

    return claimAndFile(principal, key, "task.create", hash, () => {
      approverOf(principal);
      if (!canSee(principal, repo)) refuse("not_found", "No such project.");
      const now = runtime.clock();
      // Without reading code first, the words are the terms to approve (the title, when there is no description), so
      // the filing lands at its approval as the console's Build offer does; with it, the planner writes them.
      const goal = description !== "" ? description : planFirst ? "" : title;
      const filed = fileTaskProposal(store, {
        title, repo,
        ...(goal === "" ? {} : { goal, acceptance: [{ id: "c1", statement: PHONE_ACCEPTANCE, how: null, evidence: ["manual-review"] }] }),
        planning: planFirst ? "required" : "skip",
        filedVia: "phone", filedBy: { name: actor, kind: "person" as const }, admittedRepos: [repo],
      }, now);
      if (!filed.ok) return refuse(filed.reason === "backlog-full" ? "backlog_full" : "not_filed", filed.message);
      store.recordAction({ at: now.toISOString(), actor, repo, taskId: filed.id, runId: null, action: "task filed from iPhone", outcome: "filed", source: "work", detail: `device ${principal.deviceId}` });
      return { task: filed.id, title, planning: planningOf(filed.id) };
    });
  }

  // ---- task.revise -------------------------------------------------------------------------------------------------

  type PhoneComment = { path: string | null; line: number | null; side: "new" | "old" | null; note: string };

  function commentsOf(params: Record<string, unknown>): PhoneComment[] {
    const raw = params["comments"];
    if (!Array.isArray(raw)) return refuse("invalid_params", "comments must be a list");
    if (raw.length > REVISE_MAX_COMMENTS) refuse("too_many", `Send at most ${REVISE_MAX_COMMENTS} comments at once.`);
    return raw.map((one): PhoneComment => {
      if (one === null || typeof one !== "object" || Array.isArray(one)) return refuse("invalid_params", "each comment must be an object");
      const given = one as Record<string, unknown>;
      onlyKeys(given, ["path", "line", "side", "note"]);
      const path = stringOf(given, "path", true)!.trim();
      if (path === "" || path.length > 300 || hasForbiddenControls(path)) refuse("invalid_params", "Each comment names a changed file.");
      const line = given["line"];
      if (typeof line !== "number" || !Number.isInteger(line) || line < 1 || line > 1_000_000) refuse("invalid_params", "Each comment names a line from 1 to 1,000,000.");
      const side = given["side"];
      if (side !== "new" && side !== "old") refuse("invalid_params", "side must be new or old");
      const note = validateNote(stringOf(given, "note", true)!);
      if (!note.ok) return refuse("invalid_note", note.problem);
      return { path, line: line as number, side: side as "new" | "old", note: note.note };
    });
  }

  function revise(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    // 1. Parameters and words.
    onlyKeys(params, ["task", "run", "source", "comments", "note", "idempotencyKey"]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const run = params["run"];
    if (typeof run !== "number" || !Number.isSafeInteger(run) || run < 1) refuse("invalid_params", "run must be a run id");
    const source = stringOf(params, "source", true)!;
    if (!/^[A-Za-z0-9:._-]{1,200}$/.test(source)) refuse("invalid_params", "source must be the terms the diff was read against");
    const comments = commentsOf(params);
    const overallRaw = stringOf(params, "note", false);
    const overall = overallRaw === null || overallRaw.trim() === "" ? null : validateNote(overallRaw);
    if (overall !== null && !overall.ok) refuse("invalid_note", overall.problem);
    if (comments.length === 0 && overall === null) refuse("empty_message", "Add a comment or a note first.");
    noSecrets(...comments.map(one => one.note), overall !== null && overall.ok ? overall.note : "");
    // 2. Who, the task and its result, in view.
    admit(principal);
    const who = approverOf(principal);
    const family = asAccount(principal, () => runtime.familyOf(task));
    if (family === null || family.problem !== null || !canSee(principal, family.current.repo ?? "") || !canSee(principal, family.root.repo ?? "")) refuse("not_found", "No such task.");
    const results = resultRunsOf(store, family!).filter(one => runtime.runVisible(one));
    const result = results.find(one => one.id === run);
    if (result === undefined) return refuse("not_found", "No such result.");
    const hash = sha256(JSON.stringify({ v: 1, method: "task.revise", root: family!.root.id, run, source, comments, note: overall !== null && overall.ok ? overall.note : null }));
    // 3. The receipt.
    const replay = receiptOf(principal, key, "task.revise", hash);
    if (replay !== null) return replay;
    // Only the current result: a newer build or a revision already filed means this diff is no longer the one to answer
    // (read here to refuse early, and again inside the write).
    const currentProblem = (): void => {
      const now = asAccount(principal, () => runtime.familyOf(task));
      if (now === null || now.problem !== null || !canSee(principal, now.current.repo ?? "") || !canSee(principal, now.root.repo ?? "")) refuse("not_found", "No such task.");
      const latest = resultRunsOf(store, now!).filter(one => runtime.runVisible(one))[0];
      const runTask = store.externalIdFor(result.taskRef);
      if (runTask === null || now!.current.id !== runTask || latest?.id !== run) {
        refuse("stale_result", "A newer version of this task is current. Open it before sending changes back.");
      }
    };
    currentProblem();
    // The files each comment names are files this result changed.
    const changed = new Set(resultDiffOf(store, runtime.evidenceRoot, family!.root.id, result).files.flatMap(one => [one.path, ...(one.oldPath === null ? [] : [one.oldPath])]));
    if (comments.some(one => one.path !== null && !changed.has(one.path))) refuse("invalid_params", "A comment names a file this result didn't change.");
    // 4. Limits on new sends only.
    writes.take(principal.deviceId, principal.accountName, nowMs());

    return claimAndFile(principal, key, "task.revise", hash, () => {
      const now = runtime.clock();
      const verified = approverOf(principal);
      if (verified.name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
      currentProblem();
      const terminal = store.artifactsFor(run as number).find(one => one.kind === "terminal-diff");
      if (terminal === undefined || !readVerifiedArtifact(runtime.evidenceRoot, terminal).ok) refuse("unverified", "The saved changes could not be verified. Open the result on your Mac.");
      // Each note under its own request key, made from this tap's key: a retry finds the same notes.
      const notes: Array<{ path: string | null; line: number | null; note: string }> = [
        ...comments.map(one => ({ path: one.path, line: one.side === "new" ? one.line : null, note: one.side === "old" ? `On the removed line ${one.line}: ${one.note}` : one.note })),
        ...(overall !== null && overall.ok ? [{ path: null, line: null, note: overall.note }] : []),
      ];
      const ids: number[] = [];
      notes.forEach((one, index) => {
        const sourceKey = commentSourceKey(who.name, sha256(`phone-revise\0${principal.deviceId}\0${key}\0${index}`).slice(0, 32))!;
        const inserted = store.addDiffComment({ artifactId: terminal!.id, runId: run as number, path: one.path, line: one.line, note: one.note, author: who.name, sourceKey, image: null }, now);
        const id = inserted ?? store.diffCommentBySourceKey(sourceKey)?.id ?? null;
        if (id === null) refuse("idempotency_key_conflict", "This was already sent with different details. Check the task on your Mac.");
        ids.push(id!);
      });
      const revised = createResultRevision(store, runtime.evidenceRoot, {
        run: run as number, batch: [...new Set(ids)].sort((a, b) => a - b).join(","), source, actor: who.name,
        repos: who.repos, includeUnplaced: false,
        // Never the mode's automatic approval, never an approval in the same act: the revision waits for its plan's yes.
        allowMode: false,
        // A person, on their own paired iPhone, in their own words.
        origin: "person",
      }, now);
      if (!revised.ok) return refuse(revised.status === 404 ? "not_found" : revised.status === 400 ? "invalid_params" : "stale_result", revised.message);
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: family!.current.repo, taskId: revised.id, runId: run as number, action: "sent back from iPhone", outcome: `${notes.length} note${notes.length === 1 ? "" : "s"}`, source: "work", detail: `device ${principal.deviceId}` });
      return { task: revised.id, planning: planningOf(revised.id), notes: notes.length };
    });
  }

  // ---- decision.answer (work.v2) -----------------------------------------------------------------------------------

  function answerDecision(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["decision", "choice", "note", "confirm", "idempotencyKey"]);
    const key = keyOf(params);
    const decisionId = params["decision"];
    if (typeof decisionId !== "number" || !Number.isSafeInteger(decisionId) || decisionId < 1) {
      refuse("invalid_params", "decision must be a decision id");
    }
    const choice = stringOf(params, "choice", true)!.trim();
    if (choice === "" || choice.length > 120) refuse("invalid_params", "choice is required");
    const confirm = params["confirm"];
    if (confirm !== undefined && typeof confirm !== "boolean") refuse("invalid_params", "confirm must be true or false");
    const noteRaw = stringOf(params, "note", false);
    const noteCheck = noteRaw === null || noteRaw.trim() === "" ? null : validateNote(noteRaw);
    if (noteCheck !== null && !noteCheck.ok) refuse("invalid_note", noteCheck.problem);
    const cleanNote = noteCheck !== null && noteCheck.ok ? noteCheck.note : null;
    if (cleanNote !== null) noSecrets(cleanNote);

    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const existing = store.getDecision(decisionId as number);
    if (existing === null) refuse("not_found", "No such question.");
    const answeringRun = store.getRun(existing!.run);
    const ref = answeringRun === null ? null : store.refById(answeringRun.taskRef);
    if (ref === null || ref.repo === null || !canSee(principal, ref.repo)) refuse("not_found", "No such question.");

    const hash = sha256(JSON.stringify({ v: 1, method: "decision.answer", decision: decisionId, choice, note: cleanNote, confirm: confirm === true }));
    const replay = receiptOf(principal, key, "decision.answer", hash);
    if (replay !== null) return replay;

    const chosen = existing!.options.find(one => one.id === choice);
    if (chosen === undefined) refuse("bad_option", "Choose one of the offered options.");
    if (!chosen!.reversible && confirm !== true) {
      refuse("needs_confirm", `“${chosen!.label}” can't be undone. Confirm it explicitly before answering.`);
    }

    writes.take(principal.deviceId, principal.accountName, nowMs());
    let rodeWindow = false;
    const answered = claimAndFile(principal, key, "decision.answer", hash, () => {
      const verified = approverOf(principal);
      if (verified.name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
      const live = store.getDecision(decisionId as number);
      if (live === null) refuse("not_found", "No such question.");
      const run = store.getRun(live!.run);
      const liveRef = run === null ? null : store.refById(run.taskRef);
      if (liveRef === null || liveRef.repo === null || !canSee(principal, liveRef.repo)) refuse("not_found", "No such question.");
      const liveOption = live!.options.find(one => one.id === choice);
      if (liveOption === undefined) refuse("bad_option", "Choose one of the offered options.");
      if (!liveOption!.reversible && confirm !== true) {
        refuse("needs_confirm", `“${liveOption!.label}” can't be undone. Confirm it explicitly before answering.`);
      }
      const now = runtime.clock();
      // A choice that can't be undone: the phone's confirm:true is only its screen's word. The person's proof is this
      // phone's unlocked approvals, re-proved here, in the write (Codex Wave 2 #3; owner decision 2026-11-29).
      if (!liveOption!.reversible) { unlockedOrRefuse(principal, who.name, liveRef!.repo, now); rodeWindow = true; }
      const answered = store.answerDecisionLocked(
        { id: decisionId as number, choice, by: who.name, via: "phone", ...(cleanNote === null ? {} : { note: cleanNote }) },
        now,
      );
      if (!answered.ok) {
        if (answered.reason === "closed") {
          const closed = store.getDecision(decisionId as number)?.supersededReason ?? null;
          refuse("closed", closed !== null ? closedQuestionWords(closed) : "This question was closed.");
        }
        if (answered.reason === "already-answered") refuse("already_answered", "Already answered — somebody got there first.");
        if (answered.reason === "bad-option") refuse("bad_option", "Choose one of the offered options.");
        if (answered.reason === "bad-note") refuse("invalid_note", "That note couldn't be saved.");
        refuse("not_found", "No such question.");
      }
      return { decision: decisionId as number, choice, label: liveOption!.label, task: liveRef!.externalId };
    });
    // Committed: a use of the window renews it (its own setting only; Codex final #2: never before the act succeeded).
    if (rodeWindow && answered["replayed"] !== true) renewPasskeyLease(store, { deviceId: principal.deviceId, accountName: who.name, now: runtime.clock() });
    return answered;
  }

  // ---- task.unhold (work.v2) ---------------------------------------------------------------------------------------

  function unholdTask(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["task", "hold", "idempotencyKey"]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    // The exact hold the person saw (Codex Wave 2 #2): never "whatever holds it now".
    const holdRaw = params["hold"];
    if (typeof holdRaw !== "number" || !Number.isSafeInteger(holdRaw) || holdRaw < 1) refuse("invalid_params", "hold must be the hold id you saw");
    const holdId = holdRaw as number;

    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const ref = store.lookupRef(task);
    if (ref === null || ref.repo === null || !canSee(principal, ref.repo)) refuse("not_found", "No such task.");

    const hash = sha256(JSON.stringify({ v: 1, method: "task.unhold", task, hold: holdId ?? null }));
    const replay = receiptOf(principal, key, "task.unhold", hash);
    if (replay !== null) return replay;

    writes.take(principal.deviceId, principal.accountName, nowMs());
    const unheld = claimAndFile(principal, key, "task.unhold", hash, () => {
      const verified = approverOf(principal);
      if (verified.name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
      const liveRef = store.lookupRef(task);
      if (liveRef === null || liveRef.repo === null || !canSee(principal, liveRef.repo)) refuse("not_found", "No such task.");
      const state = store.getTask(task)?.state;
      if (state === "cancelled") refuse("refused", "This task was cancelled, so there is nothing to resume.");
      if (state === "done") refuse("refused", "This task is finished, so there is nothing to resume.");
      const now = runtime.clock();
      // Lifting a hold lets work run again: only while this phone's approvals are unlocked, re-proved here, in the write.
      unlockedOrRefuse(principal, who.name, liveRef!.repo, now);
      const released = store.unhold(liveRef!.id, {}, now, holdId);
      if (!released) {
        refuse("stale_hold", "This task's hold changed since you read it. Refresh before resuming.");
      }
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: liveRef!.repo, taskId: task, runId: null, action: "unheld from iPhone", outcome: released ? "released" : "no-hold", source: "work", detail: `device ${principal.deviceId}` });
      return { task, released };
    });
    if (unheld["replayed"] !== true) renewPasskeyLease(store, { deviceId: principal.deviceId, accountName: who.name, now: runtime.clock() });
    return unheld;
  }

  // ---- task.requeue (work.v2) --------------------------------------------------------------------------------------

  const PLANNER_INCIDENT_KINDS = new Set(["malformed-plan", "malformed-decision", "plan-attempts-exhausted"]);

  function requeueTask(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["task", "run", "digest", "note", "idempotencyKey"]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const runRaw = params["run"];
    const digestRaw = stringOf(params, "digest", false);
    // The exact build and plan the Retry was pressed on (Codex Wave 2 #4): never "whatever failed last".
    if (typeof runRaw !== "number" || !Number.isSafeInteger(runRaw) || runRaw < 1 || digestRaw === null || !/^[a-f0-9]{32}$/.test(digestRaw)) {
      refuse("invalid_params", "run and digest (the build and plan you saw) are required");
    }
    const pins: { run: number; digest: string } | undefined = { run: runRaw as number, digest: digestRaw! };
    const noteRaw = stringOf(params, "note", false);
    const noteCheck = noteRaw === null || noteRaw.trim() === "" ? null : validateNote(noteRaw);
    if (noteCheck !== null && !noteCheck.ok) refuse("invalid_note", noteCheck.problem);
    const cleanNote = noteCheck !== null && noteCheck.ok ? noteCheck.note : null;
    if (cleanNote !== null) noSecrets(cleanNote);

    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const ref = store.lookupRef(task);
    if (ref === null || ref.repo === null || !canSee(principal, ref.repo)) refuse("not_found", "No such task.");

    const hash = sha256(JSON.stringify({ v: 1, method: "task.requeue", task, pins: pins ?? null, note: cleanNote }));
    const replay = receiptOf(principal, key, "task.requeue", hash);
    if (replay !== null) return replay;

    writes.take(principal.deviceId, principal.accountName, nowMs());
    return claimAndFile(principal, key, "task.requeue", hash, () => {
      const verified = approverOf(principal);
      if (verified.name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
      const liveRef = store.lookupRef(task);
      if (liveRef === null || liveRef.repo === null || !canSee(principal, liveRef.repo)) refuse("not_found", "No such task.");
      if (pins === undefined) {
        const open = store.handle.prepare(
          "SELECT incident.kind, run.role FROM incident JOIN run ON run.id = incident.run WHERE run.task_ref = ? AND incident.resolved_at IS NULL ORDER BY incident.id DESC LIMIT 1",
        ).get(liveRef!.id);
        if (open !== undefined && open["role"] === "planner" && PLANNER_INCIDENT_KINDS.has(String(open["kind"]))) {
          refuse("refused", "Planning stopped on this task. Use Plan again instead.");
        }
      }
      const now = runtime.clock();
      // A phone's retry is never a person's new act: it doesn't renew a fast start's window (only the person's own
      // tap on their Mac or a linked chat does).
      const requeued = store.requeueTask(task, who.name, now, undefined, pins, { renewsFastStart: false });
      if (!requeued.ok) {
        if (requeued.reason === "stale") refuse("stale_task", "This task changed since you read it. Refresh and try again.");
        refuse("refused", `Couldn't retry this task (${requeued.reason}).`);
      }
      let noteFiled = false;
      if (cleanNote !== null) {
        const filed = store.fileSteerNote(task, verifiedAuthor(who.name), cleanNote, now);
        noteFiled = filed.ok;
      }
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: liveRef!.repo, taskId: task, runId: pins?.run ?? null, action: "retried from iPhone", outcome: "requeued", source: "work", detail: `device ${principal.deviceId}` });
      return { task, requeued: true, noteFiled };
    });
  }

  // ---- task.plan (work.v2 — Plan again after a planner incident) ---------------------------------------------------

  function planTaskAgain(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["task", "incident", "idempotencyKey"]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const incident = params["incident"];
    if (typeof incident !== "number" || !Number.isSafeInteger(incident) || incident < 1) {
      refuse("invalid_params", "incident must be an incident id");
    }

    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const ref = store.lookupRef(task);
    if (ref === null || ref.repo === null || !canSee(principal, ref.repo)) refuse("not_found", "No such task.");

    const hash = sha256(JSON.stringify({ v: 1, method: "task.plan", task, incident }));
    const replay = receiptOf(principal, key, "task.plan", hash);
    if (replay !== null) return replay;

    writes.take(principal.deviceId, principal.accountName, nowMs());
    return claimAndFile(principal, key, "task.plan", hash, () => {
      const verified = approverOf(principal);
      if (verified.name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
      const liveRef = store.lookupRef(task);
      if (liveRef === null || liveRef.repo === null || !canSee(principal, liveRef.repo)) refuse("not_found", "No such task.");
      const now = runtime.clock();
      const done = planAgain(store, {
        taskId: task,
        incident: incident as number,
        by: who.name,
        actor: `operator:${who.name}`,
        action: PLAN_AGAIN_ACTIONS.person,
        detail: { via: "phone", deviceId: principal.deviceId },
        now,
      });
      if (!done.ok) refuse(done.reason === "stale" ? "stale_task" : "refused", done.message);
      return { task, planned: true };
    });
  }

  // ---- task.steer (work.v2 — Mid-run guidance note) ----------------------------------------------------------------

  function steerTask(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["task", "run", "note", "idempotencyKey"]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const runRaw = params["run"];
    if (runRaw !== undefined && runRaw !== null && (typeof runRaw !== "number" || !Number.isSafeInteger(runRaw) || runRaw < 1)) {
      refuse("invalid_params", "run must be a run id");
    }
    const runId = typeof runRaw === "number" ? runRaw : null;
    const rawNote = stringOf(params, "note", true)!;
    const checked = validateNote(rawNote);
    if (!checked.ok) refuse("invalid_note", checked.problem);
    const cleanNote = checked.note;
    noSecrets(cleanNote);

    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const ref = store.lookupRef(task);
    if (ref === null || ref.repo === null || !canSee(principal, ref.repo)) refuse("not_found", "No such task.");

    const hash = sha256(JSON.stringify({ v: 1, method: "task.steer", task, run: runId, note: cleanNote }));
    const replay = receiptOf(principal, key, "task.steer", hash);
    if (replay !== null) return replay;

    writes.take(principal.deviceId, principal.accountName, nowMs());
    return claimAndFile(principal, key, "task.steer", hash, () => {
      const verified = approverOf(principal);
      if (verified.name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
      const liveRef = store.lookupRef(task);
      if (liveRef === null || liveRef.repo === null || !canSee(principal, liveRef.repo)) refuse("not_found", "No such task.");
      const now = runtime.clock();
      if (runId !== null) {
        const run = store.getRun(runId);
        if (run === null || run.taskRef !== liveRef!.id) refuse("not_found", "That run is not part of this task.");
        const capability = steerCapabilityOf(store, runId, now);
        if (capability !== null && capability.send === null) refuse("cannot_steer", capability.words);
        const bound = store.fileSteerNoteForRun(task, verifiedAuthor(who.name), cleanNote, now, { run: runId, key });
        if (!bound.ok) {
          if (bound.reason === "attempt-ended" || bound.reason === "task-finished") {
            refuse("attempt_ended", "That attempt ended before your note arrived. Refresh to check the task.");
          }
          if (bound.reason === "invalid-note") refuse("invalid_note", "That note couldn't be saved.");
          refuse("refused", "Couldn't send that note.");
        }
        return { task, run: runId, noteId: bound.id };
      }
      const filed = store.fileSteerNote(task, verifiedAuthor(who.name), cleanNote, now);
      if (!filed.ok) {
        if (filed.reason === "task-finished") refuse("attempt_ended", "This task is finished, so a note has no next attempt to reach.");
        if (filed.reason === "invalid-note") refuse("invalid_note", filed.problem ?? "That note couldn't be saved.");
        refuse("not_found", "No such task.");
      }
      return { task, run: null, noteId: filed.id };
    });
  }

  // ---- task.stop (work.v2 — Stop a live running attempt) -----------------------------------------------------------

  function stopTask(principal: PairedDevicePrincipal, params: Record<string, unknown>): Record<string, unknown> {
    onlyKeys(params, ["task", "run", "idempotencyKey"]);
    const key = keyOf(params);
    const task = stringOf(params, "task", true)!;
    if (!TASK_ID.test(task)) refuse("invalid_params", "task is required");
    const runId = params["run"];
    if (typeof runId !== "number" || !Number.isSafeInteger(runId) || runId < 1) {
      refuse("invalid_params", "run must be a run id");
    }

    admit(principal);
    const who = approverOf(principal);
    if (store.isDemo()) refuse("refused", "The demo authorizes nothing.");
    const ref = store.lookupRef(task);
    if (ref === null || ref.repo === null || !canSee(principal, ref.repo)) refuse("not_found", "No such task.");

    const hash = sha256(JSON.stringify({ v: 1, method: "task.stop", task, run: runId }));
    const replay = receiptOf(principal, key, "task.stop", hash);
    if (replay !== null) return replay;

    writes.take(principal.deviceId, principal.accountName, nowMs());
    const signals: (() => void)[] = [];
    const out = claimAndFile(principal, key, "task.stop", hash, () => {
      const verified = approverOf(principal);
      if (verified.name !== who.name) refuse("standing_revoked", "This iPhone is no longer paired.");
      const liveRef = store.lookupRef(task);
      if (liveRef === null || liveRef.repo === null || !canSee(principal, liveRef.repo)) refuse("not_found", "No such task.");
      const now = runtime.clock();
      const asked = requestTaskStop(
        store,
        { taskId: task, runId: runId as number, by: verifiedAuthor(who.name), via: "phone", deferSignal: fn => signals.push(fn) },
        now,
      );
      if (!asked.ok) {
        const words: Record<string, string> = {
          "no-run": `There is no run #${runId}.`,
          "wrong-task": `Run #${runId} is not one of this task's attempts.`,
          finished: `Run #${runId} already ended before the stop.`,
          "not-live": `Run #${runId} is not the attempt running right now.`,
          publication: `Run #${runId} already started publishing and can't be recalled by a stop.`,
        };
        refuse(asked.reason === "no-run" ? "not_found" : "refused", words[asked.reason] ?? asked.detail);
      }
      store.recordAction({ at: now.toISOString(), actor: who.name, repo: liveRef!.repo, taskId: task, runId: runId as number, action: "stop requested from iPhone", outcome: asked.repeated ? "repeated" : "stopping", source: "work", detail: `device ${principal.deviceId}` });
      return { task, run: runId as number, stopping: true, repeated: asked.repeated };
    });
    for (const signal of signals) signal();
    return out;
  }

  return {
    call: async (principal, method, params) => {
      switch (method) {
        case "task.projects": return projects(principal, params);
        case "task.link.read": return linkRead(principal, params);
        case "task.create": return create(principal, params);
        case "task.revise": return revise(principal, params);
        case "decision.answer": return answerDecision(principal, params);
        case "task.unhold": return unholdTask(principal, params);
        case "task.requeue": return requeueTask(principal, params);
        case "task.plan": return planTaskAgain(principal, params);
        case "task.steer": return steerTask(principal, params);
        case "task.stop": return stopTask(principal, params);
        default: return refuse("route_not_allowed", "Not allowed");
      }
    },
  };
}
