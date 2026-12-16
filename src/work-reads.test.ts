/** One request's work reads (work-reads.ts): the projection and the rows' saved facts are read once per request, and
 * never stand in for what changed since — a write, the clock or another reader's projects. */
import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { prefetchResultRuns, workCountsByProject, workIndexPage, workStateRows } from "./work-index.js";
import { WORK_READ_REUSE_MS, outsideWorkReads, readerOf, withPageSnapshot, withWorkReads, workReadsOf } from "./work-reads.js";
import { addApprover } from "./scope.js";
import type { WorkSummaryAccess } from "./work-summary.js";
import { LEAD_CLAIMED } from "./lead-voice.js";
import { runOwnerTag } from "./exec.js";
import { REVIEW_FOLLOW_UP_ACTION, REVIEW_FOLLOW_UP_FOLDED_ACTION, reviewFollowUpFolded, reviewFollowUpOf } from "./review-switch.js";
import { RUN_LEVEL_ACTION, runCheckLevel } from "./check-levels.js";
import { followUpChecksOf } from "./result-follow-ups.js";

const now = new Date("2026-11-13T12:00:00Z");
const operator: WorkSummaryAccess = { principal: "operator", repos: null, includeUnplaced: true };
let dir: string | undefined;
const stores: Store[] = [];
afterEach(() => {
  for (const one of stores.splice(0)) one.close();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function world(): Store {
  dir = mkdtempSync(join(tmpdir(), "so-work-reads-"));
  const store = openStore(join(dir, "orders.db"));
  stores.push(store);
  for (const [id, repo] of [["a", "/repo/one"], ["b", "/repo/one"], ["c", "/repo/two"], ["d", null]] as const) {
    store.createTask({ id, title: `task ${id}` }, now);
    if (repo !== null) store.placeTask(store.refFor("built-in", id).id, repo, {}, now);
  }
  return store;
}
/** The kept copies holding rows: a request's copy is emptied when it ends (its table stays, work-reads.ts `made`). */
const temps = (store: Store) => store.handle.prepare("SELECT name FROM sqlite_temp_master WHERE type='table' ORDER BY name").all().map(row => String(row["name"]))
  .filter(name => store.handle.prepare(`SELECT 1 AS hit FROM temp."${name}" LIMIT 1`).get() !== undefined);
const tempSchema = (store: Store) => Number(store.handle.prepare("PRAGMA temp.schema_version").get()?.["schema_version"]);
const page = (store: Store, access: WorkSummaryAccess = operator, at: Date = now) => workIndexPage(store, at, access, { view: "all", limit: 40 });

test("a page sees one committed version even for a row it first reads after another connection writes", () => {
  const store = world();
  const writer = openStore(join(dir!, "orders.db"));
  stores.push(writer);
  withPageSnapshot(store, () => {
    const reader = readerOf(store);
    expect(reader.getTask("a")?.state).toBe("queued");
    writer.handle.prepare("UPDATE task SET state = 'cancelled' WHERE id IN ('a', 'b')").run();
    expect(reader.getTask("b")?.state).toBe("queued");
  });
  withPageSnapshot(store, () => {
    expect(readerOf(store).getTask("a")?.state).toBe("cancelled");
    expect(readerOf(store).getTask("b")?.state).toBe("cancelled");
  });
});

test("a read wrapper shares its database's process owner and keeps other databases separate", () => {
  const first = openStore(":memory:"), second = openStore(":memory:");
  stores.push(first, second);
  withWorkReads(() => {
    const owner = runOwnerTag(readerOf(first), 1);
    expect(owner).toBe(runOwnerTag(first, 1));
    expect(owner).not.toBe(runOwnerTag(readerOf(second), 1));
  });
});

test("the batched ledger keeps the first review follow-up, the folded flag and the project's own check separate", () => {
  const store = world();
  const run = store.startRun({ taskRef: store.refFor("built-in", "a").id, leaseId: "l", runner: "r", branch: "b", worktree: "/w",
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" }, now });
  const add = (action: string, outcome: string, repo = "/repo/one") =>
    store.recordAction({ runId: run, taskId: "a", repo, action, outcome, source: "work", at: now.toISOString(), actor: "system" });
  add(REVIEW_FOLLOW_UP_ACTION, "first");
  add(REVIEW_FOLLOW_UP_ACTION, "second");
  add(REVIEW_FOLLOW_UP_FOLDED_ACTION, "parent");
  add(RUN_LEVEL_ACTION, "quick");
  add(RUN_LEVEL_ACTION, "full", "/repo/two");
  const read = (s: Store) => [reviewFollowUpOf(s, run), reviewFollowUpFolded(s, run), runCheckLevel(s, run), followUpChecksOf(s, run, now)];
  expect(read(store)).toEqual(["first", true, "quick", []]);
  withWorkReads(() => {
    prefetchResultRuns(store, [run]);
    const reader = readerOf(store);
    expect(read(reader)).toEqual(read(store));
    add(RUN_LEVEL_ACTION, "full");
    expect(runCheckLevel(reader, run)).toBe("full");
  });
});

test("outside a request nothing is kept; inside one the projection is read once and gone when it ends", () => {
  const store = world();
  expect(workReadsOf(store)).toBeNull();
  const plain = { page: page(store), states: workStateRows(store, now, operator), counts: workCountsByProject(store, now, operator) };
  expect(temps(store)).toEqual([]);
  const kept = withWorkReads(() => {
    const read = { page: page(store), states: workStateRows(store, now, operator), counts: workCountsByProject(store, now, operator) };
    // Three reads, one projection.
    expect(temps(store)).toEqual(["so_work_ranked_0"]);
    return read;
  });
  expect(kept).toEqual(plain);
  expect(temps(store)).toEqual([]);
});

test("result snapshots keep the compiled projection but re-read each reader's projects and current rows", () => {
  const store = world();
  const prepared = vi.spyOn(store.handle, "prepare");
  const read = (repo: string) => withPageSnapshot(store, () =>
    workStateRows(readerOf(store), now, { ...operator, repos: [repo], includeUnplaced: false }));
  expect(read("/repo/two").map(row => row.taskId)).toEqual(["c"]);
  expect(read("/repo/one").map(row => row.taskId).sort()).toEqual(["a", "b"]);
  store.setTaskState("c", "cancelled", now);
  expect(read("/repo/two")).toMatchObject([{ taskId: "c", code: "cancelled" }]);
  // One CREATE, then the same prepared INSERT fills the empty table for each later request.
  expect(prepared.mock.calls.filter(([sql]) => sql.includes("ranked AS MATERIALIZED"))).toHaveLength(2);
  prepared.mockRestore();
});

test("a later request refills the kept copy's table: the schema never changes, so no prepared statement compiles again", () => {
  const store = world();
  withWorkReads(() => page(store));
  const schema = tempSchema(store);
  for (let i = 0; i < 3; i++) {
    const read = withWorkReads(() => ({ page: page(store), counts: workCountsByProject(store, now, operator) }));
    expect(read).toEqual(withoutReads(() => ({ page: page(store), counts: workCountsByProject(store, now, operator) })));
    // A write between requests: the refilled copy reads it.
    store.setTaskState("a", i % 2 === 0 ? "cancelled" : "queued", now);
    expect(withWorkReads(() => page(store))).toEqual(withoutReads(() => page(store)));
  }
  expect(tempSchema(store)).toBe(schema);
  expect(temps(store)).toEqual([]);
});

test("a write during the request is read at once: nothing kept from before it stands in", () => {
  const store = world();
  withWorkReads(() => {
    const before = page(store);
    expect(before.items.find(item => item.rootId === "a")?.state).toBe("queued");
    store.setTaskState("a", "cancelled", now);
    const after = page(store);
    expect(after.items.find(item => item.rootId === "a")?.state).toBe("cancelled");
    expect(after).toEqual(withoutReads(() => page(store)));
  });
});

test("another reader's projects are another projection: a narrower reader never reads the wider one's rows", () => {
  const store = world();
  const narrow: WorkSummaryAccess = { principal: "operator", repos: ["/repo/two"], includeUnplaced: false };
  withWorkReads(() => {
    expect(page(store).items.map(item => item.rootId).sort()).toEqual(["a", "b", "c", "d"]);
    const limited = page(store, narrow);
    expect(limited.items.map(item => item.rootId)).toEqual(["c"]);
    expect(limited).toEqual(withoutReads(() => page(store, narrow)));
    expect(temps(store)).toHaveLength(2);
  });
});

test("inputs that decide no row share one copy; once they decide one, each reader reads its own", () => {
  const store = world();
  const placedOnly: WorkSummaryAccess = { principal: "operator", repos: null, includeUnplaced: false };
  const asAlex: WorkSummaryAccess = { ...operator, viewer: "alex" };
  const reads = () => withWorkReads(() => {
    const out = [page(store), page(store, placedOnly), page(store, asAlex)];
    return { out, copies: temps(store).length };
  });
  // Unplaced work (task d) and no lead claims: the unplaced copy is its own, the lead's reader shares the operator's.
  let seen = reads();
  expect(seen.copies).toBe(2);
  expect(seen.out).toEqual([page(store), page(store, placedOnly), page(store, asAlex)]);
  // Place d: nothing unplaced is left, so admitting unplaced work admits nothing.
  store.placeTask(store.refFor("built-in", "d").id, "/repo/two", {}, now);
  seen = reads();
  expect(seen.copies).toBe(1);
  expect(seen.out).toEqual([page(store), page(store, placedOnly), page(store, asAlex)]);
  // Alex's lead takes a task on: alex's reader now reads it as claimed, the others don't.
  store.recordAction({ at: now.toISOString(), actor: "lead for alex", repo: "/repo/one", taskId: "a", runId: null, action: LEAD_CLAIMED, outcome: "on it", source: "work" });
  seen = reads();
  expect(seen.copies).toBe(2);
  expect(seen.out).toEqual([page(store), page(store, placedOnly), page(store, asAlex)]);
  expect(seen.out[2]!.items.find(item => item.rootId === "a")?.lead).toBeDefined();
  expect(seen.out[0]!.items.find(item => item.rootId === "a")?.lead).toBeUndefined();
});

test("the projection is kept only near the instant it was read for: a hold that ends later reads as ended", () => {
  const store = world();
  store.hold(store.refFor("built-in", "b").id, "wait a moment", new Date(now.getTime() + 1_000), now);
  const later = new Date(now.getTime() + WORK_READ_REUSE_MS + 1_000);
  withWorkReads(() => {
    expect(page(store).items.find(item => item.rootId === "b")?.status.label).not.toBe(withoutReads(() => page(store, operator, later)).items.find(item => item.rootId === "b")?.status.label);
    expect(page(store, operator, later)).toEqual(withoutReads(() => page(store, operator, later)));
  });
});

test("saved answers are copies, and a write through the saving store forgets them", () => {
  const store = world();
  withWorkReads(() => {
    const reads = workReadsOf(store)!;
    const first = reads.store.getTask("a")!;
    (first as { title: string }).title = "changed by a caller";
    expect(reads.store.getTask("a")!.title).toBe("task a");
    reads.store.setTaskState("a", "cancelled", now);
    expect(reads.store.getTask("a")!.state).toBe("cancelled");
    // A write the saving store never saw (the store itself) is found on the next proof.
    store.setTaskState("b", "cancelled", now);
    expect(workReadsOf(store)!.store.getTask("b")!.state).toBe("cancelled");
  });
});

test("a read that only can't be saved (a change counter in it) keeps every saved answer; a write still drops them", () => {
  const store = world();
  const sqlite = createRequire(import.meta.url)("node:sqlite") as { StatementSync: { prototype: Record<string, (...args: unknown[]) => unknown> } };
  let statements = 0;
  const originals = (["run", "get", "all", "iterate"] as const).map(name => [name, sqlite.StatementSync.prototype[name]!] as const);
  const counting = <T>(run: () => T): T => {
    for (const [name, original] of originals) sqlite.StatementSync.prototype[name] = function (this: unknown, ...args: unknown[]) { statements++; return original.apply(this, args); };
    try { return run(); } finally { for (const [name, original] of originals) sqlite.StatementSync.prototype[name] = original; }
  };
  withWorkReads(() => {
    const saving = workReadsOf(store)!.store;
    expect(saving.getTask("a")!.title).toBe("task a");
    // The first custody check on a page used to evict even the saved facts read just above.
    runOwnerTag(saving, 1);
    // Owner mode's own check (0.9.135) is such a read. It used to drop every saved answer, so each later read went to the
    // database again: a task page built its facts three times and the Result tab ran ~1,000 statements instead of ~630.
    expect(Number(saving.handle.prepare("SELECT total_changes() AS n").get()?.["n"])).toBeGreaterThanOrEqual(0);
    statements = 0;
    expect(counting(() => saving.getTask("a")!.title)).toBe("task a");
    expect(statements).toBe(0);
    // A write, even one the saving store never saw, is still read at once.
    store.setTaskState("a", "cancelled", now);
    expect(saving.getTask("a")!.state).toBe("cancelled");
  });
});

test("an async request keeps its reads until it ends, and drops them after", async () => {
  const store = world();
  await withWorkReads(async () => {
    page(store);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(temps(store)).toEqual(["so_work_ranked_0"]);
  });
  expect(temps(store)).toEqual([]);
});

test("a store or reader acquired earlier in the request never answers from before a write (Codex round 1, finding 1)", () => {
  const store = world();
  withWorkReads(() => {
    // Acquired once, used after writes made through the store itself (not through them).
    const saving = workReadsOf(store)!.store, reader = readerOf(store);
    expect(saving.getTask("a")!.state).toBe("queued");
    expect(reader.getTask("a")!.state).toBe("queued");
    store.setTaskState("a", "cancelled", now);
    expect(saving.getTask("a")!.state).toBe("cancelled");
    expect(reader.getTask("a")!.state).toBe("cancelled");
    // A derived value is proved before its reuse too.
    const reads = workReadsOf(store)!;
    let computed = 0;
    expect(reads.value("n", () => ++computed)).toBe(1);
    expect(reads.value("n", () => ++computed)).toBe(1);
    store.setTaskState("b", "cancelled", now);
    expect(reads.value("n", () => ++computed)).toBe(2);
  });
});

test("a grant removed or an account revoked mid-request is read by the next read of the same request", () => {
  const store = world();
  const alex = addApprover(store, "alex", now);
  const pat = alex.ok ? addApprover(store, "pat", now, { name: "alex", token: alex.token }) : alex;
  expect(pat.ok).toBe(true);
  expect(store.setAccountProjects("pat", ["/repo/one", "/repo/two"], "alex", now).ok).toBe(true);
  withWorkReads(() => {
    const saving = workReadsOf(store)!.store;
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(true);
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(true);
    expect(store.setAccountProjects("pat", ["/repo/one"], "alex", now).ok).toBe(true);
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(false);
    expect(saving.accountCanAccess("pat", "/repo/one")).toBe(true);
    expect(store.revokeAccount("pat", "alex", now).ok).toBe(true);
    expect(saving.accountCanAccess("pat", "/repo/one")).toBe(false);
    expect(readerOf(store).accountOf("pat")?.revokedAt).not.toBeNull();
  });
});

test("a grant written then rolled back in the same request never reads as granted (rollback counts)", () => {
  const store = world();
  const alex = addApprover(store, "alex", now);
  const pat = alex.ok ? addApprover(store, "pat", now, { name: "alex", token: alex.token }) : alex;
  expect(pat.ok).toBe(true);
  expect(store.setAccountProjects("pat", ["/repo/one"], "alex", now).ok).toBe(true);
  const grant = (projects: string[]) => store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = 'pat'").run(JSON.stringify(projects));
  withWorkReads(() => {
    const saving = workReadsOf(store)!.store;
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(false);
    // A whole transaction rolled back.
    store.handle.exec("BEGIN");
    grant(["/repo/one", "/repo/two"]);
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(true);
    store.handle.exec("ROLLBACK");
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(false);
    // A savepoint rolled back to, then released, inside a transaction that commits.
    store.handle.exec("BEGIN");
    store.handle.exec("SAVEPOINT grant_try");
    grant(["/repo/one", "/repo/two"]);
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(true);
    store.handle.exec("ROLLBACK TO grant_try");
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(false);
    store.handle.exec("RELEASE grant_try");
    store.handle.exec("COMMIT");
    expect(saving.accountCanAccess("pat", "/repo/two")).toBe(false);
    expect(readerOf(store).accountCanAccess("pat", "/repo/one")).toBe(true);
  });
});

test("a rollback run through a prepared statement's get() or all() counts as well (Codex round 2, finding 2)", () => {
  const store = world();
  const alex = addApprover(store, "alex", now);
  const pat = alex.ok ? addApprover(store, "pat", now, { name: "alex", token: alex.token }) : alex;
  expect(pat.ok).toBe(true);
  expect(store.setAccountProjects("pat", ["/repo/one"], "alex", now).ok).toBe(true);
  const grant = () => store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = 'pat'").run(JSON.stringify(["/repo/one", "/repo/two"]));
  withWorkReads(() => {
    const saving = workReadsOf(store)!.store;
    for (const via of ["get", "all"] as const) {
      expect(saving.accountCanAccess("pat", "/repo/two")).toBe(false);
      store.handle.prepare("BEGIN")[via]();
      grant();
      expect(saving.accountCanAccess("pat", "/repo/two")).toBe(true);
      store.handle.prepare("ROLLBACK")[via]();
      expect(saving.accountCanAccess("pat", "/repo/two"), `ROLLBACK through ${via}()`).toBe(false);
      store.handle.prepare("BEGIN")[via]();
      store.handle.prepare("SAVEPOINT grant_try")[via]();
      grant();
      expect(saving.accountCanAccess("pat", "/repo/two")).toBe(true);
      store.handle.prepare("ROLLBACK TO grant_try")[via]();
      expect(saving.accountCanAccess("pat", "/repo/two"), `ROLLBACK TO through ${via}()`).toBe(false);
      store.handle.prepare("RELEASE grant_try")[via]();
      store.handle.prepare("COMMIT")[via]();
    }
  });
});

test("a projection built after another process committed drops everything kept from before it (Codex round 2, finding 1)", async () => {
  const store = world();
  await withWorkReads(async () => {
    const reads = workReadsOf(store)!;
    const saving = reads.store;
    let computed = 0, oldFills = 0;
    // Kept in this turn, before the other process commits: an answer, a value and a projection.
    expect(saving.getTask("c")!.state).toBe("queued");
    expect(reads.value("v", () => ++computed)).toBe(1);
    const fill = (name: string, made: boolean) => store.handle.exec(made ? `INSERT INTO temp."${name}" SELECT state FROM task WHERE id = 'c'` : `CREATE TEMP TABLE "${name}" AS SELECT state FROM task WHERE id = 'c'`);
    const fillOld = (name: string, made: boolean) => { oldFills++; fill(name, made); };
    const old = reads.ranked("old", now, fillOld)!;
    expect(store.handle.prepare(`SELECT state FROM temp."${old}"`).get()?.["state"]).toBe("queued");
    execFileSync(process.execPath, ["--no-warnings", "-e", `const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE task SET state = 'cancelled' WHERE id = 'c'").run(); db.close();`, join(dir!, "orders.db")]);
    // Same turn: a new projection, built after the commit, reads it.
    const fresh = reads.ranked("new", now, fill)!;
    expect(store.handle.prepare(`SELECT state FROM temp."${fresh}"`).get()?.["state"]).toBe("cancelled");
    await Promise.resolve();
    // Later turns: nothing kept from before the commit answers.
    expect(saving.getTask("c")!.state).toBe("cancelled");
    expect(reads.value("v", () => ++computed)).toBe(2);
    const again = reads.ranked("old", now, fillOld)!;
    expect(oldFills).toBe(2);
    expect(store.handle.prepare(`SELECT state FROM temp."${again}"`).get()?.["state"]).toBe("cancelled");
  });
});

test("a lead's filtered list reads over the kept copy as over the projection, and another lead's is its own", () => {
  const store = world();
  const ref = (id: string) => store.refFor("built-in", id).id;
  for (const lead of ["lead-1", "lead-2"]) store.handle.prepare("INSERT INTO team_lead(id,name,instructions,status,created_by,created_at) VALUES (?,?,?,?,?,?)").run(lead, lead, "", "active", "alex", now.toISOString());
  const own = store.handle.prepare("INSERT INTO team_task_owner(task_ref,lead,changed_by,changed_at) VALUES (?,?,?,?)");
  own.run(ref("a"), "lead-1", "alex", now.toISOString()); own.run(ref("c"), "lead-1", "alex", now.toISOString()); own.run(ref("b"), "lead-2", "alex", now.toISOString());
  const lead = (leadId: string) => workIndexPage(store, now, operator, { view: "all", limit: 40, leadId });
  withWorkReads(() => {
    expect(lead("lead-1").items.map(item => item.rootId).sort()).toEqual(["a", "c"]);
    expect(lead("lead-2").items.map(item => item.rootId)).toEqual(["b"]);
    expect(lead("lead-1")).toEqual(withoutReads(() => lead("lead-1")));
    expect(lead("lead-2")).toEqual(withoutReads(() => lead("lead-2")));
    expect(temps(store)).toHaveLength(2);
  });
});

test("a commit by another process is read from the next turn on", async () => {
  const store = world();
  await withWorkReads(async () => {
    const saving = workReadsOf(store)!.store;
    expect(saving.getTask("c")!.state).toBe("queued");
    expect(page(store).items.find(item => item.rootId === "c")?.state).toBe("queued");
    // Another process (no Store of this one counts its write): only the file's data version says it committed.
    execFileSync(process.execPath, ["--no-warnings", "-e", `const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE task SET state = 'cancelled' WHERE id = 'c'").run(); db.close();`, join(dir!, "orders.db")]);
    await Promise.resolve();
    expect(saving.getTask("c")!.state).toBe("cancelled");
    expect(page(store).items.find(item => item.rootId === "c")?.state).toBe("cancelled");
  });
});

test("a write while the projection is built is never stamped as new: the copy is rebuilt, or not kept (finding 2)", () => {
  const store = world();
  withWorkReads(() => {
    const reads = workReadsOf(store)!;
    let fills = 0;
    // The first build writes while it fills: its copy is dropped and built again.
    const table = reads.ranked("k", now, (name, made) => {
      fills++;
      store.handle.exec(made ? `INSERT INTO temp."${name}" SELECT state FROM task WHERE id = 'a'` : `CREATE TEMP TABLE "${name}" AS SELECT state FROM task WHERE id = 'a'`);
      if (fills === 1) store.setTaskState("a", "cancelled", now);
    });
    expect(fills).toBe(2);
    expect(table).not.toBeNull();
    expect(store.handle.prepare(`SELECT state FROM temp."${table}"`).get()?.["state"]).toBe("cancelled");
    // Every build writes: after three tries nothing is kept and the caller reads the projection itself.
    let always = 0;
    expect(reads.ranked("j", now, (name, made) => {
      always++;
      store.handle.exec(made ? `INSERT INTO temp."${name}" SELECT 'one'` : `CREATE TEMP TABLE "${name}" AS SELECT 1 AS one`);
      store.setTaskState("b", always % 2 === 0 ? "queued" : "cancelled", now);
    })).toBeNull();
    expect(always).toBe(3);
    // Those writes also dropped the first copy: nothing kept stands for a database that has since changed.
    expect(temps(store)).toEqual([]);
  });
});

/** The same read with no request around it, as every read was before. */
const withoutReads = <T>(run: () => T): T => outsideWorkReads(run);

test("stopping retries reads as the workbench's On hold; other holds keep their own words", () => {
  const store = world();
  store.holdOwned({ taskRef: store.refFor("built-in", "a").id, ownerKind: "operator", ownerId: "alex", reason: "stopped retrying from the terminal", until: null }, now);
  expect(page(store).items.find(item => item.rootId === "a")?.status).toMatchObject({ label: "On hold", detail: "you stopped retrying" });
  store.holdOwned({ taskRef: store.refFor("built-in", "b").id, ownerKind: "operator", ownerId: "alex", reason: "Waiting for the design review", until: null }, now);
  expect(page(store).items.find(item => item.rootId === "b")?.status.label).not.toBe("On hold");
});

test("a promise cannot escape a page transaction", () => {
  const store = world();
  const asynchronous = (() => Promise.resolve(1)) as unknown as () => number;
  expect(() => withPageSnapshot(store, asynchronous)).toThrow(/synchronous/);
  expect(withPageSnapshot(store, () => 1)).toBe(1);
});
