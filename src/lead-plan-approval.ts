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
  options: { repo?: string | null; reason: string; by: string; now: Date },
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
    .map(row => String(row["task_id"]));
  if (demoted.length === 0) return [];
  store.handle
    .prepare(
      `UPDATE task_scope
          SET approved_at = NULL, approved_by = NULL, approved_digest = NULL,
              approved_profile_json = NULL, approved_route_json = NULL,
              approval_basis = NULL, mode_digest = NULL
        ${demotable}`,
    )
    .run(...args);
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
    const title = cleanTitle(store.getTask(taskId)?.title ?? taskId) || taskId;
    const text = `I approved the plan for ${title} for you; it's building.`;
    store.appendLeadMessage({ thread: thread.id, turn: null, role: "assistant", text, activity: tag }, now);
    return true;
  } catch {
    return false;
  }
}

function plainPlan(store: Store, taskId: string): boolean {
  const ref = store.lookupRef(taskId);
  return ref !== null && ref.deliverable === "branch" && ref.coordinatorCid === null && store.mirrorByTask(taskId) === null;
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

const SEAL_REFUSED = Symbol("lead-plan-seal-refused");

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
        throw SEAL_REFUSED;
      }
      return true;
    });
  } catch (error) {
    if (error !== SEAL_REFUSED) throw error;
    sealed = false;
  }
  if (!sealed) {
    return needs(sealRefusalReason(store, taskId, owner));
  }
  noteLeadPlanApproved(store, owner, taskId, scope.digest, now);
  return true;
}
