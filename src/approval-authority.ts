/**
 * Which approval authorities stand, as ONE SQL predicate every dispatch belt shares (docs/plans/approval-policy.md
 * §1.5): the queue's dispatch query, the work index, and the claim and build belts (`Store.modeApprovalLive`).
 *
 * An allowlist, never a deny-list: a person's yes (`password`, `chat`) stands unless a machine made that seal; a mode
 * or a flow grant stands while its signature does; a standing order's firing (`schedule`, or an old firing stored as
 * `password`) stands while its approver can still approve in the project; an automatic release seal (`auto-check`,
 * `auto-green`: docs/plans/auto-approve-green.md) stands on its own evidence row while the project's setting is on and
 * the person who turned it on can still approve there. Everything else — the lead (`lead`, which
 * phase 1 never lets stand), a null basis, a word this code doesn't write — stands on nothing.
 *
 * The seal's origin is read from the acts recorded AT the seal's own instant, exactly as scope.ts sealOriginOf reads
 * it: an older proof for the same bytes never vouches for a later seal.
 */
import { grantStandsSql } from "./flow-unattended.js";
import { leadPlanSealSql } from "./lead-plan-approval.js";
import { accountReachesSql } from "./project-access.js";
import { autoSealSql } from "./release-authority.js";
import { PERSON_PROOFS as PERSON_PROOF_NAMES } from "./person-proof.js";

/** The proofs a person gives, as an SQL list: built from person-proof.ts's own list, so the two can't disagree. */
const PERSON_PROOFS = `(${PERSON_PROOF_NAMES.map(name => `'${name.replace(/'/g, "''")}'`).join(", ")})`;

/** SQL over a `task_scope` alias and a repo expression: whether that row's approval authority stands at `now` (an SQL
 * expression, used exactly four times: the mode and grant clauses, the release's expiry and a fast start's window). It never asks whether the row is approved.
 * COALESCE: a NULL basis would make the OR chain NULL, and NOT NULL reads as "not dead"; NULL stands on nothing. */
export function authorityStandsSql(scope: string, repo: string, now: string): string {
  return `COALESCE((((COALESCE(${scope}.approval_basis, '') IN ('password', 'chat') AND NOT ${machineSealSql(scope)}
        AND (${personSealSql(scope)} OR NOT ${automationSql(scope)} OR ${approverStandsSql(scope, repo)}))
    OR (${scope}.approval_basis = 'carried' AND ${carrySealSql(scope)})
    OR (${scope}.approval_basis = 'mode' AND EXISTS (SELECT 1 FROM operating_mode om
          JOIN approver signer ON signer.name = om.signed_by
         WHERE om.repo = ${repo} AND om.revoked_at IS NULL AND om.absolute_expiry > ${now} AND om.digest = ${scope}.mode_digest
           AND signer.revoked_at IS NULL AND signer.role = 'approver' AND ${accountReachesSql("signer", repo)}))
    OR (${scope}.approval_basis = 'grant' AND ${grantStandsSql(`${scope}.mode_digest`, now, repo)})
    OR (${scope}.approval_basis = 'schedule' AND ${approverStandsSql(scope, repo)})
    OR (${scope}.approval_basis = 'lead-for-owner' AND ${leadPlanSealSql(scope, repo)} AND ${approverStandsSql(scope, repo)})
    OR (${scope}.approval_basis IN ('auto-check', 'auto-green') AND ${autoSealSql(scope, repo)} AND ${approverStandsSql(scope, repo)}))
    AND ${releaseStandsSql(scope, now)} AND ${localSealStandsSql(scope, repo)} AND ${fastStartStandsSql(scope, now)}
    AND (instr(COALESCE(${scope}.approved_route_json, ''), '"trial"') = 0 OR ${trialSealStandsSql(scope)})), 0)`;
}

/**
 * SQL, conjunctive with every alternative above (plain-toolroll.md P2.4): narrow only. A fast start's seal dispatches only
 * inside its start window, and only as what it claims to be: a person's own ceremony yes to these exact bytes, proved at
 * the seal's instant (`password`), or (one-step-chat.md C1) their own yes on a chat Start card (`chat`), which stands only
 * on ONE complete chat proof row at the seal's instant carrying the fast marker (chatFastProofSql). Losing the marker
 * leaves an ordinary person approval; nothing here grants anything.
 */
function fastStartStandsSql(scope: string, now: string): string {
  return `NOT EXISTS (SELECT 1 FROM task_ref fsr WHERE fsr.backend = 'built-in' AND fsr.external_id = ${scope}.task_id AND fsr.fast_start_until IS NOT NULL
      AND (fsr.fast_start_until <= ${now}
        OR NOT (COALESCE(${scope}.approval_basis, '') = 'password' OR (COALESCE(${scope}.approval_basis, '') = 'chat' AND ${chatFastProofSql(scope)}))
        OR ${machineSealSql(scope)} OR NOT ${personSealSql(scope)}))`;
}

/**
 * SQL: a chat seal's fast-start proof — ONE `approval proved` row that matches all of: this task, the seal's approver,
 * the seal's instant, outcome `chat`, and a detail that is valid JSON (checked before any json_extract, which would fail
 * on anything else) whose `$.fastStart.rule` is the rule this build writes (fast-start.ts FAST_START_RULE), `$.at` the
 * seal's instant and `$.digest` the approved digest. Facts split across rows never add up to one.
 */
const chatFastProofSql = (scope: string): string =>
  `EXISTS (SELECT 1 FROM action_ledger cfp WHERE cfp.task_id = ${scope}.task_id AND cfp.action = 'approval proved'
      AND cfp.actor = ${scope}.approved_by AND cfp.at = ${scope}.approved_at AND cfp.outcome = 'chat'
      AND CASE WHEN json_valid(cfp.detail) THEN json_type(cfp.detail, '$.fastStart.rule') = 'text' AND json_extract(cfp.detail, '$.fastStart.rule') = 'small-v1'
                                             AND json_type(cfp.detail, '$.at') = 'text' AND json_extract(cfp.detail, '$.at') = ${scope}.approved_at
                                             AND json_type(cfp.detail, '$.digest') = 'text' AND json_extract(cfp.detail, '$.digest') = ${scope}.approved_digest
               ELSE 0 END)`;

/**
 * SQL, conjunctive with every alternative above (results routing slice 3): a task whose sealed route tries a cheaper
 * model (its build leg's selection is a trial) stands only on a PERSON's own yes to these exact bytes — the ceremony
 * (`password`) or their paired-chat tap (`chat`), with that person's proof at the seal's instant, and no machine's.
 * A mode, a grant, a schedule, a carry, an automatic seal or the lead never stand for one, whatever else allows them.
 * The route is matched as text, so a route that can't be read as JSON is held to it too (fail closed).
 */
export function trialSealStandsSql(scope: string): string {
  return `(COALESCE(${scope}.approval_basis, '') IN ('password', 'chat') AND NOT ${machineSealSql(scope)} AND ${personSealSql(scope)})`;
}

/**
 * SQL, conjunctive with every alternative above (easy-start plan C5): a seal a local owner gave (its proof row at the
 * seal's instant says `local-owner`) stands only while local mode is on, for that owner, at the local generation its
 * proof names (approvalProofDetail's " · local <generation> <transport> · "), and while its project's checks aren't
 * stored as unsandboxed. Turning local mode off, or moving its generation, stops every such seal dispatching.
 */
const localSealStandsSql = (scope: string, repo: string): string =>
  `NOT EXISTS (SELECT 1 FROM action_ledger lp WHERE lp.task_id = ${scope}.task_id AND lp.action = 'approval proved'
      AND lp.actor = ${scope}.approved_by AND lp.at = ${scope}.approved_at AND lp.outcome = 'local-owner'
      AND NOT (EXISTS (SELECT 1 FROM local_mode lm WHERE lm.id = 1 AND lm.enabled = 1 AND lm.owner = lp.actor
                   AND lp.detail LIKE '% · local ' || lm.generation || ' %')
               AND NOT EXISTS (SELECT 1 FROM project_check_access lca WHERE lca.repo = ${repo} AND lca.level = 'unsandboxed')))`;

/** SQL: a `carried` seal stands only on its own carry row — this task, this approved digest, this candidate, and the
 * reference `<authority>:<carry>` the carry transaction wrote (release-once.md). */
const carrySealSql = (scope: string): string =>
  `EXISTS (SELECT 1 FROM release_carry rc2 JOIN release_authority ra2 ON ra2.id = rc2.authority
      WHERE rc2.task_id = ${scope}.task_id AND rc2.scope_digest = ${scope}.approved_digest AND rc2.to_sha = ${scope}.candidate
        AND ${scope}.mode_digest = ra2.id || ':' || rc2.id)`;

/**
 * SQL: a task that belongs to a release authority (its anchor, or a carried commit) dispatches only as the current
 * generation's tip while the release is open and unexpired, with the anchor's approver still an active approver who
 * can reach the project and the anchor's approval on its exact sealed digest. A task that belongs to no release passes.
 * The claim and build belts read the whole predicate (scope.ts liveReleaseOf) besides. "Open and unexpired" here is
 * release-authority.ts releaseStateAt(a, now) === "open", written in SQL.
 */
const releaseStandsSql = (scope: string, now: string): string =>
  `((NOT EXISTS (SELECT 1 FROM release_authority rx WHERE rx.anchor_task = ${scope}.task_id)
      AND NOT EXISTS (SELECT 1 FROM release_carry cx WHERE cx.task_id = ${scope}.task_id))
    OR EXISTS (SELECT 1 FROM release_authority ra WHERE ra.tip_task = ${scope}.task_id AND ra.state = 'open' AND ra.expires_at > ${now}
        AND (ra.anchor_task = ${scope}.task_id OR EXISTS (SELECT 1 FROM release_carry rc WHERE rc.authority = ra.id AND rc.task_id = ${scope}.task_id))
        AND NOT EXISTS (SELECT 1 FROM release_authority rn WHERE rn.repo = ra.repo AND rn.version = ra.version AND rn.pr = ra.pr AND rn.generation > ra.generation)
        AND EXISTS (SELECT 1 FROM task_scope an JOIN approver ap ON ap.name = an.approved_by
            WHERE an.task_id = ra.anchor_task AND an.approved_digest = ra.anchor_digest AND an.digest = ra.anchor_digest
              AND ap.revoked_at IS NULL AND ap.role = 'approver' AND ${accountReachesSql("ap", "ra.repo")})))`;

/** SQL: a machine made this seal — any proof at the seal's instant that isn't a person's (whatever its detail says,
 * parsed or not: fail closed), or the lead's own approval act then. */
const machineSealSql = (scope: string): string =>
  `(EXISTS (SELECT 1 FROM action_ledger mp WHERE mp.task_id = ${scope}.task_id AND mp.action = 'approval proved'
       AND mp.actor = ${scope}.approved_by AND mp.at = ${scope}.approved_at AND mp.outcome NOT IN ${PERSON_PROOFS})
    OR EXISTS (SELECT 1 FROM task_act la JOIN task_ref lr ON lr.id = la.task_ref AND lr.backend = 'built-in'
       WHERE lr.external_id = ${scope}.task_id AND la.act = 'approved' AND la.lead = 1
         AND la.account = ${scope}.approved_by AND la.at = ${scope}.approved_at))`;

/** SQL: a person's proof at the seal's instant for these exact bytes, its detail parsed (the versioned JSON record,
 * whitespace and all, or the legacy text). */
const personSealSql = (scope: string): string =>
  `EXISTS (SELECT 1 FROM action_ledger pp WHERE pp.task_id = ${scope}.task_id AND pp.action = 'approval proved'
      AND pp.actor = ${scope}.approved_by AND pp.at = ${scope}.approved_at AND pp.outcome IN ${PERSON_PROOFS}
      AND CASE WHEN json_valid(pp.detail) THEN json_extract(pp.detail, '$.v') = 1 AND json_type(pp.detail, '$.digest') = 'text'
                                            AND json_extract(pp.detail, '$.digest') = ${scope}.approved_digest
               ELSE pp.detail LIKE '% · generation % · digest ' || ${scope}.approved_digest END)`;

/** SQL: the task a standing order's firing filed (its own record of the firing). */
const automationSql = (scope: string): string => `EXISTS (SELECT 1 FROM flow_trigger_event fe WHERE fe.task = ${scope}.task_id)`;

/** SQL: the seal's approver can still approve in the project. */
const approverStandsSql = (scope: string, repo: string): string =>
  `EXISTS (SELECT 1 FROM approver sched WHERE sched.name = ${scope}.approved_by AND sched.revoked_at IS NULL AND sched.role = 'approver'
      AND ${accountReachesSql("sched", repo)})`;
