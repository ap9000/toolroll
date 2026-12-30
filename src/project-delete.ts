import { setupPrefix } from "./task-setup.js";
/**
 * Deleting a project: everything Toolroll holds for it goes, and
 * nothing else. Its tasks and their versions, runs and their evidence, the
 * checkouts and branches Toolroll made (except incomplete transfers), its chats and threads, flows
 * and cards, subagents, budgets and settings. Never while any of its work is
 * running. The project's own repository, its working copy and every branch
 * Toolroll didn't make stay exactly as they are. The action ledger
 * keeps every entry (its hash chain still verifies) and gains one: who
 * deleted the project and what went.
 *
 * An instance operator does it, with a step-up: Settings → Project (type the
 * project's name, then the password) or `project delete --repo <path> --yes`.
 * There is no undo.
 */
import { existsSync, lstatSync, rmSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { run as execRun, type ExecResult } from "./exec.js";
import { CHECK_RECOVERY_HELD, readCheckRecoveryHoldsForTaskRef } from "./check-recovery-hold.js";
import { defaultWorktreeRoot, safePoolPath, worktreePath, type Runner } from "./worktree.js";
import { quarantined } from "./checkout-hold.js";
import { heldCheckouts } from "./warm-pool.js";
import { teardownGit, refusal } from "./teardown-git.js";
import { projectLeadKey } from "./project-lead.js";
import { BUILT_IN, forgetProjectModels, V149_REPO_TABLES, type Database, type Store } from "./store.js";
import { BRANCH_PREFIXES, isOwnBranch } from "./names.js";

/** The tables whose history is the audit record itself: never touched. */
const KEPT = new Set(["action_ledger", "ledger_seal", "ledger_checkpoint"]);
const OWN_BRANCHES = BRANCH_PREFIXES;

export type ProjectHoldings = {
  tasks: number; versions: number; runs: number; evidence: number; checkouts: number;
  chats: number; flows: number; cards: number; subagents: number; budgets: number; settings: number;
  roadmapItems: number; roadmapEvents: number; roadmapViews: number; roadmapBoards: number; roadmapSchemas: number;
};

export type ProjectDeleteResult =
  | { ok: true; repo: string; removed: ProjectHoldings & { branches: number; rows: number }; left: string[]; ledgerId: number }
  | { ok: false; reason: "running" | "failed" | "recovery-held"; said: string; running?: string[] };

type Doomed = {
  refs: number[]; tasks: string[]; runs: number[]; artifacts: number[]; threads: number[]; turns: number[]; flows: number[]; cards: number[]; subagents: number[];
  roadmapBoards: string[]; roadmapItems: number[]; roadmapEvents: number[]; roadmapViews: string[]; roadmapSchemas: number;
};

const list = (db: Database, sql: string, ...params: unknown[]): unknown[] => db.prepare(sql).all(...params).map(row => Object.values(row)[0]);
const ids = (db: Database, sql: string, ...params: unknown[]): number[] => list(db, sql, ...params).map(Number);
const json = (values: readonly unknown[]) => JSON.stringify(values);
const tableExists = (db: Database, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** The project's rows, by what everything else hangs off. */
function doomed(db: Database, repo: string): Doomed {
  const refs = ids(db, "SELECT id FROM task_ref WHERE repo = ?", repo);
  // A built-in task goes when every version of it is this project's.
  const tasks = list(db, `SELECT DISTINCT external_id FROM task_ref WHERE repo = ? AND backend = ?
    AND external_id NOT IN (SELECT external_id FROM task_ref WHERE backend = ? AND (repo IS NULL OR repo <> ?))`, repo, BUILT_IN, BUILT_IN, repo).map(String);
  const runs = ids(db, "SELECT id FROM run WHERE task_ref IN (SELECT value FROM json_each(?))", json(refs));
  const artifacts = ids(db, "SELECT id FROM artifact WHERE run IN (SELECT value FROM json_each(?))", json(runs));
  // A team conversation's thread is the team's, whatever it talked about.
  const threads = ids(db, `SELECT id FROM lead_thread WHERE ((scope_kind = 'project' AND scope_key = ?) OR (scope_kind = 'task' AND scope_key IN (SELECT value FROM json_each(?))))
    AND id NOT IN (SELECT thread FROM team_conversation WHERE thread IS NOT NULL)`, repo, json(tasks));
  const turns = ids(db, "SELECT id FROM mate_turn WHERE thread IN (SELECT value FROM json_each(?))", json(threads));
  const flows = ids(db, "SELECT id FROM flow WHERE repo = ?", repo);
  const cards = ids(db, "SELECT id FROM flow_card WHERE flow IN (SELECT value FROM json_each(?))", json(flows));
  const subagents = ids(db, "SELECT id FROM subagent WHERE repo = ?", repo);
  const roadmapBoards = tableExists(db, "roadmap_board")
    ? list(db, "SELECT id FROM roadmap_board WHERE repo = ?", repo).map(String)
    : [];
  const roadmapItems = tableExists(db, "roadmap_item")
    ? ids(db, "SELECT id FROM roadmap_item WHERE repo = ? OR board_id IN (SELECT value FROM json_each(?))", repo, json(roadmapBoards))
    : [];
  const roadmapEvents = tableExists(db, "roadmap_event")
    ? ids(db, "SELECT seq FROM roadmap_event WHERE repo = ? OR board_id IN (SELECT value FROM json_each(?)) OR item_id IN (SELECT value FROM json_each(?))", repo, json(roadmapBoards), json(roadmapItems))
    : [];
  const roadmapViews = tableExists(db, "roadmap_view")
    ? list(db, "SELECT id FROM roadmap_view WHERE board_id IN (SELECT value FROM json_each(?)) OR json_extract(spec_json, '$.filter.repo') = ?", json(roadmapBoards), repo).map(String)
    : [];
  let roadmapSchemas = 0;
  if (tableExists(db, "roadmap_board") && roadmapBoards.length > 0) {
    for (const row of db.prepare("SELECT config_json FROM roadmap_board WHERE id IN (SELECT value FROM json_each(?))").all(json(roadmapBoards))) {
      try {
        const cfg = JSON.parse(String(row["config_json"] ?? "{}")) as { schemas?: unknown };
        if (Array.isArray(cfg?.schemas)) roadmapSchemas += cfg.schemas.length;
      } catch { /* malformed board config counts as 0 schemas */ }
    }
  }
  return { refs, tasks, runs, artifacts, threads, turns, flows, cards, subagents, roadmapBoards, roadmapItems, roadmapEvents, roadmapViews, roadmapSchemas };
}

/** A project's settings: one row per thing someone set for it. Its Models rows (phase_config, phase_tier_config,
 * phase_tier_alternate) are settings too, but go only through store.ts forgetProjectModels, which moves their
 * generations and takes the project's results-routing rows with them (MODEL_SETTINGS). */
const SETTINGS: [table: string, column: string][] = [
  ["approval_policy", "repo"], ["verify_command", "repo"], ["worktree_setup", "repo"], ["backend_grant", "repo"], ["publication_grant", "repo"],
  ["intake_grant", "repo"], ["capability", "repo"], ["project_tool", "repo"],
  ["learning_policy", "repo"], ["operating_mode", "repo"], ["project_knowledge", "repo"], ["live_detail_setting", "repo"],
  ["project_decision", "repo"], ["flow_script", "repo"], ["workflow_recipe", "repo"], ["team_lead_project", "project"],
  // Its fallback agents and, on the same row, its paid fallback grant (fallback.ts).
  ["fallback_setting", "repo"],
  // Its Flexible terms (flexible.ts), live and ended: a project added again at the same path starts Secure.
  ["flexible_terms", "repo"],
  ["turbo_project", "repo"],
];

/** The project's Models rows, counted with its settings and deleted by forgetProjectModels only. */
export const MODEL_SETTINGS: readonly [table: string, column: string][] = Object.freeze([["phase_config", "scope"], ["phase_tier_config", "scope"], ["phase_tier_alternate", "scope"]]);
/** The project's settings tables, for the deletion test's inventory. */
export const PROJECT_SETTINGS: readonly [table: string, column: string][] = Object.freeze(SETTINGS.map(one => [...one] as [string, string]));

/** What Toolroll holds for a project, counted. */
export function projectHoldings(store: Store, repo: string): ProjectHoldings {
  const db = store.handle;
  const d = doomed(db, repo);
  const count = (sql: string, ...params: unknown[]) => Number(db.prepare(sql).get(...params)?.["n"] ?? 0);
  const versions = count("SELECT COUNT(DISTINCT external_id) AS n FROM task_ref WHERE repo = ? AND revision_of IS NOT NULL", repo);
  return {
    tasks: count("SELECT COUNT(DISTINCT external_id) AS n FROM task_ref WHERE repo = ?", repo) - versions, versions,
    runs: d.runs.length, evidence: d.artifacts.length,
    checkouts: count("SELECT COUNT(*) AS n FROM worktree WHERE repo = ?", repo),
    chats: d.threads.length, flows: d.flows.length, cards: d.cards.length, subagents: d.subagents.length,
    budgets: count(`SELECT COUNT(*) AS n FROM budget WHERE removed_at IS NULL AND ((scope_kind = 'project' AND scope_key = ?) OR (scope_kind = 'subagent' AND scope_key IN (SELECT CAST(value AS TEXT) FROM json_each(?))))`, repo, json(d.subagents)),
    settings: count("SELECT COUNT(*) AS n FROM installation_fact WHERE key = ?", projectLeadKey(repo))
      + count("SELECT COUNT(*) AS n FROM installation_fact WHERE key >= ? AND key < ?", setupPrefix(repo), setupPrefix(repo)+"g")
      + [...SETTINGS, ...MODEL_SETTINGS].filter(([table]) => tableExists(db, table)).reduce((sum, [table, column]) => sum + count(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, repo), 0),
    roadmapItems: d.roadmapItems.length,
    roadmapEvents: d.roadmapEvents.length,
    roadmapViews: d.roadmapViews.length,
    roadmapBoards: d.roadmapBoards.length,
    roadmapSchemas: d.roadmapSchemas,
  };
}

/** What's in it, in words: "12 tasks, 3 versions, 30 runs, …". Empty kinds are left out. */
export function holdingsWords(held: ProjectHoldings & { branches?: number }): string {
  const parts = [
    plural(held.tasks, "task"), ...(held.versions > 0 ? [plural(held.versions, "version")] : []), plural(held.runs, "run"),
    ...(held.evidence > 0 ? [plural(held.evidence, "evidence file")] : []), ...(held.checkouts > 0 ? [plural(held.checkouts, "checkout")] : []),
    ...(held.branches ? [plural(held.branches, "branch", "branches")] : []), ...(held.chats > 0 ? [plural(held.chats, "chat")] : []),
    ...(held.flows > 0 ? [`${plural(held.flows, "flow")} with ${plural(held.cards, "card")}`] : []), ...(held.subagents > 0 ? [plural(held.subagents, "subagent")] : []),
    ...(held.budgets > 0 ? [plural(held.budgets, "budget")] : []), ...(held.settings > 0 ? [plural(held.settings, "setting")] : []),
    ...(held.roadmapItems > 0 ? [plural(held.roadmapItems, "Roadmap item")] : []),
    ...(held.roadmapEvents > 0 ? [plural(held.roadmapEvents, "Roadmap event")] : []),
    ...(held.roadmapViews > 0 ? [plural(held.roadmapViews, "Roadmap view")] : []),
    ...(held.roadmapBoards > 0 ? [plural(held.roadmapBoards, "Roadmap board")] : []),
    ...(held.roadmapSchemas > 0 ? [plural(held.roadmapSchemas, "Roadmap schema")] : []),
  ];
  return parts.join(", ");
}

/** The project's work that is running right now, in words; empty when none is. */
export function projectRunning(store: Store, repo: string, now: Date): string[] {
  const db = store.handle;
  const d = doomed(db, repo);
  const at = now.toISOString();
  const count = (sql: string, ...params: unknown[]) => Number(db.prepare(sql).get(...params)?.["n"] ?? 0);
  const building = count(`SELECT COUNT(DISTINCT task_ref) AS n FROM claim WHERE released_at IS NULL AND expires_at > ? AND task_ref IN (SELECT value FROM json_each(?))`, at, json(d.refs));
  const chats = count("SELECT COUNT(*) AS n FROM mate_turn WHERE state IN ('queued','running') AND id IN (SELECT value FROM json_each(?))", json(d.turns));
  const steps = count("SELECT COUNT(*) AS n FROM flow_step_run WHERE state = 'running' AND card IN (SELECT value FROM json_each(?))", json(d.cards));
  const calls = count("SELECT COUNT(*) AS n FROM subagent_call WHERE state = 'running' AND subagent IN (SELECT value FROM json_each(?))", json(d.subagents));
  const merges = count(`SELECT COUNT(*) AS n FROM merge_intent WHERE state IN ('claimed','firing') AND publication IN (SELECT id FROM publication WHERE task_ref IN (SELECT value FROM json_each(?)))`, json(d.refs))
    // A person's merge between its last check and GitHub's answer (v145); a row older than 15 minutes is a crash.
    + count("SELECT COUNT(*) AS n FROM merge_in_flight WHERE at > ? AND task_ref IN (SELECT value FROM json_each(?))", new Date(now.getTime() - 15 * 60_000).toISOString(), json(d.refs));
  const checkouts = count("SELECT COUNT(*) AS n FROM worktree WHERE repo = ? AND runner IS NOT NULL AND released_at IS NULL", repo);
  // Flexible threads (flexible-thread.ts): their own repositories, the keep-refs in this project's repository and any
  // agent process are removed with the thread, never by deleting the project under them. A thread still open (or an
  // agent of one whose exit isn't verified yet) holds the project.
  const threads = tableExists(db, "flexible_thread") ? count("SELECT COUNT(*) AS n FROM flexible_thread WHERE repo = ? AND state IN ('preparing', 'ready', 'removing')", repo) : 0;
  const agents = tableExists(db, "flexible_thread_launch")
    ? count("SELECT COUNT(*) AS n FROM flexible_thread_launch WHERE state <> 'exited' AND thread IN (SELECT id FROM flexible_thread WHERE repo = ?)", repo) : 0;
  return [
    ...(projectRecoveryDeletionProblem(store, repo) !== null ? [PROJECT_RECOVERY_DELETE_MESSAGE] : []),
    ...(building > 0 ? [`${plural(building, "task")} ${building === 1 ? "is" : "are"} being built`] : []),
    ...(chats > 0 ? ["a chat is answering"] : []),
    ...(steps > 0 ? ["a flow step is running"] : []),
    ...(calls > 0 ? ["a subagent is working"] : []),
    ...(merges > 0 ? ["a merge is in progress"] : []),
    ...(checkouts > 0 && building === 0 ? [`${plural(checkouts, "checkout")} ${checkouts === 1 ? "is" : "are"} in use`] : []),
    ...(agents > 0 ? ["a Flexible thread's agent is still running"] : []),
    ...(threads > 0 ? [`${plural(threads, "Flexible thread")} ${threads === 1 ? "is" : "are"} still open (remove ${threads === 1 ? "it" : "them"} first)`] : []),
  ];
}

export type GitRunner = (args: readonly string[], cwd: string, beforeRemove?: () => boolean) => Promise<ExecResult>;

/** Whether `path` is inside `root` (not the root itself). */
const inside = (root: string, path: string) => { const rel = relative(resolve(root), resolve(path)); return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel); };

/**
 * Remove the checkouts and branches Toolroll made for the project: only
 * branches named toolroll/… or standing-orders/… that its tasks, runs, checkouts, races or
 * pull requests used, and only checkouts of those branches or ones it
 * recorded. Git itself refuses to delete a branch that is checked out
 * somewhere; that one stays and is said. Nothing else in the repository moves.
 */
async function removeCheckoutsAndBranches(store: Store, repo: string, d: Doomed, git: GitRunner, poolRoot: string | null): Promise<{ checkouts: number; branches: number; left: string[] }> {
  const db = store.handle;
  const recorded = db.prepare("SELECT path, branch FROM worktree WHERE repo = ?").all(repo).map(row => ({ path: String(row["path"]), branch: String(row["branch"]) }));
  // A detached checkout can have lost its lease row. Run paths are evidence
  // for keeping a branch only, never a source of paths to remove.
  const runs = db.prepare("SELECT DISTINCT worktree, branch FROM run WHERE branch IS NOT NULL AND id IN (SELECT value FROM json_each(?))")
    .all(json(d.runs)).map(row => ({ path: row["worktree"], branch: String(row["branch"]) }));
  const named = [
    ...d.tasks.flatMap(id => OWN_BRANCHES.map(prefix => `${prefix}${id}`)), ...recorded.map(row => row.branch),
    ...runs.map(row => row.branch),
    ...list(db, "SELECT DISTINCT head FROM publication WHERE head IS NOT NULL AND task_ref IN (SELECT value FROM json_each(?))", json(d.refs)),
  ].map(String).filter(isOwnBranch);
  const ours = new Set(named);
  const left: string[] = [];
  let checkouts = 0, branches = 0;
  // A transfer can fail before a lease is saved, even with HEAD detached. Keep
  // every branch associated with a held path by Git, our records or its pool
  // location. A note may only veto deletion, never supply a deletion target.
  const held = new Set<string>();
  const protectedBranches = new Set<string>();
  const keep = (path: string, branch: string | null): boolean => {
    if (!held.has(path) && !quarantined(path)) return false;
    if (!held.has(path)) {
      held.add(path);
      left.push(`${existsSync(path) ? "checkout" : "hold for missing checkout"} ${path} because its transfer didn't finish`);
    }
    if (branch !== null && isOwnBranch(branch) && !protectedBranches.has(branch)) {
      protectedBranches.add(branch);
      left.push(`branch ${branch} because its checkout transfer didn't finish`);
    }
    return true;
  };
  const known = [...recorded];
  for (const { path, branch } of runs) if (typeof path === "string" && isAbsolute(path)) known.push({ path, branch });
  for (const row of known) keep(row.path, row.branch);
  // The console can use the default Storage pool without passing an explicit
  // root. Consult it for holds only. A fallback never authorizes a removal.
  const holdRoot = poolRoot ?? defaultWorktreeRoot(store);
  if (holdRoot !== null) {
    for (const row of heldCheckouts(holdRoot)) if (row.repo === repo) keep(row.path, row.branch);
    for (const branch of ours) keep(worktreePath(holdRoot, repo, branch), branch);
  }
  const removeUnregistered = (row: typeof recorded[number]) => {
    if (poolRoot === null || !inside(poolRoot, row.path) || !existsSync(row.path)) return;
    assertProjectRecoveryDeletion(store, repo);
    if (keep(row.path, row.branch)) return;
    if (!safePoolPath(poolRoot, row.path)) {
      left.push(`checkout ${row.path} because its location couldn't be verified`);
      return;
    }
    rmSync(row.path, { recursive: true, force: true });
    checkouts++;
  };
  const probe = existsSync(repo) ? await git(["rev-parse", "--git-dir"], repo) : null;
  if (probe !== null && refusal(probe) !== null) return { checkouts, branches, left: [...left, refusal(probe)!] };
  if (probe?.code !== 0) {
    for (const row of recorded) removeUnregistered(row);
    return { checkouts, branches, left };
  }
  // Every checkout of one of our branches, and every one we recorded, wherever git has it.
  const listed = await git(["worktree", "list", "--porcelain"], repo);
  // Only a successful listing can tell us which recorded paths Git forgot.
  if (listed.code !== 0) return { checkouts, branches, left: [...left, "the remaining checkouts and branches because Git couldn't list them"] };
  const trees: { path: string; branch: string | null }[] = [];
  let current: { path: string; branch: string | null } | null = null;
  for (const line of listed.stdout.split("\n")) {
    if (line.startsWith("worktree ")) { current = { path: line.slice(9), branch: null }; trees.push(current); }
    else if (line.startsWith("branch refs/heads/") && current !== null) current.branch = line.slice(18);
  }
  const main = trees[0]?.path ?? null;
  // A checkout goes only while it's on one of our branches, or on no branch at all (a detached checkout Toolroll
  // made). One we recorded that someone has since switched to a branch of their own is theirs now: it stays, and is said.
  for (const { path, branch } of trees.slice(1)) {
    const recordedHere = recorded.some(row => resolve(row.path) === resolve(path));
    if (!recordedHere && (branch === null || !ours.has(branch))) continue;
    if ((main !== null && resolve(path) === resolve(main)) || keep(path, branch)) continue;
    if (branch !== null && !ours.has(branch)) {
      left.push(`checkout ${path}: it's on ${branch}, not a Toolroll branch, so it was left alone`);
      continue;
    }
    const gone = await git(["worktree", "remove", "--force", path], repo);
    if (gone.code === 0) checkouts++;
    else if (!keep(path, branch)) left.push(`checkout ${path}: ${gone.stderr.trim().split("\n")[0] ?? "git refused"}`);
  }
  for (const row of recorded) {
    if (!trees.some(tree => resolve(tree.path) === resolve(row.path))) removeUnregistered(row);
  }
  // A blanket prune could erase the registration of a missing, held checkout.
  if (held.size === 0) await git(["worktree", "prune"], repo, () => !trees.some(tree => keep(tree.path, tree.branch)));
  // A held checkout with a detached HEAD (a transfer that failed in a pool we can't enumerate) names no branch, so
  // which branch holds its work is unknown: keep every one of the project's branches rather than guess.
  const heldDetached = trees.some(tree => tree.branch === null && keep(tree.path, null));
  const existing = await git(["for-each-ref", "--format=%(refname:short)", ...OWN_BRANCHES.map(prefix => `refs/heads/${prefix}`)], repo);
  if (heldDetached) {
    const kept = existing.code === 0 ? existing.stdout.split("\n").map(one => one.trim()).filter(branch => branch !== "" && ours.has(branch)) : [];
    left.push(`the project's task branches${kept.length > 0 ? ` (${kept.join(", ")})` : ""}, because a checkout whose transfer didn't finish has no branch name`);
    return { checkouts, branches, left };
  }
  for (const branch of existing.code === 0 ? existing.stdout.split("\n").map(one => one.trim()).filter(Boolean) : []) {
    if (!ours.has(branch) || protectedBranches.has(branch)) continue;
    const allowed = () => !(holdRoot !== null && keep(worktreePath(holdRoot, repo, branch), branch))
      && !known.some(row => row.branch === branch && keep(row.path, branch))
      && !trees.some(tree => tree.branch === branch && keep(tree.path, branch));
    const gone = await git(["branch", "-D", "--", branch], repo, allowed);
    if (gone.code === 0) branches++;
    else if (!protectedBranches.has(branch)) left.push(`branch ${branch}: ${gone.stderr.trim().split("\n")[0] ?? "git refused"}`);
  }
  return { checkouts, branches, left };
}

/** Delete the project's rows in one transaction; returns how many rows went. */
function deleteRows(store: Store, repo: string, d: Doomed, now: Date): number {
  const db = store.handle;
  let rows = 0;
  const del = (table: string, where: string, ...params: unknown[]) => {
    if (!tableExists(db, table)) return;
    rows += Number(db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...params).changes);
  };
  const IN = (column: string) => `${column} IN (SELECT value FROM json_each(?))`;
  const R = json(d.runs), T = json(d.refs), K = json(d.tasks), A = json(d.artifacts), H = json(d.threads), U = json(d.turns), F = json(d.flows), C = json(d.cards), M = json(d.subagents);
  const decisions = json(ids(db, `SELECT id FROM decision WHERE ${IN("run")}`, R));
  const publications = json(ids(db, `SELECT id FROM publication WHERE ${IN("task_ref")} OR ${IN("run")}`, T, R));
  const notifications = json(ids(db, `SELECT id FROM notification WHERE project = ? OR ${IN("task_ref")} OR ${IN("source_run")}`, repo, T, R));
  const questions = json(ids(db, `SELECT id FROM subagent_question WHERE ${IN("subagent")} OR ${IN("card")}`, M, C));
  const proposals = json(ids(db, `SELECT id FROM lead_proposal WHERE ${IN("thread")}`, H));
  // A chat message about one of the project's tasks (its turn named it), with its reply. Event ids are text ('m123'),
  // and the same id can be another app's: each is kept whole, as provider:id.
  const conversations = json(list(db, `SELECT provider || ':' || id FROM chat_event WHERE kind = 'message' AND json_extract(payload, '$.about.task') IN (SELECT value FROM json_each(?))`, K));
  // Every app's planned parts about the project's work: a result screenshot, or a message naming one of its tasks or runs.
  const parts = `SELECT provider || ':' || id FROM chat_part WHERE provider || ':' || event IN (SELECT value FROM json_each(?))
    OR json_extract(payload, '$.image.taskId') IN (SELECT value FROM json_each(?)) OR json_extract(payload, '$.image.run') IN (SELECT value FROM json_each(?))`;
  const doomedParts = `provider || ':' || part IN (${parts})`;

  // Chats about the project's work, on every app.
  del("chat_progress", IN("run"), R);
  del("chat_action", `${IN("proposal")} OR ${IN("decision")} OR ${doomedParts}`, proposals, decisions, conversations, K, R);
  del("chat_flow_action", `${IN("card")} OR ${doomedParts}`, C, conversations, K, R);
  del("chat_flow_prompt", IN("card"), C);
  del("chat_flow_choice", `${IN("card")} OR ${doomedParts}`, C, conversations, K, R);
  del("chat_flow_note", IN("card"), C);
  del("chat_question_action", `${IN("question")} OR ${doomedParts}`, questions, conversations, K, R);
  del("chat_question_prompt", IN("question"), questions);
  del("chat_ask_action", `${IN("turn")} OR ${doomedParts}`, U, conversations, K, R);
  del("chat_note_draft", IN("decision"), decisions);
  del("flow_send", IN("card"), C);
  del("chat_decide_action", IN("task_id"), K);
  del("chat_decide_prompt", IN("task_id"), K);
  del("chat_message_ref", `${IN("decision")} OR ${IN("task_id")} OR ${IN("run")} OR project = ? OR ${IN("notification")} OR ${IN("task_ref")}`, decisions, K, R, repo, notifications, T);
  // A typed yes to a Start card (one-step-chat.md C5). Its record goes with its message. Where the message stays (it
  // named no task of this project) but the card's proposal goes, the record is settled instead and forgets the task: a
  // yes still waiting is then answered by Toolroll as one that started nothing, never handed to the lead.
  del("chat_typed_start", `provider || ':' || event IN (SELECT value FROM json_each(?))`, conversations);
  if (tableExists(db, "chat_typed_start")) {
    db.prepare(`UPDATE chat_typed_start SET outcome = 'not-counted', task_id = NULL, finished = COALESCE(finished, ?) WHERE ${IN("proposal")}`).run(now.toISOString(), proposals);
    // A yes that started one of this project's tasks, said in a message that stays: the record forgets the task.
    db.prepare(`UPDATE chat_typed_start SET task_id = NULL WHERE ${IN("task_id")}`).run(K);
  }
  del("chat_part", `provider || ':' || id IN (${parts})`, conversations, K, R);
  del("chat_event", `provider || ':' || id IN (SELECT value FROM json_each(?))`, conversations);
  del("chat_card_task", IN("task_ref"), T);
  del("chat_batch_item", IN("task_ref"), T);
  del("result_shot_sent", IN("run"), R);
  del("push_delivery", IN("notification"), notifications);
  del("notification_actor", IN("notification"), notifications);
  del("notification_delivery", IN("notification"), notifications);
  del("notification", IN("id"), notifications);
  del("chat_focus", IN("task"), K);
  del("team_task_owner", IN("task_ref"), T);
  del("team_mate_session", IN("thread"), H);
  del("installation_fact", "key IN (SELECT 'page-revision:' || id FROM lead_turn_page_ref WHERE repo = ?)", repo);
  del("crew_board", "repo = ?", repo);
  del("installation_fact", "key >= ? AND key < ?", setupPrefix(repo), setupPrefix(repo)+"g");
  del("lead_turn_page_ref", "repo = ?", repo);
  del("lead_turn_evidence", `${IN("turn")} OR ${IN("run")} OR ${IN("task_ref")} OR ${IN("artifact")}`, U, R, T, A);
  del("chat_turn", IN("mate_turn"), U);
  del("lead_ask", IN("turn"), U);
  del("mate_turn", IN("id"), U);
  del("lead_proposal", IN("id"), proposals);
  del("lead_message", IN("thread"), H);
  del("lead_thread", IN("id"), H);

  // Runs and their evidence.
  del("run_decision", `${IN("run")} OR ${IN("decision")}`, R, decisions);
  del("decision_artifact", `${IN("decision")} OR ${IN("artifact")}`, decisions, A);
  del("decision", IN("id"), decisions);
  del("criterion_review", `${IN("reviewer_run")} OR ${IN("source_run")} OR ${IN("artifact")}`, R, R, A);
  del("diff_comment", `${IN("run")} OR ${IN("reviewer_run")} OR ${IN("artifact")}`, R, R, A);
  del("review_request", `${IN("run")} OR ${IN("reviewer_run")}`, R, R);
  del("repair_chain", IN("source_run"), R);
  // What happens to a result after its agent finishes (fleet-schema.ts): a project's own rows, answers first.
  del("finding_answer", "finding IN (SELECT id FROM finding WHERE repo = ?)", repo);
  for (const table of ["finding", "check_repair", "evidence_pair", "failing_first", "provider_capture"]) del(table, "repo = ?", repo);
  for (const table of ["incident", "proof_acceptance", "proof_verdict", "run_process", "run_route", "run_spend", "run_tool", "run_note", "run_stop", "run_checkpoint", "execution_slot"]) del(table, IN("run"), R);
  del("code_map_delivery", IN("run"), R);
  del("code_map_snapshot", IN("run"), R);
  del("knowledge_snapshot", `repo = ? OR ${IN("run")}`, repo, R);
  del("learning_snapshot", `repo = ? OR ${IN("run")}`, repo, R);
  del("learning_capture", `repo = ? OR ${IN("source")} OR ${IN("reviewer")}`, repo, R, R);
  del("learning_event", `repo = ? OR ${IN("run")}`, repo, R);
  del("project_lesson", `repo = ? OR ${IN("source")} OR ${IN("reviewer")}`, repo, R, R);
  del("skill_snapshot", `repo = ? OR ${IN("run")}`, repo, R);
  del("skill_test", `${IN("task_ref")} OR ${IN("source_run")}`, T, R);
  del("merge_blocker", `${IN("publication")} OR ${IN("task_id")}`, publications, K);
  del("merge_intent", IN("publication"), publications);
  del("merge_in_flight", IN("publication"), publications);
  del("deploy_in_flight", IN("task_ref"), T);
  del("publication", IN("id"), publications);
  del("artifact", IN("id"), A);

  // Tasks and their versions. A pending model change names a run, so it goes first.
  del("pending_agent_change", IN("task_ref"), T);
  del("run", IN("id"), R);
  del("plan_revision", IN("task_ref"), T);
  for (const table of ["claim", "hold", "task_steer"]) del(table, IN("task_ref"), T);
  const mirrors = json(list(db, `SELECT local_task_id FROM external_mirror WHERE ${IN("local_task_id")}`, K));
  del("external_intent", IN("mirror"), mirrors);
  del("external_mirror", IN("local_task_id"), mirrors);
  for (const [table, column] of [["scope_approval_vote", "task_id"], ["scope_author", "task_id"], ["plan_authorization", "task_id"], ["tool_seal", "task"], ["mcp_idempotency", "task_id"], ["coordinator_event", "task_id"], ["workflow_preview", "task_id"], ["task_source", "task_id"]] as const) del(table, IN(column), K);
  del("workflow_preview", "repo = ?", repo);
  del("fast_preview", "repo = ?", repo);
  del("coding_handoff_scope", `id IN (SELECT id FROM coding_handoff WHERE json_extract(payload, '$.repo') = ?)`, repo);
  del("coding_handoff", "json_extract(payload, '$.repo') = ?", repo);
  for (const table of ["task_act", "task_replacement", "task_archive", "vanished_charge", "retry_episode", "check_authorization", "route_change"]) del(table, IN("task_ref"), T);
  del("task_ref", IN("id"), T);
  del("task_scope", IN("task_id"), K);
  del("task_edge", `${IN("blocked")} OR ${IN("blocker")}`, K, K);
  del("task", IN("id"), K);

  // Roadmap data scoped to this project (boards, columns, items, labels, deps, comments, task links, events, views, idempotency, quotas, ingest receipts).
  const RB = json(d.roadmapBoards), RI = json(d.roadmapItems), RE = json(d.roadmapEvents), RV = json(d.roadmapViews);
  const reviewRunIds = tableExists(db, "build_review")
    ? list(db, "SELECT CAST(run AS TEXT) FROM build_review WHERE repo = ?", repo).map(String)
    : [];
  const ingestRunIds = json([...new Set([...d.runs.map(String), ...reviewRunIds])]);
  del("roadmap_item_label", IN("item_id"), RI);
  del("roadmap_item_dep", `${IN("src_item_id")} OR ${IN("dst_item_id")}`, RI, RI);
  del("roadmap_item_comment", IN("item_id"), RI);
  del("roadmap_item_task", `${IN("item_id")} OR ${IN("task_id")}`, RI, K);
  del("roadmap_idempotency", `${IN("item_id")} OR ${IN("task_id")}`, RI, K);
  del("roadmap_event", IN("seq"), RE);
  if (tableExists(db, "roadmap_item") && d.roadmapItems.length > 0) {
    db.prepare(`UPDATE roadmap_item SET parent_item_id = NULL WHERE ${IN("parent_item_id")}`).run(RI);
  }
  del("roadmap_item", IN("id"), RI);
  del("roadmap_view", IN("id"), RV);
  del("roadmap_column", IN("board_id"), RB);
  del("roadmap_board", IN("id"), RB);
  del("roadmap_quota_event", "repo = ?", repo);
  del("roadmap_ingest_receipt", IN("source_run_id"), ingestRunIds);

  // Flows, cards and subagents.
  del("flow_trigger_event", `${IN("card")} OR trigger IN (SELECT id FROM flow_trigger WHERE ${IN("flow")})`, C, F);
  del("flow_trigger", IN("flow"), F);
  del("flow_unattended_run", `grant_id IN (SELECT id FROM flow_unattended_grant WHERE ${IN("flow")})`, F);
  del("flow_unattended_grant", IN("flow"), F);
  for (const table of ["flow_card_watcher", "flow_comment", "flow_event", "flow_mail", "flow_step_run", "flow_step_task"]) del(table, IN("card"), C);
  del("subagent_question", IN("id"), questions);
  del("subagent_call", `${IN("subagent")} OR ${IN("card")}`, M, C);
  for (const table of ["subagent_event", "subagent_memory", "subagent_turn"]) del(table, `${IN("subagent")} OR ${IN("card")}`, M, C);
  for (const table of ["subagent_suggestion", "subagent_tool", "subagent_version"]) del(table, IN("subagent"), M);
  del("budget", `(scope_kind = 'project' AND scope_key = ?) OR (scope_kind = 'subagent' AND scope_key IN (SELECT CAST(value AS TEXT) FROM json_each(?)))`, repo, M);
  del("subagent", IN("id"), M);
  del("flow_card", IN("id"), C);
  del("flow", IN("id"), F);

  // Library children cascade from the item, including the search documents whose delete trigger updates FTS.
  del("turbo_step", "repo = ?", repo);
  del("library_item", "repo = ?", repo);
  del("installation_fact", "key = ?", projectLeadKey(repo));
  // Settings, knowledge and the project itself.
  del("operating_mode_event", "mode IN (SELECT id FROM operating_mode WHERE repo = ?)", repo);
  del("installation_fact", "key IN (SELECT 'page-decision:' || source_ref FROM project_decision WHERE repo = ?)", repo);
  del("decision_change", "decision IN (SELECT id FROM project_decision WHERE repo = ?)", repo);
  // Its learning-loops rows (v149), by repo; a check's results, a note's tallies and a merge of its decisions go with
  // the rows they hang off (the deleted runs, notes and decisions), below.
  for (const table of V149_REPO_TABLES) del(table, "repo = ?", repo);
  // Its code map: the pointer before the versions it names.
  del("code_map_current", "repo = ?", repo);
  for (const table of ["code_map_version", "code_map_refresh", "code_map_family"]) del(table, "repo = ?", repo);
  del("memory_sighting", "gap IN (SELECT id FROM memory_gap WHERE repo = ?) OR session IN (SELECT id FROM memory_session WHERE repo = ?)", repo, repo);
  // Pins of a Lead that worked only here (read before its project rows go). A deleted conversation takes its own along.
  del("crew_pin", `lead IN (SELECT lead FROM team_lead_project WHERE project = ?)
    AND lead NOT IN (SELECT lead FROM team_lead_project WHERE project <> ?)`, repo, repo);
  for (const [table, column] of SETTINGS) del(table, `${column} = ?`, repo);
  // Its Models rows and results-routing rows: through the Models counter, so whatever depended on them pauses.
  rows += forgetProjectModels(store, repo, now);
  del("project_mute", "repo = ?", repo);
  for (const table of ["knowledge_change", "project_identity_carry", "project_skill_change", "skill_project_opt_out", "memory_gap", "memory_proposal", "memory_rejection", "memory_session", "memory_search", "mode_rail", "side_spend", "watch_episode", "worktree", "coordinator_proposal", "lead_commitment"]) del(table, "repo = ?", repo);
  // A builder watching the project keeps its lease until it stops; an ended one goes.
  del("watch_lease", "repo = ? AND expires_at <= ?", repo, now.toISOString());
  // Its ended Flexible threads' records (projectRunning refuses while any thread is open): answers, relay calls and grants,
  // turns, launches, levels, threads.
  const flexibleThreads = `thread IN (SELECT id FROM flexible_thread WHERE repo = ? AND state IN ('removed', 'failed'))`;
  del("thread_decision", flexibleThreads, repo);
  del("thread_relay_call", flexibleThreads, repo);
  del("thread_relay_pending", flexibleThreads, repo);
  del("flexible_relay_grant", flexibleThreads, repo);
  del("thread_turn", flexibleThreads, repo);
  del("flexible_turn_said", flexibleThreads, repo);
  del("flexible_thread_launch", flexibleThreads, repo);
  del("flexible_thread_level", flexibleThreads, repo);
  del("flexible_thread", "repo = ? AND state IN ('removed', 'failed')", repo);
  del("project", "path = ?", repo);
  return rows;
}

/**
 * Delete the project. Refuses while any of its work is running (checked
 * again inside the deletion). Its tasks are held first so nothing new
 * starts while the checkouts and branches go.
 */
export async function deleteProject(store: Store, repo: string, options: {
  actor: string; via: "console" | "command line"; now: Date; evidenceRoot: string | null; poolRoot: string | null; git?: GitRunner; runner?: Runner;
}): Promise<ProjectDeleteResult> {
  const rawRunner: Runner = options.runner ?? (options.git === undefined ? execRun :
    (_file, args, execOptions) => options.git!(args, execOptions!.cwd!));
  const hardened = teardownGit((file, args, execOptions) => { assertProjectRecoveryDeletion(store, repo); return rawRunner(file, args, execOptions); });
  const git: GitRunner = async (args, cwd, beforeRemove) => {
    assertProjectRecoveryDeletion(store, repo);
    const result = await hardened(cwd, args, beforeRemove);
    assertProjectRecoveryDeletion(store, repo);
    return result;
  };
  const recovery = projectRecoveryDeletionProblem(store, repo);
  if (recovery !== null) return { ok: false, reason: "recovery-held", said: recovery };
  const running = projectRunning(store, repo, options.now);
  if (running.includes(PROJECT_RECOVERY_DELETE_MESSAGE)) return { ok: false, reason: "recovery-held", said: PROJECT_RECOVERY_DELETE_MESSAGE };
  if (running.length > 0) return { ok: false, reason: "running", said: `Nothing was deleted: ${running.join(", ")}. Stop it, then try again.`, running };
  const db = store.handle;
  const held = projectHoldings(store, repo);
  let d = doomed(db, repo);
  // Nothing new starts while the checkouts go.
  const admission = store.transact(() => {
    const problem = projectRecoveryDeletionProblem(store, repo);
    if (problem !== null) return problem;
    for (const ref of d.refs) {
      db.prepare(`INSERT INTO hold (task_ref, owner_kind, owner_id, reason, until, held_at) VALUES (?, 'operator', ?, 'Its project is being deleted', NULL, ?)
        ON CONFLICT (owner_kind, owner_id) DO NOTHING`).run(ref, `project-delete:${ref}`, options.now.toISOString());
    }
    return null;
  });
  if (admission !== null) return { ok: false, reason: "recovery-held", said: admission };
  const release = () => store.transact(() => { db.prepare("DELETE FROM hold WHERE owner_kind = 'operator' AND owner_id LIKE 'project-delete:%' AND task_ref IN (SELECT value FROM json_each(?))").run(json(d.refs)); });
  let git_: Awaited<ReturnType<typeof removeCheckoutsAndBranches>>;
  try { git_ = await removeCheckoutsAndBranches(store, repo, d, git, options.poolRoot); }
  catch (error) {
    release();
    if (error instanceof RecoveryDeletionHeld) return { ok: false, reason: "recovery-held", said: `${PROJECT_RECOVERY_DELETE_MESSAGE} Earlier deletion steps may already have completed.` };
    return { ok: false, reason: "failed", said: `Nothing was deleted: the checkouts couldn't be removed (${error instanceof Error ? error.message : String(error)}).` };
  }
  let rows = 0, ledgerId = 0;
  try {
    store.transact(() => {
      assertProjectRecoveryDeletion(store, repo);
      const again = projectRunning(store, repo, options.now);
      if (again.length > 0) throw new RunningError(again);
      d = doomed(db, repo);
      // Checked when the deletion commits, so the order of the deletes doesn't matter; what's left dangling is below.
      db.exec("PRAGMA defer_foreign_keys = ON");
      const before = new Set(db.prepare("PRAGMA foreign_key_check").all().map(row => `${String(row["table"])}:${String(row["rowid"])}`));
      // History tables refuse deletes; the project's own history goes with it, and their guards come straight back.
      const guards = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%RAISE(ABORT%' AND sql NOT LIKE '%AFTER%'`).all()
        .map(row => ({ name: String(row["name"]), sql: String(row["sql"]) }))
        .filter(one => ![...KEPT].some(table => new RegExp(`\\bON\\s+${table}\\b`, "i").test(one.sql)));
      for (const guard of guards) db.exec(`DROP TRIGGER "${guard.name}"`);
      rows = deleteRows(store, repo, d, options.now);
      // Anything else that pointed at the project's rows: a pointer that may be empty is emptied (another project's
      // row keeps everything else); a row that can't exist without it goes too. Never the ledger.
      for (let pass = 0; pass < 8; pass++) {
        const dangling = db.prepare("PRAGMA foreign_key_check").all()
          .filter(row => !before.has(`${String(row["table"])}:${String(row["rowid"])}`) && row["rowid"] != null && !KEPT.has(String(row["table"])));
        if (dangling.length === 0) break;
        for (const row of dangling) {
          const table = String(row["table"]);
          const columns = db.prepare(`PRAGMA foreign_key_list("${table}")`).all().filter(key => Number(key["id"]) === Number(row["fkid"])).map(key => String(key["from"]));
          const nullable = columns.length === 1 && db.prepare(`PRAGMA table_info("${table}")`).all().some(column => column["name"] === columns[0] && Number(column["notnull"]) === 0 && Number(column["pk"]) === 0);
          rows += Number(db.prepare(nullable ? `UPDATE "${table}" SET "${columns[0]}" = NULL WHERE rowid = ?` : `DELETE FROM "${table}" WHERE rowid = ?`).run(row["rowid"]).changes);
        }
      }
      for (const guard of guards) db.exec(guard.sql);
      const removed = { ...held, checkouts: git_.checkouts, branches: git_.branches };
      ledgerId = store.recordProjectDeleted(options.actor, repo, holdingsWords(removed) || "nothing", `deleted from the ${options.via}${git_.left.length > 0 ? ` (${plural(git_.left.length, "item")} git kept)` : ""}`, options.now);
    });
  } catch (error) {
    release();
    if (error instanceof RecoveryDeletionHeld) return { ok: false, reason: "recovery-held", said: `${PROJECT_RECOVERY_DELETE_MESSAGE} Earlier deletion steps may already have completed; project records were kept.` };
    if (error instanceof RunningError) return { ok: false, reason: "running", said: `Nothing was deleted: ${error.running.join(", ")}. Stop it, then try again.`, running: error.running };
    return { ok: false, reason: "failed", said: `Nothing was deleted from the database: ${error instanceof Error ? error.message : String(error)}.` };
  }
  // The runs' evidence files, each in its own folder named for the run.
  if (options.evidenceRoot !== null) {
    for (const runId of d.runs) {
      const folder = resolve(options.evidenceRoot, String(runId));
      const problem = projectRecoveryDeletionProblem(store, repo);
      if (problem !== null) return { ok: false, reason: "recovery-held", said: `${problem} Project records were deleted; remaining evidence was kept.` };
      try { if (lstatSync(folder).isDirectory() && inside(options.evidenceRoot, folder)) rmSync(folder, { recursive: true, force: true }); }
      catch { /* never written, or already gone */ }
    }
  }
  return { ok: true, repo, removed: { ...held, checkouts: git_.checkouts, branches: git_.branches, rows }, left: git_.left, ledgerId };
}

class RunningError extends Error {
  constructor(readonly running: string[]) { super(running.join(", ")); }
}

export const PROJECT_RECOVERY_DELETE_MESSAGE = "Project deletion is on hold after recovery. Earlier check execution is unverified.";
/** Admission denial from actual recorded project scope and internally resolved families, not a native stop proof. */
export function projectRecoveryDeletionProblem(store: Store, repo: string): string | null {
  const db = store.handle;
  if (db.prepare("SELECT 1 FROM action_ledger WHERE action = ? LIMIT 1").get(CHECK_RECOVERY_HELD) === undefined) return null;
  // Immutable project scope remains relevant after mutable run/task bindings move or rows are deleted.
  const recorded = db.prepare(`SELECT 1 FROM action_ledger h WHERE h.action = ? AND (h.repo = ? OR EXISTS
    (SELECT 1 FROM action_ledger q WHERE q.id=CAST(h.outcome AS INTEGER) AND CAST(q.id AS TEXT)=h.outcome AND q.repo = ?)) LIMIT 1`)
    .get(CHECK_RECOVERY_HELD, repo, repo);
  if (recorded !== undefined) return PROJECT_RECOVERY_DELETE_MESSAGE;
  const covered = new Set<number>();
  for (const row of db.prepare("SELECT id FROM task_ref WHERE repo = ?").all(repo)) {
    const ref = Number(row["id"]); if (covered.has(ref)) continue;
    const evidence = readCheckRecoveryHoldsForTaskRef(store, ref);
    if (evidence.kind !== "no-evidence") return PROJECT_RECOVERY_DELETE_MESSAGE;
    for (const member of evidence.familyRefs) covered.add(member);
  }
  return null;
}
class RecoveryDeletionHeld extends Error { constructor() { super(PROJECT_RECOVERY_DELETE_MESSAGE); } }
function assertProjectRecoveryDeletion(store: Store, repo: string): void {
  if (projectRecoveryDeletionProblem(store, repo) !== null) throw new RecoveryDeletionHeld();
}
