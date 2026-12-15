/** Facts for one admitted Result family. A known key with no rows is an
 * answer. An unrelated task (a dependency, for example) is outside this load. */
import { PROJECT_LEVEL_ACTION, quickVerifyKey, TASK_LEVEL_ACTION } from "../check-levels.js";
import { INSTALLATION_SCOPE } from "../agentconfig.js";
import { APPROVAL_PROOF } from "../scope.js";
import { summaryTaskSql, type WorkSummaryAccess } from "../work-summary.js";
import { BUILT_IN, familyMemberSql, ownedRunsSql, reviewAttemptsSql, type Run, type Store, type TaskFamily, type TaskVersion } from "../store.js";
import { verifiedClosuresSql, personWaiversSql } from "../findings.js";
import { resultLedger } from "../work-index.js";
import { pageReadsOf, provideResultRows } from "../work-reads.js";

type Row = Readonly<Record<string, unknown>>;
export type ResultFamily = Readonly<{
  versions: readonly Readonly<{ task: TaskVersion; runs: readonly Run[] }>[];
}>;
export type ResultRows = ReturnType<typeof loadRows>;

function grouped<K extends string | number>(keys: readonly K[], rows: Row[], column: string): ReadonlyMap<K, readonly Row[]> {
  const groups = new Map<K, Row[]>(keys.map(key => [key, []]));
  for (const row of rows) groups.get(row[column] as K)?.push(row);
  return groups;
}

export function loadResultFamily(store: Store, family: TaskFamily, now: Date, access: WorkSummaryAccess): ResultFamily {
  const reads = pageReadsOf(store);
  if (reads) {
    const rows = loadRows(store, family, now, access);
    provideResultRows(store, rows);
  }
  return { versions: family.versions.map(task => ({ task, runs: store.runsFor(task.refId) })) };
}

function loadRows(store: Store, family: TaskFamily, now: Date, access: WorkSummaryAccess) {
  const db = store.handle;
  const tasks = family.versions.map(one => one.id), refs = family.versions.map(one => one.refId);
  const ids = JSON.stringify(tasks), members = JSON.stringify(refs);
  const repo = family.root.repo;
  const scopes = db.prepare("SELECT * FROM task_scope WHERE task_id IN (SELECT value FROM json_each(?))").all(ids);
  const findings = db.prepare("SELECT * FROM finding WHERE family_root = ? ORDER BY id DESC").all(family.root.id);
  const findingIds = findings.map(row => Number(row["id"]));
  const answers = db.prepare(`SELECT * FROM finding_answer WHERE id IN (
    SELECT MAX(id) FROM finding_answer WHERE finding IN (SELECT value FROM json_each(?)) GROUP BY finding
  )`).all(JSON.stringify(findingIds));
  const at = now.toISOString();
  const leases = db.prepare(`SELECT task_ref, lease_id FROM claim WHERE task_ref IN (SELECT value FROM json_each(?))
    AND released_at IS NULL AND expires_at > ? AND lease_generation = (SELECT MAX(newest.lease_generation)
      FROM claim AS newest WHERE newest.task_ref = claim.task_ref)`).all(members, at);
  const ancestry = [
    { repos: access.repos, unplaced: access.principal === "operator" && access.includeUnplaced === true },
    { repos: null, unplaced: true },
    { repos: repo === null ? [] : [repo], unplaced: repo === null },
  ].map(({ repos, unplaced }) => ({
    repos, unplaced, rows: grouped(tasks, db.prepare(familyMemberSql(repos, true))
      .all(BUILT_IN, ids, Number(unplaced), Number(repos === null), ...(repos ?? [])), "id"),
  }));
  const levels = db.prepare(`SELECT task_id, repo, outcome FROM action_ledger WHERE task_id IN (SELECT value FROM json_each(?))
    AND action = ? ORDER BY id DESC`).all(ids, TASK_LEVEL_ACTION);
  return {
    ...loadRuns(store, refs, members, tasks, findings),
    ...loadChoices(store, repo, access.repos ?? (repo === null ? [] : [repo])),
    ...loadApprovals(store, ids),
    ancestry: ancestry as readonly (typeof ancestry)[number][], at, levels: grouped(tasks, levels, "task_id"),
    tasks: grouped(tasks, db.prepare("SELECT * FROM task WHERE id IN (SELECT value FROM json_each(?))").all(ids), "id"),
    summaries: grouped(tasks, db.prepare(summaryTaskSql(true)).all(ids), "id"),
    scopes: grouped(tasks, scopes, "task_id"),
    answers: grouped(findingIds, answers, "finding"),
    leases: grouped(refs, leases, "task_ref"),
    archives: grouped(refs, db.prepare("SELECT task_ref FROM task_archive WHERE task_ref IN (SELECT value FROM json_each(?))").all(members), "task_ref"),
    retries: grouped(refs, db.prepare("SELECT task_ref, stopped, stopped_run FROM retry_episode WHERE task_ref IN (SELECT value FROM json_each(?)) AND stopped IS NOT NULL").all(members), "task_ref"),
    drafts: grouped(tasks, db.prepare("SELECT * FROM repair_chain WHERE draft_task IN (SELECT value FROM json_each(?)) ORDER BY id").all(ids), "draft_task"),
    repairs: grouped(tasks, db.prepare("SELECT * FROM repair_chain WHERE root_task IN (SELECT value FROM json_each(?)) ORDER BY attempt").all(ids), "root_task"),
    origins: grouped(tasks, db.prepare("SELECT task_id, request, kind, route, component, source_at FROM youiyoux_request WHERE task_id IN (SELECT value FROM json_each(?))").all(ids), "task_id"),
  } as const;
}

// The signer and instant must both match. The seal reader still decides the origin and checks the digest.
function loadApprovals(store: Store, ids: string) {
  const db = store.handle;
  const proofs = db.prepare(`SELECT s.task_id, a.outcome, a.detail FROM task_scope s
    JOIN action_ledger a ON a.task_id = s.task_id AND a.actor = s.approved_by AND a.at = s.approved_at
    WHERE s.task_id IN (SELECT value FROM json_each(?)) AND a.action = ? ORDER BY a.id DESC`).all(ids, APPROVAL_PROOF);
  const lead = new Set(db.prepare(`SELECT s.task_id FROM task_scope s
    JOIN task_ref r ON r.backend = 'built-in' AND r.external_id = s.task_id
    JOIN task_act a ON a.task_ref = r.id AND a.account = s.approved_by AND a.at = s.approved_at
    WHERE s.task_id IN (SELECT value FROM json_each(?)) AND a.act = 'approved' AND a.lead = 1`).all(ids).map(row => row["task_id"]));
  return { proofs: proofs as readonly Row[], lead: lead as ReadonlySet<unknown> } as const;
}

function loadRuns(store: Store, refs: number[], members: string, tasks: string[], findings: Row[]) {
  const db = store.handle;
  const rows = db.prepare(`SELECT run.*, s.billing AS spend_billing, s.microusd AS spend_microusd
    FROM run LEFT JOIN run_spend s ON s.run = run.id
    WHERE run.task_ref IN (SELECT value FROM json_each(?)) ORDER BY run.id DESC`).all(members);
  const runs = rows.map(row => Number(row["id"]));
  const ids = JSON.stringify(runs);
  const stops = db.prepare(`SELECT * FROM run_stop WHERE task_ref IN (SELECT value FROM json_each(?))
    OR run IN (SELECT value FROM json_each(?)) ORDER BY requested_at DESC, run DESC`).all(members, ids);
  return {
    ...loadReview(store, tasks, refs, rows, findings),
    ledger: resultLedger(store, runs),
    artifacts: grouped(runs, db.prepare("SELECT * FROM artifact WHERE run IN (SELECT value FROM json_each(?)) ORDER BY id").all(ids), "run"),
    verdicts: grouped(runs, db.prepare("SELECT * FROM proof_verdict WHERE run IN (SELECT value FROM json_each(?))").all(ids), "run"),
    acceptances: grouped(runs, db.prepare("SELECT * FROM proof_acceptance WHERE run IN (SELECT value FROM json_each(?))").all(ids), "run"),
    runs: grouped(refs, rows, "task_ref"),
    stops: grouped(refs, stops, "task_ref"), stop: grouped(runs, stops, "run"),
    attempts: grouped(runs, db.prepare(reviewAttemptsSql(true)).all(ids), "parent_run"),
    owned: grouped(runs, db.prepare(ownedRunsSql(true)).all(ids), "root"),
    decisions: grouped(refs, db.prepare(`SELECT decision.*, run.task_ref AS member FROM run JOIN decision ON run.id = decision.run
      WHERE run.task_ref IN (SELECT value FROM json_each(?)) ORDER BY decision.id DESC`).all(members), "member"),
    publications: grouped(runs, db.prepare("SELECT * FROM publication WHERE run IN (SELECT value FROM json_each(?))").all(ids), "run"),
    processes: grouped(runs, db.prepare("SELECT * FROM run_process WHERE run IN (SELECT value FROM json_each(?)) ORDER BY id").all(ids), "run"),
    checks: grouped(runs, db.prepare("SELECT run, status, exit_code, suites_json FROM run_check WHERE run IN (SELECT value FROM json_each(?)) AND status IS NOT NULL").all(ids), "run"),
    requests: grouped(runs, db.prepare(`SELECT run, id, requested_by, basis, origin, requested_at FROM review_request
      WHERE run IN (SELECT value FROM json_each(?)) AND consumed_at IS NULL ORDER BY id`).all(ids), "run"),
  } as const;
}

function loadChoices(store: Store, repo: string | null, repos: readonly string[]) {
  const db = store.handle;
  const keys = repos.flatMap(one => [one, quickVerifyKey(one)]);
  const scopes = repo === null ? [INSTALLATION_SCOPE] : [INSTALLATION_SCOPE, repo];
  const phases = (table: "phase_config" | "phase_tier_config" | "phase_tier_alternate") =>
    grouped(scopes, db.prepare(`SELECT * FROM ${table} WHERE scope IN (SELECT value FROM json_each(?))`).all(JSON.stringify(scopes)), "scope");
  const projects = db.prepare(`SELECT repo, actor, at, outcome FROM action_ledger WHERE id IN (
    SELECT MAX(id) FROM action_ledger WHERE task_id IS NULL AND action = ? GROUP BY repo
  ) AND repo IN (SELECT value FROM json_each(?))`).all(PROJECT_LEVEL_ACTION, JSON.stringify(repos));
  return {
    projects: grouped(repos, projects, "repo"),
    commands: grouped(keys, db.prepare("SELECT * FROM verify_command WHERE repo IN (SELECT value FROM json_each(?)) AND revoked_at IS NULL").all(JSON.stringify(keys)), "repo"),
    phases: phases("phase_config"), tiers: phases("phase_tier_config"), alternates: phases("phase_tier_alternate"),
  } as const;
}

// Reviews can refer to a run outside the visible history. Its task reference
// is used only to check lineage. It never joins the attempt picker.
function loadReview(store: Store, tasks: string[], refs: number[], rows: Row[], findings: Row[]) {
  const db = store.handle;
  const runs = rows.map(row => Number(row["id"]));
  const known = new Set(runs);
  const sources = [...new Set(findings.flatMap(f => f["source_run"] == null ? [] : [Number(f["source_run"])]))].filter(id => !known.has(id));
  const other = db.prepare("SELECT * FROM run WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(sources));
  const allRefs = [...refs, ...other.map(row => Number(row["task_ref"]))];
  const references = db.prepare("SELECT * FROM task_ref WHERE backend = ? AND id IN (SELECT value FROM json_each(?))").all(BUILT_IN, JSON.stringify(allRefs));
  const briefs = references.flatMap(row => row["revision_brief_artifact"] == null ? [] : [Number(row["revision_brief_artifact"])]);
  const edges = db.prepare(`SELECT a.id, a.run, a.kind, r.task_ref AS run_task_ref FROM artifact a
    LEFT JOIN run r ON r.id = a.run WHERE a.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(briefs));
  const reviews = db.prepare(`SELECT * FROM build_review WHERE task_id IN (SELECT value FROM json_each(?))
    OR run IN (SELECT value FROM json_each(?)) ORDER BY run`).all(JSON.stringify(tasks), JSON.stringify(runs));
  const reviewed = [...new Set([...runs, ...reviews.map(row => Number(row["run"]))])];
  const passes = db.prepare("SELECT * FROM review_pass WHERE source_run IN (SELECT value FROM json_each(?)) ORDER BY id DESC").all(JSON.stringify(reviewed));
  const blockers = db.prepare(`SELECT * FROM finding WHERE family_root IN (SELECT value FROM json_each(?))
    AND source = 'build-review' AND (tier = 'blocker' OR (tier IS NULL AND severity = 'HIGH')) ORDER BY id ASC`).all(JSON.stringify(tasks));
  const keys = blockers.map(row => Number(row["id"]));
  const ids = JSON.stringify(keys);
  const repos = [...new Set(blockers.flatMap(row => typeof row["repo"] === "string" ? [row["repo"]] : []))];
  // runsFor includes billing fields. Preserve getRun's narrower contract.
  const plain = rows.map(({ spend_billing, spend_microusd, ...run }) => run);
  return {
    byRun: grouped([...runs, ...sources], [...plain, ...other], "id"),
    references: grouped(allRefs, references, "id"), byTask: grouped(tasks, references, "external_id"),
    briefs: grouped(briefs, edges, "id"),
    reviews: grouped(runs, reviews, "run"), reviewsByTask: grouped(tasks, reviews, "task_id"),
    passes: grouped(reviewed, passes, "source_run"),
    blockers: grouped(tasks, blockers, "family_root"),
    occurrences: grouped(keys, db.prepare("SELECT review_key, finding_id, source_run FROM finding_occurrence WHERE finding_id IN (SELECT value FROM json_each(?))").all(ids), "finding_id"),
    closures: grouped(keys, db.prepare(verifiedClosuresSql(true)).all(ids), "finding_id"),
    waivers: grouped(keys, db.prepare(personWaiversSql(true)).all(ids), "finding_id"),
    policies: grouped(repos, db.prepare("SELECT * FROM approval_policy WHERE repo IN (SELECT value FROM json_each(?))").all(JSON.stringify(repos)), "repo"),
  } as const;
}
