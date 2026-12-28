/** For you's groups (for-you.ts): what heads linked work, in which order, how it is counted and what it says. The
 * tasks, links and approvals are real rows; where a case needs a build that is running, failed or finished, the Work
 * list's reading of that one task is given instead of driving an agent. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { resolve } from "node:path";
import { forYouOf, forYouView, taskWaits, unblockLine, type ForYou } from "./for-you.js";
import { openingFor, recordThreadOpening } from "./thread-opening.js";
import { unreadNeeds } from "./thread-alerts.js";
import { register } from "./runner.js";
import { addApprover, approve } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { workCountsByProject, workForYou, workIndexPage, workStateRows, type WorkStateRow } from "./work-index.js";
import type { WorkSummaryAccess } from "./work-summary.js";

const T0 = new Date("2026-09-08T16:00:00.000Z");
const SHOP = resolve("for-you-shop"), OTHER = resolve("for-you-secret");
const everything: WorkSummaryAccess = { principal: "operator", repos: null, includeUnplaced: true };
let store: Store, token: string, minute: number;

beforeEach(() => {
  store = openStore(":memory:");
  minute = 0;
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  const added = addApprover(store, "operator", T0);
  if (!added.ok) throw Error("fixture approver");
  token = added.token;
  register(store, { name: "worker", host: "test", capacity: 1, repos: [SHOP, OTHER], now: T0, newToken: () => "runner-token" });
});
afterEach(() => store.close());

type Plan = "approved" | "approval" | "none";
/** A task, a minute newer than the last, waiting for `after`. */
function task(id: string, plan: Plan, after: string[] = [], repo = SHOP): void {
  const now = new Date(T0.getTime() + minute++ * 60_000), title = id[0]!.toUpperCase() + id.slice(1).replaceAll("-", " ");
  store.createTask({ id, title }, now);
  store.placeTask(store.refFor("built-in", id).id, repo);
  if (plan !== "none") {
    store.saveScope({ taskId: id, goal: title, outOfScope: null, touches: [], acceptance: [], budgetMicrousd: null, proposedAt: now.toISOString(), digest: `digest-${id}`, approvedAt: null, approvedBy: null, approvedDigest: null });
    if (plan === "approved" && !approve(store, id, "operator", now, store.getScope(id)!.digest, token).ok) throw Error("fixture approval");
  }
  for (const one of after) expect(store.addEdge(id, one)).toEqual({ ok: true });
}
const later = new Date(T0.getTime() + 86_400_000);
/** The groups, with some tasks read as `codes` says (their build is running, failed or finished). */
function groups(codes: Record<string, string> = {}, access = everything): ForYou {
  const needs = new Set(["failed", "ready-to-check", "waiting-decision"]);
  const rows = (): WorkStateRow[] => workStateRows(store, later, access).map(row => {
    const code = codes[row.rootId];
    return code === undefined ? row : { ...row, code, needs: needs.has(code), resultRun: code === "ready-to-check" ? 7 : null };
  });
  return forYouOf(store, access, rows);
}
const lines = (read: ForYou, at = 0) => read.groups[at]?.waiting?.rows.map(row => `${row.title}: ${row.line}`);
const countOf = (read: ForYou, rows: number) => forYouView(read, { project: null, rows, name: () => null, first: true })?.count;

test("an unapproved plan heads the approved work behind it, as one item", () => {
  task("listing-page", "approval");
  task("service-listings", "approved", ["listing-page"]);
  task("offerings", "approval", ["service-listings"]);
  task("booking", "approved", ["offerings"]);
  task("alone", "approval");
  const read = workForYou(store, later, everything);
  expect(read.groups).toHaveLength(1);
  expect(read.groups[0]).toMatchObject({ id: "listing-page", title: "Listing page", kind: "approve", sentence: "Unblocks 2 approved tasks and 1 more.", before: null,
    action: { label: "Review plan", href: "/t/listing-page?version=listing-page#approve" },
    waiting: { count: 3, open: true, labels: { open: "Waiting on this", closed: "Then Service listings and 2 more" }, seeAll: null, more: null } });
  expect(lines(read)).toEqual(["Service listings: Approved, starts next", "Offerings: Needs approval, after Service listings", "Booking: Approved, after Offerings"]);
  const page = workIndexPage(store, later, everything, { view: "needs-you" });
  const view = forYouView(read, { project: null, rows: page.totals["needs-you"], name: () => "shop", first: true })!;
  expect(view).toMatchObject({ count: 2, grouped: ["listing-page"], labels: { first: "Up first", other: "Other tasks" } });
  expect(view.groups[0]!.project).toBe("shop");
  expect(unblockLine(read)).toMatchObject({ line: "1 approval unblocks 3 tasks", title: "Listing page" });
});

test("nothing is grouped, and nothing else is read, when no task waits for another", () => {
  task("alone", "approval");
  const read = forYouOf(store, everything, () => { throw Error("read the whole list"); });
  expect(read.groups).toEqual([]);
  expect(forYouView(read, { project: null, rows: 1, name: () => null, first: true })).toBeNull();
});

test("while the first task builds, the next plan heads the group; with none left the group goes", () => {
  task("listing-page", "approved");
  task("service-listings", "approval", ["listing-page"]);
  task("booking", "approved", ["service-listings"]);
  const read = groups({ "listing-page": "running" });
  expect(read.groups[0]).toMatchObject({ id: "service-listings", kind: "approve", sentence: "Holding up 1 approved task.",
    before: { line: "Listing page, building", href: "/t/listing-page", working: true }, waiting: { count: 1, labels: null } });
  expect(lines(read)).toEqual(["Booking: Approved"]);
  // The promoted plan is on no Needs you row of its own, so it adds one.
  expect(countOf(read, 0)).toBe(1);
  const badge = () => unreadNeeds(store, "operator", countOf(read, 0)!, read, null, () => workStateRows(store, later, everything));
  expect(badge()).toBe(1);
  const thread = "task:service-listings";
  const receipt = openingFor(store, "operator", thread, later, null).opening!;
  expect(recordThreadOpening(store, { name: "operator", generation: store.accountOf("operator")!.generation },
    thread, receipt, later, {}, () => true, () => true)?.changed).toBe(true);
  expect(badge()).toBe(0);
  expect(countOf(groups({ "listing-page": "running" }), 0)).toBe(1);
  // A question on another branch has nothing to do with this plan, and doesn't hide it.
  task("reports", "approved", ["listing-page"]);
  expect(groups({ "listing-page": "running", reports: "waiting-decision" }).groups.map(one => one.id)).toEqual(["service-listings"]);
  expect(approve(store, "service-listings", "operator", later, store.getScope("service-listings")!.digest, token).ok).toBe(true);
  expect(groups({ "listing-page": "running" }).groups).toEqual([]);
});

test("the last plan in a chain still asks when nothing waits on it", () => {
  task("listing-page", "approved");
  task("booking", "approval", ["listing-page"]);
  expect(groups({ "listing-page": "running" }).groups[0]).toMatchObject({ id: "booking", sentence: null, waiting: null, before: { line: "Listing page, building" } });
});

test("a failure and a result head their groups, and absorb the rows that only repeat them", () => {
  task("listing-page", "approved");
  for (const [id, plan] of [["search", "approved"], ["booking", "approved"], ["emails", "approval"], ["reports", "none"]] as const) task(id, plan, ["listing-page"]);
  store.raw().prepare("UPDATE task SET state='failed' WHERE id='listing-page'").run();
  const failed = groups({ "listing-page": "failed" });
  expect(failed.groups).toHaveLength(1);
  expect(failed.groups[0]).toMatchObject({ kind: "failed", sentence: "Failed. Holding up 4 tasks, 2 approved.", action: { label: "Review failure" } });
  expect(lines(failed)).toEqual(["Search: Approved", "Booking: Approved", "Emails: Needs approval", "Reports: No plan yet"]);
  const rows = workStateRows(store, later, everything).filter(row => row.needs).length;
  expect(rows).toBe(5);
  expect(countOf(failed, rows)).toBe(1);
  // Finished work frees an ordinary link; only what must land first still waits for the review.
  store.raw().prepare("UPDATE task SET state='done' WHERE id='listing-page'").run();
  store.raw().prepare("UPDATE task_edge SET until_landed=1 WHERE blocked<>'reports'").run();
  const result = groups({ "listing-page": "ready-to-check" });
  expect(result.groups[0]).toMatchObject({ kind: "review", sentence: "Result ready. 3 tasks wait on your review.",
    action: { label: "Open result", href: expect.stringContaining("run=7") } });
  expect(result.waits.get("search")!.map(one => one.text).join("")).toBe("Waits for Listing page to land");
  expect(unblockLine(result)?.line).toBe("1 result holds up 3 tasks");
});

test("order: most approved work, then most tasks, then the oldest", () => {
  const chain = (head: string, plans: Plan[]) => { task(head, "approval"); plans.forEach((plan, at) => { task(`${head}-${at}`, plan, [head]); }); };
  chain("old", ["approval"]);
  chain("same", ["approval"]);
  chain("many", ["approval", "approval", "none"]);
  chain("approved", ["approved"]);
  expect(groups().groups.map(one => one.id)).toEqual(["approved", "many", "old", "same"]);
});

test("a task behind two plans is in both groups and names both; neither promises to unblock it", () => {
  task("listing-page", "approval");
  task("payments", "approval");
  task("checkout", "approved", ["listing-page", "payments"]);
  const read = groups();
  expect(read.groups.map(one => one.sentence)).toEqual(["Holding up 1 approved task.", "Holding up 1 approved task."]);
  expect(lines(read)).toEqual(["Checkout: Approved, after Listing page and Payments"]);
  expect(countOf(read, 2)).toBe(2);
  expect(read.waits.get("checkout")).toEqual([{ text: "Waits for ", href: null }, { text: "Listing page", href: "/t/listing-page" }, { text: " and ", href: null }, { text: "Payments", href: "/t/payments" }]);
  // The button leads through one of them, so its name says which.
  expect(unblockLine(read)).toMatchObject({ line: "2 approvals unblock 1 task", title: "Listing page, 1 of 2" });
  // A long name gives way, never the place.
  store.handle.prepare("UPDATE task SET title = ? WHERE id = 'listing-page'").run("Listing page ".repeat(12).trim());
  const long = unblockLine(groups())!.title;
  expect(long).toMatch(/^Listing page .*, 1 of 2$/);
  expect(long.length).toBeLessThanOrEqual(80);
});

test("a cycle ends: the oldest task heads it, once", () => {
  for (const id of ["first", "second", "third"]) task(id, "approval");
  // Two versions of a family can wait on each other in a way no single link shows; the store refuses the direct kind.
  const link = store.raw().prepare("INSERT INTO task_edge(blocked,blocker,until_landed) VALUES(?,?,0)");
  for (const [blocked, blocker] of [["first", "third"], ["second", "first"], ["third", "second"]] as const) link.run(blocked, blocker);
  const read = groups();
  expect(read.groups.map(one => one.id)).toEqual(["first"]);
  expect(read.groups[0]!.waiting!.count).toBe(2);
});

test("a finished blocker holds nothing up; a cancelled one says so on the task that can't start", () => {
  task("listing-page", "approved");
  task("booking", "approved", ["listing-page"]);
  task("emails", "approved", ["booking"]);
  store.raw().prepare("UPDATE task SET state='done' WHERE id='listing-page'").run();
  expect(groups().groups).toEqual([]);
  expect(groups().waits.has("booking")).toBe(false);
  store.raw().prepare("UPDATE task SET state='cancelled' WHERE id='listing-page'").run();
  const read = groups();
  expect(read.groups).toHaveLength(1);
  expect(read.groups[0]).toMatchObject({ id: "booking", kind: "other", sentence: "Holding up 1 approved task.", action: { label: "Open task" } });
});

test("another project's names never leak: not in a group, a row, a line, a count or the Lead's card", () => {
  task("classified-merger", "approval", [], OTHER);
  task("booking", "approval", ["classified-merger"]);
  task("emails", "approved", ["booking"]);
  task("classified-launch", "approved", ["emails"], OTHER);
  const mine: WorkSummaryAccess = { principal: "operator", repos: [SHOP] };
  const read = workForYou(store, later, mine);
  expect(read.groups.map(one => one.id)).toEqual(["booking"]);
  expect(read.groups[0]).toMatchObject({ before: { line: "Waits for a task in another project", href: null }, waiting: { count: 1 } });
  expect(read.waits.get("booking")!.map(one => one.text).join("")).toBe("Waits for a task in another project");
  const seen = JSON.stringify([read.groups, [...read.waits], [...read.delta], forYouView(read, { project: null, rows: 0, name: repo => repo, first: true }), unblockLine(read),
    taskWaits([{ id: "classified-merger", title: "Classified merger", admitted: false, state: "queued" }])]);
  expect(seen).not.toMatch(/classified/i);
  expect(seen).not.toContain(OTHER);
  // The person who sees both projects gets the whole chain under the first plan.
  expect(workForYou(store, later, everything).groups[0]).toMatchObject({ id: "classified-merger", waiting: { count: 3 } });
});

test("hundreds of tasks: two statements, a bounded list, and each project's figure agrees with the groups", () => {
  task("head", "approval");
  for (let at = 0; at < 300; at++) task(`step-${at}`, at % 2 ? "approved" : "approval", [at < 30 ? "head" : `step-${at - 30}`]);
  const rows = workStateRows(store, later, everything), prepared: string[] = [];
  const counted = Object.create(store, { handle: { value: { prepare: (sql: string) => { prepared.push(sql); return store.handle.prepare(sql); } } } }) as Store;
  const read = forYouOf(counted, everything, () => rows);
  expect(prepared).toHaveLength(2);
  expect(read.groups).toHaveLength(1);
  expect(read.groups[0]!.sentence).toBe("Unblocks 150 approved tasks and 150 more.");
  expect(read.groups[0]!.waiting).toMatchObject({ count: 300, open: false, first: 5, seeAll: "See all 300", more: { label: "280 more in Queued" } });
  expect(read.groups[0]!.waiting!.rows).toHaveLength(20);
  expect(workCountsByProject(store, later, everything).find(one => one.repo === SHOP)!.totals["needs-you"]).toBe(1);
});

const rowsOf = (read: ForYou, id: string) => read.groups.find(one => one.id === id)?.waiting?.rows.map(row => `${row.title}: ${row.line}`);
const waitsOf = (read: ForYou, id: string) => read.waits.get(id)?.map(one => one.text).join("");
const setState = (id: string, state: string) => store.raw().prepare("UPDATE task SET state=? WHERE id=?").run(state, id);

test("a task that needs its own decision is never folded into another task's group", () => {
  task("listing-page", "approval");
  task("payments", "approved");
  task("classified-api", "approved", [], OTHER);
  task("checkout", "approved", ["listing-page", "payments"]);
  task("emails", "approved", ["listing-page", "classified-api"]);
  setState("payments", "cancelled");
  setState("classified-api", "failed");
  const mine: WorkSummaryAccess = { principal: "operator", repos: [SHOP] };
  const read = groups({}, mine), rows = workStateRows(store, later, mine).filter(row => row.needs);
  expect(rows.map(row => row.rootId).sort()).toEqual(["checkout", "emails", "listing-page"]);
  expect(forYouView(read, { project: null, rows: rows.length, name: () => null, first: true })).toMatchObject({ count: 3, grouped: ["listing-page"] });
  // Approving the plan doesn't start them, and their lines say why.
  expect(read.groups[0]!.sentence).toBe("Holding up 2 approved tasks.");
  expect(rowsOf(read, "listing-page")).toEqual(["Checkout: Needs you, Payments didn't finish", "Emails: Needs you, a task in another project didn't finish"]);
  expect(unblockLine(read)?.line).toBe("1 approval holds up 2 tasks");
});

test("a task behind two failures is folded only while both failures are shown", () => {
  task("search", "approved");
  task("payments", "approved", [], OTHER);
  task("checkout", "approved", ["search", "payments"]);
  for (const id of ["search", "payments"]) setState(id, "failed");
  const read = groups({ search: "failed", payments: "failed" });
  expect(read.groups.map(one => one.id)).toEqual(["search", "payments"]);
  // On the shop's own list the other project's failure isn't there to explain it.
  expect(forYouView(read, { project: SHOP, rows: 2, name: () => null, first: true })).toMatchObject({ count: 2, grouped: ["search"] });
});

test("nothing is called approved, next or unblocked unless it is", () => {
  task("listing-page", "approval");
  for (const id of ["invalid", "unresolved", "paused", "keyless", "fine"]) task(id, "approved", ["listing-page"]);
  const run = (sql: string, ...params: string[]) => store.raw().prepare(sql).run(...params);
  run("UPDATE task_scope SET touches='nonsense' WHERE task_id='invalid'");
  run("UPDATE task_scope SET profile_state='unresolved',unresolved_reason='Choose an agent' WHERE task_id='unresolved'");
  run("UPDATE task_ref SET capability_requirements='[\"secret:STRIPE\"]' WHERE external_id='keyless'");
  const read = groups({ paused: "stopped" });
  expect(rowsOf(read, "listing-page")).toEqual(["Invalid: Plan isn't ready", "Unresolved: Plan isn't ready", "Paused: Paused", "Keyless: Approved", "Fine: Approved, starts next"]);
  expect(read.groups[0]!.sentence).toBe("Holding up 5 tasks, 3 approved.");
  expect(unblockLine(read)?.line).toBe("1 approval holds up 5 tasks");
});

test("a plan still behind a build, or behind work this person can't see, promises nothing", () => {
  task("listing-page", "approved");
  task("offerings", "approval", ["listing-page"]);
  task("booking", "approved", ["offerings"]);
  // Nor does it count work on another branch as held up by it.
  task("reports", "approval", ["listing-page"]);
  const read = groups({ "listing-page": "running" });
  expect(read.groups[0]).toMatchObject({ id: "offerings", sentence: "Holding up 1 approved task." });
  expect(rowsOf(read, "offerings")).toEqual(["Booking: Approved", "Reports: Needs approval, after Listing page"]);
  expect(unblockLine(read)?.line).toBe("1 approval holds up 1 task");
});

test("a plan behind work that a stopped builder or a sign-in holds up isn't next, and nothing says that work starts first", () => {
  task("listing-page", "approved");
  task("offerings", "approval", ["listing-page"]);
  task("booking", "approved", ["offerings"]);
  // Work shows one task for all that share the ask, so the others don't need a person themselves.
  for (const code of ["no-worker-online", "signed-out"]) expect(groups({ "listing-page": code }).groups, code).toEqual([]);
});

test("a cancelled task heading a group starts nothing", () => {
  task("listing-page", "approved");
  task("booking", "approved", ["listing-page"]);
  task("emails", "approved", ["booking"]);
  setState("listing-page", "cancelled");
  expect(rowsOf(groups(), "booking")).toEqual(["Emails: Approved"]);
});

test("a link to an earlier version of a task is never read as one to its newest", () => {
  task("listing-page", "approval");
  task("booking", "approved", ["listing-page"]);
  setState("listing-page", "failed");
  // The family's newest version is another task: approving that one doesn't free what waits for the failed first one.
  const read = forYouOf(store, everything, () => workStateRows(store, later, everything).map(row => row.rootId === "listing-page"
    ? { ...row, taskId: "listing-page-v2", code: "needs-approval", needs: true } : row));
  expect(read.groups).toEqual([]);
  expect(read.delta.size).toBe(0);
});

test("links of other projects and put-away tasks don't use up the limit", () => {
  const add = store.raw().prepare("INSERT INTO task_edge(blocked,blocker,until_landed) VALUES(?,?,0)");
  task("a-secret-head", "none", [], OTHER);
  for (let at = 0; at < 70; at++) task(`a-secret-${at}`, "none", [], OTHER);
  for (let at = 0; at < 70; at++) for (let ahead = 0; ahead < at; ahead++) add.run(`a-secret-${at}`, `a-secret-${ahead}`);
  for (let at = 0; at < 70; at++) task(`a-shelved-${at}`, "none");
  for (let at = 0; at < 70; at++) for (let ahead = 0; ahead < at; ahead++) add.run(`a-shelved-${at}`, `a-shelved-${ahead}`);
  store.raw().prepare("INSERT INTO task_archive(task_ref,by,by_kind,rule,reason,at) SELECT id,'operator','person',NULL,'done with',? FROM task_ref WHERE external_id LIKE 'a-shelved-%'").run(T0.toISOString());
  task("listing-page", "approval");
  task("booking", "approved", ["listing-page"]);
  expect(workForYou(store, later, { principal: "operator", repos: [SHOP] }).groups.map(one => one.id)).toEqual(["listing-page"]);
});

test("only a task that waits for tasks says so, and says a hidden one once", () => {
  task("listing-page", "approval");
  for (const id of ["paused", "waiting"]) task(id, "approved", ["listing-page"]);
  const read = groups({ paused: "retry-scheduled" });
  expect(read.waits.has("paused")).toBe(false);
  expect(waitsOf(read, "waiting")).toBe("Waits for Listing page");
  const hidden = { title: "Classified merger", admitted: false, state: "done", untilLanded: true };
  expect(taskWaits([{ id: "one", ...hidden }, { id: "two", ...hidden, state: "queued" }])!.map(one => one.text).join("")).toBe("Waits for a task in another project");
});

test("one project's own read says exactly what the whole read says of it, and reads only the projects its links reach", () => {
  const repos = [SHOP, OTHER, resolve("for-you-third"), resolve("for-you-alone")];
  // Links in every direction among the first three; the fourth has its own.
  const pick = (seed: number, of: number) => (seed * 7919 + 104_729) % of;
  for (let at = 0; at < 90; at++) {
    const mine = at % 6 === 5 ? 3 : pick(at, 3), plan = (["approved", "approval", "none"] as const)[pick(at + 3, 3)]!;
    const after = [pick(at * 3, 90), pick(at * 5 + 1, 90)].filter(one => one < at && (one % 6 === 5) === (mine === 3) && one % 11 !== 0);
    task(`task-${at}`, plan, [...new Set(after)].map(one => `task-${one}`), repos[mine]!);
  }
  task("own-plan", "approval", [], repos[3]!);
  task("own-next", "approved", ["own-plan"], repos[3]!);
  for (const at of [4, 13, 20]) setState(`task-${at}`, at === 20 ? "cancelled" : "failed");
  for (const access of [everything, { principal: "operator", repos: [repos[0]!, repos[2]!, repos[3]!] } as WorkSummaryAccess]) {
    const whole = workForYou(store, later, access);
    expect(whole.groups.length).toBeGreaterThan(2);
    for (const project of access.repos ?? repos) {
      const within: (readonly string[] | null)[] = [];
      const own = forYouOf(store, access, one => { within.push(one.repos); return workStateRows(store, later, one); }, project);
      const screen = (read: ForYou) => forYouView(read, { project, rows: 50, name: repo => repo, first: true });
      expect(screen(own), project).toEqual(screen(whole));
      const mine = new Set(workStateRows(store, later, { ...access, repos: [project] }).map(row => row.rootId));
      const waits = (read: ForYou) => [...read.waits].filter(([id]) => mine.has(id)).sort(([a], [b]) => a.localeCompare(b));
      expect(waits(own), project).toEqual(waits(whole));
      expect(within).toEqual([expect.not.arrayContaining(project === repos[3] ? repos.slice(0, 3) : [repos[3]])]);
    }
  }
  // Nothing linked to it: no family is read at all.
  task("lonely", "approval", [], resolve("for-you-lonely"));
  expect(forYouOf(store, everything, () => { throw Error("read families"); }, resolve("for-you-lonely")).groups).toEqual([]);
});

test("each project keeps its own first twenty groups, so its number is the same on every screen", () => {
  for (const [repo, name] of [[SHOP, "shop"], [OTHER, "other"]] as const) for (let at = 0; at < 22; at++) {
    task(`${name}-${at}`, "approval", [], repo);
    task(`${name}-${at}-next`, "approved", [`${name}-${at}`], repo);
  }
  const whole = workForYou(store, later, everything);
  for (const repo of [SHOP, OTHER]) expect(whole.groups.filter(one => one.repo === repo)).toHaveLength(20);
});

test("hundreds of plans before one long chain; past the limit, the plain list with every task on its own", () => {
  const add = store.raw().prepare("INSERT INTO task_edge(blocked,blocker,until_landed) VALUES(?,?,0)");
  store.transact(() => {
    for (let at = 0; at < 300; at++) { task(`step-${at}`, "none"); if (at > 0) add.run(`step-${at}`, `step-${at - 1}`); }
    for (let at = 0; at < 300; at++) { task(`plan-${at}`, "none"); add.run("step-0", `plan-${at}`); }
  });
  const codes = Object.fromEntries(Array.from({ length: 300 }, (_, at) => [`plan-${at}`, "waiting-decision"]));
  const read = groups(codes);
  expect(read.groups).toHaveLength(20);
  expect(read.groups[0]).toMatchObject({ id: "plan-0", waiting: { count: 300 } });
  // The Lead's line counts every one of them, not the twenty drawn.
  expect(unblockLine(read)?.line).toBe("300 questions hold up 300 tasks");
  store.transact(() => { for (let at = 0; at < 90; at++) for (let ahead = 0; ahead < at - 1; ahead++) add.run(`step-${at}`, `step-${ahead}`); });
  expect(groups(codes)).toMatchObject({ groups: [], heads: [] });
});
