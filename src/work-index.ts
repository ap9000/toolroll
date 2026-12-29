/** Paginated, permission-bound summaries of saved task facts. These reads do
 * not verify artifacts or authorize task operations; a build Toolroll can't
 * yet confirm stopped is read through the store's own read-only probe. */
import { plannerSourceProblemOf } from "./planner-source.js";
import { fileOverlapOf } from './file-overlap.js';
import { authorityStandsSql } from "./approval-authority.js";
import { vanishedStopSentence, type RetryStop } from "./vanished-retry.js";
import { leadNameOf } from './lead-identity.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { readProjectAccess } from './project-access.js';
import { pauseOnTaskProviders, signInReason } from './provider-auth.js';
import type { ProviderId } from './provider.js';
import { BUILT_IN, scopeTermsProblem, stopFactOf, unmetEdgeSql, type Store, type TaskState } from './store.js';
import { assignmentChecksForRun, type AssignmentSnapshot } from './assignment.js';
import type { WorkAction, WorkSummaryAccess } from './work-summary.js';
import type { WorkStatus, WorkView } from './workspace-projection.js';
import { approvedCheckOf, checkBackingOf, completionBlockersOf, leadOnIt, plainReasonOf, HIDDEN_TASK, replacedWords, requirementsOf, reviewOutcomeOf, stageOfCode, taskStatusOf, unverifiedWhenRefuted, workToneOf, type ChecksFact, type TaskStatusFacts } from './task-status.js';
import { releaseCoverageOf, type ReleaseMemo } from './release-coverage.js';
import { reviewerOffline } from './runner.js';
import { buildReviewOf, REVIEW_FOLLOW_UP_ACTION, REVIEW_FOLLOW_UP_FOLDED_ACTION } from './review-switch.js';
import {
  APPROVAL_POLICY_BY_REPO_SQL,
  BLOCKER_FINDINGS_BY_FAMILY_SQL,
  BUILD_REVIEWS_BY_TASK_SQL,
  candidateReviewStanding,
  FINDING_OCCURRENCES_BY_FINDING_SQL,
  PERSON_WAIVERS_BY_FINDING_SQL,
  REVIEW_PASS_BY_SOURCE_SQL,
  REVISION_BRIEF_EDGE_SQL,
  TASK_SCOPE_DIGEST_SQL,
  VERIFIED_CLOSURES_BY_FINDING_SQL, verifiedClosuresSql, personWaiversSql,
} from './findings.js';
import { shownVerdictOf } from './proof.js';
import { isCheckLevel, repoClause, requiredCheckCommandFor, RUN_LEVEL_ACTION, TASK_LEVEL_ACTION } from './check-levels.js';
import { MARKER } from './worktree.js';
import { ADD_TESTS_ACTION, CHECKS_FINISHED, CHECKS_REQUESTED, CHECKS_STARTED, FOLLOW_UP_LOG, FOLLOW_UP_RECEIPT, withFollowUps } from './result-follow-ups.js';
import { AUTO_FINISH_ACTOR, COMPLETION_ACTION, LANDED_ACTOR, landedReasonOf } from './result-completion.js';
import { PARENT_WAIT_OWNER, PARENT_WAIT_PREFIX, parentOfWaitReason, parentWaitWords } from './follow-up-parent.js';
import { ASKS, CODE_READING, STARTING, STORAGE_HOLD_PREFIX, NEED_ASK, NEEDS, askChipOf, failedAttemptSentence, processNeedOf, questionWhileReviewingWords, resultHoldUpSentence, type Ask, type AskChip, type NeedContext, type NeedKey, type WaitKey } from './needs-you.js';
import { launchHoldSentence } from './launch-failures.js';
import { agentlessCommand, DETACHED_PROJECT, NO_AGENT_TITLE, noAgentWords, retryWhenWords, signInAgainWords } from './dispatch.js';
import { notInstalledWords } from './agent-detect.js';
import { INSTALLATION_SCOPE, reviewAgentName } from './agentconfig.js';
import { releaseTaskOf } from './release-approval.js';
import { baseStoreOf } from './sqlite-telemetry.js';
import { WORK_HEARTBEAT_MS } from "./workspace-revision.js";
import { LEAD_CLAIM_SQL, LEAD_CLAIMED, LEAD_IDLE_MS } from './lead-voice.js';
import { RELEASE_CHECK_RUNNING_SQL } from './release-quiet.js';
import { limitWorkReuse, pageKey, prefetchedPage, withWorkReads, workReadsOf, type WorkReads } from './work-reads.js';
import { forDisplay } from './evidence.js';
import { forYouOf, type ForYou } from './for-you.js';

export type WorkIndexCounts = Record<WorkView, number>;
/** A Complete row's check since acceptance, when it holds the work back (WorkIndexItem.check). */
export type AfterCheck = 'failed' | 'stale' | 'unreadable';
export type WorkIndexItem = {
  fileOverlap?: string;
  /** A single shared ask, with a bounded preview of the admitted families it holds. */
  blocker?: { count: number; tasks: string[]; reason: string };
  signInProvider?: string;
  rootId: string;
  activeTaskId: string;
  title: string;
  repo: string | null;
  state: TaskState;
  assignmentState: AssignmentSnapshot['state'];
  createdAt: string;
  updatedAt: string;
  /** When it began waiting on a person (its ask's own time), else `updatedAt`: what the list orders it by and its age says. */
  listedAt: string;
  versionCount: number;
  earlierActiveCount: number;
  familyProblem: string | null;
  liveRunId: number | null;
  unfinishedRunId: number | null;
  resultRunId: number | null;
  resultTaskId: string | null;
  resultOutcome: string | null;
  publicationUrl: string | null;
  status: WorkStatus;
  /** Complete work whose check since it was accepted failed, is out of date (its command changed) or can't be read: the
   * fact the Complete headline doesn't say (everyday-9 E2). Absent otherwise. */
  check?: AfterCheck;
  /** The review row's display outcome, projected while its saved checks and requirements are in hand. */
  review?: ReturnType<typeof reviewOutcomeOf>;
  /** What a Needs you row asks of a person (needs-you.ts); null for every other row. */
  ask: Ask | null;
  /** The row's chip under its group: the specific ask (needs-you.ts askChipOf), or none. */
  chip: AskChip | null;
  /** What a Needs you row asks, in Home's six groups (ASK_GROUP_SQL); null for every other row. */
  askGroup: WorkAskGroup | null;
  primaryAction: WorkAction | null;
  completion: { actor: string; at: string; digest: string; landed?: string } | null;
  evidence: 'recorded';
  /** The viewer's own lead took it on (lead-voice.ts): "<name> is on it.", by the name they gave it, read now. */
  lead?: string;
  /** Put away (v145, task-tidy.md): by whom (a person's name, or tidy), why and when. Only the Archived view lists it. */
  archived?: { by: string; byKind: 'person' | 'tidy'; reason: string; at: string };
  /** Moved to Roadmap (v220): distinct from Archive — still wanted, tracked on Roadmap as rm-N. */
  movedToRoadmap?: { itemId: string; by: string; reason: string; at: string };
};
/** `root`: the evidence root, so a result whose checks were Off can read the release check that covers it.
 * `completedSince` (an ISO time): the Completed view lists only what was completed at or after it, filtered before the
 * page limit, and the page's `completedSince` counts them all. `query`: substring filter on title, id, or archive reason. */
export type WorkIndexOptions = { view?: WorkView; limit?: number; cursor?: string | null; project?: string | null; state?: TaskState; leadId?: string; root?: string; completedSince?: string; query?: string | null;
  /** What waits on a person, newest raised first (the default) or oldest first; every other row stays newest first. */
  order?: WorkOrder;
  /** Only these families (by root task id): the sidebar reads its rows' own words this way. */
  roots?: readonly string[] };
export type WorkOrder = 'newest' | 'oldest';
/** The browser's own choice of order (a display preference, kept per device like `so-theme`). */
export const WORK_ORDER_COOKIE = 'so-needs-order';
/** The order a request asks for: `order=` on its address, else its browser's cookie, else newest first. */
export function workOrderOf(url: URL, cookie: string | undefined): WorkOrder {
  const asked = url.searchParams.get('order');
  if (asked === 'oldest' || asked === 'newest') return asked;
  return new RegExp(`(?:^|;\\s*)${WORK_ORDER_COOKIE}=oldest(?:;|$)`).test(cookie ?? '') ? 'oldest' : 'newest';
}
/** How the list is grouped: the Needs you rows by their ask, then building, then the rest. */
export type WorkIndexGroup = Ask | 'building' | 'rest';
export type WorkIndexGroupCounts = Record<WorkIndexGroup, number>;
/** What a Needs you row asks, as Home groups it (docs/plans/live-pages-and-home.md B1.2): a release to approve, a plan
 * to approve, a question to answer, something that went wrong, a result to review, or anything else that needs the
 * person. A release is a plan to approve whose active task the plane's sealed state names a release (release-approval.ts
 * releaseTaskOf, docs/plans/home-other-asks.md v2.1); a failed release is still something that went wrong and a
 * release's result still a result to review. */
export type WorkAskGroup = 'release' | 'approve' | 'answer' | 'wrong' | 'review' | 'other';
export const WORK_ASK_GROUPS: readonly WorkAskGroup[] = ['release', 'approve', 'answer', 'wrong', 'review', 'other'];
/** `asks`: the exact Needs you totals per ask group, over every row in view (never only the page). `completedSince`:
 * how many the Completed view lists from `options.completedSince` on (0 without it). `builderWaits`: how many Needs you
 * rows wait for a builder to connect or start (no worker registered or none online). */
export type WorkIndexPage = { items: WorkIndexItem[]; totals: WorkIndexCounts; groups: WorkIndexGroupCounts; asks: Record<WorkAskGroup, number>; completedSince: number; builderWaits: number;
  projects: WorkProjectCounts[]; nextCursor: string | null; limit: number; view: WorkView };
export type WorkProjectCounts = { repo: string | null; totals: WorkIndexCounts; queued: number; doneRecently: number };

export const WORK_INDEX_PAGE_LIMIT = 40;
export const WORK_INDEX_MAX_LIMIT = 100;

/** Bind the task preview to its family, plans and attempts. Re-read under archiveTaskFamily's lock. */
export function archiveVersionOf(store: Store, refs: readonly number[]): string {
  const row = store.handle.prepare(`SELECT json_group_array(json_array(r.id,r.repo,t.id,t.title,t.state,t.updated_at,
      s.digest,s.approved_at,(SELECT MAX(id) FROM run WHERE task_ref=r.id),
      (SELECT MAX(id) FROM hold WHERE task_ref=r.id)) ORDER BY r.id) facts
    FROM task_ref r JOIN task t ON t.id=r.external_id LEFT JOIN task_scope s ON s.task_id=t.id
    WHERE r.id IN (SELECT value FROM json_each(?))`).get(JSON.stringify(refs));
  return createHash('sha256').update(String(row!['facts'])).digest('hex').slice(0, 16);
}

const EMPTY: WorkIndexCounts = { all: 0, 'needs-you': 0, ready: 0, running: 0, queued: 0, completed: 0, archived: 0 };
const NO_GROUPS: WorkIndexGroupCounts = { decide: 0, review: 0, unblock: 0, building: 0, rest: 0 };
const NO_ASKS: Record<WorkAskGroup, number> = { release: 0, approve: 0, answer: 0, wrong: 0, review: 0, other: 0 };
const FAMILY_PROBLEM = 'Task history is unavailable or incomplete. This task is shown separately.';
const VIEWS: readonly WorkView[] = ['all', 'needs-you', 'ready', 'running', 'queued', 'completed', 'archived'];
/** The family's current version is put away (v145): it waits on nobody and only the Archived view lists it. Read once per
 * version in `members` (member_archived); a ranked row is its family's current version, so it reads that. */
const ARCHIVED = `c.member_archived`;
type Row = Record<string, unknown>;
const n = (row: Row, key: string) => Number(row[key] ?? 0);
const s = (row: Row, key: string) => row[key] == null ? null : String(row[key]);

/** The running agent's oldest open question (agent-board.ts), from its open newest attempt only. */
const AGENT_ASK = `(SELECT q.id FROM agent_question q JOIN run qr ON qr.id=q.run WHERE q.task_ref=a.ref_id AND q.closed_at IS NULL
      AND qr.outcome IS NULL AND qr.attempt_key=q.attempt_key ORDER BY q.id LIMIT 1)`;
/** Keep the lineage predicates identical to Store.taskFamilyProjection: an
 * admitted child needs its parent's exact revision brief, in the same repo.
 * All subsequent reads are scalar/indexed metadata, never artifact bytes.
 * MATERIALIZED prevents counts + page selection repeating correlated reads. */
/** A gate note counts only while its pause is on one of the task's current providers. */
const GATE_PAUSE_ON_TASK = pauseOnTaskProviders('p', 'c.ref_id');

type StopFact = NonNullable<ReturnType<Store['stopQuiescenceFact']>>;
/** Index codes that wait on a person, as their need, where the index reads one the dispatch codes don't. */
const INDEX_NEED: Readonly<Record<string, NeedKey>> = Object.fromEntries(['earlier-active', 'process-needs-attention', 'invalid-scope', 'history-problem']
  .map(code => [code, CODE_READING[code]!.need!] as const));
/** Every index code that can wait on a person. A wait (stopping, waiting its turn, a retry later) is never one. */
const PERSON_CODES = ['planner-source', 'finding-held', 'history-problem', 'earlier-active', 'ready-to-check', 'waiting-decision', 'result-needs-attention',
  'process-needs-attention', 'failed', 'vanished-run', 'stopped', 'held', 'waiting-incident', 'plan-stopped', 'planning-stopped', 'terminal-dependency', 'needs-project',
  'needs-scope', 'invalid-scope', 'needs-agent-profile', 'needs-approval', 'missing-requirement', 'no-worker-registered', 'no-worker-online', 'signed-out', 'agent-not-installed', 'project-detached', 'storage-blocked', 'launch-blocked'];
const DETACHED = `EXISTS(SELECT 1 FROM dispatch_skip WHERE task_ref=f.ref_id AND reason='project-detached' AND ended_at IS NULL)`;
/** A family's findings held for a person (findings.ts). A database not yet at v155 has no such table: see registerValidators. */
const HELD_FINDINGS = `(SELECT COUNT(*) FROM finding fd WHERE fd.family_root=root.id AND fd.state='with-person')`;
/** A recorded send-back supersedes every result of this version in the same project, even if its successor is later cancelled. */
const SENT_BACK_REVIEW = `(SELECT br.sent_back_as FROM run sr JOIN build_review br ON br.run=sr.id WHERE sr.task_ref=c.ref_id AND (br.repo IS c.repo OR br.repo IS NULL) AND br.sent_back_as IS NOT NULL AND br.sent_back_as<>c.id ORDER BY br.run DESC LIMIT 1)`;
/** A finished build whose automatic review is still pending. See registerValidators for older schemas. */
const REVIEW_PENDING = `CASE WHEN c.result_id IS NULL THEN 0 ELSE EXISTS(SELECT 1 FROM build_review br WHERE br.run=c.result_id AND br.state='pending') END`;
/** LAZY: a settled version (done, cancelled or failed) is classified before the first branch that reads a dispatch fact
 * (classified: `cancelled` at once; `done` by `result-needs-attention` at the latest; `failed` by `failed`), and itemOf
 * reads those facts only for the codes those branches give (signed-out, waiting-dependency, terminal-dependency). So
 * they are not computed for it: SQLite evaluates a CASE's branches lazily, and these reads (authority seals, sign-in
 * pauses, workers, capabilities, blockers) are most of a projection's cost on a history of finished work. NULL is never
 * read. work-index-lazy.test.ts moves a task through every settled state and back to prove each one. */
const SETTLED = `c.state IN ('done','cancelled','failed')`;
// Dependencies can precede a missing plan. Builder and provider checks cannot.
const NO_DISPATCH = `(${SETTLED} OR c.repo IS NULL OR (sc.task_id IS NULL AND c.plan IS NOT 'requested'))`;
const unlessSettled = (sql: string, skip = NO_DISPATCH) => `CASE WHEN ${skip} THEN NULL ELSE ${sql} END`;
/** The index codes that wait on nobody: finished or running work, and every wait (needs-you.ts CODE_READING). */
export const WAITING_CODES: readonly string[] = Object.keys(CODE_READING).filter(code => {
  const stage = CODE_READING[code]!.stage;
  return code === 'cancelled' || ['waiting', 'queued', 'building', 'checking', 'reviewing', 'complete'].includes(stage);
});
const WAITING_SQL = WAITING_CODES.map(code => `'${code}'`).join(',');
/** The words on a state's own act (a need's act wears its need's label). */
const STATE_ACT_LABEL: Readonly<Record<string, string>> = {
  'ready-to-check': 'Open result', complete: 'Open result', cancelled: 'View task details', failed: 'Review and retry', 'waiting-incident': 'Review and retry', 'plan-stopped': 'Plan again', 'planning-stopped': 'Plan again',
  stopped: 'Review pause', held: 'Review hold', 'result-needs-attention': 'Open the build', 'process-needs-attention': 'Open the build',
};
/** A code's ask: a saved result is Review (unless its build may still run), otherwise its need's ask. */
export function askOfCode(code: string, custody = false): Ask {
  if (custody) return 'unblock';
  if (code === 'ready-to-check' || code === 'result-needs-attention') return 'review';
  return NEED_ASK[INDEX_NEED[code] ?? stageOfCode(code, { needsPerson: true }).need ?? 'other'];
}
const codesOf = (ask: Ask) => PERSON_CODES.filter(code => askOfCode(code) === ask).map(code => `'${code}'`).join(',');
/** The ask as its place in the list (ASKS order), read by the same code the row's status reads. */
const ASK_RANK = `CASE WHEN code IN (${codesOf('decide')}) THEN 0 WHEN code IN (${codesOf('review')}) AND NOT custody_unresolved THEN 1 ELSE 2 END`;
/** Home's ask group of a row, by its code alone, so a row's group and its group's count are one rule: a plan waiting
 * for its yes, a question, a build that failed or stopped unexpectedly, a saved result to review (ASK_RANK's Review),
 * and everything else that waits on a person. Read on Needs you rows only. */
const ASK_GROUP_SQL = `CASE WHEN code='needs-approval' AND c.id IN (SELECT value FROM json_each($releaseTasks)) THEN 'release' WHEN code='needs-approval' THEN 'approve' WHEN code='waiting-decision' THEN 'answer'
      WHEN code IN ('failed','waiting-incident','plan-stopped','planning-stopped','vanished-run') THEN 'wrong' WHEN code IN (${codesOf('review')}) AND NOT custody_unresolved THEN 'review' ELSE 'other' END`;
/** Where a row sits in the list: shared blockers, Decide, Review, Unblock, then building, then the rest by recency. */
const ORDER = `(CASE WHEN rank=0 AND affected>1 THEN -1 WHEN rank=0 THEN ask_rank WHEN rank=1 THEN 3 ELSE 4 END)`;
/** When what a family needs now began: the newest of its plan's proposal, its question, its hold, its result and its
 * stop (each fixed once written, so an unrelated edit never moves it), else its last change. */
const ASK_AT = `CASE WHEN proposed_at IS NULL AND finished_at IS NULL AND question_id IS NULL AND agent_ask IS NULL
        AND hold_id IS NULL AND stop_run IS NULL THEN sort_at ELSE COALESCE(NULLIF(MAX(COALESCE(proposed_at,''),COALESCE(finished_at,''),
        COALESCE((SELECT created_at FROM decision WHERE id=question_id),''),COALESCE((SELECT asked_at FROM agent_question WHERE id=agent_ask),''),
        COALESCE((SELECT held_at FROM hold WHERE id=hold_id),''),COALESCE((SELECT requested_at FROM run_stop WHERE run=stop_run),'')),''),sort_at) END`;
/** The time a row is listed by (and its age counts from): when it began waiting on a person, else its last change. */
const LIST_AT = `(CASE WHEN rank=0 THEN ${ASK_AT} ELSE sort_at END)`;
/** A row listed oldest first: one waiting on a person, when the page asks for that order. */
const ASCENDING = `($oldest=1 AND rank=0)`;
/** The list's order in full: the place, then the time and the family both ways (a place's rows are all one way). */
const LIST_ORDER = `${ORDER},CASE WHEN ${ASCENDING} THEN list_at END,CASE WHEN ${ASCENDING} THEN root_ref END,list_at DESC,root_ref DESC`;
/** A row whose build may still be running (the store's reading, custodyReadings): Waiting, not Needs you. */
const CUSTODY_WAITS = `(custody_unresolved AND code IN ('process-needs-attention','result-needs-attention') AND ref_id IN (SELECT value FROM json_each($waitingCustody)))`;
/** ONE_READ: SQLite expands every CTE reference, including references inside it, toward its cursor limit.
 * Group the materialized members once, then classify the current member and any single earlier version it waits for. From facts on,
 * each CTE is referenced once. sqlite-compat.test.ts checks the resulting statements at a third of the limit. */
/** A free builder for the task's project (as dispatch.ts buildersFor decides). */
const FREE_WORKER = `w.repo=c.repo AND (c.assigned_runner IS NULL OR w.name=c.assigned_runner) AND w.heartbeat_at>$alive AND w.watching AND w.occupied<w.capacity`;
// A live Page has already selected the members of its few families. Start with
// their primary keys, including for open questions and unsettled processes.
const projectionSql = (selected: boolean) => `WITH RECURSIVE admitted AS MATERIALIZED (
  SELECT t.id, t.title, t.state, t.created_at, t.updated_at, r.id ref_id, r.repo,
    r.revision_of, r.revision_brief_artifact, r.assigned_runner, r.plan,
    r.deliverable, r.coordinator_cid, r.capability_requirements, r.auth_wait_pause
  FROM ${selected ? 'json_each($refs) pick CROSS JOIN task_ref r ON r.id=pick.value CROSS JOIN' : 'task_ref r JOIN'} task t ON t.id = r.external_id
  WHERE r.backend = 'built-in' AND ((r.repo IS NULL AND $unplaced = 1)
    OR (r.repo IS NOT NULL AND ($all = 1 OR r.repo IN (SELECT value FROM json_each($repos)))))
    AND ($projectSet = 0 OR r.repo IS $project)
), lineage(ref_id,root_ref,depth) AS (
  SELECT ref_id,ref_id,0 FROM admitted WHERE revision_of IS NULL
  UNION ALL
  SELECT child.ref_id,l.root_ref,l.depth+1 FROM lineage l
  JOIN admitted parent ON parent.ref_id=l.ref_id
  JOIN admitted child ON child.revision_of=parent.id AND child.repo IS parent.repo
  JOIN artifact brief ON brief.id=child.revision_brief_artifact AND brief.kind='revision-brief'
  JOIN run source ON source.id=brief.run AND source.task_ref=parent.ref_id WHERE l.depth<63
), questions AS MATERIALIZED (
  SELECT r.task_ref,MAX(d.id) decision_id FROM ${selected
    ? 'admitted a CROSS JOIN run r ON r.task_ref=a.ref_id CROSS JOIN decision d INDEXED BY work_open_decision ON d.run=r.id'
    : 'decision d INDEXED BY work_open_decision JOIN run r ON r.id=d.run JOIN admitted a ON a.ref_id=r.task_ref'}
  WHERE d.state<>'answered' AND d.answered_at IS NULL GROUP BY r.task_ref
), custody AS MATERIALIZED (${selected ? 'SELECT value AS task_ref FROM json_each($custody)' : `
  SELECT r.task_ref FROM run r INDEXED BY work_spawned_run JOIN admitted a ON a.ref_id=r.task_ref
    WHERE r.provider_started_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM run_process p WHERE p.run=r.id) AND NOT EXISTS(SELECT 1 FROM run_process_summary s WHERE s.run=r.id)
  UNION
  SELECT r.task_ref FROM run_process p INDEXED BY work_unsettled_custody JOIN run r ON r.id=p.run JOIN admitted a ON a.ref_id=r.task_ref
    WHERE p.exited_at IS NULL AND p.container_empty_at IS NULL`}
), members AS MATERIALIZED (
  SELECT a.*,COALESCE(l.root_ref,a.ref_id) root_ref,l.ref_id IS NULL broken,
    (SELECT lease_id FROM claim WHERE task_ref=a.ref_id AND released_at IS NULL AND expires_at>$now
      AND lease_generation=(SELECT MAX(lease_generation) FROM claim WHERE task_ref=a.ref_id)) live_lease,
    (SELECT id FROM run WHERE task_ref=a.ref_id AND outcome IS NULL ORDER BY id DESC LIMIT 1) unfinished,
    CASE WHEN a.state='done' THEN (SELECT id FROM run WHERE task_ref=a.ref_id AND finished_at IS NOT NULL AND role IN ('builder','scout') ORDER BY id DESC LIMIT 1) END result_id,
    (SELECT h.id FROM hold h WHERE h.task_ref=a.ref_id AND (h.until IS NULL OR h.until>$now) ORDER BY h.owner_kind='backoff',h.held_at,h.id LIMIT 1) hold_id,
    q.decision_id,${AGENT_ASK} agent_ask,EXISTS(SELECT 1 FROM task_archive ta WHERE ta.task_ref=a.ref_id) member_archived,(SELECT ta.roadmap_item_id FROM task_archive ta WHERE ta.task_ref=a.ref_id) member_moved_item,(cu.task_ref IS NOT NULL OR a.ref_id IN (SELECT value FROM json_each($workspaceCustody)))
      AND a.ref_id NOT IN (SELECT value FROM json_each($settledCustody)) custody_unresolved
  FROM admitted a LEFT JOIN lineage l ON l.ref_id=a.ref_id
  LEFT JOIN questions q ON q.task_ref=a.ref_id LEFT JOIN custody cu ON cu.task_ref=a.ref_id
), families AS MATERIALIZED (
  SELECT root_ref,COUNT(*) version_count,MAX(updated_at) family_updated,
    -- The root is current only without a revision. Only revisions need a date and tie-breaker.
    COALESCE(CAST(substr(MAX(CASE WHEN ref_id<>root_ref THEN created_at||printf('%020d',ref_id) END),-20) AS INTEGER),root_ref) current_ref,
    -- A put-away version (v145) is history: it never counts as an earlier active version or brings its question along.
    SUM(NOT member_archived AND (state IN ('queued','running') OR live_lease IS NOT NULL OR unfinished IS NOT NULL OR custody_unresolved)) active_count,
    MIN(CASE WHEN NOT member_archived AND (state IN ('queued','running') OR live_lease IS NOT NULL OR unfinished IS NOT NULL OR custody_unresolved) THEN ref_id END) first_active,
    MAX(CASE WHEN NOT member_archived AND (state IN ('queued','running') OR live_lease IS NOT NULL OR unfinished IS NOT NULL OR custody_unresolved) THEN ref_id END) last_active,
    MAX(live_lease IS NOT NULL) family_running,MIN(CASE WHEN NOT member_archived THEN decision_id END) fam_question_id,
    json_group_array(ref_id ORDER BY ref_id) fam_refs,json_group_array(id ORDER BY ref_id) fam_ids
  FROM members GROUP BY root_ref
), workers AS MATERIALIZED (
  SELECT r.name,r.capacity,r.heartbeat_at,j.value repo,
    -- Self-healing (dispatch.ts watchingProject): its loop for the project runs (a live watch lease), or it never watched it.
    COALESCE((SELECT MAX(wl.expires_at) FROM watch_lease wl WHERE wl.runner=r.name AND wl.repo=j.value)>$now,1) watching,
    (SELECT COUNT(*) FROM claim c WHERE c.runner=r.name AND c.released_at IS NULL AND c.expires_at>$now
      AND c.lease_generation=(SELECT MAX(newest.lease_generation) FROM claim newest WHERE newest.task_ref=c.task_ref)) occupied
  FROM runner r,json_each(CASE WHEN json_valid(r.repos) THEN r.repos ELSE '[]' END) j WHERE r.retired_at IS NULL
), facts AS MATERIALIZED (
  SELECT c.*,fam.version_count,fam.family_updated,
    fam.active_count-(NOT c.member_archived AND (c.state IN ('queued','running') OR c.live_lease IS NOT NULL OR c.unfinished IS NOT NULL OR c.custody_unresolved)) earlier_active,
    fam.current_ref,earlier.id earlier_id,fam.family_running,COALESCE(c.decision_id,fam.fam_question_id) question_id,
    root.id root_id,root.title root_title,fam.fam_refs,fam.fam_ids,
    result.role result_role,result.outcome result_outcome,result.head_revision,result.scope_digest,result.finished_at,
    CASE WHEN c.live_lease IS NULL THEN NULL ELSE (SELECT id FROM run WHERE task_ref=c.ref_id AND lease_id=c.live_lease AND outcome IS NULL ORDER BY id DESC LIMIT 1) END live_run,
    h.owner_kind hold_kind,h.owner_id hold_owner,h.reason hold_reason,h.until hold_until,
    sc.task_id scope_id,sc.digest,sc.approved_at,sc.proposed_at,sc.profile_state,
    -- A prepared candidate: the machine checks out that commit and runs its check; no agent runs (machine-check.ts).
    (typeof(sc.candidate)='text' AND sc.candidate<>'') machine_check,
    -- The pause the dispatch gate itself left this task waiting on (the provider it resolved, pins,
    -- configuration and planners included) first; the approved terms answer before any gate has looked.
    ${unlessSettled(`EXISTS(SELECT 1 FROM provider_auth_pause p WHERE p.id=c.auth_wait_pause AND p.lifted_at IS NULL AND ${GATE_PAUSE_ON_TASK})`)} gate_signed_out,
    ${unlessSettled(`COALESCE((SELECT p.provider||':'||p.auth_mode FROM provider_auth_pause p WHERE p.id=c.auth_wait_pause AND p.lifted_at IS NULL AND ${GATE_PAUSE_ON_TASK}),
    (SELECT p.provider||':'||p.auth_mode FROM provider_auth_pause p WHERE p.lifted_at IS NULL AND p.provider IN (
      SELECT json_extract(sc.approved_profile_json,'$.provider') WHERE json_valid(sc.approved_profile_json)
      UNION ALL SELECT json_extract(leg.value,'$.provider') FROM json_each(CASE WHEN json_valid(sc.approved_route_json) THEN sc.approved_route_json ELSE '{}' END,'$.legs') leg
        WHERE json_extract(leg.value,'$.phase')='build')))`)} signed_out,
    (sc.approved_at IS NOT NULL AND sc.approved_by IS NOT NULL AND sc.approved_digest=sc.digest) approved,
    ${unlessSettled(authorityStandsSql("sc", "c.repo", "$now"))} dispatch_approval,
    -- A done version reads its scope's validity (ready); a cancelled or failed one never does (LAZY).
    CASE WHEN sc.task_id IS NULL THEN 0 WHEN c.state IN ('cancelled','failed') THEN NULL ELSE so_work_scope_valid(json_object(
      'touches',sc.touches,'acceptance_json',sc.acceptance_json,'budget_microusd',sc.budget_microusd,
      'goal',CASE WHEN typeof(sc.goal)='text' THEN '' ELSE sc.goal END,
      'out_of_scope',CASE WHEN typeof(sc.out_of_scope)='text' THEN '' ELSE sc.out_of_scope END,
      'quality_mode',sc.quality_mode,'risk_level',sc.risk_level,'approval_kind',sc.approval_kind,
      'profile_state',sc.profile_state,'digest_version',sc.digest_version,'proposed_via',sc.proposed_via,'route_era',sc.route_era,
      'digest',sc.digest,'proposed_at',sc.proposed_at,'approved_at',sc.approved_at,'approved_by',sc.approved_by,'approved_digest',sc.approved_digest,
      'profile_json',CASE WHEN typeof(sc.profile_json)='text' THEN '' ELSE sc.profile_json END,
      'approved_profile_json',CASE WHEN typeof(sc.approved_profile_json)='text' THEN '' ELSE sc.approved_profile_json END,
      'proposed_chain_json',CASE WHEN typeof(sc.proposed_chain_json)='text' THEN '' ELSE sc.proposed_chain_json END,
      'approved_chain_json',CASE WHEN typeof(sc.approved_chain_json)='text' THEN '' ELSE sc.approved_chain_json END,
      'proposed_route_json',CASE WHEN typeof(sc.proposed_route_json)='text' THEN '' ELSE sc.proposed_route_json END,
      'approved_route_json',CASE WHEN typeof(sc.approved_route_json)='text' THEN '' ELSE sc.approved_route_json END,
      'unresolved_reason',CASE WHEN typeof(sc.unresolved_reason)='text' THEN '' ELSE sc.unresolved_reason END)) END scope_valid,
    ${unlessSettled(`(SELECT CASE WHEN EXISTS(SELECT 1 FROM admitted visible WHERE visible.id=blocker.id) THEN blocker.id END FROM task_edge e JOIN task blocker ON blocker.id=e.blocker WHERE e.blocked=c.id AND ${unmetEdgeSql('e', 'blocker')}
      ORDER BY (blocker.state IN ('failed','cancelled')) DESC,blocker.id LIMIT 1)`, SETTLED)} dependency_id,
    ${unlessSettled(`(SELECT blocker.state FROM task_edge e JOIN task blocker ON blocker.id=e.blocker WHERE e.blocked=c.id AND ${unmetEdgeSql('e', 'blocker')}
      ORDER BY (blocker.state IN ('failed','cancelled')) DESC,blocker.id LIMIT 1)`, SETTLED)} dependency_state,
    ${unlessSettled(`(SELECT e.until_landed FROM task_edge e JOIN task blocker ON blocker.id=e.blocker WHERE e.blocked=c.id AND ${unmetEdgeSql('e', 'blocker')}
      ORDER BY (blocker.state IN ('failed','cancelled')) DESC,blocker.id LIMIT 1)`, SETTLED)} dependency_until_landed,
    -- The furthest any matching builder gets, in one pass. No row means no registration.
    ${unlessSettled(`(SELECT MAX(CASE
      WHEN w.heartbeat_at>$alive AND w.watching AND w.occupied<w.capacity THEN 3
      WHEN w.heartbeat_at>$alive AND w.watching THEN 2
      WHEN w.heartbeat_at>$alive THEN 1 ELSE 0 END)
      FROM workers w WHERE w.repo=c.repo AND (c.assigned_runner IS NULL OR w.name=c.assigned_runner))`)} worker_level,
    -- The first run with no coding agent signed in (dispatch.ts agentlessFirstRun): no planner pinned, no models chosen
    -- anywhere, and on every live builder for it Claude Code and Codex were each seen not installed or not signed in,
    -- with no agent ready or unknown. 2: Claude Code is installed there, 3: only Codex is, 1: neither. Read only while
    -- the task waits for its plan (classified below).
    CASE WHEN ${NO_DISPATCH} THEN NULL WHEN (SELECT plan_provider FROM task_ref WHERE id=c.ref_id) IS NULL
      AND NOT EXISTS(SELECT 1 FROM phase_config) AND NOT EXISTS(SELECT 1 FROM phase_tier_config) AND NOT EXISTS(SELECT 1 FROM phase_tier_alternate)
      AND EXISTS(SELECT 1 FROM workers w WHERE w.repo=c.repo AND (c.assigned_runner IS NULL OR w.name=c.assigned_runner) AND w.heartbeat_at>$alive)
      AND NOT EXISTS(SELECT 1 FROM workers w WHERE w.repo=c.repo AND (c.assigned_runner IS NULL OR w.name=c.assigned_runner) AND w.heartbeat_at>$alive AND NOT (EXISTS(SELECT 1 FROM provider_readiness pr WHERE pr.runner=w.name AND pr.provider='claude' AND pr.state='unavailable' AND pr.probe IN ('path','login')) AND EXISTS(SELECT 1 FROM provider_readiness pr WHERE pr.runner=w.name AND pr.provider='codex' AND pr.state='unavailable' AND pr.probe IN ('path','identity')) AND NOT EXISTS(SELECT 1 FROM provider_readiness pr WHERE pr.runner=w.name AND pr.state<>'unavailable')))
    THEN CASE WHEN EXISTS(SELECT 1 FROM workers w JOIN provider_readiness pr ON pr.runner=w.name WHERE w.repo=c.repo AND (c.assigned_runner IS NULL OR w.name=c.assigned_runner) AND w.heartbeat_at>$alive AND pr.provider='claude' AND pr.probe='login') THEN 2
      WHEN EXISTS(SELECT 1 FROM workers w JOIN provider_readiness pr ON pr.runner=w.name WHERE w.repo=c.repo AND (c.assigned_runner IS NULL OR w.name=c.assigned_runner) AND w.heartbeat_at>$alive AND pr.provider='codex' AND pr.probe='identity') THEN 3 ELSE 1 END ELSE 0 END no_agent,
    -- Models chosen here once and cleared (dispatch.ts modelsEverChosen): the no-agent line then promises no start by itself.
    EXISTS(SELECT 1 FROM models_generation) models_cleared,
    -- The agent it runs on isn't installed on any free builder (dispatch.ts agent-not-installed): the build's approved
    -- agent, or a plan's pinned or configured planner; read only while the task waits (classified below).
    ${unlessSettled(`(SELECT pv.p FROM (SELECT CASE WHEN json_valid(sc.approved_profile_json) THEN json_extract(sc.approved_profile_json,'$.profile.provider')
        WHEN c.plan='requested' THEN COALESCE((SELECT plan_provider FROM task_ref WHERE id=c.ref_id),(SELECT provider FROM phase_config WHERE scope=c.repo AND phase='plan'),
          (SELECT provider FROM phase_config WHERE scope='${INSTALLATION_SCOPE}' AND phase='plan')) END p) pv
      WHERE pv.p IS NOT NULL AND EXISTS(SELECT 1 FROM workers w WHERE ${FREE_WORKER})
        AND NOT EXISTS(SELECT 1 FROM workers w WHERE ${FREE_WORKER} AND NOT EXISTS(SELECT 1 FROM provider_readiness pr WHERE pr.runner=w.name AND pr.provider=pv.p AND pr.state='unavailable' AND pr.probe='path')))`)} missing_agent,
    CASE WHEN ${NO_DISPATCH} THEN NULL WHEN NOT json_valid(c.capability_requirements) THEN 1 ELSE EXISTS(
      SELECT 1 FROM json_each(c.capability_requirements) req WHERE req.type<>'text' OR instr(req.value,':')<2
        OR NOT EXISTS(SELECT 1 FROM capability cap WHERE cap.repo=c.repo AND cap.kind=substr(req.value,1,instr(req.value,':')-1)
          AND cap.name=substr(req.value,instr(req.value,':')+1) AND cap.status='verified' AND (cap.expires_at IS NULL OR cap.expires_at>$now))) END capability_gap,
    (SELECT run FROM run_stop WHERE task_ref=c.ref_id AND resumed_at IS NULL ORDER BY requested_at DESC LIMIT 1) stop_run,
    (SELECT settled_at FROM run_stop WHERE task_ref=c.ref_id AND resumed_at IS NULL ORDER BY requested_at DESC LIMIT 1) stop_settled,
    ${HELD_FINDINGS} held_findings,
    ${REVIEW_PENDING} review_pending
  FROM families fam JOIN members c ON c.root_ref=fam.root_ref AND (c.ref_id=fam.current_ref
    OR (fam.active_count=1 AND c.ref_id=fam.first_active AND (c.plan='requested' OR c.state='running')))
  JOIN admitted root ON root.ref_id=c.root_ref
  LEFT JOIN members earlier ON earlier.ref_id=CASE WHEN fam.first_active=fam.current_ref THEN fam.last_active ELSE fam.first_active END
  LEFT JOIN run result INDEXED BY work_result ON result.task_ref=c.ref_id AND result.id=c.result_id
    AND result.finished_at IS NOT NULL AND result.role IN ('builder','scout') LEFT JOIN hold h ON h.id=c.hold_id
  LEFT JOIN task_scope sc ON sc.task_id=c.id
), ready AS (
  SELECT f.*,state='done' AND broken=0 AND earlier_active=0 AND unfinished IS NULL AND live_lease IS NULL
    AND question_id IS NULL AND hold_id IS NULL AND stop_run IS NULL AND custody_unresolved=0 AND scope_valid AND approved
    AND digest=scope_digest AND ((result_role='scout' AND result_outcome='built') OR
      (result_role='builder' AND result_outcome IN ('built','no-change') AND length(head_revision)=40 AND head_revision NOT GLOB '*[^a-f0-9]*')) ready,
    state='done' AND review_pending AND broken=0 AND earlier_active=0 AND live_lease IS NULL
    AND question_id IS NULL AND stop_run IS NULL AND custody_unresolved=0 AND scope_valid AND approved
    AND digest=scope_digest AND (unfinished IS NULL OR NOT EXISTS(SELECT 1 FROM run u WHERE u.task_ref=f.ref_id AND u.outcome IS NULL AND u.role<>'reviewer'))
    AND result_role='builder' AND result_outcome IN ('built','no-change') AND length(head_revision)=40 AND head_revision NOT GLOB '*[^a-f0-9]*' reviewing
  FROM facts f
), checked AS (
  SELECT f.*,(SELECT a.id FROM action_ledger a WHERE f.ready AND a.task_id=f.root_id AND a.run_id=f.result_id
    AND a.action='assignment handoff checked' AND a.source='work' AND a.repo IS f.repo
    AND length(a.outcome)=64 AND a.outcome NOT GLOB '*[^a-f0-9]*'
    AND a.at>=f.family_updated AND a.at>=f.finished_at AND a.at>=f.approved_at AND a.at>=f.proposed_at
    AND (a.actor GLOB 'operator:?*' OR a.actor GLOB 'coordinator:?*' OR a.actor GLOB 'lead:?*' OR a.actor='${LANDED_ACTOR}' OR a.actor='${AUTO_FINISH_ACTOR}')
    -- Check for changes across the family only for a matching handoff. Follow-up checks don't change the work.
    AND a.id>=COALESCE((SELECT MAX(newer.id) FROM json_each(f.fam_ids) m JOIN action_ledger newer ON newer.task_id=m.value
      AND newer.action IN ('task state changed','scope approved','task placed','run started','run finished')),a.id)
    AND NOT EXISTS(SELECT 1 FROM json_each(f.fam_refs) m JOIN run r ON r.task_ref=m.value JOIN artifact ar ON ar.run=r.id
      WHERE ar.created_at>a.at AND NOT (ar.kind='structured-output' AND ar.capture IN ('${FOLLOW_UP_LOG}','${FOLLOW_UP_RECEIPT}')))
    AND NOT EXISTS(SELECT 1 FROM proof_verdict p WHERE p.run=f.result_id AND p.decided_at>a.at)
    AND NOT EXISTS(SELECT 1 FROM proof_acceptance p WHERE p.run=f.result_id AND p.accepted_at>a.at)
    ORDER BY a.id DESC LIMIT 1) checked_id
  FROM ready f
), versions AS MATERIALIZED (
  -- Leave classification-only facts behind before sorting and copying the families.
  SELECT current_ref,id,state,created_at,updated_at,ref_id,repo,assigned_runner,root_ref,root_id,root_title,broken,member_archived,member_moved_item,
    live_lease,unfinished,result_id,hold_id,agent_ask,custody_unresolved,version_count,family_updated,earlier_active,earlier_id,
    family_running,question_id,fam_refs,fam_ids,result_role,head_revision,scope_digest,finished_at,live_run,hold_kind,hold_reason,
    hold_until,digest,proposed_at,machine_check,signed_out,approved,dependency_id,dependency_state,dependency_until_landed,
    no_agent,models_cleared,missing_agent,stop_run,stop_settled,held_findings,review_pending,reviewing,checked_id,CASE
    WHEN state='cancelled' THEN 'cancelled'
    WHEN broken THEN 'history-problem'
    WHEN earlier_active>0 AND state='done' THEN 'earlier-active'
    WHEN stop_run IS NOT NULL THEN CASE WHEN stop_settled IS NULL THEN 'stopping' ELSE 'stopped' END
    WHEN reviewing THEN 'reviewing'
    -- A build at work is Running: a finding held for a person asks again once it ends. One only taken isn't at work yet.
    WHEN held_findings>0 AND state<>'failed' AND (live_lease IS NULL OR state='done' OR (live_run IS NULL AND state='queued')) THEN 'finding-held'
    WHEN ready THEN CASE WHEN checked_id IS NULL THEN 'ready-to-check' ELSE 'complete' END
    WHEN state='done' AND question_id IS NOT NULL AND hold_id IS NULL THEN 'waiting-decision'
    WHEN state='done' THEN 'result-needs-attention'
    WHEN custody_unresolved AND live_lease IS NULL THEN 'process-needs-attention'
    WHEN state='failed' THEN 'failed'
    WHEN live_lease IS NOT NULL THEN CASE WHEN question_id IS NOT NULL OR agent_ask IS NOT NULL THEN 'waiting-decision'
      -- Taken, with no attempt open yet (or its start failed and it's going back): it's starting (itemOf), as dispatch.ts says too.
      WHEN live_run IS NULL AND state='queued' THEN CASE WHEN plan='requested' AND NOT COALESCE(approved AND dispatch_approval,0) THEN 'planning-ready'
        WHEN deliverable='report' THEN 'scouting-ready' ELSE 'queued' END
      ELSE 'running' END
    WHEN state='running' OR unfinished IS NOT NULL THEN 'vanished-run'
    WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_desktop_update_*') THEN 'updating'
    WHEN hold_kind='backoff' AND substr(hold_reason,1,${STORAGE_HOLD_PREFIX.length})='${STORAGE_HOLD_PREFIX}' THEN 'storage-blocked'
    -- A launch that failed the same way again and again (launch-failures.ts): it waits on a person's Try again.
    WHEN hold_kind='backoff' AND substr(hold_owner,1,7)='launch:' AND hold_until IS NULL THEN 'launch-blocked'
    -- A planner's own backoff (claim.ts sealPlanFailure: owner plan:<ref>) tries the plan again, never a build.
    WHEN hold_kind='backoff' AND substr(hold_owner,1,5)='plan:' THEN 'plan-retry'
    WHEN hold_kind='backoff' AND substr(hold_owner,1,6)='start:' THEN 'getting-code'
    -- A follow-up waiting for its parent's work to land on main (follow-up-parent.ts, owner parent:<ref>): never a retry.
    WHEN hold_kind='backoff' AND substr(hold_owner,1,${PARENT_WAIT_OWNER.length})='${PARENT_WAIT_OWNER}' THEN 'waiting-dependency'
    WHEN hold_kind='backoff' THEN 'retry-scheduled'
    WHEN hold_kind='decision' THEN 'waiting-decision'
    -- A planning incident (its planning turn's plan or question failed its checks, or planning failed again and again):
    -- Plan again is the way on, never Retry.
    WHEN hold_kind='incident' AND EXISTS(SELECT 1 FROM incident pi JOIN run pr ON pr.id=pi.run WHERE pi.id=CAST(hold_owner AS INTEGER) AND pr.role='planner'
      AND pi.kind='plan-attempts-exhausted') THEN 'planning-stopped'
    WHEN hold_kind='incident' AND EXISTS(SELECT 1 FROM incident pi JOIN run pr ON pr.id=pi.run WHERE pi.id=CAST(hold_owner AS INTEGER) AND pr.role='planner'
      AND pi.kind IN ('malformed-plan','malformed-decision')) THEN 'plan-stopped'
    WHEN hold_kind='incident' THEN 'waiting-incident'
    WHEN hold_kind='stop' THEN 'stopped'
    WHEN hold_id IS NOT NULL THEN 'held'
    WHEN dependency_state IN ('failed','cancelled') THEN 'terminal-dependency'
    WHEN dependency_state IS NOT NULL THEN 'waiting-dependency'
    WHEN repo IS NULL THEN 'needs-project'
    WHEN plan IS NOT 'requested' AND scope_id IS NULL THEN 'needs-scope'
    WHEN scope_id IS NOT NULL AND NOT scope_valid THEN 'invalid-scope'
    WHEN (plan IS NOT 'requested' OR COALESCE(approved AND dispatch_approval,0)) AND profile_state='unresolved' THEN 'needs-agent-profile'
    WHEN (plan IS NOT 'requested' OR COALESCE(approved AND dispatch_approval,0)) AND (NOT approved OR NOT dispatch_approval) THEN 'needs-approval'
    WHEN plan='requested' AND NOT COALESCE(approved AND dispatch_approval,0) AND scope_id IS NOT NULL AND id IN (SELECT value FROM json_each($plannerProblems)) THEN 'planner-source'
    WHEN capability_gap THEN 'missing-requirement'
    WHEN question_id IS NOT NULL THEN 'waiting-decision'
    WHEN worker_level IS NULL THEN 'no-worker-registered'
    WHEN worker_level=0 THEN 'no-worker-online'
    WHEN worker_level=1 THEN 'watch-stalled'
    WHEN worker_level=2 THEN 'worker-at-capacity'
    WHEN signed_out IS NOT NULL AND (gate_signed_out OR NOT (plan='requested' AND NOT COALESCE(approved AND dispatch_approval,0))) THEN 'signed-out'
    WHEN no_agent>0 AND plan='requested' AND NOT COALESCE(approved AND dispatch_approval,0) THEN 'signed-out'
    WHEN missing_agent IS NOT NULL THEN 'agent-not-installed'
    WHEN plan='requested' AND NOT COALESCE(approved AND dispatch_approval,0) THEN 'planning-ready'
    -- Plane-enforced quiet (release-quiet.ts): a build or research waits while a release check runs on this Mac.
    WHEN ${RELEASE_CHECK_RUNNING_SQL} THEN 'release-check-quiet'
    WHEN deliverable='report' THEN 'scouting-ready'
    WHEN ${DETACHED} THEN 'project-detached'
    ELSE 'queued' END version_code,
    -- Where its plan stands, whatever stops it now: for a task that waits for another (for-you.ts).
    CASE WHEN scope_id IS NULL OR (plan IS 'requested' AND NOT COALESCE(approved AND dispatch_approval,0)) THEN 'plan'
      WHEN NOT scope_valid OR profile_state='unresolved' THEN 'unready'
      WHEN NOT COALESCE(approved AND dispatch_approval,0) THEN 'approval' WHEN capability_gap OR repo IS NULL THEN 'approved' ELSE 'ready' END standing
  FROM checked f
), family_status AS (
  -- An earlier plan or run only waits when its own dispatch status waits too.
  SELECT v.*,MAX(ref_id<>current_ref AND agent_ask IS NULL AND question_id IS NULL
    AND version_code IN (${WAITING_SQL})) OVER (PARTITION BY root_ref) earlier_waits
  FROM versions v
), classified AS MATERIALIZED (
  SELECT f.*,CASE WHEN version_code='earlier-active' AND earlier_active=1 AND earlier_waits
    THEN 'waiting-dependency' ELSE version_code END code
  FROM family_status f WHERE ref_id=current_ref
), claimed AS (
  SELECT c.*,CASE WHEN $leadOf IS NULL OR code IN ('cancelled','complete') THEN 0 ELSE ${LEAD_CLAIM_SQL} END lead_claim,
    CASE WHEN state='done' AND code IN ('ready-to-check','result-needs-attention') AND broken=0 AND earlier_active=0 AND custody_unresolved=0 AND live_lease IS NULL AND unfinished IS NULL AND stop_run IS NULL AND reviewing=0 AND held_findings=0 AND question_id IS NULL AND hold_id IS NULL THEN ${SENT_BACK_REVIEW} END sent_back_to FROM classified c
), causes AS (
  -- Group only after permission, project, state and lead filters. Keep a real task as the action target.
  SELECT c.*,CASE
    WHEN member_archived OR lead_claim=1 THEN root_ref
    WHEN code='signed-out' THEN json_array(code,signed_out,CASE WHEN signed_out IS NULL THEN no_agent END)
    WHEN code IN ('no-worker-online','no-worker-registered') THEN json_array(code,repo,assigned_runner)
    WHEN code='storage-blocked' THEN json_array(code,repo,hold_reason)
    ELSE root_ref END cause
  FROM claimed c WHERE ($state IS NULL OR c.state=$state) AND ($leadId IS NULL OR EXISTS(SELECT 1 FROM team_task_owner own WHERE own.task_ref=c.root_ref AND own.lead=$leadId))
), grouped AS (
  SELECT c.*,MAX(root_ref) OVER same_cause<>root_ref shared_wait,COUNT(*) OVER same_cause affected
  FROM causes c WINDOW same_cause AS (PARTITION BY cause)
), ranked AS MATERIALIZED (
  -- A task the person's lead is on (lead-voice.ts) waits on nobody: it leaves Needs you until the claim ends or lapses.
  SELECT c.*,NOT shared_wait AND code NOT IN (${WAITING_SQL}) AND NOT ${CUSTODY_WAITS} AND lead_claim<>1 AND NOT ${ARCHIVED} AND sent_back_to IS NULL needs,
    NOT shared_wait AND code NOT IN (${WAITING_SQL}) AND NOT ${CUSTODY_WAITS} AND NOT ${ARCHIVED} AND sent_back_to IS NULL person_need,
    ${ARCHIVED} archived,c.member_moved_item moved_item_id,
    CASE WHEN sent_back_to IS NOT NULL THEN 4 WHEN code='complete' THEN 3 WHEN code='cancelled' THEN 4 WHEN code='running' THEN 1
      WHEN shared_wait OR lead_claim=1 OR ${CUSTODY_WAITS} OR code IN (${WAITING_SQL}) THEN 2 ELSE 0 END rank,
    ${ASK_RANK} ask_rank,${ASK_GROUP_SQL} ask_group,
    CASE WHEN code='complete' AND sent_back_to IS NULL THEN completed.at ELSE family_updated END sort_at,
    completed.actor checked_actor,completed.at checked_at,completed.outcome checked_digest,completed.detail checked_detail
  FROM grouped c LEFT JOIN action_ledger completed ON completed.id=c.checked_id
)`;

const PROJECTION = projectionSql(false);
const SELECTED_PROJECTION = projectionSql(true);
const registered = new WeakMap<object, string>();
/** Scope verdicts remembered per connection (registerValidators): how many, their texts' total length, and the longest
 * text remembered (a longer one is validated every time). */
const SCOPE_VERDICTS_MAX = 8_192;
const SCOPE_VERDICT_CHARS_MAX = 16 * 1024 * 1024;
const SCOPE_VERDICT_TEXT_MAX = 256 * 1024;
type Statement = ReturnType<Store['handle']['prepare']>;
const statements = new WeakMap<object, Map<string, Statement>>();
/** The page query is long and has one text per view filter: compile each once per connection. */
function prepared(store: Store, sql: string): Statement {
  const db = baseStoreOf(store).handle;
  let cache = statements.get(db);
  if (cache === undefined) statements.set(db, cache = new Map());
  let statement = cache.get(sql);
  if (statement === undefined) cache.set(sql, statement = db.prepare(sql));
  return statement;
}
/** Connection-local pure parsing, with exactly the authoritative stored-scope
 * validator. The callback cannot query, inspect files or grant authority. */
function registerValidators(store: Store): string {
  // A result page wraps this connection per request. Re-registering the functions on each wrapper
  // would discard both the pure parsing cache and SQLite's compiled statements.
  const db = baseStoreOf(store).handle as Store['handle'] & { function(name: string, options: { deterministic: boolean }, callback: (...values: unknown[]) => number): void };
  const cached = registered.get(db);
  if (cached !== undefined) return cached;
  if (typeof db.function !== 'function') throw new Error('Work summaries require the native SQLite scalar-function API.');
  // The verdict is a pure function of the terms' JSON text (scopeTermsProblem reads nothing else), so it is remembered
  // per connection by that exact text: a scope whose terms change is a new text, validated again. Bounded.
  const verdicts = new Map<string, 0 | 1>();
  let held = 0;
  db.function('so_work_scope_valid', { deterministic: true }, value => {
    const text = String(value);
    const known = verdicts.get(text);
    if (known !== undefined) return known;
    let verdict: 0 | 1;
    try { verdict = scopeTermsProblem(JSON.parse(text) as Row) === null ? 1 : 0; } catch { verdict = 0; }
    if (text.length <= SCOPE_VERDICT_TEXT_MAX) {
      while (verdicts.size > 0 && (verdicts.size >= SCOPE_VERDICTS_MAX || held + text.length > SCOPE_VERDICT_CHARS_MAX)) {
        const oldest = verdicts.keys().next().value!;
        held -= oldest.length;
        verdicts.delete(oldest);
      }
      verdicts.set(text, verdict);
      held += text.length;
    }
    return verdict;
  });
  db.function('so_work_operator_access', { deterministic: true }, (raw, repo) => {
    const projects = readProjectAccess(raw);
    return projects === null || (typeof repo === 'string' && projects.includes(repo)) ? 1 : 0;
  });
  // Same-schema non-migrating readers may predate these optional indexes.
  // Discover once per connection; never initialize/migrate on a list read.
  const available = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type='index'
    AND name IN ('work_open_decision','work_spawned_run','work_unsettled_custody','work_result')`)
    .all().map(row => String(row['name'])));
  const indexed = available.size === 4 ? PROJECTION : PROJECTION.replace(
    / INDEXED BY (work_open_decision|work_spawned_run|work_unsettled_custody|work_result)\b/g,
    (hint, name: string) => available.has(name) ? hint : '');
  // A same-schema reader whose file has not taken the Agents board's tables yet reads no agent questions.
  const asks = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='agent_question'").get() !== undefined;
  const projection = asks ? indexed : indexed.replace(AGENT_ASK, 'NULL')
    .replace(`'agent_ask_run',(SELECT run FROM agent_question WHERE id=page.agent_ask),'agent_ask_text',(SELECT substr(question,1,300) FROM agent_question WHERE id=page.agent_ask),`, '');
  // Nor, before v155, any held findings: readingFleet's rule for a list read.
  const findings = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='finding'").get() !== undefined;
  const withFindings = findings ? projection : projection.replace(HELD_FINDINGS, '0');
  // Nor, on an older database without build_review, any pending automatic review.
  const reviews = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name='build_review'").get() !== undefined;
  const withReviews = reviews ? withFindings : withFindings.replace(REVIEW_PENDING, '0').replace(SENT_BACK_REVIEW, 'NULL');
  const skips = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dispatch_skip'").get() !== undefined;
  const read = skips ? withReviews : withReviews.replace(DETACHED, '0');
  registered.set(db, read);
  return read;
}

/** The list can't see processes: each task whose build Toolroll can't yet
 * confirm stopped, as the store reads it now (the task page's own reading).
 * Null when it has since settled; `open` runs are the classification's own.
 * `workspace`: a finished task whose last build's workspace note is still
 * there, which only the store can read (a held or unreadable workspace). */
function custodyReadings(store: Store, selected?: string): { readings: Map<number, StopFact | null>; workspace: Set<number>; selection?: { $refs: string; $custody: string } } {
  const refs = (selected !== undefined ? store.handle.prepare(`SELECT DISTINCT r.task_ref FROM json_each(?) pick
    CROSS JOIN run r ON r.task_ref=pick.value
    WHERE (r.provider_started_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM run_process p WHERE p.run=r.id)
      AND NOT EXISTS(SELECT 1 FROM run_process_summary s WHERE s.run=r.id))
      OR EXISTS(SELECT 1 FROM run_process p WHERE p.run=r.id AND p.exited_at IS NULL AND p.container_empty_at IS NULL)`).all(selected)
    : store.handle.prepare(`SELECT r.task_ref FROM run r WHERE r.provider_started_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM run_process p WHERE p.run=r.id) AND NOT EXISTS(SELECT 1 FROM run_process_summary s WHERE s.run=r.id)
    UNION SELECT r.task_ref FROM run_process p JOIN run r ON r.id=p.run WHERE p.exited_at IS NULL AND p.container_empty_at IS NULL`).all()).map(row => Number(row['task_ref']));
  const worktrees = store.handle.prepare(`SELECT r.task_ref,r.worktree FROM task t JOIN task_ref tr ON tr.external_id=t.id
    JOIN run r ON r.id=(SELECT MAX(id) FROM run WHERE task_ref=tr.id AND role IN ('builder','scout') AND finished_at IS NOT NULL)
    WHERE t.state='done' AND r.worktree IS NOT NULL${selected === undefined ? '' : ' AND tr.id IN (SELECT value FROM json_each(?))'}`)
    .all(...(selected === undefined ? [] : [selected]));
  // Even an absent marker can appear between requests with no database write.
  if (worktrees.length || refs.length) limitWorkReuse();
  const noted = worktrees.filter(row => existsSync(join(String(row['worktree']), MARKER))).map(row => Number(row['task_ref']));
  const readings = new Map<number, StopFact | null>();
  for (const ref of new Set([...refs, ...noted])) {
    let found: StopFact | null = null;
    for (const run of store.runsFor(ref)) { const fact = stopFactOf(store, run.id); if (fact !== null && fact.kind !== 'open') { found = fact; break; } }
    readings.set(ref, found);
  }
  return { readings, workspace: new Set(noted),
    ...(selected === undefined ? {} : { selection: { $refs: selected, $custody: JSON.stringify(refs) } }) };
}

/** The list can't read a release's sealed state in SQL: each queued task (the only state a plan waiting for a yes is in)
 * whose scope carries a release form, kept only where release-approval.ts releaseTaskOf names it a release, the one
 * rule the release sheet reads (never a title or a task id). */
function releaseTaskIds(store: Store): string {
  const sealed = store.handle.prepare(`SELECT s.task_id FROM task_scope s JOIN task t ON t.id=s.task_id
    WHERE t.state='queued' AND (s.release_terms_json IS NOT NULL OR s.release_check_json IS NOT NULL)`).all().map(row => String(row['task_id']));
  return JSON.stringify(sealed.filter(taskId => releaseTaskOf(store, taskId) !== null));
}

/** As for release terms, check only filed plan requests, outside SQLite callbacks.
 * Keep the exact source gate, including the revision brief and verified feedback. */
function plannerProblems(store: Store, selected?: string): string {
  const rows = store.handle.prepare(`SELECT r.external_id FROM task_ref r JOIN task t ON t.id=r.external_id
    JOIN task_scope s ON s.task_id=t.id WHERE r.backend='built-in' AND r.plan='requested' AND t.state='queued'
    ${selected === undefined ? '' : 'AND r.id IN (SELECT value FROM json_each(?))'}`)
    .all(...(selected === undefined ? [] : [selected]));
  return JSON.stringify(rows.map(row => String(row['external_id'])).filter(id => plannerSourceProblemOf(store, id) !== null));
}

function parameters(store: Store, now: Date, access: WorkSummaryAccess, options: WorkIndexOptions, custody: ReturnType<typeof custodyReadings>, reads: WorkReads | null = null) {
  const ids = (keep: (ref: number, fact: StopFact | null) => boolean) => JSON.stringify([...custody.readings].filter(([ref, fact]) => keep(ref, fact)).map(([ref]) => ref));
  // Release grouping only affects list counts and actions, never a headline.
  const problems = () => plannerProblems(store, custody.selection?.$refs);
  return { ...custody.selection, $plannerProblems: reads && !custody.selection ? reads.value('planner-problems', problems) : problems(),
    $releaseTasks: custody.selection ? '[]' : reads === null ? releaseTaskIds(store) : reads.value('release-tasks', () => releaseTaskIds(store)), $settledCustody: ids((_, fact) => fact === null), $waitingCustody: ids((_, fact) => fact !== null && 'wait' in (processNeedOf(fact) ?? {})),
    $workspaceCustody: ids((ref, fact) => fact !== null && custody.workspace.has(ref)),
    $now: now.toISOString(), $alive: new Date(now.getTime() - WORK_HEARTBEAT_MS).toISOString(),
    $all: access.repos === null ? 1 : 0, $repos: JSON.stringify(access.repos ?? []),
    $unplaced: access.principal === 'operator' && access.includeUnplaced === true ? 1 : 0,
    $projectSet: options.project != null ? 1 : 0, $project: options.project ?? null, $state: options.state ?? null, $leadId: options.leadId ?? null,
    $leadIdleSince: new Date(now.getTime() - LEAD_IDLE_MS).toISOString(),
    $leadOf: access.principal === 'operator' && access.viewer != null && access.viewer !== '' ? `lead for ${access.viewer}` : null };
}
/** The custody readings, once per request while nothing changes (work-reads.ts). */
function custodyOf(store: Store, reads: WorkReads | null): ReturnType<typeof custodyReadings> {
  return reads === null ? custodyReadings(store) : reads.value('custody', () => custodyReadings(store));
}
/** The inputs that decide the projection's rows, the clock aside (a kept copy is reused only near the instant it was read
 * for: work-reads.ts WORK_READ_REUSE_MS). Every authorization input is one of them. */
const TIME_INPUTS = new Set(['$now', '$alive', '$leadIdleSince']);
/** Only the parameters a statement names: a read from the kept copy no longer names the projection's own. */
function bound(sql: string, params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([name]) => new RegExp(`\\${name}\\b`).test(sql)));
}
/** Rows of one read over the projection: `query` names the statement it runs after the projection's text (ending at
 * `ranked`) and its own parameters. It runs over this request's kept copy of the projection for exactly these inputs
 * when it holds one or can make one (work-reads.ts), else over the projection itself, as every read did before. A kept
 * copy that can't be read is forgotten and the projection read instead. `kept`: the read is over the kept copy.
 * `cached`: the statement is compiled once per connection (the page query is long). */
function projectionRows(store: Store, now: Date, access: WorkSummaryAccess, options: WorkIndexOptions, custody: ReturnType<typeof custodyReadings>,
  reads: WorkReads | null, query: (projection: string, kept: boolean) => { sql: string; params: Record<string, unknown>; cached?: boolean }): Record<string, unknown>[] {
  const projection = registerValidators(store), inputs = parameters(store, now, access, options, custody, reads);
  const run = (text: string, kept: boolean) => {
    const one = query(text, kept), sql = `${text}${one.sql}`;
    return (one.cached === true ? prepared(store, sql) : store.handle.prepare(sql)).all(bound(sql, { ...inputs, ...one.params }));
  };
  // One statement, no temp table or snapshot transaction across receipt reads.
  if (custody.selection) return run(SELECTED_PROJECTION, false);
  if (reads !== null) {
    // Two inputs often decide nothing: with no unplaced work at all, admitting it admits no row; with no claim by this
    // reader's lead in the ledger, every lead_claim reads 0, as with no lead. Then the copy is the same either way, and
    // the crew's, the catch-up's and the list's reads share it (each proved per request, like every kept read).
    const same = { ...inputs };
    if (same.$unplaced === 1 && !reads.value('unplaced-work', () => store.handle.prepare("SELECT 1 FROM task_ref WHERE backend = 'built-in' AND repo IS NULL LIMIT 1").get() !== undefined)) same.$unplaced = 0;
    if (same.$leadOf !== null && !reads.value(`lead-claims\u0000${same.$leadOf}`, () => store.handle.prepare('SELECT 1 FROM action_ledger WHERE actor = ? AND action = ? LIMIT 1').get(same.$leadOf, LEAD_CLAIMED) !== undefined)) same.$leadOf = null;
    const key = JSON.stringify(Object.entries(same).filter(([name]) => !TIME_INPUTS.has(name)).sort(([a], [b]) => a.localeCompare(b)));
    // Made once per connection, then refilled (work-reads.ts `made`): no schema change, so no statement compiles again.
    const table = reads.ranked(key, now, (name, made) => {
      prepared(store, made ? `INSERT INTO temp."${name}" ${projection} SELECT * FROM ranked` : `CREATE TEMP TABLE "${name}" AS ${projection} SELECT * FROM ranked`).run(same);
    });
    if (table !== null) {
      try { return run(`WITH ranked AS (SELECT * FROM temp."${table}")`, true); } catch { reads.forget(key); }
    }
  }
  return run(projection, false);
}
function counts(row: Row): WorkIndexCounts {
  return { all: n(row, 'all_count'), 'needs-you': n(row, 'needs_count'), ready: n(row, 'ready_count'), running: n(row, 'running_count'), queued: n(row, 'queued_count'), completed: n(row, 'completed_count'), archived: n(row, 'archived_count') };
}
// Put-away families (v145) count only as archived.
// Queued: waits on someone or something else (rank 2), not a person and not a build of its own family.
const QUEUED = `rank=2 AND family_running=0 AND archived=0`;
// Ready (P1.4): what waits on a person to accept or send back, the Needs you rows under Review.
const READY = `needs AND rank=0 AND ask_rank=1 AND archived=0`;
const TOTALS = `COALESCE(SUM(archived=0),0) all_count,COALESCE(SUM(needs),0) needs_count,COALESCE(SUM(${READY}),0) ready_count,COALESCE(SUM(family_running AND archived=0),0) running_count,`
  + `COALESCE(SUM(${QUEUED}),0) queued_count,COALESCE(SUM(code='complete' AND archived=0 AND sent_back_to IS NULL),0) completed_count,COALESCE(SUM(archived=1 AND moved_item_id IS NULL),0) archived_count`;
const GROUP_TOTALS = `COALESCE(SUM(rank=0 AND ask_rank=0 AND archived=0),0) decide_count,COALESCE(SUM(rank=0 AND ask_rank=1 AND archived=0),0) review_count,COALESCE(SUM(rank=0 AND ask_rank=2 AND archived=0),0) unblock_count,`
  + `COALESCE(SUM(rank=1 AND archived=0),0) building_count,COALESCE(SUM(rank>1 AND archived=0),0) rest_count`;
/** The exact Needs you totals per ask group, and what was completed since the page's `completedSince`: page reads only. */
const ASK_TOTALS = WORK_ASK_GROUPS.map(group => `COALESCE(SUM(needs AND ask_group='${group}'),0) ask_${group}_count`).join(',')
  + `,COALESCE(SUM(code='complete' AND archived=0 AND sent_back_to IS NULL AND $completedSince IS NOT NULL AND sort_at>=$completedSince),0) completed_since_count`
  + `,COALESCE(SUM(needs AND code IN ('no-worker-registered','no-worker-online')),0) builder_wait_count`;
/** Sums as window functions (`window`: '' over every row, or a PARTITION BY), each column named `prefix` + its own name. */
function over(sums: string, window: string, prefix = ''): string {
  const windowed = sums.replace(/\),0\) (\w+)/g, (_, name: string) => `) OVER (${window}),0) ${prefix}${name}`);
  if (windowed.split(' OVER (').length !== sums.split('COALESCE(SUM(').length) throw new Error('Every total must read COALESCE(SUM(...),0) <name>.');
  return windowed;
}
const namesOf = (sums: string) => [...sums.matchAll(/\),0\) (\w+)/g)].map(match => match[1]!);
const TOTAL_NAMES = namesOf(TOTALS);
/** The page's totals and each project's, read in the same pass as its rows. */
const PAGE_TOTALS = over(`${TOTALS},${GROUP_TOTALS},${ASK_TOTALS}`, '');
const PAGE_TOTAL_NAMES = namesOf(`${TOTALS},${GROUP_TOTALS},${ASK_TOTALS}`);
const PROJECT_TOTALS = `${over(TOTALS, 'PARTITION BY repo', 'project_')},SUM(state='queued' AND family_running=0 AND archived=0) OVER (PARTITION BY repo) project_queued,
  SUM(state='done' AND family_running=0 AND archived=0 AND sent_back_to IS NULL AND updated_at>=$recent) OVER (PARTITION BY repo) project_done_recently`;
const PROJECT_TOTAL_NAMES = [...TOTAL_NAMES.map(name => `project_${name}`), 'project_queued', 'project_done_recently'];
/** The same per-project totals as plain sums (a GROUP BY repo), for a read over a kept copy. */
const PROJECT_SUMS = `${TOTALS.replace(/\),0\) (\w+)/g, '),0) project_$1')},SUM(state='queued' AND family_running=0 AND archived=0) project_queued,
  SUM(state='done' AND family_running=0 AND archived=0 AND sent_back_to IS NULL AND updated_at>=$recent) project_done_recently`;
function askCounts(row: Row): Record<WorkAskGroup, number> {
  return Object.fromEntries(WORK_ASK_GROUPS.map(group => [group, n(row, `ask_${group}_count`)])) as Record<WorkAskGroup, number>;
}
function groupCounts(row: Row): WorkIndexGroupCounts {
  return { decide: n(row, 'decide_count'), review: n(row, 'review_count'), unblock: n(row, 'unblock_count'), building: n(row, 'building_count'), rest: n(row, 'rest_count') };
}

export class WorkIndexCursorError extends Error {
  constructor() { super('This work page cursor is invalid or belongs to a different view.'); this.name = 'WorkIndexCursorError'; }
}

/** `rank`: the row's place in the list (ORDER), not its status rank. */
/** Version 3: `at` is the row's listed time (when it began waiting, for a waiting row), no longer its last change; a
 * version 2 cursor from before is refused (the page opens again at its first page) rather than paged by the other time. */
type Cursor = { version: 3; scope: string; rank: number; at: string; root: number };
function cursorScope(access: WorkSummaryAccess, options: WorkIndexOptions, view: WorkView): string {
  return createHash('sha256').update(JSON.stringify({ principal: access.principal,
    repos: access.repos === null ? null : [...new Set(access.repos)].sort(),
    unplaced: access.principal === 'operator' && access.includeUnplaced === true,
    leadId: options.leadId ?? null, project: options.project ?? null, state: options.state ?? null, view,
    ...(options.order === 'oldest' ? { order: 'oldest' } : {}),
    ...(options.completedSince === undefined ? {} : { completedSince: options.completedSince }),
    ...(options.query != null && options.query.trim() !== '' ? { query: options.query.trim().toLowerCase() } : {}) })).digest('hex');
}
function readCursor(value: string | null | undefined, scope: string): Cursor | null {
  if (value == null) return null;
  try {
    if (value.length > 1024 || !/^[\w-]+$/.test(value)) throw Error();
    const c = JSON.parse(Buffer.from(value, 'base64url').toString()) as Cursor;
    if (c.version !== 3 || c.scope !== scope || !Number.isSafeInteger(c.rank) || c.rank < -1 || c.rank > 4 ||
      !Number.isSafeInteger(c.root) || c.root < 1 || typeof c.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(c.at)) throw Error();
    return c;
  } catch { throw new WorkIndexCursorError(); }
}

/** A single SQLite statement gives rows and exact totals one read snapshot.
 * Completion is a recorded acknowledgment of the latest run/scope/family by
 * its current lead or an admitted approver, invalidated by newer source facts.
 * Its historical receipt hash also binds disk state, which is deliberately
 * rechecked only on opening/acting. This query grants no completion authority.
 * Project counters share the page's admitted project/state filter.
 * Cursors bind the admitted scope, project and view, never broaden access. */
export function workIndexPage(store: Store, now: Date, access: WorkSummaryAccess, options: WorkIndexOptions = {}): WorkIndexPage {
  return readWorkIndexPage(store, now, access, options);
}

/** An exact family lookup through the list's saved-fact projection. It remains
 * permission-bound and bypasses pagination, never action-time verification. */
export function workIndexTask(store: Store, taskId: string, now: Date, access: WorkSummaryAccess, root?: string): WorkIndexItem | null {
  return readWorkIndexPage(store, now, access, { limit: 1, ...(root === undefined ? {} : { root }) }, taskId).items[0] ?? null;
}

/** Work's own labels for recent task IDs, including earlier versions of a displayed family.
 * Only the read worker supplies the evidence root. This is a display read, never an authorization. */
export function workIndexHeadlines(store: Store, now: Date, ids: string[], repo: string, viewer: string | null, root?: string) {
  const roots = new Map<string, string>(), refs = new Set<number>();
  for (const id of ids) {
    if (roots.has(id)) continue;
    const family = store.taskFamilyOf(id, [repo], false);
    if (!family) continue;
    for (const version of family.versions) {
      roots.set(version.id, family.root.id);
      refs.add(version.refId);
    }
  }
  const labels = new Map<string, string>();
  if (!refs.size) return labels;
  const page = withWorkReads(() => readWorkIndexPage(store, now, { principal: 'operator', repos: [repo], viewer },
    { project: repo, limit: ids.length, ...(root === undefined ? {} : { root }) }, null, JSON.stringify([...refs])));
  const byRoot = new Map(page.items.map(item => [item.rootId, item.status.label]));
  for (const id of ids) {
    const label = byRoot.get(roots.get(id) ?? '');
    if (label) labels.set(id, label);
  }
  return labels;
}

function readWorkIndexPage(store: Store, now: Date, access: WorkSummaryAccess, options: WorkIndexOptions, taskId: string | null = null, selectedRefs?: string): WorkIndexPage {
  // A page a read worker already read for this request, for exactly this reader and options (work-snapshots.ts).
  if (taskId === null && selectedRefs === undefined) {
    const held = prefetchedPage<WorkIndexPage>(store, access, options);
    if (held !== undefined) return held;
  }
  const reads = workReadsOf(store);
  const custody = selectedRefs === undefined ? custodyOf(store, reads) : custodyReadings(store, selectedRefs);
  const view = VIEWS.includes(options.view ?? 'all') ? options.view ?? 'all' : 'all';
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(WORK_INDEX_MAX_LIMIT, Math.floor(options.limit!))) : WORK_INDEX_PAGE_LIMIT;
  const scope = cursorScope(access, options, view), cursor = readCursor(options.cursor, scope);
  const filter = view === 'archived' ? 'archived=1 AND moved_item_id IS NULL' : view === 'needs-you' ? 'needs=1' : view === 'ready' ? READY : view === 'running' ? 'family_running=1 AND archived=0' : view === 'queued' ? QUEUED : view === 'completed' ? "code='complete' AND archived=0 AND sent_back_to IS NULL AND ($completedSince IS NULL OR sort_at>=$completedSince)" : 'archived=0';
  const rawQuery = options.query?.trim().toLowerCase() ?? '';
  const queryLike = rawQuery === '' ? null : `%${rawQuery.replace(/[\\%_]/g, '\\$&')}%`;
  // One statement gives the page's rows (`is_row`, in list order), the page's totals (on every row) and each project's
  // totals (on rows marked `is_project`), all from one read snapshot.
  // Whether a row is in view: the view's filter (or the one task asked for), the sidebar's roots, and past the cursor.
  const IN_PAGE = `($taskId IS NOT NULL OR ${filter}) AND ($queryLike IS NULL OR LOWER(root_title) LIKE $queryLike ESCAPE '\\' OR LOWER(root_id) LIKE $queryLike ESCAPE '\\' OR LOWER(COALESCE((SELECT reason FROM task_archive WHERE task_ref=r.ref_id),'')) LIKE $queryLike ESCAPE '\\') AND ($taskId IS NULL OR EXISTS(SELECT 1 FROM json_each(r.fam_ids) WHERE value=$taskId)) AND ($roots IS NULL OR root_id IN (SELECT value FROM json_each($roots))) AND ($cursorRoot=0 OR
          ${ORDER}>$cursorRank OR (${ORDER}=$cursorRank AND CASE WHEN ${ASCENDING} THEN list_at>$cursorAt OR (list_at=$cursorAt AND root_ref>$cursorRoot)
            ELSE list_at<$cursorAt OR (list_at=$cursorAt AND root_ref<$cursorRoot) END))`;
  const rowJson = (kept: boolean) => `json_object('archived',archived,'moved_item_id',moved_item_id,'archived_by',(SELECT by FROM task_archive WHERE task_ref=page.ref_id),
    'archived_kind',(SELECT by_kind FROM task_archive WHERE task_ref=page.ref_id),'archived_reason',(SELECT reason FROM task_archive WHERE task_ref=page.ref_id),
    'archived_at',(SELECT at FROM task_archive WHERE task_ref=page.ref_id),'root_ref',root_ref,'root_id',root_id,'id',id,'root_title',root_title,'repo',repo,
    'affected',affected,'shared_wait',shared_wait,${kept ? `'held_tasks',json(CASE WHEN needs AND affected>1 AND page_order<$limit THEN
      (SELECT json_group_array(root_id) FROM (SELECT root_id FROM ranked WHERE cause=page.cause ORDER BY root_ref DESC LIMIT ${WORK_INDEX_PAGE_LIMIT})) END),` : ''}
    'state',state,'created_at',created_at,'family_updated',family_updated,'version_count',version_count,'earlier_active',earlier_active,
    'earlier_id',earlier_id,'route_change',(SELECT rc.words FROM route_change rc JOIN task_scope rs ON rs.task_id=page.id AND rs.digest=rc.scope_digest AND rs.approved_digest IS NOT rs.digest WHERE rc.task_ref=page.ref_id),'retry_stopped',(SELECT stopped FROM retry_episode WHERE task_ref=page.ref_id),'retry_stopped_run',(SELECT stopped_run FROM retry_episode WHERE task_ref=page.ref_id),'broken',broken,'live_run',live_run,'result_id',page_result_id,'result_outcome',(SELECT outcome FROM run WHERE id=page_result_id),'attempt_reason',CASE WHEN code IN ('failed','waiting-incident') THEN (SELECT substr(reason,1,1000) FROM run WHERE task_ref IN (SELECT value FROM json_each(page.fam_refs)) AND (finished_at IS NOT NULL OR outcome IS NOT NULL) AND role NOT IN ('planner','reviewer') ORDER BY id DESC LIMIT 1) END,
    'publication_url',(SELECT pr_url FROM publication WHERE run=page_result_id),
    'result_role',(SELECT role FROM run WHERE id=page_result_id),'result_head',(SELECT head_revision FROM run WHERE id=page_result_id),'live_role',(SELECT role FROM run WHERE id=page.live_run),
    'live_phase',(SELECT phase FROM run WHERE id=page.live_run AND outcome IS NULL),
    'check_status',(SELECT status FROM run_check WHERE run=page_result_id),
    'check_commands',CASE WHEN code='complete' THEN json_object('started',(SELECT started_at FROM run WHERE id=page_result_id),
      'full',(SELECT approved_at FROM verify_command WHERE repo IS page.repo AND revoked_at IS NULL),
      'quick',(SELECT approved_at FROM verify_command WHERE repo='quick:'||page.repo AND revoked_at IS NULL)) END,
    'check_level',(SELECT outcome FROM ${kept ? 'led' : 'action_ledger'} WHERE repo IS page.repo AND run_id=page_result_id AND action='checks used' ORDER BY id DESC LIMIT 1),
    'check_follows',(SELECT json_group_array(q.outcome||' '||COALESCE((SELECT substr(f.outcome,instr(f.outcome,':')+1) FROM action_ledger f WHERE f.repo IS page.repo AND f.run_id=page_result_id
      AND f.action='checks finished' AND f.outcome LIKE q.id||':%' LIMIT 1),'open')
      -- Whether the request was bound to the full and to the quick check command as each stands now (its digest).
      ||' '||COALESCE((SELECT q.detail LIKE '% · '||digest FROM verify_command WHERE repo IS page.repo AND revoked_at IS NULL),0)
      ||COALESCE((SELECT q.detail LIKE '% · '||digest FROM verify_command WHERE repo='quick:'||page.repo AND revoked_at IS NULL),0))
      FROM (SELECT id,outcome,detail FROM ${kept ? 'led' : 'action_ledger'} WHERE repo IS page.repo AND run_id=page_result_id AND action='checks requested' ORDER BY id) q),
    'proof_verdict',(SELECT COALESCE(machine_verdict,verdict) FROM proof_verdict WHERE run=page_result_id),
    'proof_failed_check',(SELECT verdict='refuted' AND reasons_json LIKE '%approved verification command exited%' FROM proof_verdict WHERE run=page_result_id),'code',code,'ask_group',ask_group,'needs',needs,'person_need',person_need,'lead_claim',lead_claim,'family_running',family_running,'rank',rank,'ask_rank',ask_rank,'list_order',${ORDER},'sort_at',sort_at,'list_at',list_at,
    'checked_actor',checked_actor,'checked_at',checked_at,'checked_digest',checked_digest,'checked_detail',checked_detail,'question_id',question_id,'review_pending',review_pending,
    'dependency_id',dependency_id,'dependency_state',dependency_state,'dependency_until_landed',dependency_until_landed,'hold_until',hold_until,'attempt_run',CASE WHEN code='retry-scheduled' THEN (SELECT id FROM run WHERE task_ref IN (SELECT value FROM json_each(page.fam_refs)) AND (finished_at IS NOT NULL OR outcome IS NOT NULL) AND role NOT IN ('planner','reviewer') ORDER BY id DESC LIMIT 1) END,'attempt_no',CASE WHEN code='retry-scheduled' THEN (SELECT count(*) FROM run WHERE task_ref IN (SELECT value FROM json_each(page.fam_refs)) AND (finished_at IS NOT NULL OR outcome IS NOT NULL) AND role NOT IN ('planner','reviewer')) END,'custody_unresolved',custody_unresolved,'hold_kind',hold_kind,'hold_reason',substr(hold_reason,1,600),'hold_id',hold_id,'live_lease',live_lease IS NOT NULL,'approved',COALESCE(approved,0),
    'plan_changed',scope_digest IS NOT NULL AND digest IS NOT scope_digest,'head_ok',length(head_revision)=40 AND head_revision NOT GLOB '*[^a-f0-9]*','stop_run',stop_run,'unfinished',unfinished,'signed_out',signed_out,'no_agent',no_agent,'missing_agent',missing_agent,'models_cleared',models_cleared,
    'question_run',(SELECT run FROM decision WHERE id=page.question_id),'agent_ask',page.agent_ask,
    'agent_ask_run',(SELECT run FROM agent_question WHERE id=page.agent_ask),'agent_ask_text',(SELECT substr(question,1,300) FROM agent_question WHERE id=page.agent_ask),'sent_back_to',sent_back_to,'replaced_by',(SELECT successor FROM task_replacement WHERE task_ref=page.ref_id),
    'completed_by_lead',(SELECT lead FROM task_act WHERE task_ref=page.root_ref AND act='completed' ORDER BY id DESC LIMIT 1),'machine_check',COALESCE(machine_check,0),
    'question_task',(SELECT r.external_id FROM decision d JOIN run ON run.id=d.run JOIN task_ref r ON r.id=run.task_ref WHERE d.id=page.question_id))`;
  // The bare read cannot join ranked again (ONE_READ). After paging, number just the page,
  // project markers and shared waits. Carry at most 40 IDs per visible ask alongside the totals.
  // The representative has the highest root_ref. If filtered out, no other member has needs set.
  const plain = () => `, page AS (
    SELECT p.*,p.in_page AND p.page_order<=$limit is_row,p.repo_order=1 is_project,
      CASE WHEN p.in_page AND p.page_order<=$limit THEN COALESCE(p.result_id,(SELECT id FROM run WHERE task_ref=p.ref_id AND finished_at IS NOT NULL AND role IN ('builder','scout') ORDER BY id DESC LIMIT 1)) END page_result_id
    FROM (SELECT s.*,ROW_NUMBER() OVER (PARTITION BY s.in_page ORDER BY ${LIST_ORDER}) page_order,
        ROW_NUMBER() OVER (PARTITION BY repo ORDER BY root_ref) repo_order,DENSE_RANK() OVER (ORDER BY repo) repo_rank
      FROM (SELECT r.*,${IN_PAGE} in_page,
          ${PAGE_TOTALS},${PROJECT_TOTALS}
        FROM (SELECT ranked.*,${LIST_AT} list_at FROM ranked) r) s) p
    WHERE (p.in_page AND p.page_order<=$limit) OR p.repo_order=1 OR p.shared_wait
  ), numbered AS (
    SELECT is_row,is_project,repo_rank,repo,page_order,root_id,${PAGE_TOTAL_NAMES.join(',')},${PROJECT_TOTAL_NAMES.join(',')},
      CASE WHEN is_row THEN ${rowJson(false)} END row_json,
      FIRST_VALUE(CASE WHEN needs AND affected>1 AND is_row AND page_order<$limit THEN root_ref END) OVER by_cause held_by,
      ROW_NUMBER() OVER by_cause held_order
    FROM page WINDOW by_cause AS (PARTITION BY cause ORDER BY root_ref DESC ROWS UNBOUNDED PRECEDING)
  )
  SELECT * FROM numbered WHERE is_row OR is_project OR (held_by IS NOT NULL AND held_order<=${WORK_INDEX_PAGE_LIMIT})
  ORDER BY is_row DESC,page_order`;
  // Over this request's kept copy (work-reads.ts) the copy is read as often as helps: the totals are plain sums over it
  // and each project's a GROUP BY (window functions over every family sorted it again for each total), the page's rows
  // are limited to the page and its cursor lookahead before numbering, and only the rows picked are joined
  // back to every column (a family's root_ref is its one row). Each project's totals ride on a row of their own.
  const keptSql = () => `, picked AS MATERIALIZED (
    SELECT root_ref,list_at,ROW_NUMBER() OVER (ORDER BY ${LIST_ORDER}) page_order
    FROM (SELECT root_ref,list_at,rank,ask_rank,affected FROM (SELECT ranked.*,${LIST_AT} list_at FROM ranked) r
      WHERE ${IN_PAGE} ORDER BY ${LIST_ORDER} LIMIT $limit)
  ), page AS (
    SELECT r.*,p.list_at,p.page_order,1 is_row,COALESCE(r.result_id,(SELECT id FROM run WHERE task_ref=r.ref_id AND finished_at IS NOT NULL AND role IN ('builder','scout') ORDER BY id DESC LIMIT 1)) page_result_id
    FROM picked p JOIN ranked r ON r.root_ref=p.root_ref
  ), totals AS MATERIALIZED (
    SELECT ${TOTALS},${GROUP_TOTALS},${ASK_TOTALS} FROM ranked
  ), projects AS MATERIALIZED (
    SELECT repo,ROW_NUMBER() OVER (ORDER BY repo) repo_rank,${PROJECT_SUMS} FROM ranked GROUP BY repo
  ), led AS MATERIALIZED (
    -- The page's results' own check-level and check-request lines, read in one pass: each row's lookups below then
    -- read this short list instead of scanning its project's ledger (their filters and order are unchanged).
    SELECT id,repo,run_id,action,outcome,detail FROM action_ledger WHERE id IN (
      SELECT id FROM action_ledger WHERE action IN ('checks used','checks requested')
      AND run_id IN (SELECT page_result_id FROM page WHERE is_row AND page_result_id IS NOT NULL))
  )
  SELECT 1 is_row,0 is_project,NULL repo_rank,page.repo,${PAGE_TOTAL_NAMES.join(',')},${PROJECT_TOTAL_NAMES.map(name => `NULL ${name}`).join(',')},${rowJson(true)} row_json,page_order
  FROM page,totals
  UNION ALL SELECT 0,1,repo_rank,projects.repo,${PAGE_TOTAL_NAMES.join(',')},${PROJECT_TOTAL_NAMES.join(',')},NULL,NULL FROM projects,totals
  ORDER BY is_row DESC,page_order`;
  const rows = projectionRows(store, now, access, options, custody, reads, (_, kept) => ({ cached: true, sql: kept ? keptSql() : plain(), params: { $taskId: taskId, $queryLike: queryLike, $roots: options.roots === undefined ? null : JSON.stringify(options.roots), $cursorRoot: cursor?.root ?? 0, $cursorRank: cursor?.rank ?? 0, $cursorAt: cursor?.at ?? '', $oldest: options.order === 'oldest' ? 1 : 0, $limit: limit + 1, $completedSince: options.completedSince ?? null, $recent: new Date(now.getTime()-86_400_000).toISOString() } }));
  const selected = rows.filter(row => n(row, 'is_row') === 1).map(row => JSON.parse(String(row['row_json'])) as Row);
  const page = selected.slice(0, limit), last = page.at(-1);
  // Kept reads already selected their preview directly from the request's ranked table.
  const previews = new Map<number, string[]>();
  for (const row of page) {
    if (n(row, 'needs') && n(row, 'affected') > 1 && row['held_tasks'] == null) {
      const tasks: string[] = [];
      previews.set(n(row, 'root_ref'), tasks);
      row['held_tasks'] = tasks;
    }
  }
  if (previews.size) for (const row of rows) {
    const tasks = previews.get(n(row, 'held_by')), index = n(row, 'held_order') - 1;
    if (tasks && index < WORK_INDEX_PAGE_LIMIT) tasks[index] = String(row['root_id']);
  }
  const nextCursor = selected.length > limit && last !== undefined ? Buffer.from(JSON.stringify({ version: 3, scope,
    rank: n(last, 'list_order'), at: s(last, 'list_at'), root: n(last, 'root_ref') })).toString('base64url') : null;
  const projects = rows.filter(row => n(row, 'is_project') === 1).sort((a, b) => n(a, 'repo_rank') - n(b, 'repo_rank')).map(row => ({ repo: s(row, 'repo'),
    totals: counts(Object.fromEntries(TOTAL_NAMES.map(name => [name, row[`project_${name}`]]))), queued: n(row, 'project_queued'), doneRecently: n(row, 'project_done_recently') }));
  // A row whose build Toolroll can't confirm stopped reads the store's own answer, as the task page does.
  const facts = reads?.store ?? store;
  const probe = (taskId: string) => {
    const ref = facts.lookupRef(taskId);
    return ref === null ? null : custody.readings.get(ref.id) ?? null;
  };
  // A claimed row says the viewer's own name for their lead.
  const leadName = page.some(row => n(row, 'lead_claim') !== 0) && access.principal === 'operator' && access.viewer != null ? leadNameOf(store, access.viewer) : undefined;
  // A finished result reads the same readiness the task page does (task-status.ts): its requirements, acceptance,
  // automatic review and, with checks Off, the release check that covers it.
  const memo: ReleaseMemo = new Map();
  if (reads !== null) prefetchResults(reads, store, page, selectedRefs !== undefined);
  // What a row shows of its result, never a decision (the task page and every act read again): a display read.
  const readiness = (row: Row, checks: ChecksFact | null) => {
    // This can consult receipts, follow-up evidence and release ancestry outside SQLite.
    limitWorkReuse();
    return forDisplay(() => resultReadinessFacts(facts, now, options.root, row, checks, memo));
  };
  const reviewer = (row: Row): NeedContext => {
    const review = buildReviewOf(facts, n(row, 'result_id'));
    const reviewOffline = review?.reviewerRun != null && reviewerOffline(facts, facts.getRun(review.reviewerRun), now);
    return { reviewOffline, reviewer: reviewAgentName(facts, String(row['id']), s(row, 'repo'), review?.reviewerRun), reviewPart: review?.reviewPart };
  };
  // Project-boundary check for hold-derived parent references (follow-up-parent.ts): matches the admitted CTE's access.
  const canSeeTask = (taskId: string): boolean => {
    if (access.repos === null) return true;
    const ref = facts.lookupRef(taskId);
    if (ref === null) return false;
    return ref.repo === null ? (access.principal === 'operator' && access.includeUnplaced === true) : access.repos.includes(ref.repo);
  };
  const items = page.map(row => {
    const item = itemOf(row, access.principal, now, probe, leadName, readiness, options.root !== undefined, reviewer, canSeeTask);
    if (item.liveRunId !== null) Object.assign(item, fileOverlapOf(store, item.liveRunId));
    return item;
  });
  return { items, projects, totals: rows[0] === undefined ? { ...EMPTY } : counts(rows[0]),
    groups: rows[0] === undefined ? { ...NO_GROUPS } : groupCounts(rows[0]), asks: rows[0] === undefined ? { ...NO_ASKS } : askCounts(rows[0]),
    completedSince: rows[0] === undefined ? 0 : n(rows[0], 'completed_since_count'), builderWaits: rows[0] === undefined ? 0 : n(rows[0], 'builder_wait_count'), nextCursor, limit, view };
}

/** Each project's figures, with a group of linked tasks counted as one item that needs you (for-you.ts). */
export function workCountsByProject(store: Store, now: Date, access: WorkSummaryAccess): WorkProjectCounts[] {
  return groupedCounts(projectCounts(store, now, access), workForYou(store, now, access));
}
export function groupedCounts(counts: WorkProjectCounts[], read: ForYou): WorkProjectCounts[] {
  return read.delta.size === 0 ? counts : counts.map(one => ({ ...one, totals: { ...one.totals, 'needs-you': one.totals['needs-you'] + (read.delta.get(one.repo) ?? 0) } }));
}
/** For you's groups for this person, read once per request while nothing changes. `families`: workStateRows,
 * where the caller has just read them. `project`: the one project whose groups and waits are wanted. */
export function workForYou(store: Store, now: Date, access: WorkSummaryAccess, { families, project = null }: { families?: readonly WorkStateRow[]; project?: string | null } = {}): ForYou {
  const compute = () => forYouOf(store, access, within => families ?? workStateRows(store, now, within), project);
  return workReadsOf(store)?.value(`for-you\u0000${pageKey(access, { project }, 'states')}`, compute) ?? compute();
}
function projectCounts(store: Store, now: Date, access: WorkSummaryAccess): WorkProjectCounts[] {
  const reads = workReadsOf(store);
  return projectionRows(store, now, access, {}, custodyOf(store, reads), reads, () => ({ cached: true, sql: ` SELECT repo,${TOTALS},SUM(state='queued' AND family_running=0 AND archived=0) queued,
    SUM(state='done' AND family_running=0 AND archived=0 AND sent_back_to IS NULL AND updated_at>=$recent) done_recently FROM ranked GROUP BY repo ORDER BY repo`,
    params: { $recent: new Date(now.getTime()-86_400_000).toISOString() } }))
    .map(row => ({ repo: s(row, 'repo'), totals: counts(row), queued: n(row, 'queued'), doneRecently: n(row, 'done_recently') }));
}

/** One row per task family the person may see (the Tasks list's own projection: current version, admission, unplaced
 * work and the ceiling as the list applies them), with what the cockpit's states read (agent-state.ts): its code, whether
 * it waits on a person, whether a lead took it on, and its live, unfinished and result runs. Every family, no page. */
export type WorkStateRow = { repo: string | null; rootId: string; code: string; needs: boolean; personNeed: boolean; leadClaim: boolean;
  liveRun: number | null; unfinished: number | null; resultRun: number | null;
  /** The Tasks list ranks it as waiting its turn (custody confirmations from another computer included). */
  waits: boolean;
  /** What it needs now, as an identity: its code and the question, hold, result or stop it is about. A new one of
   * these — or a changed plan or approval terms (its digests) — is a new thing to need a person, even on the same task. */
  version: string;
  /** When what it needs now began: the newest of its plan's proposal, its question, its hold, its result and its stop
   * (each fixed once written, so an unrelated edit never moves it). Newer asks are named first. */
  at: string;
  /** The agent its ask is about: the live one, or the one whose question or decision it parked on. */
  askRun: number | null;
  /** Every task_ref of the family (its versions), for counting each of its live attempts. */
  members: number[];
  /** The family's newest version. */
  taskId: string;
  /** Its plan: `ready` can start once nothing is ahead of it; `approved` still lacks something it needs; `unready` can't
   * be approved or started as it is. */
  standing: "ready" | "approved" | "approval" | "unready" | "plan";
  /** A hold or an open question stops it, whatever else does. */
  held: boolean };
// Reuse the page's admitted families. Only marks on current needs or promoted heads affect its badge.
export function openedWorkNeeds(store: Store, now: Date, access: WorkSummaryAccess, project: string | null, account: string, heads: string[]) {
  const reads = workReadsOf(store);
  return projectionRows(store, now, access, { project }, custodyOf(store, reads), reads, () => ({
    cached: true, params: { $account: account, $heads: JSON.stringify(heads) },
    sql: ` SELECT repo,root_id,id,needs,${ASK_AT} ask_at FROM ranked r
      CROSS JOIN thread_read m ON m.thread_key='alerts:task:'||r.id AND m.account=$account
      WHERE archived=0 AND (needs OR root_id IN (SELECT value FROM json_each($heads)))`,
  })).map(row => ({ repo: s(row, 'repo'), rootId: String(row['root_id']), taskId: String(row['id']),
    needs: n(row, 'needs') === 1, at: String(row['ask_at']) }));
}

export function workStateRows(store: Store, now: Date, access: WorkSummaryAccess): WorkStateRow[] {
  const held = prefetchedPage<WorkStateRow[]>(store, access, {}, 'states');
  if (held !== undefined) return held;
  const reads = workReadsOf(store);
  return projectionRows(store, now, access, {}, custodyOf(store, reads), reads, () => ({ params: {}, cached: true, sql: ` SELECT repo,root_id,CASE WHEN sent_back_to IS NOT NULL THEN 'sent-back' ELSE code END code,needs,person_need,lead_claim,live_run,unfinished,result_id,rank,
      code||':'||COALESCE(question_id,'')||':'||COALESCE(agent_ask,'')||':'||COALESCE(hold_id,'')||':'||COALESCE(result_id,'')||':'||COALESCE(stop_run,'')||':'||COALESCE(digest,'')||':'||COALESCE(scope_digest,'') version,
      ${ASK_AT} ask_at,
      COALESCE(live_run,(SELECT run FROM decision WHERE id=question_id),(SELECT run FROM agent_question WHERE id=agent_ask)) ask_run,
      fam_refs members,id task_id,standing,hold_id IS NOT NULL OR question_id IS NOT NULL held FROM ranked WHERE archived=0` }))
    .map(row => ({ repo: s(row, 'repo'), rootId: String(row['root_id']), code: String(row['code']), needs: n(row, 'needs') === 1, personNeed: n(row, 'person_need') === 1,
      leadClaim: n(row, 'lead_claim') === 1, liveRun: row['live_run'] == null ? null : n(row, 'live_run'), unfinished: row['unfinished'] == null ? null : n(row, 'unfinished'),
      resultRun: row['result_id'] == null ? null : n(row, 'result_id'), waits: Number(row['rank']) === 2, version: String(row['version']), at: String(row['ask_at'] ?? ''), askRun: row['ask_run'] == null ? null : n(row, 'ask_run'), members: (JSON.parse(String(row['members'] ?? '[]')) as unknown[]).map(Number), taskId: String(row['task_id']),
      standing: String(row['standing']) as WorkStateRow['standing'], held: n(row, 'held') === 1 }));
}

/** Activity uses the Tasks list's exact family admission and saved completion rules.
 * Only the requested project enters the projection. The extra row signals truncation;
 * attempts are aggregated in SQLite, never loaded as an unbounded history. */
export function workOutcomeRows(store: Store, now: Date, access: WorkSummaryAccess, project: string, since: string, limit: number) {
  return store.handle.prepare(`${registerValidators(store)}, selected AS MATERIALIZED (
    SELECT * FROM ranked WHERE archived=0 AND sent_back_to IS NULL AND (code='ready-to-check' OR code='history-problem'
      OR (code='complete' AND checked_at >= $since AND checked_at <= $now))
    ORDER BY sort_at DESC,root_ref DESC LIMIT $outcomeLimit
  ) SELECT f.root_id,f.id task_id,f.root_title title,f.code,f.finished_at,f.result_id,f.result_role,
    f.version_count,f.checked_at,f.checked_actor,f.checked_detail,
    (SELECT lead FROM task_act WHERE task_ref=f.root_ref AND act='completed' AND at=f.checked_at ORDER BY id DESC LIMIT 1) completed_by_lead,
    (SELECT status FROM run_check WHERE run=f.result_id) check_status,
    COUNT(f.attempt) runs,COUNT(CASE WHEN amount='api' THEN 1 END) api_runs,
    CASE WHEN COUNT(f.attempt)>0 THEN TOTAL(CASE WHEN amount='api' THEN microusd END) END api_microusd,
    COUNT(CASE WHEN amount='subscription' THEN 1 END) subscription_runs,
    SUM(CASE WHEN amount='subscription' AND typeof(cost_usd) IN ('integer','real') AND cost_usd>=0 THEN cost_usd END) subscription_usd
    FROM (
      -- Each family's runs, across its versions, with their amounts; one row with no run for a family that has none.
      -- reported-usage.ts runAmountOf, row for row: only evidenced billing on a run whose cost was reported is known;
      -- an API run counts its priced spend as dollars (a safe integer), a subscription run its reported cost as usage,
      -- never dollars. TOTAL sums as a float, so no family's sum can overflow.
      SELECT f.*,r.id attempt,r.cost_usd,s.microusd,
        CASE WHEN r.billing_basis IS NOT 'evidence' OR COALESCE(r.cost_unknown,1)<>0 THEN 'unknown'
          WHEN s.billing='subscription' THEN 'subscription'
          WHEN s.billing='api-key' AND typeof(s.microusd)='integer' AND s.microusd>=0 AND s.microusd<=9007199254740991 THEN 'api'
          ELSE 'unknown' END amount
      FROM selected f LEFT JOIN json_each(f.fam_refs) m LEFT JOIN run r ON r.task_ref=m.value LEFT JOIN run_spend s ON s.run=r.id) f
    GROUP BY f.root_ref ORDER BY f.sort_at DESC,f.root_ref DESC`)
    .all({ ...parameters(store, now, access, { project }, custodyReadings(store)), $since: since, $outcomeLimit: limit + 1 });
}

/** Families whose headline is Ready, newest first: the Tasks
 * list's own rows, so a completed family (root or any revision), a failed
 * check and a superseded version never count. */
export function workReadyForReview(store: Store, now: Date, access: WorkSummaryAccess, limit = 5): { count: number; results: { rootId: string; taskId: string; run: number | null }[] } {
  const ready: WorkIndexItem[] = [];
  let cursor: string | null = null;
  do {
    const page = workIndexPage(store, now, access, { view: 'needs-you', limit: WORK_INDEX_MAX_LIMIT, cursor });
    ready.push(...page.items.filter(one => one.status.label === 'Ready'));
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { count: ready.length, results: ready.slice(0, Math.max(0, limit)).map(one => ({ rootId: one.rootId, taskId: one.activeTaskId, run: one.resultRunId })) };
}

/** Labels stay navigation, never an authorization to mutate. Full task
 * opening re-proves process custody, receipt bytes and approval terms. */
/** The list's Checks: the build's own result, its level, and follow-up checks on the same commit (result-follow-ups.ts). */
function listChecksOf(own: 'passed' | 'failed' | null, level: string | null, follows: unknown): ChecksFact | null {
  let done: { level: 'quick' | 'full'; state: 'passed' | 'failed' | 'waiting' | 'not-run'; head: string; exitCode: null }[] = [];
  try {
    // The row's JSON already holds the list; an older reader may hand over its text.
    done = ((typeof follows === 'string' ? JSON.parse(follows) : Array.isArray(follows) ? follows : []) as unknown[]).flatMap(one => {
      const [ask, said] = String(one).split(' ');
      if (ask !== 'quick' && ask !== 'full') return [];
      return [{ level: ask, state: said === 'passed' || said === 'failed' ? said : said === 'open' ? 'waiting' as const : 'not-run' as const, head: '', exitCode: null }];
    });
  } catch { done = []; }
  const ran = isCheckLevel(level) ? level : null;
  const read = withFollowUps({ status: own ?? 'not-run', level: ran, exitCode: null, head: null }, done);
  if (own === null && read.status === 'not-run' && ran !== 'off' && read.running === null) return null;
  return { status: read.status, exitCode: null, head: null, level: read.level, running: read.running };
}

/**
 * A Complete row's checks, each piece of evidence held to the check command of its own level as it stands now
 * (assignment.ts buildChecks and verification-evidence.ts: a command approved after the check began no longer binds
 * it). The build's own check counts only while its level's command (Quick's falls back to Full) is unchanged since the
 * build began; a recheck counts only when it ran (passed or failed) under its level's command as it stands, bound by its
 * request's digest. Only what counts is folded, in order, so the row shows that check's own outcome. A pass with nothing
 * current left reads out of date (`unavailable`, command-changed); a recorded failure stands. Anything missing or
 * unreadable is out of date, never a pass. Display only.
 */
export function currentChecksOf(own: 'passed' | 'failed' | null, level: string | null, follows: unknown, commands: unknown): ChecksFact | null {
  let parsed: string[] = [];
  try { parsed = ((typeof follows === 'string' ? JSON.parse(follows) : Array.isArray(follows) ? follows : []) as unknown[]).map(String); } catch { parsed = []; }
  let at: { started?: unknown; full?: unknown; quick?: unknown } = {};
  try { at = (typeof commands === 'string' ? JSON.parse(commands) : commands ?? {}) as typeof at; } catch { at = {}; }
  const started = typeof at.started === 'string' ? at.started : null;
  const full = typeof at.full === 'string' ? at.full : null, quick = typeof at.quick === 'string' ? at.quick : null;
  const ran = isCheckLevel(level) ? level : null;
  // The build's own check: bound to its level's command (Quick falls back to Full), unchanged since the build began.
  const ownCommand = ran === 'quick' ? quick ?? full : full;
  const ownCurrent = started !== null && ownCommand !== null && ownCommand <= started;
  const counted = parsed.flatMap(one => {
    const [ask, said, bound = '00'] = one.split(' ');
    if (ask !== 'quick' && ask !== 'full') return [];
    const state = said === 'passed' || said === 'failed' ? said as 'passed' | 'failed' : said === 'open' ? 'waiting' as const : null;
    // A recheck that finished without running (not-run) is no check at all; one under another command doesn't count.
    if (state === null) return [];
    if (state !== 'waiting' && bound[ask === 'full' ? 0 : 1] !== '1') return [];
    return [{ level: ask as 'quick' | 'full', state, head: '', exitCode: null }];
  });
  const base = own === 'failed' ? 'failed' as const : own === 'passed' ? ownCurrent ? 'passed' as const : 'unavailable' as const : 'not-run' as const;
  const read = withFollowUps({ status: base, level: ran, exitCode: null, head: null }, counted);
  if (own === null && read.status === 'not-run' && ran !== 'off' && read.running === null) return null;
  return { status: read.status, exitCode: null, head: null, level: read.level, running: read.running,
    // Its command removed rather than approved again: it can't be read (assignment.ts says the same), not out of date.
    ...(read.status === 'unavailable' && ownCommand !== null ? { cause: 'command-changed' as const } : {}) };
}

type ReadinessFacts = Pick<TaskStatusFacts, 'requirements' | 'accepted' | 'blockers'> & { checks: ChecksFact | null };
/** A check as a read without the evidence files may show it: only what never claims a pass it can't prove. */
function unreadChecksOf(checks: ChecksFact | null): ChecksFact | null {
  if (checks === null) return null;
  return checks.status === 'failed' || (checks.level === 'off' && checks.status !== 'passed' && checks.release == null) ? checks : null;
}

/** A ready result's requirements, acceptance and completion blockers from its saved records, as assignmentOf reads them. */
function resultReadinessFacts(store: Store, now: Date, root: string | undefined, row: Row, recorded: ChecksFact | null, memo: ReleaseMemo): ReadinessFacts {
  const run = n(row, 'result_id'), repo = s(row, 'repo');
  if (!run) return { checks: root === undefined ? unreadChecksOf(recorded) : recorded };
  const report = s(row, 'result_role') === 'scout';
  // Read its saved receipt, as the page does: a recorded result (or a verdict alone) is not a check that can still be
  // read, and the row must never say passed while the task page says the check couldn't be read.
  const read = root !== undefined && !report ? assignmentChecksForRun(store, root, run, now) : null;
  // A recorded failure is never lost because its saved files can't be read now (fail closed: negatives stand).
  const saved = read !== null && recorded?.status === 'failed' && (read.status === 'unavailable' || read.status === 'not-run')
    ? { ...read, status: 'failed' as const, exitCode: recorded.exitCode } : read;
  const listed: ChecksFact | null = saved === null ? recorded : { status: saved.status, exitCode: saved.exitCode, head: s(row, 'result_head'),
    ...(saved.cause == null ? {} : { cause: saved.cause }), ...(saved.level == null ? {} : { level: saved.level }), ...(saved.running == null ? {} : { running: saved.running }), ...(saved.batch == null ? {} : { batch: saved.batch }) };
  const covered: ChecksFact | null = listed?.level === 'off' && listed.status !== 'passed' && listed.status !== 'failed'
    ? { ...listed, release: releaseCoverageOf(store, root, repo, s(row, 'result_head'), { memo }) } : listed;
  const proof = store.proofVerdictFor(run), accepted = store.proofAcceptance(run) !== null;
  // The approved check as the task page reads it (task-status.ts): a recorded pass with no readable check doesn't count.
  // Without the evidence root nothing can be read, so the row makes no claim about the check at all: a recorded
  // failure or checks Off still say so; a pass, or a missing check, is the result's own page to say.
  const checks = report ? covered : root === undefined ? unreadChecksOf(covered) : approvedCheckOf(proof?.verdict ?? null, proof?.reasons ?? [], covered);
  const resultHead = s(row, 'result_head');
  const resultRun = store.getRun(run);
  let scopeDigest = resultRun?.scopeDigest ?? null;
  if (scopeDigest === null) {
    try {
      const scopeRow = store.handle.prepare(TASK_SCOPE_DIGEST_SQL).get(String(row['id']));
      scopeDigest = scopeRow?.['digest'] == null ? null : String(scopeRow['digest']);
    } catch { /* older schema */ }
  }
  const standing = candidateReviewStanding(store, run, resultHead, scopeDigest);
  const high = standing.unresolvedBlockers.length;
  const checkRequired = root === undefined && checks === null ? false : requiredCheckCommandFor(store, repo, String(row['id']), checks?.level) !== null;
  const backing = checkBackingOf(checks);
  const requirements = requirementsOf(proof?.matrix, backing);
  const verdict = shownVerdictOf(proof?.verdict ?? null, { checkFailed: !report && checks?.status === 'failed', highFindings: high, reviewPending: standing.reviewState === 'pending',
    criteriaPassed: requirements === null || requirements.met === requirements.total });
  const blockers = completionBlockersOf({ report, checks, checkRequired, matrix: proof?.matrix, verdict: proof?.verdict ?? null, accepted, high, finalPassBlocker: standing.finalPassBlocker, standing });
  return { checks, requirements: unverifiedWhenRefuted(requirements, verdict), ...(accepted ? { accepted } : {}), ...(blockers.length === 0 ? {} : { blockers }) };
}

/** A row of the named columns, in order, as node:sqlite returns one (no prototype). */
const picked = (row: Record<string, unknown>, names: readonly string[]) => Object.assign(Object.create(null) as Record<string, unknown>, Object.fromEntries(names.map(name => [name, row[name]])));
/** The saved facts every shown result's readiness reads one at a time (resultReadinessFacts: its run and task, verdict,
 * acceptance, review, files, check level and follow-up checks; each row's own check choice), read for the whole page in
 * a few statements and saved as the one-row reads would have answered them (work-reads.ts seed). The SQL texts are the
 * readers' own (store.ts, check-levels.ts, result-follow-ups.ts, review-switch.ts): one that drifts only reads again. */
function prefetchResults(reads: WorkReads, store: Store, rows: readonly Row[], selected: boolean): void {
  const runIds = [...new Set(rows.map(row => n(row, 'result_id')).filter(id => id > 0))];
  if (runIds.length === 0) return;
  prefetchResultRuns(store, runIds, reads, selected);
  const all = (sql: string, ...params: unknown[]) => store.handle.prepare(sql).all(...params);
  // Each shown task's own check choice (check-levels.ts taskCheckLevel's first step): reuse task_ref rows already seeded by prefetchResultRuns.
  const taskIds = [...new Set(rows.filter(row => n(row, 'result_id') > 0).map(row => String(row['id'])))];
  const tasks = new Map<string, Record<string, unknown>>();
  for (const id of taskIds) {
    const row = reads.store.handle.prepare('SELECT * FROM task_ref WHERE backend = ? AND external_id = ?').get(BUILT_IN, id);
    if (row !== undefined) tasks.set(id, row);
  }
  const chosen = all('SELECT task_id, repo, actor, at, outcome FROM action_ledger WHERE task_id IN (SELECT value FROM json_each(?)) AND action = ? ORDER BY id DESC', JSON.stringify(taskIds), TASK_LEVEL_ACTION);
  for (const id of taskIds) {
    const ref = tasks.get(id);
    const [where, params] = repoClause(ref === undefined || ref['repo'] === null ? null : String(ref['repo']));
    const newest = chosen.find(row => row['task_id'] === id && (params.length === 0 ? row['repo'] === null : row['repo'] === params[0]));
    reads.seed(`SELECT actor, at, outcome FROM action_ledger WHERE ${where} AND task_id = ? AND action = ? ORDER BY id DESC LIMIT 1`, 'get',
      [[[...params, id, TASK_LEVEL_ACTION], newest === undefined ? undefined : picked(newest, ['actor', 'at', 'outcome'])]]);
  }
}


export function resultLedger(store: Store, runIds: readonly number[]): ReadonlyMap<number, readonly Row[]> {
  const ids = JSON.stringify(runIds);
  // work_completion covers action, run and id. Pick ids there before fetching
  // details so a large check log on an unrelated task never enters the scan.
  const ledger = store.handle.prepare(`SELECT run_id, repo, id, actor, at, outcome, detail, action, source FROM action_ledger
    WHERE id IN (SELECT id FROM action_ledger WHERE run_id IN (SELECT value FROM json_each(?))
      AND action IN (?, ?, ?, ?, ?, ?, ?, ?)) ORDER BY id`).all(
    ids, RUN_LEVEL_ACTION, CHECKS_REQUESTED, CHECKS_STARTED, CHECKS_FINISHED, REVIEW_FOLLOW_UP_ACTION, REVIEW_FOLLOW_UP_FOLDED_ACTION, COMPLETION_ACTION, ADD_TESTS_ACTION);
  const byRun = new Map<number, Record<string, unknown>[]>(runIds.map(id => [id, []]));
  for (const line of ledger) byRun.get(Number(line['run_id']))?.push(line);
  return byRun;
}

/** A page read's results' own saved facts (their runs, tasks, verdicts, acceptances, reviews, files, check levels and
 * follow-up check lines), read for all of them at once and saved as the one-row reads would answer them; nothing
 * outside a page read (work-reads.ts). The sidebar's states read the same results' checks. */
export function prefetchResultRuns(store: Store, runIds: readonly number[], reads: WorkReads | null = workReadsOf(store), selected = false): void {
  if (reads === null || runIds.length === 0) return;
  const all = (sql: string, ...params: unknown[]) => store.handle.prepare(sql).all(...params);
  const keyed = (list: Record<string, unknown>[], column: string) => new Map(list.map(row => [row[column], row] as const));
  const ids = JSON.stringify(runIds);
  const runs = keyed(all('SELECT * FROM run WHERE id IN (SELECT value FROM json_each(?))', ids), 'id');
  reads.seed('SELECT * FROM run WHERE id = ?', 'get', runIds.map(id => [[id], runs.get(id)] as const));
  const refIds = [...new Set([...runs.values()].map(run => Number(run['task_ref'])))];
  const refs = keyed(all('SELECT id, external_id, repo FROM task_ref WHERE id IN (SELECT value FROM json_each(?)) AND backend = ?', JSON.stringify(refIds), BUILT_IN), 'id');
  reads.seed('SELECT id, external_id, repo FROM task_ref WHERE id = ? AND backend = ?', 'get', refIds.map(id => [[id, BUILT_IN], refs.get(id)] as const));
  for (const table of ['proof_verdict', 'proof_acceptance', 'build_review']) {
    let found: Map<unknown, Record<string, unknown>>;
    // An older file without the table: its one-row reader says so itself.
    try { found = keyed(all(`SELECT * FROM ${table} WHERE run IN (SELECT value FROM json_each(?))`, ids), 'run'); } catch { continue; }
    reads.seed(`SELECT * FROM ${table} WHERE run = ?`, 'get', runIds.map(id => [[id], found.get(id)] as const));
  }
  const files = new Map<number, Record<string, unknown>[]>(runIds.map(id => [id, []]));
  for (const artifact of all('SELECT * FROM artifact WHERE run IN (SELECT value FROM json_each(?)) ORDER BY id', ids)) files.get(Number(artifact['run']))?.push(artifact);
  reads.seed('SELECT * FROM artifact WHERE run = ? ORDER BY id', 'all', runIds.map(id => [[id], files.get(id)] as const));
  const byRun = resultLedger(store, runIds);
  for (const id of runIds) {
    const run = runs.get(id);
    if (run === undefined) continue;
    const repo = refs.get(Number(run['task_ref']))?.['repo'];
    const [where, params] = repoClause(repo === undefined || repo === null ? null : String(repo));
    // Review follow-ups and the completion probe are keyed by run alone, unlike the project-bound checks below.
    const lines = byRun.get(id)!;
    const follow = lines.find(row => row['action'] === REVIEW_FOLLOW_UP_ACTION);
    reads.seed('SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ? ORDER BY id LIMIT 1', 'get',
      [[[id, REVIEW_FOLLOW_UP_ACTION], follow === undefined ? undefined : picked(follow, ['outcome'])]]);
    reads.seed('SELECT 1 FROM action_ledger WHERE run_id = ? AND action = ? LIMIT 1', 'get',
      [[[id, REVIEW_FOLLOW_UP_FOLDED_ACTION], lines.some(row => row['action'] === REVIEW_FOLLOW_UP_FOLDED_ACTION) ? { '1': 1 } : undefined]]);
    reads.seed("SELECT 1 AS hit FROM action_ledger WHERE run_id = ? AND action = ? AND source = 'work' LIMIT 1", 'get',
      [[[id, COMPLETION_ACTION], lines.some(row => row['action'] === COMPLETION_ACTION && row['source'] === 'work') ? { hit: 1 } : undefined]]);
    const own = lines.filter(row => (params.length === 0 ? row['repo'] === null : row['repo'] === params[0]) &&
      (row['action'] === RUN_LEVEL_ACTION || row['action'] === CHECKS_REQUESTED || row['action'] === CHECKS_STARTED || row['action'] === CHECKS_FINISHED));
    const level = own.filter(row => row['action'] === RUN_LEVEL_ACTION).at(-1);
    reads.seed(`SELECT actor, at, outcome FROM action_ledger WHERE ${where} AND run_id = ? AND action = ? ORDER BY id DESC LIMIT 1`, 'get',
      [[[...params, id, RUN_LEVEL_ACTION], level === undefined ? undefined : picked(level, ['actor', 'at', 'outcome'])]]);
    reads.seed(`SELECT id, actor, at, outcome, detail, action FROM action_ledger INDEXED BY action_ledger_run WHERE ${where} AND run_id = ? AND action IN (?, ?, ?) ORDER BY id`, 'all',
      [[[...params, id, CHECKS_REQUESTED, CHECKS_STARTED, CHECKS_FINISHED], own.filter(row => row['action'] !== RUN_LEVEL_ACTION).map(row => picked(row, ['id', 'actor', 'at', 'outcome', 'detail', 'action']))]]);
  }
  // Batch-seed every query `candidateReviewStanding` reads so Work pages stay constant-SQL regardless of row or history count.
  const reviewPassRunIds = new Set<number>(runIds);
  const runTaskIds = [...new Set([...refs.values()].map(r => String(r['external_id'])))];
  const missingScopeTaskIds = [...new Set(runIds.flatMap(id => {
    const run = runs.get(id);
    if (run === undefined || run['scope_digest'] != null) return [];
    const ref = refs.get(Number(run['task_ref']));
    return ref === undefined ? [] : [String(ref['external_id'])];
  }))];
  if (missingScopeTaskIds.length > 0) {
    try {
      const scopes = keyed(all('SELECT task_id, digest FROM task_scope WHERE task_id IN (SELECT value FROM json_each(?))', JSON.stringify(missingScopeTaskIds)), 'task_id');
      reads.seed(TASK_SCOPE_DIGEST_SQL, 'get', missingScopeTaskIds.map(taskId => {
        const row = scopes.get(taskId);
        return [[taskId], row === undefined ? undefined : picked(row, ['digest'])] as const;
      }));
    } catch { /* older schema */ }
  }
  // Traverse the same bounded ancestry for every selected result in one statement.
  // The final lookup deliberately retains missing parents as negative answers.
  const fullRefs = new Map<string, Record<string, unknown>>();
  const ancestry = all(`WITH RECURSIVE ancestors(id, depth) AS (
    SELECT value, 0 FROM json_each(?)
    UNION
    SELECT r.revision_of, a.depth + 1 FROM ancestors a JOIN task_ref r ON r.backend = ? AND r.external_id = a.id
    WHERE a.depth < 63 AND r.revision_of IS NOT NULL
  ) SELECT ids.id AS requested, r.* FROM (SELECT DISTINCT id FROM ancestors) ids
    LEFT JOIN task_ref r ON r.backend = ? AND r.external_id = ids.id`, JSON.stringify(runTaskIds), BUILT_IN, BUILT_IN);
  reads.seed('SELECT * FROM task_ref WHERE backend = ? AND external_id = ?', 'get', ancestry.map(({ requested, ...ref }) => {
    if (ref['id'] != null) fullRefs.set(String(requested), ref);
    return [[BUILT_IN, requested], fullRefs.get(String(requested))] as const;
  }));
  const briefIds = [...new Set([...fullRefs.values()]
    .map(row => row['revision_brief_artifact'] == null ? null : Number(row['revision_brief_artifact']))
    .filter((id): id is number => id !== null && Number.isSafeInteger(id)))];
  const extraRunIds = new Set<number>();
  if (briefIds.length > 0) {
    try {
      const briefs = keyed(all('SELECT a.id, a.run, a.kind, r.task_ref AS run_task_ref FROM artifact a LEFT JOIN run r ON r.id = a.run WHERE a.id IN (SELECT value FROM json_each(?))', JSON.stringify(briefIds)), 'id');
      reads.seed(REVISION_BRIEF_EDGE_SQL, 'get', briefIds.map(bid => [[bid], briefs.get(bid)] as const));
    } catch { /* older schema */ }
  }
  const familyRoots = new Set<string>();
  const ancestralTasks = new Set<string>();
  for (const taskId of runTaskIds) {
    const seen = new Set<string>();
    let cursor: string | null = taskId;
    let expectedRepo: string | null | undefined;
    let root = taskId;
    while (cursor !== null && seen.size < 64 && !seen.has(cursor)) {
      const row = fullRefs.get(cursor);
      if (row === undefined) break;
      const repo = row['repo'] == null ? null : String(row['repo']);
      if (expectedRepo === undefined) expectedRepo = repo;
      else if (repo !== expectedRepo) break;
      seen.add(cursor);
      ancestralTasks.add(cursor);
      root = cursor;
      cursor = row['revision_of'] == null ? null : String(row['revision_of']);
    }
    familyRoots.add(root);
    familyRoots.add(taskId);
    ancestralTasks.add(taskId);
  }
  if (familyRoots.size > 0) {
    const rootsList = [...familyRoots];
    try {
      const blockersByFamily = new Map<string, Record<string, unknown>[]>(rootsList.map(root => [root, []]));
      const blockerIds: number[] = [];
      const verifiedBlockerIds: number[] = [];
      const verifiedRepos = new Set<string>();
      const waivedBlockerIds: number[] = [];
      for (const row of all(`SELECT * FROM finding WHERE family_root IN (SELECT value FROM json_each(?)) AND source = 'build-review' AND (tier = 'blocker' OR (tier IS NULL AND severity = 'HIGH')) ORDER BY id ASC`, JSON.stringify(rootsList))) {
        blockersByFamily.get(String(row['family_root']))?.push(row);
        const fid = Number(row['id']);
        blockerIds.push(fid);
        const srcRun = row['source_run'] == null ? null : Number(row['source_run']);
        if (srcRun !== null && !runs.has(srcRun)) extraRunIds.add(srcRun);
        if (row['state'] === 'closed' && row['closure_state'] == null) {
          if (row['verified_sha'] != null && row['invariant_class'] === 'functional') {
            verifiedBlockerIds.push(fid);
            if (typeof row['repo'] === 'string' && row['repo'] !== '') verifiedRepos.add(row['repo']);
          }
          if (row['waived_run'] != null || row['verified_sha'] != null) {
            waivedBlockerIds.push(fid);
          }
        }
      }
      reads.seed(BLOCKER_FINDINGS_BY_FAMILY_SQL, 'all', rootsList.map(root => [[root], blockersByFamily.get(root) ?? []] as const));
      if (blockerIds.length > 0) {
        try {
          const occByFinding = new Map<number, Record<string, unknown>[]>(blockerIds.map(fid => [fid, []]));
          for (const occ of all('SELECT review_key, finding_id, source_run FROM finding_occurrence WHERE finding_id IN (SELECT value FROM json_each(?))', JSON.stringify(blockerIds))) {
            occByFinding.get(Number(occ['finding_id']))?.push(occ);
          }
          reads.seed(FINDING_OCCURRENCES_BY_FINDING_SQL, 'all', blockerIds.map(fid => [[fid], occByFinding.get(fid) ?? []] as const));
        } catch { /* older schema without finding_occurrence */ }
      }
      if (verifiedBlockerIds.length > 0) {
        try {
          const verByFinding = new Map<number, Record<string, unknown>[]>(verifiedBlockerIds.map(fid => [fid, []]));
          for (const vr of all(verifiedClosuresSql(true), JSON.stringify(verifiedBlockerIds))) {
            verByFinding.get(Number(vr['finding_id']))?.push(vr);
          }
          reads.seed(VERIFIED_CLOSURES_BY_FINDING_SQL, 'all', verifiedBlockerIds.map(fid => [[fid], verByFinding.get(fid) ?? []] as const));
        } catch { /* older schema */ }
        if (verifiedRepos.size > 0) {
          try {
            const repoList = [...verifiedRepos];
            const policies = keyed(all('SELECT * FROM approval_policy WHERE repo IN (SELECT value FROM json_each(?))', JSON.stringify(repoList)), 'repo');
            reads.seed(APPROVAL_POLICY_BY_REPO_SQL, 'get', repoList.map(r => [[r], policies.get(r)] as const));
          } catch { /* older schema */ }
        }
      }
      if (waivedBlockerIds.length > 0) {
        try {
          const waiveByFinding = new Map<number, Record<string, unknown>[]>(waivedBlockerIds.map(fid => [fid, []]));
          for (const pw of all(personWaiversSql(true), JSON.stringify(waivedBlockerIds))) {
            waiveByFinding.get(Number(pw['finding_id']))?.push(pw);
          }
          reads.seed(PERSON_WAIVERS_BY_FINDING_SQL, 'all', waivedBlockerIds.map(fid => [[fid], waiveByFinding.get(fid) ?? []] as const));
        } catch { /* older schema */ }
      }
    } catch { /* older schema without finding or tier */ }
  }
  if (extraRunIds.size > 0) {
    const extraList = [...extraRunIds];
    const extraRuns = keyed(all('SELECT * FROM run WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(extraList)), 'id');
    reads.seed('SELECT * FROM run WHERE id = ?', 'get', extraList.map(id => [[id], extraRuns.get(id)] as const));
    const extraRefIds = [...new Set([...extraRuns.values()].map(run => Number(run['task_ref'])).filter(id => !refs.has(id)))];
    if (extraRefIds.length > 0) {
      const extraRefs = keyed(all('SELECT id, external_id, repo FROM task_ref WHERE id IN (SELECT value FROM json_each(?)) AND backend = ?', JSON.stringify(extraRefIds), BUILT_IN), 'id');
      reads.seed('SELECT id, external_id, repo FROM task_ref WHERE id = ? AND backend = ?', 'get', extraRefIds.map(id => [[id, BUILT_IN], extraRefs.get(id)] as const));
    }
  }
  if (ancestralTasks.size > 0) {
    const ancList = [...ancestralTasks];
    try {
      const reviewsByTask = new Map<string, Record<string, unknown>[]>(ancList.map(id => [id, []]));
      const reviews = selected ? all(`SELECT b.run, b.task_id, b.state, b.findings_json, b.sent_back_as
        FROM json_each(?) v CROSS JOIN run r ON r.task_ref=v.value
        CROSS JOIN build_review b ON b.run=r.id AND b.task_id=v.key ORDER BY b.run`,
        JSON.stringify(Object.fromEntries(ancList.map(id => [id, fullRefs.get(id)?.['id']]))))
        : all('SELECT run, task_id, state, findings_json, sent_back_as FROM build_review WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY run ASC', JSON.stringify(ancList));
      for (const row of reviews) {
        reviewsByTask.get(String(row['task_id']))?.push(row);
        reviewPassRunIds.add(Number(row['run']));
      }
      reads.seed(BUILD_REVIEWS_BY_TASK_SQL, 'all', ancList.map(id => [[id], reviewsByTask.get(id) ?? []] as const));
    } catch { /* older schema without build_review */ }
  }
  if (reviewPassRunIds.size > 0) {
    const passRunList = [...reviewPassRunIds];
    try {
      const passesByRun = new Map<number, Record<string, unknown>[]>(passRunList.map(id => [id, []]));
      for (const row of all('SELECT * FROM review_pass WHERE source_run IN (SELECT value FROM json_each(?)) ORDER BY id DESC', JSON.stringify(passRunList))) {
        passesByRun.get(Number(row['source_run']))?.push(row);
      }
      reads.seed(REVIEW_PASS_BY_SOURCE_SQL, 'all', passRunList.map(id => [[id], passesByRun.get(id) ?? []] as const));
    } catch { /* older schema without review_pass */ }
  }
}

function itemOf(row: Row, principal: WorkSummaryAccess['principal'], now: Date, probe?: (taskId: string) => StopFact | null, leadName?: string,
  readiness?: (row: Row, checks: ChecksFact | null) => ReadinessFacts, readable = false, reviewer?: (row: Row) => NeedContext,
  canSeeTask?: (taskId: string) => boolean): WorkIndexItem {
  const code = String(row['code']), id = String(row['id']);
  const custody = code === 'process-needs-attention' || (code === 'result-needs-attention' && n(row, 'custody_unresolved') === 1);
  const process = custody && probe !== undefined ? processNeedOf(probe(id)) : null;
  const waiting = (process !== null && 'wait' in process) || (custody && probe === undefined);
  const need = n(row, 'needs') === 1 && !waiting, running = n(row, 'family_running') === 1;
  // The lead's claim (lead-voice.ts): the row still reads its own stage, worded "<name> is on it".
  const lead = n(row, 'lead_claim') === 1 ? 'on-it' as const : n(row, 'lead_claim') === 2 ? 'lapsed' as const : null;
  const personNeed = (n(row, 'person_need') === 1 || need) && !waiting;
  const assignmentState: AssignmentSnapshot['state'] = code === 'complete' ? 'complete' : code === 'ready-to-check' ? 'ready-to-check'
    : code === 'reviewing' ? 'checking' : code === 'cancelled' ? 'cancelled' : need ? 'needs-decision' : 'working';
  // What the code means (needs-you.ts CODE_READING, the one table): its act is the one it has always had; a need's
  // words and label come from NEEDS, a wait's from WAITS. Only facts the row itself holds are added here.
  const meaning = CODE_READING[code];
  let label = '';
  let detail = '';
  let actionCode: WorkAction['code'] | null = (meaning?.act ?? null) as WorkAction['code'] | null;
  let actionLabel = actionCode === null ? '' : STATE_ACT_LABEL[code] ?? (meaning?.need === undefined ? '' : NEEDS[meaning.need].action.label);
  // A countdown also changes before the hold itself ends.
  if (s(row, 'hold_until') !== null && ['storage-blocked', 'plan-retry', 'getting-code', 'retry-scheduled'].includes(code)) limitWorkReuse();
  const rawHoldReason = s(row, 'hold_reason');
  const rawParentWait = s(row, 'hold_kind') === 'backoff' && rawHoldReason !== null ? parentOfWaitReason(rawHoldReason) : null;
  const parentWaitVisible = rawParentWait !== null && (canSeeTask?.(rawParentWait) ?? false);
  const holdReason = rawParentWait !== null && !parentWaitVisible ? `${PARENT_WAIT_PREFIX}a task in another project` : rawHoldReason;
  if (code === 'waiting-decision') actionCode = n(row, 'question_id') ? 'answer-decision' : n(row, 'agent_ask') ? 'answer-agent' : 'inspect-decisions';
  // A finished build's open question still needs the person while its automatic review runs: the words say both, never the manual check.
  if (code === 'waiting-decision' && s(row, 'state') === 'done' && n(row, 'review_pending') === 1) detail = questionWhileReviewingWords();
  if (code === 'held') { actionCode = s(row, 'hold_kind') === 'operator' ? 'unhold' : 'inspect-hold'; detail = holdReason ?? 'This task is on hold.'; }
  if (code === 'stopping') { actionCode = 'inspect-stop'; actionLabel = 'View stop details'; }
  if (code === 'reviewing') { actionCode = 'open-result'; actionLabel = 'Open result'; }
  if (code === 'stopped') detail = 'Paused by a person. The work so far is kept.';
  // The storage check couldn't finish (dispose.ts holdForStorage): its own words, when it retries, and Try again.
  if (code === 'storage-blocked') {
    const until = s(row, 'hold_until');
    detail = `${(holdReason ?? '').slice(STORAGE_HOLD_PREFIX.length)}${until === null ? '' : ` It tries again on its own ${retryWhenWords(until, now)}.`}`;
    actionCode = 'unhold'; actionLabel = NEEDS.storage.action.label;
  }
  // A launch that kept failing (launch-failures.ts): what failed, in its own words, and Try again.
  if (code === 'launch-blocked') { detail = launchHoldSentence(holdReason ?? ''); actionCode = 'unhold'; actionLabel = NEEDS.launch.action.label; }
  if (code === 'cancelled') detail = 'This task was cancelled.';
  if (['queued', 'planning-ready', 'scouting-ready'].includes(code) && n(row, 'live_lease') === 1) detail = STARTING.detail;
  // The same failure again and again: what failed, and the two ways on.
  // A plan that stopped on its checks: what stopped it and the way on (the problems themselves are on the task).
  if (code === 'plan-stopped') detail = (holdReason ?? '').startsWith('malformed-decision') ? "The planner's question didn't pass its checks. Plan again, or edit the task." : "The plan didn't pass its checks. Plan again, or edit the task.";
  if (code === 'planning-stopped') detail = 'Planning stopped after repeated failures. Plan again, or edit the task.';
  if (code === 'waiting-incident') detail = `The last attempts failed the same way (${failedAttemptSentence(s(row, 'attempt_reason')).replace(/[.\s]+$/, '').replace(/^./, first => first.toLowerCase())}). Retry, or change the plan.`;
  // A follow-up waiting for its parent to land on main (follow-up-parent.ts): redact parents outside the reader's projects.
  const parentWait = code === 'waiting-dependency' ? rawParentWait : null;
  const parentWaitLabel = parentWait === null ? null : parentWaitVisible ? parentWait : 'a task in another project';
  /** The build, the task or the time a sentence names. */
  const context: NeedContext = code === 'stopping' ? { build: n(row, 'stop_run') || null }
    : code === 'plan-retry' ? { retry: s(row, 'hold_until') === null ? null : retryWhenWords(s(row, 'hold_until')!, now) }
    : code === 'retry-scheduled' ? { build: n(row, 'attempt_run') || null, attempt: n(row, 'attempt_no') || null, retry: s(row, 'hold_until') === null ? null : retryWhenWords(s(row, 'hold_until')!, now) }
    : code === 'vanished-run' ? { build: n(row, 'unfinished') || null }
    : code === 'earlier-active' ? { task: s(row, 'earlier_id') }
    : code === 'waiting-dependency' ? { task: parentWait !== null ? (parentWaitVisible ? parentWait : null) : s(row, 'dependency_id'), ...(parentWait === null && n(row, 'dependency_until_landed') === 1 ? { untilLanded: true } : {}) }
    : code === 'reviewing' ? (reviewer?.(row) ?? {}) : {};
  if (code === 'signed-out' && n(row, 'no_agent') > 0 && s(row, 'signed_out') === null) {
    label = NO_AGENT_TITLE;
    detail = noAgentWords(agentlessCommand(n(row, 'no_agent') === 2, n(row, 'no_agent') === 3), n(row, 'models_cleared') === 1);
  } else if (code === 'signed-out') {
    const [provider = '', authMode = 'subscription'] = (s(row, 'signed_out') ?? '').split(':');
    const pause = { provider: provider as ProviderId, authMode: authMode === 'api-key' ? 'api-key' as const : 'subscription' as const };
    label = signInReason(pause);
    detail = signInAgainWords(pause);
  }
  if (code === 'agent-not-installed') {
    const words = notInstalledWords(s(row, 'missing_agent') ?? '');
    if (words !== null) { label = words.title; detail = words.sentence; }
  }
  if (code === 'project-detached') detail = DETACHED_PROJECT.detail;
  // Replaced, never "Cancelled": the successor is one tap away.
  const replacement = code === 'cancelled' ? s(row, 'replaced_by') : null;
  const successor = replacement !== null && (canSeeTask?.(replacement) ?? false) ? replacement : null;
  if (replacement !== null) detail = `${replacedWords(successor ?? HIDDEN_TASK)}.`;
  if (successor !== null) actionLabel = `Open ${successor}`;
  if (code === 'terminal-dependency' && s(row, 'dependency_id') !== null) detail = `${s(row, 'dependency_id')} ${s(row, 'dependency_state') === 'cancelled' ? 'was cancelled' : 'failed'} before it finished.`;
  // A failed task says the latest finished attempt across its whole family, whatever its outcome: its recorded reason, or that none was recorded.
  if (code === 'failed') detail = s(row, 'retry_stopped') === null ? failedAttemptSentence(s(row, 'attempt_reason'))
    : vanishedStopSentence({ why: s(row, 'retry_stopped') as RetryStop, run: n(row, 'retry_stopped_run') || null });
  // A new route waiting for its one Approve says what changed (route-change.ts).
  if (code === 'needs-approval' && s(row, 'route_change') !== null) detail = s(row, 'route_change')!;
  // A saved result that can't be accepted yet says its own reason, never one line for every such row.
  const planChanged = code === 'result-needs-attention' && n(row, 'plan_changed') === 1;
  const holdUp = code !== 'result-needs-attention' ? null : { hold: s(row, 'hold_id') === null ? null : holdReason ?? '', planChanged,
    unapproved: n(row, 'approved') !== 1, question: s(row, 'question_id') !== null, running: n(row, 'live_lease') === 1, unfinished: s(row, 'unfinished') !== null,
    noCommit: !['built', 'no-change'].includes(s(row, 'result_outcome') ?? '') || (s(row, 'result_role') === 'builder' && n(row, 'head_ok') !== 1),
    report: s(row, 'result_role') === 'scout' };
  if (holdUp !== null) detail = resultHoldUpSentence(holdUp);
  if (code === 'result-needs-attention' && n(row, 'custody_unresolved')) detail = 'A process exit is not recorded. Open the result to check whether its work has stopped.';
  if (code === 'result-needs-attention' && ['built', 'no-change'].includes(s(row, 'result_outcome') ?? '')) { actionCode = 'open-result'; actionLabel = 'Open result'; }
  // Toolroll proves a build stopped itself; only a stop it can't prove from here offers "Check again", never a vouch.
  if (process !== null && 'need' in process) { actionCode = 'recheck-stopped'; actionLabel = NEEDS[process.need].action.label; }
  if (code === 'signed-out') { actionCode = 'sign-in'; actionLabel = n(row, 'no_agent') > 0 && s(row, 'signed_out') === null ? 'Sign in' : NEEDS['sign-in'].action.label; }
  if (actionCode === null) { actionCode = code === 'running' ? 'inspect-run' : 'inspect-task'; actionLabel = code === 'running' ? 'Watch the build' : 'View task details'; }
  const read = actionCode !== null && ['inspect-task', 'inspect-findings', 'inspect-run', 'inspect-stop', 'inspect-decisions', 'open-result'].includes(actionCode);
  const primaryAction: WorkAction | null = actionCode === null ? null : { code: actionCode, label: actionLabel,
    target: { taskId: successor ?? (code === 'earlier-active' ? s(row, 'earlier_id') ?? id : actionCode === 'answer-decision' ? s(row, 'question_task') ?? id : id),
      runId: actionCode === 'answer-decision' ? n(row, 'question_run') || null : actionCode === 'answer-agent' ? n(row, 'agent_ask_run') || null : actionCode === 'inspect-run' && code === 'running' ? n(row, 'live_run') || null : actionCode === 'open-result' || actionCode === 'inspect-run' ? n(row, 'result_id') || null
        : actionCode === 'reconcile-run' ? n(row, 'unfinished') || null : ['resume-run', 'inspect-stop'].includes(actionCode) ? n(row, 'stop_run') || null
        : actionCode === 'recheck-stopped' ? process?.build ?? (n(row, 'result_id') || null) : null,
      decisionId: actionCode === 'answer-decision' ? n(row, 'question_id') || null : null },
    access: read ? 'read' : principal === 'operator' ? 'operator-control' : ['answer-decision', 'answer-agent', 'write-scope', 'unhold'].includes(actionCode) ? 'proposal-only' : 'operator-handoff',
    retry: actionCode === 'reconcile-run' ? 'reconcile-before-retry' : read ? 'read-again' : 'refresh-before-acting' };
  // The one shared status: the headline and sentence every surface uses.
  const coded = stageOfCode(code === 'running' && s(row, 'live_phase') === 'verifying-proof' ? 'checking' : code, { needsPerson: personNeed, planning: s(row, 'live_role') === 'planner', operatorHold: s(row, 'hold_kind') === 'operator' });
  const reading: { stage: typeof coded.stage; need?: NeedKey | undefined; wait?: WaitKey | undefined } = process !== null
    ? 'wait' in process ? { stage: 'waiting', wait: process.wait } : { stage: 'needs-you', need: process.need }
    // Not read here (no process probe): Toolroll's own stop check settles it, so it waits on no one.
    : custody ? { stage: 'waiting', wait: 'build-checking' }
    : coded.stage === 'needs-you' && (coded.need === undefined || coded.need === 'other') && INDEX_NEED[code] !== undefined ? { stage: 'needs-you', need: INDEX_NEED[code] } : coded;
  const checkStatus = s(row, 'check_status'), verdict = s(row, 'proof_verdict');
  const finished = reading.stage === 'finished' || reading.stage === 'complete';
  // Only a recorded check is a pass; a verdict alone isn't one (task-status.ts approvedCheckOf reads it with the receipt).
  const own = checkStatus === 'failed' || n(row, 'proof_failed_check') === 1 ? 'failed' as const : checkStatus === 'passed' ? 'passed' as const : null;
  // Complete work reads its checks against the check commands as they stand now (everyday-9 E2): see currentChecksOf.
  const recordedChecks = !finished ? null : code === 'complete' ? currentChecksOf(own, s(row, 'check_level'), row['check_follows'], row['check_commands'])
    : listChecksOf(own, s(row, 'check_level'), row['check_follows']);
  // A read without the evidence files claims no pass (unreadChecksOf); the readiness read below says the rest.
  const listedChecks = readable ? recordedChecks : unreadChecksOf(recordedChecks);
  const ready = reading.stage === 'finished' && readiness !== undefined ? readiness(row, recordedChecks) : null;
  // Toolroll marked it complete because its work landed: the reason, said once.
  const landed = code === 'complete' ? landedReasonOf(s(row, 'checked_actor'), s(row, 'checked_detail')) : null;
  // Toolroll finished a green result on its own in Fast mode (auto-finish.ts).
  const automatic = code === 'complete' && s(row, 'checked_actor') === AUTO_FINISH_ACTOR;
  const shared = taskStatusOf({ stage: reading.stage, ...(reading.need === undefined ? {} : { need: reading.need }), ...(reading.wait === undefined ? {} : { wait: reading.wait }),
    ...(process === null ? (Object.keys(context).length === 0 ? {} : { needContext: context }) : { needContext: { build: process.build } }),
    reason: finished ? null : plainReasonOf(reading.stage, code, detail || null), report: s(row, 'result_role') === 'scout',
    ...(n(row, 'machine_check') === 1 ? { machine: true } : {}),
    checks: ready !== null ? ready.checks : listedChecks,
    ...(ready === null ? {} : { requirements: ready.requirements ?? null, ...(ready.accepted ? { accepted: true } : {}), ...(ready.blockers === undefined ? {} : { blockers: ready.blockers }) }),
    completedBy: code !== 'complete' || landed !== null || automatic ? null : n(row, 'completed_by_lead') === 1 ? 'the lead' : String(row['checked_actor']).replace(/^(?:operator|coordinator|lead):/, ''),
    ...(landed === null ? {} : { landed }), ...(automatic ? { automatic: true as const } : {}),
    ...(lead === null ? {} : { lead, ...(leadName === undefined ? {} : { leadName }) }) });
  // A cancelled task says so in its own word, never the stage's "Stopped" (a replaced one keeps "Replaced by …").
  label = code === 'agent-not-installed' ? label : code === 'cancelled' && shared.headline === 'Stopped' && !shared.sentence.startsWith('Replaced by ') ? 'Cancelled' : shared.headline;
  if (code === 'project-detached') label = DETACHED_PROJECT.summary;
  detail = code === 'agent-not-installed' ? notInstalledWords(s(row, 'missing_agent') ?? '')?.sentence ?? shared.sentence : shared.sentence;
  if (parentWaitLabel !== null) detail = parentWaitWords(parentWaitLabel);
  // A person paused retries; use the workbench's words in CLI and engine rows too.
  if (code === 'held' && s(row, 'hold_reason') === 'stopped retrying from the terminal') {
    label = 'On hold';
    detail = 'you stopped retrying';
  }
  // Every Needs you action wears its need's own words, except a first sign-in (no agent was ever signed in): it is
  // Sign in, never "Sign in again" (the task page's own rule, task-view.tsx).
  const firstSignIn = code === 'signed-out' && n(row, 'no_agent') > 0 && s(row, 'signed_out') === null;
  if (shared.need != null && shared.need.key !== 'other' && shared.need.key !== 'review-result' && primaryAction !== null && !firstSignIn) { actionLabel = shared.need.action.label; primaryAction.label = actionLabel; }
  // A running agent's own question (agent-board.ts): its words, and Reply on the Agents board.
  if (actionCode === 'answer-agent' && primaryAction !== null) {
    actionLabel = 'Reply'; primaryAction.label = actionLabel;
    const asked = s(row, 'agent_ask_text');
    if (asked !== null) detail = `The agent asks: ${asked}`;
  }
  const movedItemNum = n(row, 'archived') === 1 && row['moved_item_id'] != null ? Number(row['moved_item_id']) : null;
  const movedToRoadmap = movedItemNum !== null ? { itemId: `rm-${movedItemNum}`, by: String(row['archived_by'] ?? ''),
    reason: String(row['archived_reason'] ?? ''), at: String(row['archived_at'] ?? '') } : null;
  const archived = n(row, 'archived') === 1 && movedItemNum === null ? { by: String(row['archived_by'] ?? ''), byKind: row['archived_kind'] === 'tidy' ? 'tidy' as const : 'person' as const,
    reason: String(row['archived_reason'] ?? ''), at: String(row['archived_at'] ?? '') } : null;
  const putAside = archived !== null || movedToRoadmap !== null;
  const views: WorkView[] = movedToRoadmap !== null ? [] : archived !== null ? ['archived'] : ['all'];
  if (!putAside && need) views.push('needs-you');
  if (!putAside && need && n(row, 'rank') === 0 && n(row, 'ask_rank') === 1) views.push('ready');
  if (!putAside && running) views.push('running');
  if (!putAside && !need && !running && n(row, 'rank') === 2) views.push('queued');
  if (!putAside && code === 'complete') views.push('completed');
  const after = code === 'complete' && (shared.check === 'failed' || shared.check === 'stale' || shared.check === 'unreadable') ? shared.check : null;
  const movedLabel = movedToRoadmap === null ? null : `Moved to Roadmap → ${movedToRoadmap.itemId}`;
  const mismatch = verdict === 'refuted' && n(row, 'proof_failed_check') !== 1;
  const item: WorkIndexItem = { rootId: String(row['root_id']), activeTaskId: id, title: String(row['root_title']), repo: s(row, 'repo'),
    ...(after === null ? {} : { check: after }),
    state: String(row['state']) as TaskState, assignmentState, createdAt: String(row['created_at']), updatedAt: String(row['sort_at']), listedAt: String(row['list_at'] ?? row['sort_at']),
    versionCount: n(row, 'version_count'), earlierActiveCount: n(row, 'earlier_active'), familyProblem: n(row, 'broken') ? FAMILY_PROBLEM : null,
    liveRunId: n(row, 'live_run') || null, unfinishedRunId: n(row, 'unfinished') || null, resultRunId: n(row, 'result_id') || null, resultTaskId: n(row, 'result_id') ? id : null,
    resultOutcome: s(row, 'result_outcome'), publicationUrl: s(row, 'publication_url'),
    status: movedToRoadmap !== null
      ? { token: 'moved-to-roadmap', label: movedLabel!, detail: movedToRoadmap.reason && movedToRoadmap.reason !== 'Moved to Roadmap' ? `Moved by ${movedToRoadmap.by}: ${movedToRoadmap.reason}` : `Moved to Roadmap (${movedToRoadmap.itemId}) by ${movedToRoadmap.by}`, tone: 'muted', action: null, views: [], rank: 4 }
      : { token: `assignment-${assignmentState}`, label, detail, tone: workToneOf(shared.headline),
          action: primaryAction === null ? null : { label: actionLabel, kind: actionCode === 'open-result' ? 'open-result' : 'open-task' }, views, rank: n(row, 'rank') },
    ask: !putAside && need ? ASKS[n(row, 'ask_rank')] ?? 'unblock' : null,
    askGroup: !putAside && need ? WORK_ASK_GROUPS.find(group => group === s(row, 'ask_group')) ?? 'other' : null,
    chip: !putAside && need ? askChipOf({ headline: shared.headline, need: shared.need?.key ?? meaning?.need ?? null, planChanged, mismatch, ask: ASKS[n(row, 'ask_rank')] ?? 'unblock' }) : null,
    primaryAction: movedToRoadmap !== null ? null : primaryAction, completion: code === 'complete' ? { actor: String(row['checked_actor']), at: String(row['checked_at']), digest: String(row['checked_digest']), ...(landed === null ? {} : { landed }), ...(automatic ? { automatic: true as const } : {}) } : null,
    evidence: 'recorded', ...(lead === 'on-it' ? { lead: leadOnIt(leadName) } : {}), ...(archived === null ? {} : { archived }), ...(movedToRoadmap === null ? {} : { movedToRoadmap }) };
  if (code === 'signed-out' && s(row, 'signed_out')) item.signInProvider = String(row['signed_out']).split(':')[0]!;
  if (n(row, 'shared_wait')) {
    item.status.label = 'Waiting';
    item.status.tone = 'muted';
  } else if (need && n(row, 'affected') > 1) {
    const tasks = row['held_tasks'] as string[];
    const count = n(row, 'affected');
    item.blocker = { count, tasks, reason: code === 'no-worker-online' ? 'Builder offline' : code === 'no-worker-registered' ? 'No builder for this project' : detail };
    item.status.detail = `${count} tasks waiting · ${detail} ${tasks.join(', ')}${count > tasks.length ? '…' : ''}`;
  }
  const sentBackTo = s(row, 'sent_back_to');
  if (!custody && sentBackTo === null && item.ask === 'review' && (ready !== null || holdUp !== null)) {
    item.review = reviewOutcomeOf({ ...(ready ?? { checks: own === 'failed' ? { status: 'failed', head: null, exitCode: null } : null }),
      mismatch, holdUp, report: s(row, 'result_role') === 'scout' });
  }
  if (sentBackTo !== null && movedToRoadmap === null) {
    delete item.check;
    item.assignmentState = 'cancelled';
    item.completion = null;
    item.status = { token: 'assignment-cancelled', label: 'Sent back', detail: `Continued in ${sentBackTo}.`, tone: 'muted',
      action: { label: 'Open revision', kind: 'open-task' }, views: archived === null ? ['all'] : ['archived'], rank: 4 };
    item.primaryAction = { code: 'inspect-task', label: 'Open revision', target: { taskId: sentBackTo, runId: null, decisionId: null }, access: 'read', retry: 'read-again' };
  }
  return item;
}

/** One row per task family for tidy (docs/plans/task-tidy.md): the Tasks list's own projection, so tidy's "unfinished",
 * "live" and "complete" are the words the list shows. `members` are every version's task_ref ids. */
export type WorkTidyRow = { rootId: string; currentId: string; title: string; repo: string | null; state: TaskState; code: string;
  live: boolean; archived: boolean; broken: boolean; updatedAt: string; members: number[]; memberIds: string[] };
export function workTidyRows(store: Store, now: Date, access: WorkSummaryAccess): WorkTidyRow[] {
  const projection = registerValidators(store);
  return store.handle.prepare(`${projection} SELECT root_id,id,root_title,repo,state,code,archived,broken,family_updated,
      (family_running OR live_lease IS NOT NULL OR unfinished IS NOT NULL OR custody_unresolved OR stop_run IS NOT NULL AND stop_settled IS NULL OR state='running') live,
      fam_refs members,fam_ids member_ids FROM ranked`)
    .all(parameters(store, now, access, {}, custodyReadings(store)))
    .map(row => ({ rootId: String(row['root_id']), currentId: String(row['id']), title: String(row['root_title']), repo: s(row, 'repo'),
      state: String(row['state']) as TaskState, code: String(row['code']), live: n(row, 'live') === 1, archived: n(row, 'archived') === 1, broken: n(row, 'broken') === 1,
      updatedAt: String(row['family_updated'] ?? ''), members: (JSON.parse(String(row['members'] ?? '[]')) as unknown[]).map(Number),
      memberIds: (JSON.parse(String(row['member_ids'] ?? '[]')) as unknown[]).map(String) }));
}
