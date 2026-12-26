// Deployment uses a real passing project check and the lead/user's decision
// about that exact result. It never schedules or depends on a model reviewer.
/**
 * @param {unknown} store
 * @param {{ runId: number, head: string, evidenceRoot: string, now: Date, releaseFlow?: boolean, nightlyRefreshed?: boolean }} candidate
 * @param {{ assignmentOf?: unknown, verificationEvidence?: unknown, installedScope?: unknown, installedNightly?: unknown, installedStanding?: { candidateReviewStanding?: unknown, reviewStandingBlockers?: unknown } | null }} installed the installed runtime's readers; one without the nightly hold has no installedNightly
 */
export function deploymentCandidate(store, { runId, head, evidenceRoot, now, releaseFlow = false, nightlyRefreshed = false }, { assignmentOf, verificationEvidence, installedScope, installedNightly, installedStanding = null }) {
  const requireFact = (value, message) => { if (!value) throw Error(message); };
  const run = store.getRun(runId);
  const ref = run ? store.refById(run.taskRef) : null;
  const scope = ref ? store.getScope(ref.externalId) : null;
  // `task regate` reruns the approved check on the last built commit and
  // records no-change. It is a candidate only for that same commit; its own
  // receipt and completion are held to the checks below like any build. A
  // prepared candidate's build records a commit of its own with exactly the
  // candidate's tree; its rerun under the same signed scope is that check again.
  const built = run ? store.runsFor(run.taskRef).find(one => one.id < runId && one.role === 'builder' && one.outcome === 'built') : undefined;
  const regated = run?.outcome === 'no-change' && built?.headRevision === head &&
    (scope?.candidate === head || ((scope?.candidate ?? null) !== null && built.scopeDigest === run.scopeDigest));
  // Main already held the approved commit. With no earlier build, only the coordinator's fresh proof qualifies it.
  const checkedMain = built === undefined && run?.outcome === 'no-change' && run.baseRevision === head &&
    scope?.candidate === head && scope.approvedDigest === scope.digest && run.scopeDigest === scope.digest &&
    scope.releaseCheck?.purpose === 'main-release';
  requireFact(run?.role === 'builder' && (run.outcome === 'built' || regated || checkedMain) && run.headRevision === head,
    `Run ${runId} is not a built candidate at ${head.slice(0, 7)}.`);
  if (checkedMain) {
    const problem = mainReleaseProofProblem(store, ref.externalId, scope, now);
    requireFact(problem === null, `This release can't deploy: ${problem}.`);
  }
  requireFact(scope && scope.approvedDigest === scope.digest && scope.digest === run.scopeDigest,
    "The run's signed scope is no longer the approved one.");
  // A put-away task (v145, docs/plans/task-tidy.md) deploys nothing, read from the plane itself: a database from before
  // put-away has no such table, and nothing in it is put away.
  const archiveTable = store.handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_archive'").get();
  requireFact(archiveTable === undefined || store.handle.prepare("SELECT 1 FROM task_archive WHERE task_ref = ?").get(run.taskRef) === undefined,
    "This task is put away. Restore it before deploying.");
  // The same gate as the installed deploy-gate.ts, read from the plane even when its runtime predates this rule.
  // A person's approval during CI must not let a direct deployment bypass the coordinator's wait.
  const ci = store.handle.prepare("SELECT action FROM action_ledger WHERE task_id = ? AND action IN (?, ?) ORDER BY id DESC LIMIT 1")
    .get(ref.externalId, "release asked while CI runs", "release approval CI passed");
  requireFact(ci?.action !== "release asked while CI runs", "This release still waits for GitHub CI. Resume it with `toolroll release`.");
  // Only a person's approval deploys (docs/plans/approval-policy.md §1.7): the ceremony or a paired-chat tap, with a
  // person's proof recorded for these exact words — never the lead, a mode, a flow or a schedule. Every phase, resumed
  // ones included, proves the candidate through here. The answer comes from the INSTALLED runtime's scope.js when it
  // has one, else from the plane's own records read here; never from the candidate being deployed, which would decide
  // its own authorization.
  // One approval per release (docs/plans/release-once.md): a task that belongs to a release authority deploys only
  // while the live-release predicate accepts it, read by the INSTALLED runtime; one too old to read release authority
  // refuses every such task rather than reinterpret what it can't read. The predicate proves the anchor's person
  // approval; a carried commit's own seal is never a person's.
  const release = typeof installedScope?.liveReleaseOf === 'function'
    ? installedScope.liveReleaseOf(store, ref.externalId, 'deploy', now)
    : releaseFromRecords(store, ref.externalId);
  requireFact(release?.applies === false || release?.ok === true, `This release can't deploy: ${release?.why ?? 'its release record cannot be read'}.`);
  const approvedTask = release?.applies === true ? release.authority.anchorTask : ref.externalId;
  // GitHub's nightly lane debt (docs/plans/evals-nightly.md, part A2) holds every deploy of the project, a person's
  // approval or not, unless this exact candidate holds a fresh exemption. Read by the INSTALLED runtime; one too old to
  // read the debt refuses while any is open rather than reinterpret what it can't read. An exemption counts only after
  // THIS deployment re-read it (`nightlyRefreshed`: the installed runtime's refreshNightlyForDeploy ran just now);
  // otherwise every open failure holds, exemption or not (Codex round 2, finding 3).
  const nightly = typeof installedNightly?.nightlyDebtHold === 'function'
    ? installedNightly.nightlyDebtHold(store, { repo: ref.repo, taskId: nightlyRefreshed === true ? ref.externalId : null, candidate: scope.candidate ?? head, phase: 'deploy', release: release?.applies === true, now })
    : nightlyDebtFromRecords(store, ref.repo);
  requireFact(nightly === null, nightly?.why);
  // A release's own automatic approval (docs/plans/auto-approve-green.md) stands only inside `toolroll release`: the
  // deploy it reserved (--operation, whose secret this run proves before staging anything), read by the INSTALLED
  // runtime. A direct deploy, or a runtime too old to read it, needs a person's approval.
  const person = releaseFlow === true && release?.applies === true && typeof installedScope?.releaseApprovalOf === 'function'
    ? installedScope.releaseApprovalOf(store, approvedTask, now)
    : typeof installedScope?.personApprovalOf === 'function'
    ? installedScope.personApprovalOf(store, approvedTask)
    : personApprovalFromRecords(store, approvedTask);
  requireFact(person?.ok === true, `A person has to approve this candidate's scope: ${person?.why ?? 'its approval cannot be read'}.`);
  const evidence = verificationEvidence(store, evidenceRoot, runId);
  requireFact(evidence.ok && evidence.bytes, `Native check unavailable: ${evidence.problem ?? 'no receipt'}.`);
  const gate = JSON.parse(evidence.bytes);
  // A release check's coverage (receipt version 3): partial or identity-removed never deploys, whatever the exit.
  requireFact(gate.coverage === undefined || gate.coverage === 'full' || gate.coverage === 'composed' || gate.coverage === 'deploy', `The release check didn't cover this candidate (${gate.coverage}).`);
  // A deploy check (docs/plans/release-from-main.md, part C) deploys only a release from main whose approved commit the
  // release coordinator proved after the approval (src/release-main-proof.ts), read from the plane's own records.
  if (gate.coverage === 'deploy') {
    const problem = mainReleaseProofProblem(store, ref.externalId, scope, now);
    requireFact(problem === null, `This candidate passed only the deploy check, which deploys a release from main alone: ${problem}.`);
  }
  const live = store.liveVerifyCommand(ref.repo);
  requireFact(gate.run === runId && gate.head === head && gate.scopeDigest === scope.digest &&
    gate.result?.ran === true && gate.result.exitCode === 0 && live && gate.command.command === live.command,
    'The native check did not pass this candidate under the currently approved command.');
  const assignment = assignmentOf(store, ref.externalId, now,
    { principal: 'operator', repos: null, includeUnplaced: true }, evidenceRoot);
  requireFact(assignment?.state === 'complete' && assignment.receipt?.runId === runId &&
    assignment.receipt.head === head && assignment.receipt.scopeDigest === scope.digest &&
    assignment.completion?.digest === assignment.receipt.digest,
    'The lead or user has not marked this exact result complete.');
  // The same readiness guard as task complete, read now: a failed or missing required check, an unresolved
  // requirement, an unresolved HIGH finding, or any candidate review standing failure refuses.
  const blockers = assignment.readiness?.blockers;
  requireFact(Array.isArray(blockers), 'The result\'s readiness could not be read.');
  requireFact(blockers.length === 0, `This result isn't ready to deploy: ${blockers.map(one => one.message).join(' ')}`);
  if (typeof installedStanding?.candidateReviewStanding === 'function' && typeof installedStanding?.reviewStandingBlockers === 'function') {
    const standing = installedStanding.candidateReviewStanding(store, runId, head, scope.digest);
    const standingBlockers = installedStanding.reviewStandingBlockers(standing, { report: false });
    requireFact(standingBlockers.length === 0, `This result isn't ready to deploy: ${standingBlockers.map(one => one.message).join(' ')}`);
  } else {
    const fallbackStanding = reviewStandingFromRecords(store, runId, ref.externalId);
    requireFact(fallbackStanding.ok, fallbackStanding.why);
  }
  // The proofs above only read: every phase proves the candidate on a read-only handle. The reservation against being
  // put away (v145) is its own write, reserveDeployment, which the deployment makes on a writable handle right after.
  return { taskId: ref.externalId, taskRef: run.taskRef, runId, repo: ref.repo, scopeDigest: scope.digest, approvedBy: person.by,
    completion: assignment.completion, gateDigest: evidence.digest,
    proofVerdict: store.proofVerdictFor(runId)?.verdict ?? null,
    acceptance: store.proofAcceptance(runId), criteria: scope.acceptance.length,
    worktree: run.worktree, gate };
}

/**
 * Reserve a proven candidate against being put away (v145, docs/plans/task-tidy.md): the put-away check and the
 * `deploy_in_flight` upsert in one write transaction, held 30 minutes and refreshed by every phase that proves the
 * candidate again, so a put away during the swap waits for the deployment. Idempotent (one row per task). Needs a
 * writable store; deploymentCandidate's proofs never write. A plane from before put-away (no task_archive) has nothing
 * to reserve against and is skipped; one with task_archive but no deploy_in_flight is refused rather than guessed at.
 */
export function reserveDeployment(store, { runId, taskRef, now }) {
  const requireFact = (value, message) => { if (!value) throw Error(message); };
  requireFact(Number.isInteger(runId) && Number.isInteger(taskRef) && now instanceof Date && !Number.isNaN(now.getTime()),
    "The deployment's reservation needs its run, task and time.");
  const db = store.handle;
  const table = name => db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  if (!table("task_archive")) return { reserved: false };
  requireFact(table("deploy_in_flight"), "This plane can put tasks away but has no deployment reservations; update Toolroll first.");
  const reserve = () => {
    requireFact(store.getRun(runId)?.taskRef === taskRef, `Run ${runId} no longer belongs to the task being deployed.`);
    requireFact(db.prepare("SELECT 1 AS hit FROM task_archive WHERE task_ref = ?").get(taskRef) === undefined, "This task is put away. Restore it before deploying.");
    db.prepare("INSERT OR REPLACE INTO deploy_in_flight (task_ref, run, at) VALUES (?, ?, ?)").run(taskRef, runId, now.toISOString());
  };
  if (typeof store.transact === 'function') store.transact(reserve);
  else {
    db.exec("BEGIN IMMEDIATE");
    try { reserve(); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  return { reserved: true };
}

/**
 * The deployment's reservation on its own short-lived writable handle (the proofs ran on a read-only one): open, reserve,
 * close. A handle that can't be opened, or a write that fails, refuses the deployment — the reservation is never skipped.
 * open() returns a node:sqlite database; storeOf(db) wraps it in the installed runtime's Store.
 */
export function reserveOnWritable(open, storeOf, { runId, taskRef, now }) {
  let db;
  try { db = open(); }
  catch (error) { throw Error(`The deployment can't reserve this task against being put away: the plane's database didn't open for writing (${error?.message ?? error}).`); }
  try { return reserveDeployment(storeOf(db), { runId, taskRef, now }); }
  catch (error) {
    if (/^(This task is put away|Run \d+ no longer belongs|This plane can put tasks away)/.test(String(error?.message))) throw error;
    throw Error(`The deployment can't reserve this task against being put away: ${error?.message ?? error}`);
  }
  finally { db.close(); }
}

/**
 * For an installed runtime that predates release authority (src/scope.ts liveReleaseOf): a task the plane's records
 * tie to a release authority is refused with "update Toolroll first"; any other task isn't a release's.
 */
function releaseFromRecords(store, taskId) {
  const db = store.handle;
  const table = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'release_authority'").get();
  if (table === undefined) return { applies: false };
  const belongs = db.prepare("SELECT 1 AS hit FROM release_authority WHERE anchor_task = ? UNION ALL SELECT 1 FROM release_carry WHERE task_id = ? LIMIT 1").get(taskId, taskId);
  return belongs === undefined ? { applies: false } : { applies: true, ok: false, why: 'it belongs to a release this Toolroll can\'t read; update Toolroll first' };
}

/**
 * For an installed runtime that predates GitHub's nightly debt (src/nightly-github.ts): an open lane failure on record
 * for the project refuses with "update Toolroll first"; none (or no such table) holds nothing.
 */
function nightlyDebtFromRecords(store, repo) {
  const db = store.handle;
  const table = db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'nightly_lane_failure'").get();
  if (table === undefined) return null;
  const open = db.prepare("SELECT 1 AS hit FROM nightly_lane_failure WHERE repo = ? AND cleared_at IS NULL LIMIT 1").get(repo);
  return open === undefined ? null : { why: "GitHub's nightly has an open lane failure this Toolroll can't read; update Toolroll first" };
}

/**
 * For an installed runtime that predates candidate-scoped review standing (`src/findings.ts candidateReviewStanding`,
 * schema v212): fail closed on any v212+ database (`review_pass` exists — require updated standing readers), and on
 * pre-v212 databases fail closed if the candidate or its lineage carries any failed/pending/sent-back/HIGH review
 * record or `build-review` HIGH finding that an older runtime can't verify. Clean pre-v212 candidates may deploy.
 */
function reviewStandingFromRecords(store, runId, taskId) {
  const db = store.handle;
  const hasTable = name => db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  if (hasTable('review_pass')) {
    return { ok: false, why: "This runtime can't read the candidate's review standing; update Toolroll before deploying." };
  }
  const lineage = [taskId];
  const seen = new Set(lineage);
  const hasRevisionOf = db.prepare("SELECT 1 AS hit FROM pragma_table_info('task_ref') WHERE name = 'revision_of'").get() !== undefined;
  if (hasRevisionOf) {
    let at = taskId;
    for (let depth = 0; depth < 64; depth++) {
      const row = db.prepare("SELECT revision_of FROM task_ref WHERE external_id = ? AND revision_of IS NOT NULL LIMIT 1").get(at);
      const parent = row?.revision_of == null ? null : String(row.revision_of);
      if (parent === null || seen.has(parent)) break;
      seen.add(parent);
      lineage.push(parent);
      at = parent;
    }
  }
  const placeholders = lineage.map(() => '?').join(',');
  if (hasTable('build_review')) {
    const reviews = db.prepare(
      `SELECT run, state, findings_json, sent_back_as FROM build_review WHERE run = ? OR (task_id IN (${placeholders}) AND run <= ?)`,
    ).all(runId, ...lineage, runId);
    for (const row of reviews) {
      const revRun = Number(row.run);
      const state = String(row.state ?? '');
      if (revRun === runId && (state !== 'reviewed' || row.sent_back_as != null)) {
        return { ok: false, why: "This result's automatic review did not pass." };
      }
      if (state === 'reviewed' && row.findings_json != null) {
        let parsed;
        try { parsed = JSON.parse(String(row.findings_json)); } catch {
          return { ok: false, why: "This candidate's saved review findings couldn't be read; update Toolroll before deploying." };
        }
        const items = Array.isArray(parsed?.findings) ? parsed.findings : null;
        if (items === null) {
          return { ok: false, why: "This candidate's saved review findings couldn't be read; update Toolroll before deploying." };
        }
        if (items.some(one => one && one.severity === 'HIGH')) {
          return { ok: false, why: "This candidate has review findings this runtime can't verify; update Toolroll before deploying." };
        }
      }
    }
  }
  if (hasTable('finding')) {
    const hasFamilyRoot = db.prepare("SELECT 1 AS hit FROM pragma_table_info('finding') WHERE name = 'family_root'").get() !== undefined;
    const sql = hasFamilyRoot
      ? `SELECT 1 AS hit FROM finding WHERE source = 'build-review' AND severity = 'HIGH' AND (task_id IN (${placeholders}) OR family_root IN (${placeholders})) LIMIT 1`
      : `SELECT 1 AS hit FROM finding WHERE source = 'build-review' AND severity = 'HIGH' AND task_id IN (${placeholders}) LIMIT 1`;
    const params = hasFamilyRoot ? [...lineage, ...lineage] : lineage;
    if (db.prepare(sql).get(...params) !== undefined) {
      return { ok: false, why: "This candidate has review findings this runtime can't verify; update Toolroll before deploying." };
    }
  }
  return { ok: true };
}

/** The proofs a person gives (src/person-proof.ts), for a plane whose installed runtime predates personApprovalOf. */
const PERSON_PROOFS = new Set(['password-now', 'sso-now', 'fresh-password', 'fresh-sso', 'session', 'cli-login', 'chat', 'passkey']);

/** A proof row's detail, either form (src/scope.ts proofDetailOf). */
function proofDigestOf(detail) {
  if (typeof detail !== 'string') return null;
  if (detail.startsWith('{')) {
    try {
      const parsed = JSON.parse(detail);
      return parsed !== null && typeof parsed === 'object' && parsed.v === 1 && typeof parsed.at === 'string' && !Number.isNaN(Date.parse(parsed.at))
        && typeof parsed.digest === 'string' && parsed.digest !== '' ? parsed.digest : null;
    } catch { return null; }
  }
  const parts = detail.split(' · ');
  if (parts.length !== 3 || !parts[2].startsWith('digest ') || !/^generation \d+$/.test(parts[1]) || Number.isNaN(Date.parse(parts[0]))) return null;
  return parts[2].slice('digest '.length);
}

/**
 * Whether a person approved this task as it stands, read straight from the plane's records (src/scope.ts
 * personApprovalOf, for an installed runtime too old to export it): the ceremony or a chat tap on the current digest,
 * with that approver's newest proof row for those bytes a person's. Anything else — a mode, a flow, a schedule, the
 * lead, no proof — is refused.
 */
function personApprovalFromRecords(store, taskId) {
  const scope = store.getScope(taskId);
  if (!scope || scope.approvedAt == null || scope.approvedBy == null || scope.approvedDigest == null) return { ok: false, why: 'not approved yet' };
  if (scope.approvedDigest !== scope.digest) return { ok: false, why: 'the approval is for different scope text' };
  const basis = scope.approvalBasis ?? null;
  if (basis === 'lead') return { ok: false, why: 'approved by the lead, not by a person' };
  if (basis !== 'password' && basis !== 'chat') return { ok: false, why: `approved by ${basis ?? 'an unknown road'}, not by a person` };
  // The acts recorded at the seal's own instant (src/scope.ts sealOriginOf): a machine's proof or the lead's act there
  // makes it a machine's seal, whatever else is on record; an older proof never vouches for a later seal.
  const rows = store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = ? AND action = 'approval proved' AND actor = ? AND at = ? ORDER BY id DESC")
    .all(taskId, scope.approvedBy, scope.approvedAt);
  // A plane from before lead tokens has no task_act table (it came with them, store.ts LEAD_QUIET_SCHEMA): no lead
  // could have approved there. The proof rows above still have to show a person's yes.
  const hasActs = store.handle.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'task_act'").get() !== undefined;
  const leadAct = hasActs && store.handle.prepare(`SELECT 1 AS hit FROM task_act a JOIN task_ref r ON r.id = a.task_ref AND r.backend = 'built-in'
      WHERE r.external_id = ? AND a.act = 'approved' AND a.lead = 1 AND a.account = ? AND a.at = ?`).get(taskId, scope.approvedBy, scope.approvedAt) !== undefined;
  const machine = rows.filter(row => !PERSON_PROOFS.has(String(row.outcome)));
  if (leadAct || machine.length > 0) return { ok: false, why: leadAct || machine.some(row => row.outcome === 'lead-token') ? 'approved by the lead, not by a person' : 'approved with a machine credential, not by a person' };
  const proof = rows.find(row => proofDigestOf(row.detail) === scope.approvedDigest);
  if (proof === undefined) return { ok: false, why: 'no record shows a person approved these exact words; approve it again' };
  return { ok: true, by: scope.approvedBy, at: scope.approvedAt, method: String(proof.outcome) };
}

/**
 * The same rule as src/release-main-proof.ts mainReleaseProofProblem (a failed re-proof refuses; a proof stands 30
 * minutes), read here from the plane's records with the
 * installed runtime's store: why a deploy check can't deploy this task, or null. A scope that isn't a sealed release
 * from main (an installed runtime too old to read one reads none) refuses.
 */
export function mainReleaseProofProblem(store, taskId, scope, now) {
  const purpose = scope?.releaseCheck ?? null;
  if (purpose === null || purpose.purpose !== 'main-release') return 'only a release from main deploys on the deploy check';
  if (typeof scope.approvedAt !== 'string') return "the release isn't approved";
  const row = store.handle.prepare('SELECT at, action, detail FROM action_ledger WHERE task_id = ? AND action IN (?, ?) ORDER BY id DESC LIMIT 1').get(taskId, 'main release proved', 'main release proof failed');
  if (row === undefined) return "the release commit's proof isn't recorded: run `toolroll release` to prove it";
  // A failed re-proof makes every earlier proof unusable; a proof stands 30 minutes (src/release-main-proof.ts).
  if (row.action === 'main release proof failed') return `the release commit's last proof failed (${String(row.detail ?? 'no reason kept')})`;
  const provedAt = Date.parse(String(row.at)), approvedAt = Date.parse(scope.approvedAt);
  if (!Number.isFinite(provedAt)) return "the release commit's proof date can't be read";
  if (!Number.isFinite(approvedAt)) return "the release approval date can't be read";
  const age = now instanceof Date ? now.getTime() - provedAt : Number.NaN;
  if (!(age >= 0 && age < 30 * 60_000)) return "the release commit's proof is older than 30 minutes: run `toolroll release` to prove it again";
  const unreadable = "the release commit's proof can't be read";
  let facts;
  try { facts = JSON.parse(String(row.detail)); } catch { return unreadable; }
  if (typeof facts !== 'object' || facts === null || Array.isArray(facts)) return unreadable;
  if (provedAt < approvedAt) return "the release commit wasn't proven since it was approved: run `toolroll release` to prove it";
  if (facts.sha !== purpose.approvedSha || facts.sha !== scope.candidate || facts.tree !== purpose.approvedTree || facts.pr !== purpose.pr || facts.branch !== purpose.branch) return 'the recorded proof names another release commit than the one approved';
  return null;
}
