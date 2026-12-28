/**
 * For you's groups: linked tasks as one item, headed by the one thing that unblocks them. Approved work can sit behind
 * a plan nobody has approved, so the head is the earliest task that needs this person and holds up others.
 *
 * Grouping, order, counts and sentences are all decided here, once, for every surface. Display only: nothing here
 * approves, links, unlinks or starts anything, and dispatch never reads it.
 *
 * Access: a task outside the reader's projects never becomes a group or a row, and is only ever called "a task in
 * another project". It reads two statements beyond the Work list's own, whatever the number of tasks, and one when
 * nothing waits.
 */
import { oneLineOf } from "./plain-words.js";
import { unmetEdgeSql, type Store } from "./store.js";
import type { WorkSummaryAccess } from "./work-summary.js";
import type { WorkStateRow } from "./work-index.js";
import { taskLinkOf } from "./task-link.js";

type ForYouKind = "approve" | "answer" | "failed" | "review" | "other";
/** Words with an optional link: joined, they are the whole sentence. */
export type LinkedWords = { text: string; href: string | null }[];
export type ForYouRow = { id: string; title: string; href: string; line: string };
export type ForYouGroup = {
  seen?: boolean;
  /** The head task's family, as every Work row names it. */
  id: string; title: string; href: string; project: string | null;
  /** When the head began waiting on this person. */
  at: string;
  kind: ForYouKind;
  /** Null when nothing waits on the head (it only waits its own turn). */
  sentence: string | null;
  action: { label: string; href: string };
  /** What the head itself waits for, while no one is needed there: "Offerings and checkout, building". */
  before: { line: string; href: string | null; working: boolean } | null;
  waiting: {
    count: number; approved: number;
    /** Whether the list starts open. */
    open: boolean;
    /** The row that opens and closes the list, in each state; null for one task, which is simply shown. */
    labels: { open: string; closed: string } | null;
    /** Show this many, then "See all 11" for the rest. */
    first: number; seeAll: string | null;
    rows: ForYouRow[];
    /** Past the rows carried here. */
    more: { label: string; href: string } | null;
  } | null;
};
export type ForYouView = {
  /** Items for the tab's number: a group is one. */
  count: number;
  labels: { first: string; other: string };
  groups: ForYouGroup[];
  /** Work rows a group already shows: a client that draws the groups leaves these out of its own list. */
  grouped: string[];
};

type Group = Omit<ForYouGroup, "project"> & { repo: string | null; grouped: string[]; promoted: boolean };
export type ForYou = { groups: Group[];
  /** Every group's head, in order; `groups` draws the first of them. */
  heads: Head[];
  /** What each waiting task waits for, by family. */
  waits: Map<string, LinkedWords>;
  /** By project: how many items the grouped count differs from the Needs you rows by. */
  delta: Map<string | null, number> };

/** The waiting list starts open up to this many. */
const OPEN_MAX = 4;
const FIRST_ROWS = 5;
const ROWS_MAX = 20;
/** Of each project, so its number is the same on its own screen as in every other. */
const GROUPS_MAX = 20;
/** Past this many links nothing is grouped: with some left out, a group could promise work that something else holds. */
const EDGES_MAX = 4_000;
const HIDDEN = "a task in another project";

/** The unmet links of the tasks this person may see and hasn't put away. */
const EDGES = `SELECT e.blocked,e.blocker,e.until_landed landed,d.id blocked_ref,d.repo blocked_repo,r.id blocker_ref,r.repo,b.title,b.state
  FROM task_edge e JOIN task t ON t.id=e.blocked AND t.state='queued' JOIN task b ON b.id=e.blocker
  JOIN task_ref d ON d.backend='built-in' AND d.external_id=e.blocked
  LEFT JOIN task_ref r ON r.backend='built-in' AND r.external_id=e.blocker
  WHERE CASE WHEN d.repo IS NULL THEN $unplaced ELSE $all OR d.repo IN (SELECT value FROM json_each($repos)) END
    AND NOT EXISTS(SELECT 1 FROM task_archive away WHERE away.task_ref=d.id) AND ${unmetEdgeSql("e", "b")} LIMIT ${EDGES_MAX + 1}`;
const TITLES = "SELECT t.id,root.title FROM json_each($ids) one JOIN task t ON t.id=one.key JOIN task root ON root.id=one.value";

const HEADS: Readonly<Record<string, ForYouKind>> = {
  "needs-approval": "approve", "waiting-decision": "answer", "ready-to-check": "review",
  failed: "failed", "waiting-incident": "failed", "plan-stopped": "failed", "planning-stopped": "failed", "vanished-run": "failed",
};
/** Asks one act answers for many tasks: Work already shows each once, with its own list. Only one of those tasks reads
 * as needing a person, but every one of them waits for that act. */
const SHARED = new Set(["signed-out", "no-worker-online", "no-worker-registered", "storage-blocked"]);
const ACTION: Readonly<Record<ForYouKind, string>> = { approve: "Review plan", answer: "Answer", failed: "Review failure", review: "Open result", other: "Open task" };
const STANDING: Readonly<Record<WorkStateRow["standing"], string>> = { ready: "Approved", approved: "Approved", approval: "Needs approval", unready: "Plan isn't ready", plan: "No plan yet" };

/** One thing a task waits for. */
type Wait = { /** Null: a task this person can't see. */ name: string | null; href: string | null; landing: boolean;
  /** It failed or was cancelled: only a person's decision frees what waits for it. */
  dead: boolean;
  /** The task itself, where the link is to its current version. */
  node: Node | null };
type Node = { row: WorkStateRow; title: string; after: Node[]; next: Node[]; waits: Wait[]; /** Its place in the walks below. */ at: number; low: number; seen: number };
type Head = { node: Node; kind: ForYouKind; promoted: boolean; /** Other plans of its chain that will need a yes. */ also: Node[]; approved: number; total: number };

const tasks = (count: number): string => count === 1 ? "1 task" : `${count} tasks`;
const short = (title: string): string => oneLineOf(title, 80);
const pathOf = (id: string): string => `/t/${encodeURIComponent(id)}`;
const isApproved = ({ row }: Node): boolean => row.standing === "ready" || row.standing === "approved";
const age = (a: Node, b: Node): number => a.row.members[0]! - b.row.members[0]!;
const older = (a: Node, b: Node): number => a.row.at.localeCompare(b.row.at) || age(a, b);
/** Everything reachable from `from`, themselves left out even around a loop. */
function reach(from: readonly Node[], by: "after" | "next"): Set<Node> {
  const own = new Set(from), seen = new Set<Node>(), queue = from.flatMap(one => one[by]);
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    if (own.has(node) || seen.has(node)) continue;
    seen.add(node);
    for (const one of node[by]) queue.push(one);
  }
  return seen;
}

/** "Service listings", "Service listings and Checkout", "Service listings and 2 more". */
function nameList(waits: readonly Wait[]): LinkedWords {
  const part = (one: Wait) => ({ text: one.name ?? HIDDEN, href: one.href });
  const [first, second] = waits;
  if (first === undefined) return [];
  if (second === undefined) return [part(first)];
  return waits.length === 2 ? [part(first), { text: " and ", href: null }, part(second)] : [part(first), { text: ` and ${waits.length - 1} more`, href: null }];
}
const joined = (words: LinkedWords): string => words.map(one => one.text).join("");

function waitWords(waits: readonly Wait[]): LinkedWords {
  return [{ text: "Waits for ", href: null }, ...nameList(waits), ...(waits.every(one => one.landing) ? [{ text: " to land", href: null }] : [])];
}

/** `starts`: once the head is dealt with, work that waits for it alone goes next. */
function rowOf(node: Node, head: Node, starts: boolean): ForYouRow {
  const { code, standing, held, needs } = node.row;
  const dead = code === "terminal-dependency" ? node.waits.filter(one => one.dead && one.node !== head) : [];
  const state = code === "held" ? "On hold" : code === "stopped" || code === "stopping" ? "Paused" : code === "waiting-decision" ? "Has a question"
    : SHARED.has(code) || (needs && code !== "terminal-dependency") ? "Needs you" : STANDING[standing];
  const line = dead.length > 0 ? `Needs you, ${joined(nameList(dead))} didn't finish`
    : node.waits.some(one => one.node !== head) ? `${state}, after ${joined(nameList(node.waits))}`
    : starts && standing === "ready" && code === "waiting-dependency" && !held ? `${state}, starts next` : state;
  return { id: node.row.rootId, title: node.title, href: pathOf(node.row.rootId), line };
}

/** The order the work can happen in: oldest first, each after everything listed that it waits for. */
function inOrder(nodes: ReadonlySet<Node>): Node[] {
  const out = new Set<Node>(), opened = new Set<Node>(), stack = [...nodes].sort((a, b) => age(b, a));
  for (let node = stack.at(-1); node !== undefined; node = stack.at(-1)) {
    const ahead = out.has(node) || opened.has(node) ? [] : node.after.filter(one => nodes.has(one) && !out.has(one) && !opened.has(one));
    if (ahead.length === 0) { out.add(node); stack.pop(); continue; }
    opened.add(node);
    for (const one of ahead.sort((a, b) => age(b, a))) stack.push(one);
  }
  return [...out];
}

function sentenceOf(kind: ForYouKind, count: number, approved: number, frees: boolean): string | null {
  if (count === 0) return null;
  const approvedTasks = `${approved} approved ${approved === 1 ? "task" : "tasks"}`;
  if (kind === "review") return `Result ready. ${tasks(count)} ${count === 1 ? "waits" : "wait"} on your review.`;
  if (kind === "approve" && frees) return `Unblocks ${approved === 0 ? tasks(count) : approved === count ? approvedTasks : `${approvedTasks} and ${count - approved} more`}.`;
  const holding = `Holding up ${approved === 0 ? tasks(count) : approved === count ? approvedTasks : `${tasks(count)}, ${approved} approved`}.`;
  return `${kind === "failed" ? "Failed. " : kind === "answer" ? "Has a question. " : ""}${holding}`;
}

function beforeOf(head: Node): ForYouGroup["before"] {
  if (head.waits.length === 0) return null;
  const ahead = reach([head], "after");
  const working = [...ahead].find(one => one.row.code === "running") ?? [...ahead].find(one => one.row.code === "reviewing");
  const next = working ?? inOrder(ahead)[0];
  if (next === undefined) {
    const [first] = head.waits;
    return { line: `Waits for ${first!.name ?? HIDDEN}`, href: first!.href, working: false };
  }
  const { code } = next.row;
  const state = code === "running" ? "building" : code === "reviewing" ? "in review" : next.row.resultRun !== null ? "not on main yet"
    : isApproved(next) ? "starts first" : "goes first";
  return { line: `${next.title}, ${state}`, href: pathOf(next.row.rootId), working: working !== undefined };
}

const EMPTY = (): ForYou => ({ groups: [], heads: [], waits: new Map(), delta: new Map() });

/** Those of `edges` that a task of `project` is linked to, however far and in either direction, whoever may see what is between. */
function linkedTo(project: string, edges: Record<string, unknown>[]): Record<string, unknown>[] {
  const sides = new Map<unknown, Record<string, unknown>[]>(), found = new Set<Record<string, unknown>>();
  for (const edge of edges) for (const id of [edge["blocked"], edge["blocker"]]) { const own = sides.get(id); if (own === undefined) sides.set(id, [edge]); else own.push(edge); }
  for (const edge of edges) if (edge["blocked_repo"] === project || edge["repo"] === project) found.add(edge);
  for (const edge of found) for (const id of [edge["blocked"], edge["blocker"]]) { for (const one of sides.get(id) ?? []) found.add(one); sides.delete(id); }
  return edges.filter(edge => found.has(edge));
}

/** `rows`: every family of the projects it is given (work-index.ts workStateRows), read only when something waits.
 * `project`: only that project's groups and waits are wanted, so only the projects its links reach are read. */
export function forYouOf(store: Store, access: WorkSummaryAccess, rows: (within: WorkSummaryAccess) => readonly WorkStateRow[], project: string | null = null): ForYou {
  const unplaced = access.principal === "operator" && access.includeUnplaced === true;
  const every = store.handle.prepare(EDGES).all({ $all: Number(access.repos === null), $repos: JSON.stringify(access.repos ?? []), $unplaced: Number(unplaced) });
  const edges = every.length > EDGES_MAX ? [] : project === null ? every : linkedTo(project, every);
  if (edges.length === 0) return EMPTY();
  const visible = (repo: unknown): boolean => repo == null ? unplaced : access.repos === null || access.repos.includes(String(repo));
  const reached = project === null ? access.repos : [...new Set(edges.flatMap(edge => [edge["blocked_repo"], edge["repo"]]).filter(repo => repo != null && visible(repo)).map(String))].sort();
  const families = new Map<number, WorkStateRow>();
  for (const row of rows({ ...access, repos: reached } as WorkSummaryAccess)) for (const ref of row.members) families.set(ref, row);
  const nodes = new Map<string, Node>();
  const nodeOf = (row: WorkStateRow): Node => {
    let node = nodes.get(row.rootId);
    if (node === undefined) nodes.set(row.rootId, node = { row, title: row.rootId, after: [], next: [], waits: [], at: -1, low: -1, seen: -1 });
    return node;
  };
  const kept: { blocked: Node; blocker: Node | null; edge: Record<string, unknown> }[] = [];
  for (const edge of edges) {
    const row = families.get(Number(edge["blocked_ref"]));
    // An older version's link says nothing about the current one, and running work no longer waits.
    if (row === undefined || row.taskId !== edge["blocked"] || row.code === "running") continue;
    const from = visible(edge["repo"]) ? families.get(Number(edge["blocker_ref"])) : undefined;
    if (from === row) continue;
    // Nor does the newest version answer for the one the link names: that one is only named.
    kept.push({ blocked: nodeOf(row), blocker: from?.taskId === edge["blocker"] ? nodeOf(from!) : null, edge });
  }
  const ids = JSON.stringify(Object.fromEntries([...nodes.values()].map(({ row }) => [row.taskId, row.rootId])));
  const titles = new Map(store.handle.prepare(TITLES).all({ $ids: ids }).map(row => [String(row["id"]), String(row["title"])]));
  for (const node of nodes.values()) node.title = short(titles.get(node.row.taskId) ?? node.row.rootId);
  kept.sort((a, b) => String(a.edge["blocker"]).localeCompare(String(b.edge["blocker"])));
  for (const { blocked, blocker, edge } of kept) {
    const landing = Number(edge["landed"]) === 1 && edge["state"] === "done", dead = edge["state"] === "failed" || edge["state"] === "cancelled";
    if (blocker !== null) {
      blocked.after.push(blocker); blocker.next.push(blocked);
      blocked.waits.push({ name: blocker.title, href: pathOf(blocker.row.rootId), landing, dead, node: blocker });
    } else if (visible(edge["repo"])) blocked.waits.push({ name: short(String(edge["title"])), href: pathOf(String(edge["blocker"])), landing, dead, node: null });
    else {
      const other = blocked.waits.find(one => one.name === null);
      if (other === undefined) blocked.waits.push({ name: null, href: null, landing: false, dead, node: null }); else other.dead ||= dead;
    }
  }
  const out = EMPTY();
  // Only a task whose links are what stop it says so: a retry, a pause or the Lead's own work has its own words.
  for (const { row, waits } of nodes.values()) if (waits.length > 0 && row.code === "waiting-dependency" && !row.held && !row.leadClaim) out.waits.set(row.rootId, waitWords(waits));
  out.heads = headsOf([...nodes.values()]);
  const shown = new Map<string | null, number>();
  out.groups = groupsOf(out.heads.filter(({ node: { row: { repo } } }) => { const at = shown.get(repo) ?? 0; shown.set(repo, at + 1); return at < GROUPS_MAX; }));
  const add = (repo: string | null, by: number) => out.delta.set(repo, (out.delta.get(repo) ?? 0) + by);
  const taken = new Set<string>();
  for (const group of out.groups) {
    if (group.promoted) add(group.repo, 1);
    for (const id of group.grouped) if (id !== group.id && !taken.has(id)) { taken.add(id); add(group.repo, -1); }
  }
  return out;
}

/** The tasks with each loop as one item (a lone task is its own), whatever is waited for first (Tarjan). */
function loopsOf(nodes: readonly Node[]): Node[][] {
  const out: Node[][] = [], open: Node[] = [], shut = new Set<Node>();
  let count = 0;
  const enter = (node: Node) => { node.at = node.low = count++; open.push(node); return { node, step: 0 }; };
  for (const start of nodes) {
    const path = start.at < 0 ? [enter(start)] : [];
    for (let here = path.at(-1); here !== undefined; here = path.at(-1)) {
      const { node } = here, ahead = node.after[here.step++];
      if (ahead !== undefined) {
        if (ahead.at < 0) path.push(enter(ahead));
        else if (!shut.has(ahead)) node.low = Math.min(node.low, ahead.at);
        continue;
      }
      path.pop();
      const from = path.at(-1)?.node;
      if (from !== undefined) from.low = Math.min(from.low, node.low);
      if (node.low !== node.at) continue;
      const loop = open.splice(open.lastIndexOf(node));
      for (const one of loop) shut.add(one);
      out.push(loop);
    }
  }
  return out;
}

/** What needs this person first: each ask with none ahead of it that holds up others, and, where no one is needed ahead,
 * the next plan of a chain that will need a yes. Most approved work unblocked, then most tasks, then the oldest. */
function headsOf(nodes: readonly Node[]): Head[] {
  // A task whose blocker failed asks only that the blocker be fixed: the blocker says it.
  const asks = (one: Node) => one.row.needs && !SHARED.has(one.row.code);
  const plans = (one: Node) => one.row.code === "waiting-dependency" && one.row.standing === "approval" && !one.row.held && !one.row.leadClaim;
  const found: Node[] = [], promoted: Node[] = [];
  // At or ahead of each task: whether anything asks, needs a person at all, or is such a plan.
  const met = new Map<Node, { ask: boolean; need: boolean; plan: boolean }>();
  for (const loop of loopsOf(nodes)) {
    const ahead = loop.flatMap(node => node.after.flatMap(one => met.get(one) ?? []));
    const ask = ahead.some(one => one.ask), need = ahead.some(one => one.need) || loop.some(one => one.row.needs || SHARED.has(one.row.code)), plan = ahead.some(one => one.plan);
    loop.sort(older);
    const asker = loop.find(asks), planner = loop.find(plans);
    if (asker !== undefined && !ask && asker.next.length > 0) found.push(asker);
    if (planner !== undefined && !need && !plan) promoted.push(planner);
    for (const node of loop) met.set(node, { ask: ask || asker !== undefined, need, plan: plan || planner !== undefined });
  }
  let walk = 0;
  const weigh = (node: Node, isPromoted: boolean): Head => {
    let approved = 0, total = 0;
    const queue = [node];
    node.seen = ++walk;
    for (let from = queue.pop(); from !== undefined; from = queue.pop()) for (const one of from.next) {
      if (one.seen === walk) continue;
      one.seen = walk; total++; if (isApproved(one)) approved++;
      queue.push(one);
    }
    return { node, kind: isPromoted ? "approve" : HEADS[node.row.code] ?? "other", promoted: isPromoted, also: [], approved, total };
  };
  const byWeight = (a: Head, b: Head) => b.approved - a.approved || b.total - a.total || older(a.node, b.node);
  const heads = found.map(node => weigh(node, false)), chain = new Map<Node, Head>();
  // One plan speaks for its chain: the heaviest, with the others in its list.
  for (const head of promoted.map(node => weigh(node, true)).sort(byWeight)) {
    const first = chain.get(head.node);
    if (first !== undefined) { first.also.push(head.node); continue; }
    heads.push(head);
    const linked = [head.node];
    chain.set(head.node, head);
    for (const node of linked) for (const side of [node.after, node.next]) for (const one of side) if (!chain.has(one)) { chain.set(one, head); linked.push(one); }
  }
  return heads.sort(byWeight);
}

/** Whether a yes to these plans is all that `below` waits for: not another task, hold, missing key or unready plan. */
function freesAll(heads: readonly Head[], below: ReadonlySet<Node>): boolean {
  const own = new Set(heads.map(one => one.node));
  return heads.every(one => one.kind === "approve" && one.node.waits.length === 0)
    && [...below].every(({ row, waits }) => row.code === "waiting-dependency" && !row.held && row.standing !== "unready" && row.standing !== "approved"
      && waits.every(one => !one.dead && one.node !== null && (own.has(one.node) || below.has(one.node))));
}

function actionOf({ node: { row }, kind }: Head): ForYouGroup["action"] {
  const version = `${pathOf(row.rootId)}?version=${encodeURIComponent(row.taskId)}`;
  return { label: ACTION[kind], href: kind === "approve" ? `${version}#approve`
    : kind === "review" && row.resultRun !== null ? taskLinkOf({ task: row.taskId, run: row.resultRun }) : version };
}

function groupsOf(heads: readonly Head[]): Group[] {
  const failures = new Set(heads.filter(one => one.kind === "failed").map(one => one.node));
  return heads.map((head): Group => {
    const { node, kind, also, promoted } = head, { row } = node, below = reach([node], "next");
    const ordered = inOrder(also.length === 0 ? below : new Set([...below, ...also, ...reach(also, "next")])), count = ordered.length;
    const starts = node.waits.length === 0 && kind !== "failed" && kind !== "other";
    const rows = ordered.slice(0, ROWS_MAX).map(one => rowOf(one, node, starts));
    // A task that needs a person only because of failures shown here, in its own project, is said by them. Every other
    // task that needs a decision keeps its own row and its place in the count.
    const said = (one: Node) => one.row.code === "terminal-dependency" && one.row.repo === row.repo
      && one.waits.every(wait => !wait.dead || (wait.node !== null && failures.has(wait.node) && wait.node.row.repo === row.repo));
    return {
      id: row.rootId, title: node.title, href: pathOf(row.rootId), repo: row.repo, at: row.at, kind, promoted,
      sentence: sentenceOf(kind, head.total, head.approved, freesAll([head], below)), action: actionOf(head),
      before: promoted ? beforeOf(node) : null,
      waiting: count === 0 ? null : {
        count, approved: ordered.filter(isApproved).length, open: count <= OPEN_MAX,
        labels: count === 1 ? null : { open: also.length > 0 ? "Also waiting" : "Waiting on this", closed: `Then ${rows[0]!.title} and ${count - 1} more` },
        first: FIRST_ROWS, seeAll: count > FIRST_ROWS ? `See all ${count}` : null, rows,
        more: count > rows.length ? { label: `${count - rows.length} more in Queued`, href: "/?scope=all&view=queued" } : null,
      },
      grouped: [row.rootId, ...(kind === "failed" ? ordered.filter(said).map(one => one.row.rootId) : [])],
    };
  });
}

/** The grouped figure's difference from the Needs you rows, for one project or all of them. */
export function forYouDelta(read: ForYou, project: string | null): number {
  if (project !== null) return read.delta.get(project) ?? 0;
  return [...read.delta.values()].reduce((sum, one) => sum + one, 0);
}

/** One screen's groups; `rows` is what its ungrouped Needs you counts. Null when nothing is grouped. `first`: the screen
 * draws them. Any other (a later page, Queued) keeps the number and all of its own rows. */
export function forYouView(read: ForYou, screen: { project: string | null; rows: number; name: (repo: string | null) => string | null; first: boolean }): ForYouView | null {
  const groups = read.groups.filter(one => screen.project === null || one.repo === screen.project);
  if (groups.length === 0) return null;
  return {
    count: screen.rows + forYouDelta(read, screen.project), labels: { first: "Up first", other: "Other tasks" },
    groups: screen.first ? groups.map(({ repo, grouped: _grouped, promoted: _promoted, ...group }) => ({ ...group, project: screen.name(repo) })) : [],
    grouped: screen.first ? [...new Set(groups.flatMap(one => one.grouped))] : [],
  };
}

/** The Lead's one line on why work isn't running, "1 approval unblocks 4 tasks", with the thing to open: "Listing page, 1 of 2"
 * when the line counts more than its button leads to. */
export function unblockLine(read: ForYou): { line: string; title: string; repo: string; action: { label: string; href: string } } | null {
  const heads = read.heads.filter(({ node, kind, total }) => node.row.repo !== null && total > 0 && kind !== "other");
  const first = heads[0];
  if (first === undefined) return null;
  const same = heads.filter(one => one.kind === first.kind && one.promoted === first.promoted), held = reach(same.map(one => one.node), "next");
  const noun = { approve: "approval", answer: "question", failed: "failure", review: "result", other: "task" }[first.kind];
  const frees = freesAll(same, held), verb = frees ? "unblock" : "hold", one = same.length === 1, place = `, 1 of ${same.length}`;
  return { line: `${same.length} ${noun}${one ? "" : "s"} ${verb}${one ? "s" : ""}${frees ? "" : " up"} ${tasks(held.size)}`, title: one ? first.node.title : oneLineOf(first.node.title, 80 - place.length) + place, repo: first.node.row.repo!, action: actionOf(first) };
}

/** What one task waits for, for its own page: the same words as its row. Null when nothing does. */
export function taskWaits(blockers: readonly { id: string; title: string | null; admitted: boolean; state: string | null; untilLanded?: boolean }[]): LinkedWords | null {
  const open = blockers.filter(one => one.state !== "done" || one.untilLanded === true), hidden = open.find(one => !one.admitted);
  return open.length === 0 ? null : waitWords(open.filter(one => one.admitted || one === hidden).map(one => ({ name: one.admitted ? short(one.title ?? one.id) : null, href: one.admitted ? pathOf(one.id) : null,
    landing: one.admitted && one.untilLanded === true && one.state === "done", dead: false, node: null })));
}
