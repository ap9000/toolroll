/**
 * Delegated build-plan approval by the owner's lead in Fast mode.
 *
 * Owner decision (2026-12-04): "approve work on my behalf"; releases stay the owner's (one passkey tap).
 * Operator decision 41 (2026-12-05): "match-project — within saved settings".
 *
 * When `ownerMode(store) === "fast"` and the project setting "The lead approves build plans" (default on in Fast mode)
 * is on, a verified unchanged plain build plan is approved automatically as `lead-for-owner`, recorded as
 * `approvedBy = <owner>` via lead, with a reason ledger row `{v:1, via:"lead", owner, digest, reason}` referenced by
 * `modeDigest = "lead:<row id>"`, and a one-line note in the owner's live lead thread.
 *
 * Never approves releases, prepared candidates, protected paths, requester/two-person rules, outside text (GitHub
 * imports, youiyoux requests), model trials, paid fallback chains, check access or sandbox widenings beyond the
 * project's saved settings, or anything in Secure mode.
 */
import { chatControlHref } from "./chat-controls.js";
import { isCheckAccess, widerThan } from "./check-access.js";
import { ownerModeSetting } from "./owner-mode.js";
import type { Store } from "./store.js";

/** Ledger action for toggling "The lead approves build plans" per project (`outcome`: `'on'` | `'off'`). */
export const LEAD_PLAN_APPROVAL_ACTION = "lead plan approval changed";

/** Ledger action for each automatic lead plan approval (`outcome`: `'lead-for-owner'` or `'needs approval'`). */
export const LEAD_PLAN_APPROVED_ACTION = "lead plan approval";

/** Same index as release-authority.ts: one indexed seek on `(task_id, action, …)` instead of scanning the project's ledger. */
const SETTING_INDEX = "INDEXED BY work_completion";

export type LeadPlanApprovalSetting = {
  /** Saved project choice: true when on (default when no row exists), false when turned off or unreadable. */
  readonly enabled: boolean;
  /** Effective right now: saved on AND Fast mode is active. */
  readonly effective: boolean;
  readonly setBy: string | null;
  readonly at: string | null;
};

/** Read a project's "The lead approves build plans" setting live. Default on when unset; fail closed when unreadable. */
export function leadPlanApprovalSetting(
  store: Pick<Store, "handle">,
  repo: string,
  now = new Date(),
): LeadPlanApprovalSetting {
  let row: Record<string, unknown> | undefined;
  try {
    row = store.handle
      .prepare(`SELECT actor, at, outcome FROM action_ledger ${SETTING_INDEX} WHERE task_id IS NULL AND action = ? AND repo = ? ORDER BY id DESC LIMIT 1`)
      .get(LEAD_PLAN_APPROVAL_ACTION, repo);
  } catch {
    return { enabled: false, effective: false, setBy: null, at: null };
  }
  const fast = ownerModeSetting(store, now).mode === "fast";
  if (row === undefined) return { enabled: true, effective: fast, setBy: null, at: null };
  if (row["outcome"] !== "on" && row["outcome"] !== "off") return { enabled: false, effective: false, setBy: null, at: null };
  const enabled = row["outcome"] === "on";
  return { enabled, effective: enabled && fast, setBy: String(row["actor"]), at: String(row["at"]) };
}

/** SQL over a repo expression: newest setting row says `'on'`, or no row exists (default on). Fail closed on unknown values. */
export const leadPlanApprovalSql = (repo: string): string =>
  `COALESCE((SELECT lp_set.outcome = 'on' FROM action_ledger lp_set ${SETTING_INDEX} WHERE lp_set.repo = ${repo} AND lp_set.task_id IS NULL
      AND lp_set.action = '${LEAD_PLAN_APPROVAL_ACTION}' ORDER BY lp_set.id DESC LIMIT 1), 1)`;

/**
 * SQL over a `task_scope` alias and repo expression: a `lead-for-owner` seal stands only on a plain non-release scope,
 * with a matching `action_ledger` evidence row (`mode_digest = 'lead:<row id>'`), while the project's setting is on,
 * no `owner_mode` row is saved as anything other than `'fast'`, and there is a single active approver.
 * Uses zero bound `?` parameters so `authorityStandsSql`'s positional parameter count stays unchanged.
 */
export const leadPlanSealSql = (scope: string, repo: string): string =>
  `(${scope}.candidate IS NULL AND ${scope}.release_terms_json IS NULL AND ${scope}.release_check_json IS NULL
    AND ${leadPlanApprovalSql(repo)}
    AND NOT EXISTS (SELECT 1 FROM owner_mode om_lead WHERE om_lead.id = 1 AND om_lead.mode <> 'fast')
    AND (SELECT COUNT(*) FROM approver ap_lead WHERE ap_lead.revoked_at IS NULL) = 1
    AND EXISTS (SELECT 1 FROM action_ledger le WHERE le.task_id = ${scope}.task_id AND le.action = '${LEAD_PLAN_APPROVED_ACTION}'
        AND le.outcome = 'lead-for-owner' AND ${scope}.mode_digest = 'lead:' || le.id AND json_valid(le.detail)
        AND json_extract(le.detail, '$.v') = 1 AND json_extract(le.detail, '$.via') = 'lead'
        AND json_extract(le.detail, '$.owner') = ${scope}.approved_by
        AND json_extract(le.detail, '$.digest') = ${scope}.approved_digest))`;

/** Verify that `modeDigest` (`lead:<id>`) names a valid evidence ledger row for this exact task, owner, and digest. */
export function leadPlanEvidenceMatches(
  store: Pick<Store, "handle">,
  taskId: string,
  modeDigest: string | null | undefined,
  owner: string,
  digest: string,
): boolean {
  const match = /^lead:([1-9][0-9]{0,15})$/.exec(modeDigest ?? "");
  if (match === null) return false;
  let row: Record<string, unknown> | undefined;
  try {
    row = store.handle
      .prepare("SELECT task_id, outcome, detail FROM action_ledger WHERE id = ? AND action = ?")
      .get(Number(match[1]), LEAD_PLAN_APPROVED_ACTION);
  } catch {
    return false;
  }
  if (row === undefined || row["task_id"] !== taskId || row["outcome"] !== "lead-for-owner") return false;
  try {
    const detail = JSON.parse(String(row["detail"])) as Record<string, unknown>;
    return (
      detail !== null &&
      typeof detail === "object" &&
      !Array.isArray(detail) &&
      detail["v"] === 1 &&
      detail["via"] === "lead" &&
      detail["owner"] === owner &&
      detail["digest"] === digest &&
      typeof detail["reason"] === "string" &&
      detail["reason"].length > 0
    );
  } catch {
    return false;
  }
}

/**
 * Take back unstarted `lead-for-owner` seals (queued tasks with no live claim) inside the caller's transaction.
 * Running and finished tasks keep their history untouched.
 */
export function withdrawLeadPlanApprovals(
  store: Store,
  options: { repo?: string | null; reason: string; by: string; now: Date; only?: (taskId: string) => boolean },
): string[] {
  const stamp = options.now.toISOString();
  const repoClause = options.repo == null ? "" : " AND task_ref.repo = ?";
  const demotable = `WHERE approval_basis = 'lead-for-owner' AND approved_at IS NOT NULL
    AND EXISTS (SELECT 1 FROM task_ref JOIN task ON task.id = task_ref.external_id
      WHERE task_ref.backend = 'built-in' AND task_ref.external_id = task_scope.task_id${repoClause} AND task.state = 'queued')
    AND NOT EXISTS (SELECT 1 FROM claim JOIN task_ref tr ON tr.id = claim.task_ref
      WHERE tr.backend = 'built-in' AND tr.external_id = task_scope.task_id AND claim.released_at IS NULL AND claim.expires_at > ?)`;
  const args: (string | number | null)[] = options.repo == null ? [stamp] : [options.repo, stamp];
  const demoted = store.handle
    .prepare(`SELECT task_id FROM task_scope ${demotable}`)
    .all(...args)
    .map(row => String(row["task_id"]))
    .filter(taskId => { const pick = options.only; return pick === undefined || pick(taskId); });
  if (demoted.length === 0) return [];
  const demote = store.handle.prepare(
    `UPDATE task_scope
        SET approved_at = NULL, approved_by = NULL, approved_digest = NULL,
            approved_profile_json = NULL, approved_route_json = NULL,
            approval_basis = NULL, mode_digest = NULL
      ${demotable} AND task_scope.task_id = ?`,
  );
  for (const taskId of demoted) demote.run(...args, taskId);
  for (const taskId of demoted) {
    const ref = store.lookupRef(taskId);
    if (ref === null) continue;
    store.enqueueNotification(
      {
        dedupeKey: `lead-plan-withdrawn:${taskId}:${stamp}`,
        kind: "plan-ready",
        subject: "Plan needs your approval",
        body: options.reason,
        link: chatControlHref("approval", taskId),
        source: { taskRef: ref.id },
      },
      options.now,
    );
  }
  return demoted;
}

/**
 * Change a project's "The lead approves build plans" setting.
 * The caller proves authorization before turning it on (`fastOwnerMay("lead-config")` or password); turning it off
 * takes one click and withdraws unstarted `lead-for-owner` seals for the project in the same transaction.
 */
export function setLeadPlanApproval(
  store: Store,
  repo: string,
  on: boolean,
  by: string,
  now: Date,
): { before: boolean; after: boolean; changed: boolean; withdrawn: string[] } {
  return store.transact(() => {
    const before = leadPlanApprovalSetting(store, repo, now).enabled;
    if (before === on) return { before, after: on, changed: false, withdrawn: [] };
    store.recordAction({
      at: now.toISOString(),
      actor: by,
      repo,
      taskId: null,
      runId: null,
      action: LEAD_PLAN_APPROVAL_ACTION,
      outcome: on ? "on" : "off",
      source: "policy",
      detail: `The lead approves build plans: ${before ? "On" : "Off"} → ${on ? "On" : "Off"}`,
    });
    const withdrawn = on
      ? []
      : withdrawLeadPlanApprovals(store, {
          repo,
          reason: "Lead plan approval was turned off for this project. Approve this plan before it builds.",
          by,
          now,
        });
    store.bumpWake();
    return { before, after: on, changed: true, withdrawn };
  });
}

function cleanTitle(raw: string): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (cleaned.length <= 120) return cleaned;
  return `${cleaned.slice(0, 119).trimEnd()}…`;
}

/**
 * Append a one-line note to the owner's live lead thread (or else the open task thread) after a `lead-for-owner` seal.
 * Deduped by activity tag `lead-approved:<taskId>:<digest>`. Never throws and never opens a thread.
 */
export function noteLeadPlanApproved(
  store: Store,
  owner: string,
  taskId: string,
  digest: string,
  now: Date,
): boolean {
  try {
    const thread =
      store.liveLeadThreadFor(owner) ??
      store.liveLeadThreadFor(owner, { kind: "task", key: taskId });
    if (thread === null) return false;
    const tag = `lead-approved:${taskId}:${digest}`;
    const existing = store.handle
      .prepare("SELECT id FROM lead_message WHERE thread = ? AND activity = ? LIMIT 1")
      .get(thread.id, tag);
    if (existing !== undefined) return false;
    store.appendLeadMessage({ thread: thread.id, turn: null, role: "assistant", text: leadPlanNoteText(store, taskId), activity: tag }, now);
    return true;
  } catch {
    return false;
  }
}

/** The one-line lead-thread note. Stays true when delivered later (no "it's building"). */
function leadPlanNoteText(store: Store, taskId: string): string {
  const title = cleanTitle(store.getTask(taskId)?.title ?? taskId) || taskId;
  return `I approved the plan for ${title} for you.`;
}

/** How far back and how many recent lead approvals a newly opened lead thread catches up on. */
const LEAD_PLAN_NOTE_WINDOW_MS = 14 * 24 * 60 * 60_000;
const LEAD_PLAN_NOTE_LIMIT = 20;

/**
 * Durable delivery of lead-thread notes: the `lead plan approval` / `lead-for-owner` ledger row is the outbox.
 * Called when one of `owner`'s lead threads opens (the general thread, or a task's thread with `taskId` set);
 * appends one line to `threadId` for each approval in the last 14 days whose `lead-approved:<task>:<digest>` note
 * is in none of that owner's lead threads — the newest 20 still undelivered, so earlier deliveries never hide an
 * older one. Bounded, deduped, and never throws. Returns how many notes it appended.
 */
export function deliverPendingLeadPlanNotes(store: Store, owner: string, threadId: number, now: Date, taskId?: string): number {
  try {
    const since = new Date(now.getTime() - LEAD_PLAN_NOTE_WINDOW_MS).toISOString();
    const rows = store.handle
      .prepare(
        `SELECT task_id, detail FROM action_ledger
          WHERE action = ? AND outcome = 'lead-for-owner' AND actor = ? AND task_id IS NOT NULL AND at >= ?
            AND (? IS NULL OR task_id = ?)
          ORDER BY id DESC`,
      )
      .all(LEAD_PLAN_APPROVED_ACTION, owner, since, taskId ?? null, taskId ?? null);
    const seen = store.handle.prepare(
      `SELECT 1 AS hit FROM lead_message JOIN lead_thread ON lead_thread.id = lead_message.thread
        WHERE lead_thread.approver = ? AND lead_message.activity = ? LIMIT 1`,
    );
    // Newest first, skipping notes already delivered, until 20 are pending.
    const pending: Array<{ taskId: string; tag: string }> = [];
    for (const row of rows) {
      let digest: unknown;
      try {
        const detail = JSON.parse(String(row["detail"])) as Record<string, unknown> | null;
        if (detail === null || detail["owner"] !== owner || detail["via"] !== "lead") continue;
        digest = detail["digest"];
      } catch {
        continue;
      }
      if (typeof digest !== "string" || digest === "") continue;
      const rowTask = String(row["task_id"]);
      const tag = `lead-approved:${rowTask}:${digest}`;
      if (pending.some(one => one.tag === tag) || seen.get(owner, tag) !== undefined) continue;
      pending.push({ taskId: rowTask, tag });
      if (pending.length >= LEAD_PLAN_NOTE_LIMIT) break;
    }
    // Oldest first, so the thread reads in the order the approvals happened.
    for (const one of pending.reverse()) {
      store.appendLeadMessage({ thread: threadId, turn: null, role: "assistant", text: leadPlanNoteText(store, one.taskId), activity: one.tag }, now);
    }
    return pending.length;
  } catch {
    return 0;
  }
}

/**
 * Operator decision 41 ("match-project — within saved settings"): is a stored scope profile (`{profile: {...}}` JSON)
 * no wider than the project's CURRENT saved check access and macOS services? Absent keys mean the default sandbox and
 * pass. Fails closed on a missing or unreadable profile, an invalid or wider `checkAccess`, or any `machLookup` service
 * the project's sandbox settings don't list. Used when the lead seals and again at every moment of use.
 */
export function leadPlanWithinSavedSettings(
  store: Pick<Store, "projectCheckAccess" | "projectSandbox">,
  repo: string,
  profileText: unknown,
): boolean {
  if (typeof profileText !== "string") return false;
  let checkAccess: unknown;
  let machLookup: unknown;
  try {
    const stored = JSON.parse(profileText) as { profile?: Record<string, unknown> | null } | null;
    checkAccess = stored?.profile?.["checkAccess"];
    machLookup = stored?.profile?.["machLookup"];
  } catch {
    return false;
  }
  if (checkAccess !== undefined && (!isCheckAccess(checkAccess) || widerThan(checkAccess, store.projectCheckAccess(repo)))) return false;
  if (machLookup !== undefined) {
    const allowed = new Set(store.projectSandbox(repo).machLookup);
    if (!Array.isArray(machLookup) || !machLookup.every(one => typeof one === "string" && allowed.has(one))) return false;
  }
  return true;
}

/**
 * Does a `lead-for-owner` seal still stand under the current rules? Fast mode with the same single owner, the project
 * setting on, the sealed profile still within the project's current saved settings (check access, macOS services),
 * the project's approval rules still letting the lead seal (`approvalGate(..., "mode")`: protected paths, a protected
 * project, the requester rule), and the organisation policy not refusing the terms. Path matching runs only in
 * TypeScript (`isProtectedWork`), so the dispatch belts call this beside `leadPlanSealSql`.
 */
export function leadPlanSealStillStands(store: Store, taskId: string, now: Date): boolean {
  try {
    const scope = store.getScope(taskId);
    if (scope === null || scope.approvedAt === null || scope.approvalBasis !== "lead-for-owner") return false;
    const mode = ownerModeSetting(store, now);
    if (mode.mode !== "fast" || mode.owner === null || mode.owner !== scope.approvedBy) return false;
    const ref = store.lookupRef(taskId);
    if (ref === null || ref.repo === null || !leadPlanApprovalSetting(store, ref.repo, now).enabled) return false;
    // Re-checked at the moment of use against what was sealed and will run, not the working profile.
    if (!leadPlanWithinSavedSettings(store, ref.repo, scope.approvedProfileJson)) return false;
    if (store.approvalGate(taskId, mode.owner, "mode").verdict !== "seal") return false;
    return store.scopePolicyRefusal(taskId) === null;
  } catch {
    return false;
  }
}

/**
 * The race road: a dispatch belt found this task's `lead-for-owner` seal no longer stands (a change written around the
 * settings writers, or by another connection). Inside the caller's transaction, take back that one queued, unclaimed
 * seal so the plan asks the person again. Only clears the seal and notifies; never re-requests a plan. Never throws.
 */
export function returnLeadPlanToOwner(store: Store, taskRef: number, now: Date): boolean {
  try {
    const ref = store.refForId(taskRef);
    if (ref === null || ref.backend !== "built-in" || ref.repo === null) return false;
    const taskId = ref.externalId;
    const scope = store.getScope(taskId);
    if (scope === null || scope.approvedAt === null || scope.approvalBasis !== "lead-for-owner") return false;
    if (leadPlanSealStillStands(store, taskId, now)) return false;
    return withdrawLeadPlanApprovals(store, {
      repo: ref.repo,
      reason: "This project's settings changed since your lead approved this plan. Approve it before it builds.",
      by: "toolroll",
      now,
      only: id => id === taskId,
    }).length > 0;
  } catch {
    return false;
  }
}

function plainPlan(store: Store, taskId: string): boolean {
  const ref = store.lookupRef(taskId);
  return ref !== null && ref.deliverable === "branch" && ref.coordinatorCid === null && store.mirrorByTask(taskId) === null && !store.isCommitteePlanTask(taskId);
}

function sealRefusalReason(store: Store, taskId: string, owner: string): string {
  const gate = store.approvalGate(taskId, owner, "mode");
  if (gate.verdict === "refuse") {
    if (gate.reason === "requester") return "the project's requester rule requires someone else to approve";
    return "protected paths or two-person rules require a person to approve";
  }
  const policy = store.scopePolicyRefusal(taskId);
  if (policy !== null) return policy;
  return "blocked by project approval or safety rules";
}

/** Thrown inside the approval transaction to roll it back when the seal is refused; caught right below. */
class SealRefused extends Error {}

/**
 * Inside verified planner finalization (`src/claim.ts`), after `sealUnchangedPlanUnderMode` returns false:
 * automatically approve a verified unchanged plain build plan as `lead-for-owner` when Fast mode and the project
 * setting are on. Writes a reason ledger row and seals with `modeDigest = "lead:<row id>"`; on refusal in Fast mode,
 * rolls back the evidence row and ledgers `needs approval` with the reason.
 */
export function approvePlanForOwner(
  store: Store,
  taskId: string,
  runId: number,
  eligible: boolean,
  now: Date,
): boolean {
  const mode = ownerModeSetting(store, now);
  if (mode.mode !== "fast" || mode.owner === null) return false;
  const owner = mode.owner;
  const ref = store.lookupRef(taskId);
  if (ref === null || ref.repo === null) return false;
  const repo = ref.repo;
  const needs = (reason: string): false => {
    store.recordAction({
      at: now.toISOString(),
      actor: owner,
      repo,
      taskId,
      runId,
      action: LEAD_PLAN_APPROVED_ACTION,
      outcome: "needs approval",
      source: "work",
      detail: reason,
    });
    return false;
  };
  if (!leadPlanApprovalSetting(store, repo, now).enabled) {
    return needs("lead plan approval is off for this project");
  }
  if (!plainPlan(store, taskId)) {
    return needs("only plain branch build plans are approved by the lead");
  }
  const scope = store.getScope(taskId);
  if (scope === null || scope.profileState !== "resolved") {
    return needs("the plan's execution profile is not resolved");
  }
  if (scope.releaseTerms != null || scope.releaseCheck != null || (scope.candidate ?? null) !== null) {
    return needs("releases and prepared candidates always wait for a person");
  }
  if (!eligible) {
    return needs("the plan amended the filed contract or could not be verified");
  }
  const reason = "Fast mode: verified unchanged build plan within project settings";
  const detail = JSON.stringify({ v: 1, via: "lead", owner, digest: scope.digest, reason });
  let sealed = false;
  try {
    sealed = store.savepoint(() => {
      // Written whole (recordAction truncates details): the evidence row is what proved the seal.
      const written = store.handle
        .prepare("INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source,detail) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(now.toISOString(), owner, repo, taskId, runId, LEAD_PLAN_APPROVED_ACTION, "lead-for-owner", "work", detail);
      const rowId = Number(written.lastInsertRowid);
      if (!store.sealScopeApproval(taskId, owner, now, {}, { kind: "lead-for-owner", modeDigest: `lead:${rowId}` })) {
        throw new SealRefused("lead plan seal refused");
      }
      return true;
    });
  } catch (error) {
    if (!(error instanceof SealRefused)) throw error;
    sealed = false;
  }
  if (!sealed) {
    return needs(sealRefusalReason(store, taskId, owner));
  }
  noteLeadPlanApproved(store, owner, taskId, scope.digest, now);
  return true;
}
