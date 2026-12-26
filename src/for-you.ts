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
import { authorityStandsSql } from "./approval-authority.js";
import { oneLineOf } from "./plain-words.js";
import { unmetEdgeSql, type Store } from "./store.js";
import type { WorkSummaryAccess } from "./work-summary.js";
import type { WorkStateRow } from "./work-index.js";
import { taskLinkOf } from "./task-link.js";

export type ForYouKind = "approve" | "answer" | "failed" | "review" | "other";
/** Words with an optional link: joined, they are the whole sentence. */
export type LinkedWords = { text: string; href: string | null }[];
export type ForYouRow = { id: string; title: string; href: string; line: string };
export type ForYouGroup = {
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

type Group = Omit<ForYouGroup, "project"> & { repo: string | null; members: string[]; grouped: string[]; promoted: boolean };
export type ForYou = { groups: Group[];
  /** What each waiting task waits for, by family. */
  waits: Map<string, LinkedWords>;
  /** By project: how many items the grouped count differs from the Needs you rows by. */
  delta: Map<string | null, number> };

/** The waiting list starts open up to this many. */
const OPEN_MAX = 4;
const FIRST_ROWS = 5;
const ROWS_MAX = 20;
const GROUPS_MAX = 20;
const EDGES_MAX = 4_000;
const HIDDEN = "a task in another project";

const EDGES = `SELECT e.blocked,e.blocker,e.until_landed landed,d.id blocked_ref,r.id blocker_ref,r.repo,b.title,b.state
  FROM task_edge e JOIN task t ON t.id=e.blocked AND t.state='queued' JOIN task b ON b.id=e.blocker
  JOIN task_ref d ON d.backend='built-in' AND d.external_id=e.blocked
  LEFT JOIN task_ref r ON r.backend='built-in' AND r.external_id=e.blocker
  WHERE ${unmetEdgeSql("e", "b")} ORDER BY e.blocked,e.blocker LIMIT ${EDGES_MAX}`;
const TERMS = `SELECT t.id,root.title,r.plan,sc.task_id IS NOT NULL planned,
    sc.approved_at IS NOT NULL AND sc.approved_by IS NOT NULL AND sc.approved_digest=sc.digest AND ${authorityStandsSql("sc", "r.repo", "$now")} approved
  FROM json_each($ids) one JOIN task t ON t.id=one.key JOIN task root ON root.id=one.value
  JOIN task_ref r ON r.backend='built-in' AND r.external_id=t.id LEFT JOIN task_scope sc ON sc.task_id=t.id`;

const HEADS: Readonly<Record<string, ForYouKind>> = {
  "needs-approval": "approve", "waiting-decision": "answer", "ready-to-check": "review",
  failed: "failed", "waiting-incident": "failed", "plan-stopped": "failed", "planning-stopped": "failed", "vanished-run": "failed",
};
/** Asks one act answers for many tasks: Work already shows each once, with its own list. */
const SHARED = new Set(["signed-out", "no-worker-online", "no-worker-registered", "storage-blocked"]);
const ACTION: Readonly<Record<ForYouKind, string>> = { approve: "Review plan", answer: "Answer", failed: "Review failure", review: "Open result", other: "Open task" };

/** One thing a task waits for; a null name is a task this person can't see. */
type Wait = { name: string | null; href: string | null; landing: boolean };
type Standing = "approved" | "approval" | "plan";
type Node = { row: WorkStateRow; title: string; standing: Standing; /** Visible blockers. */ after: Set<Node>; next: Set<Node>; waits: Wait[] };

const tasks = (count: number): string => count === 1 ? "1 task" : `${count} tasks`;
const short = (title: string): string => oneLineOf(title, 80);
const pathOf = (id: string): string => `/t/${encodeURIComponent(id)}`;
/** Everything reachable from `from`, itself left out even around a cycle. */
function reach(from: Node, by: "after" | "next"): Set<Node> {
  const seen = new Set<Node>(), queue = [...from[by]];
  for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
    if (node === from || seen.has(node)) continue;
    seen.add(node);
    queue.push(...node[by]);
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

function rowOf(node: Node, head: Node, failed: boolean): ForYouRow {
  const { code } = node.row;
  const state = code === "held" ? "On hold" : code === "waiting-decision" ? "Has a question"
    : node.standing === "approved" ? "Approved" : node.standing === "approval" ? "Needs approval" : "No plan yet";
  const onlyHead = node.waits.length === 1 && node.after.has(head);
  const line = !onlyHead ? `${state}, after ${joined(nameList(node.waits))}` : state === "Approved" && !failed ? "Approved, starts next" : state;
  return { id: node.row.rootId, title: node.title, href: pathOf(node.row.rootId), line };
}

/** The order the work can happen in: a task follows everything listed that it waits for; ties go to the older task. */
function inOrder(nodes: ReadonlySet<Node>): Node[] {
  const left = new Map([...nodes].map(node => [node, [...node.after].filter(one => nodes.has(one)).length]));
  const older = (a: Node, b: Node) => a.row.members[0]! - b.row.members[0]!;
  const out: Node[] = [];
  let ready = [...nodes].filter(node => left.get(node) === 0).sort(older);
  while (left.size > 0) {
    // A cycle has no first task: take the oldest one left.
    const node = ready.shift() ?? [...left.keys()].sort(older)[0]!;
    if (!left.delete(node)) continue;
    out.push(node);
    const freed = [...node.next].filter(one => left.has(one) && left.set(one, left.get(one)! - 1).get(one) === 0);
    if (freed.length > 0) ready = [...ready, ...freed].sort(older);
  }
  return out;
}

function sentenceOf(kind: ForYouKind, count: number, approved: number, alone: boolean): string | null {
  if (count === 0) return null;
  const approvedTasks = `${approved} approved ${approved === 1 ? "task" : "tasks"}`;
  if (kind === "review") return `Result ready. ${tasks(count)} ${count === 1 ? "waits" : "wait"} on your review.`;
  if (kind === "approve" && alone) return `Unblocks ${approved === 0 ? tasks(count) : approved === count ? approvedTasks : `${approvedTasks} and ${count - approved} more`}.`;
  const holding = `Holding up ${approved === 0 ? tasks(count) : approved === count ? approvedTasks : `${tasks(count)}, ${approved} approved`}.`;
  return `${kind === "failed" ? "Failed. " : kind === "answer" ? "Has a question. " : ""}${holding}`;
}

function beforeOf(head: Node, ahead: ReadonlySet<Node>): ForYouGroup["before"] {
  if (head.waits.length === 0) return null;
  const working = [...ahead].find(one => one.row.code === "running") ?? [...ahead].find(one => one.row.code === "reviewing");
  const next = working ?? inOrder(ahead)[0];
  if (next === undefined) {
    const [first] = head.waits;
    return { line: `Waits for ${first!.name ?? HIDDEN}`, href: first!.href, working: false };
  }
  const { code } = next.row;
  const state = code === "running" ? "building" : code === "reviewing" ? "in review" : next.row.resultRun !== null ? "not on main yet"
    : next.standing === "approved" ? "starts first" : "goes first";
  return { line: `${next.title}, ${state}`, href: pathOf(next.row.rootId), working: working !== undefined };
}

const EMPTY = (): ForYou => ({ groups: [], waits: new Map(), delta: new Map() });

/** `rows`: every family this person may see (work-index.ts workStateRows), read only when something waits. */
export function forYouOf(store: Store, now: Date, access: WorkSummaryAccess, rows: () => readonly WorkStateRow[]): ForYou {
  const edges = store.handle.prepare(EDGES).all();
  if (edges.length === 0) return EMPTY();
  const visible = (repo: unknown): boolean => repo == null ? access.principal === "operator" && access.includeUnplaced === true
    : access.repos === null || access.repos.includes(String(repo));
  const families = new Map<number, WorkStateRow>();
  for (const row of rows()) for (const ref of row.members) families.set(ref, row);
  const nodes = new Map<string, Node>();
  const nodeOf = (row: WorkStateRow): Node => {
    let node = nodes.get(row.rootId);
    if (node === undefined) nodes.set(row.rootId, node = { row, title: row.rootId, standing: "plan", after: new Set(), next: new Set(), waits: [] });
    return node;
  };
  const kept: { blocked: Node; blocker: Node | null; edge: Record<string, unknown> }[] = [];
  for (const edge of edges) {
    const row = families.get(Number(edge["blocked_ref"]));
    // An older version's link says nothing about the current one, and running work no longer waits.
    if (row === undefined || row.taskId !== edge["blocked"] || row.code === "running") continue;
    const from = visible(edge["repo"]) ? families.get(Number(edge["blocker_ref"])) : undefined;
    if (from === row) continue;
    kept.push({ blocked: nodeOf(row), blocker: from === undefined ? null : nodeOf(from), edge });
  }
  const ids = JSON.stringify(Object.fromEntries([...nodes.values()].map(({ row }) => [row.taskId, row.rootId])));
  const terms = new Map(store.handle.prepare(TERMS).all({ $ids: ids, $now: now.toISOString() }).map(row => [String(row["id"]), row]));
  for (const node of nodes.values()) {
    const row = terms.get(node.row.taskId);
    if (row === undefined) continue;
    node.title = short(String(row["title"]));
    node.standing = Number(row["approved"]) === 1 ? "approved" : Number(row["planned"]) === 1 && row["plan"] !== "requested" ? "approval" : "plan";
  }
  for (const { blocked, blocker, edge } of kept) {
    const id = String(edge["blocker"]);
    const landing = Number(edge["landed"]) === 1 && edge["state"] === "done";
    if (blocker !== null) {
      if (blocked.after.has(blocker)) continue;
      blocked.after.add(blocker); blocker.next.add(blocked);
      blocked.waits.push({ name: blocker.title, href: pathOf(blocker.row.rootId), landing });
    } else if (visible(edge["repo"])) blocked.waits.push({ name: short(String(edge["title"])), href: pathOf(id), landing });
    else if (!blocked.waits.some(one => one.name === null)) blocked.waits.push({ name: null, href: null, landing: false });
  }
  const out = EMPTY();
  for (const node of nodes.values()) if (node.waits.length > 0) out.waits.set(node.row.rootId, waitWords(node.waits));
  out.groups = groupsOf([...nodes.values()]);
  const add = (repo: string | null, by: number) => out.delta.set(repo, (out.delta.get(repo) ?? 0) + by);
  const taken = new Set<string>();
  for (const group of out.groups) {
    if (group.promoted) add(group.repo, 1);
    for (const id of group.grouped) if (id !== group.id && !taken.has(id)) { taken.add(id); add(group.repo, -1); }
  }
  return out;
}

function groupsOf(nodes: readonly Node[]): Group[] {
  const older = (a: Node, b: Node) => a.row.at.localeCompare(b.row.at) || a.row.members[0]! - b.row.members[0]!;
  // What needs this person now. A task whose blocker failed asks only that the blocker be fixed: the blocker says it.
  const asks = nodes.filter(one => one.row.needs && !SHARED.has(one.row.code)).sort(older);
  const asking = new Set(asks);
  const pick = (from: readonly Node[], among: ReadonlySet<Node>): Node[] => from.filter(node => {
    const later = reach(node, "next");
    return [...reach(node, "after")].every(one => !among.has(one) || (later.has(one) && older(node, one) < 0));
  });
  const heads = pick(asks, asking).filter(one => one.next.size > 0);
  // Nobody is needed ahead of the others: the next plan that will need a yes heads its chain, once per chain.
  const seen = new Set<Node>();
  const promoted: { head: Node; also: Node[] }[] = [];
  for (const start of nodes) {
    if (seen.has(start)) continue;
    const chain = new Set([start]);
    for (const node of chain) for (const one of [...node.after, ...node.next]) chain.add(one);
    for (const node of chain) seen.add(node);
    const plans = [...chain].filter(one => one.row.code === "waiting-dependency" && one.standing === "approval" && !one.row.leadClaim
      && ![...reach(one, "after")].some(ahead => ahead.row.needs)).sort(older);
    const first = pick(plans, new Set(plans)).sort((a, b) => byWeight(weightOf(a), weightOf(b)) || older(a, b));
    if (first[0] !== undefined) promoted.push({ head: first[0], also: first.slice(1) });
  }
  const headed = new Map<Node, number>();
  for (const head of heads) for (const one of reach(head, "next")) headed.set(one, (headed.get(one) ?? 0) + 1);
  return [...heads.map(head => ({ head, also: null })), ...promoted].map(one => ({ ...one, weight: weightOf(one.head) }))
    .sort((a, b) => byWeight(a.weight, b.weight) || older(a.head, b.head)).slice(0, GROUPS_MAX).map(({ head, also, weight }): Group => {
      const { row } = head, below = reach(head, "next"), kind = also !== null ? "approve" : HEADS[row.code] ?? "other";
      const listed = new Set([...below, ...(also ?? []).flatMap(one => [one, ...reach(one, "next")])]);
      const ordered = inOrder(listed), count = ordered.length;
      const rows = ordered.slice(0, ROWS_MAX).map(one => rowOf(one, head, kind === "failed"));
      const href = pathOf(row.rootId), version = `${href}?version=${encodeURIComponent(row.taskId)}`;
      return {
        id: row.rootId, title: head.title, href, repo: row.repo, at: row.at, kind, promoted: also !== null,
        sentence: sentenceOf(kind, weight.total, weight.approved, [...below].every(one => (headed.get(one) ?? 0) <= 1)),
        action: { label: ACTION[kind], href: kind === "approve" ? `${version}#approve`
          : kind === "review" && row.resultRun !== null ? taskLinkOf({ task: row.taskId, run: row.resultRun }) : version },
        before: also !== null ? beforeOf(head, reach(head, "after")) : null,
        waiting: count === 0 ? null : {
          count, approved: ordered.filter(one => one.standing === "approved").length, open: count <= OPEN_MAX,
          labels: count === 1 ? null : { open: also?.length ? "Also waiting" : "Waiting on this", closed: `Then ${rows[0]!.title} and ${count - 1} more` },
          first: FIRST_ROWS, seeAll: count > FIRST_ROWS ? `See all ${count}` : null, rows,
          more: count > rows.length ? { label: `${count - rows.length} more in Queued`, href: "/?scope=all&view=queued" } : null,
        },
        members: ordered.map(one => one.row.rootId),
        grouped: [row.rootId, ...ordered.filter(one => one.row.needs && one.row.code === "terminal-dependency" && one.row.repo === row.repo).map(one => one.row.rootId)],
      };
    });
}

type Weight = { approved: number; total: number };
function weightOf(head: Node): Weight {
  const below = [...reach(head, "next")];
  return { approved: below.filter(one => one.standing === "approved").length, total: below.length };
}
/** Most approved work unblocked, then most tasks. */
const byWeight = (a: Weight, b: Weight): number => b.approved - a.approved || b.total - a.total;

/** The grouped figure's difference from the Needs you rows, for one project or all of them. */
export function forYouDelta(read: ForYou, project: string | null): number {
  if (project !== null) return read.delta.get(project) ?? 0;
  return [...read.delta.values()].reduce((sum, one) => sum + one, 0);
}

/** One screen's groups; `rows` is what its ungrouped Needs you counts. Null when nothing is grouped. */
export function forYouView(read: ForYou, screen: { project: string | null; rows: number; name: (repo: string | null) => string | null; first: boolean }): ForYouView | null {
  const groups = read.groups.filter(one => screen.project === null || one.repo === screen.project);
  if (groups.length === 0) return null;
  return {
    count: screen.rows + forYouDelta(read, screen.project), labels: { first: "Up first", other: "Other tasks" },
    groups: screen.first ? groups.map(({ repo, members: _members, grouped: _grouped, promoted: _promoted, ...group }) => ({ ...group, project: screen.name(repo) })) : [],
    grouped: [...new Set(groups.flatMap(one => one.grouped))],
  };
}

/** The Lead's one line on why work isn't running, "1 approval unblocks 4 tasks", with the thing to open. */
export function unblockLine(read: ForYou, repos: ReadonlySet<string>): { line: string; title: string; repo: string; action: { label: string; href: string } } | null {
  const groups = read.groups.filter(one => one.repo !== null && repos.has(one.repo) && one.members.length > 0 && one.kind !== "other");
  const first = groups[0];
  if (first === undefined) return null;
  const same = groups.filter(one => one.kind === first.kind), held = new Set(same.flatMap(one => one.members));
  const noun = { approve: "approval", answer: "question", failed: "failure", review: "result", other: "task" }[first.kind];
  // Only approvals can promise it, and only when nothing else holds the same tasks up.
  const frees = first.kind === "approve" && !groups.some(one => one.kind !== "approve" && one.members.some(id => held.has(id)));
  const verb = frees ? "unblock" : "hold", one = same.length === 1;
  return { line: `${same.length} ${noun}${one ? "" : "s"} ${verb}${one ? "s" : ""}${frees ? "" : " up"} ${tasks(held.size)}`, title: first.title, repo: first.repo!, action: first.action };
}

/** What one task waits for, for its own page: the same words as its row. Null when nothing does. */
export function taskWaits(blockers: readonly { id: string; title: string | null; admitted: boolean; state: string | null; untilLanded?: boolean }[]): LinkedWords | null {
  const open = blockers.filter(one => one.state !== "done" || one.untilLanded === true);
  return open.length === 0 ? null : waitWords(open.map(one => ({ name: one.admitted ? short(one.title ?? one.id) : null, href: one.admitted ? pathOf(one.id) : null,
    landing: one.untilLanded === true && one.state === "done" })));
}
