/** Needs you, newest or oldest raised first (work-index.ts `order`): the server sorts and pages by when each began
 * waiting (its ask's own time, never a later edit), so every page continues the one before it in either order, with no
 * row twice and none missed. Over a throwaway store. */
import { afterAll, beforeAll, expect, test } from "vitest";
import { register } from "./runner.js";
import { addApprover, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { WorkIndexCursorError, workIndexPage, workOrderOf, type WorkOrder } from "./work-index.js";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const REPO = "/repos/order";
const DECISIONS = 100;
const access = { principal: "operator" as const, repos: [REPO] };
/** plan-0 was raised last (newest), plan-99 first (oldest), a minute apart. */
const raised = (i: number) => new Date(NOW.getTime() - (i + 10) * 60_000);
let store: Store;

beforeAll(() => {
  store = openStore(":memory:");
  register(store, { name: "builder-1", host: "test", capacity: 4, repos: [REPO], now: NOW, newToken: () => "tok" });
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", NOW);
  if (!addApprover(store, "sam", NOW).ok) throw new Error("sam");
  for (let i = 0; i < DECISIONS; i++) {
    const at = raised(i);
    store.createTask({ id: `plan-${i}`, title: `Task ${i}` }, at);
    store.placeTask(store.refFor("built-in", `plan-${i}`).id, REPO, {}, at);
    propose(store, { taskId: `plan-${i}`, goal: `Do ${i}`, touches: ["src/a.ts"], acceptance: [{ id: "c1", statement: "it works", how: null, evidence: ["check"] }], now: at });
  }
  // The oldest decision is edited now (its title, say): a later change, not a new ask, so it keeps its place.
  store.handle.prepare("UPDATE task SET updated_at = ? WHERE id = 'plan-99'").run(NOW.toISOString());
});
afterAll(() => store.close());

/** Every page of Needs you in `order`, 40 at a time. */
function pages(order: WorkOrder): string[][] {
  const out: string[][] = [];
  let cursor: string | null = null;
  do {
    const page = workIndexPage(store, NOW, access, { view: "needs-you", limit: 40, order, cursor });
    out.push(page.items.map(item => item.rootId));
    cursor = page.nextCursor;
  } while (cursor !== null && out.length < 10);
  return out;
}

test("100 decisions page 40 at a time in either order: each page continues the last, none twice, none missed", () => {
  const newest = pages("newest"), oldest = pages("oldest");
  expect(newest.map(one => one.length)).toEqual([40, 40, 20]);
  expect(oldest.map(one => one.length)).toEqual([40, 40, 20]);
  const ids = Array.from({ length: DECISIONS }, (_, i) => `plan-${i}`);
  expect(newest.flat()).toEqual(ids);
  expect(oldest.flat()).toEqual([...ids].reverse());
  // The default is newest first, and the first page of Oldest first holds the truly oldest, not the oldest of the newest 40.
  expect(workIndexPage(store, NOW, access, { view: "needs-you", limit: 40 }).items.map(item => item.rootId)).toEqual(newest[0]);
  expect(oldest[0]![0]).toBe("plan-99");
});

test("a row is listed and aged by when its ask was raised, never by a later edit", () => {
  const first = workIndexPage(store, NOW, access, { view: "needs-you", limit: 1, order: "oldest" }).items[0]!;
  expect(first.rootId).toBe("plan-99");
  expect(first.listedAt).toBe(raised(99).toISOString());
  // The edit moved its last change, not its place.
  expect(first.updatedAt).toBe(NOW.toISOString());
  expect(workIndexPage(store, NOW, access, { view: "needs-you", limit: 1 }).items[0]!.rootId).toBe("plan-0");
});

test("a cursor belongs to its order: one read newest first is refused for oldest first", () => {
  const cursor = workIndexPage(store, NOW, access, { view: "needs-you", limit: 40 }).nextCursor;
  expect(() => workIndexPage(store, NOW, access, { view: "needs-you", limit: 40, order: "oldest", cursor })).toThrow(WorkIndexCursorError);
});

test("the order a request asks for: the address, else the browser's cookie, else newest", () => {
  const url = (q: string) => new URL(`http://x/${q}`);
  expect(workOrderOf(url(""), undefined)).toBe("newest");
  expect(workOrderOf(url(""), "so-theme=dark; so-needs-order=oldest")).toBe("oldest");
  expect(workOrderOf(url("?order=newest"), "so-needs-order=oldest")).toBe("newest");
  expect(workOrderOf(url("?order=oldest"), undefined)).toBe("oldest");
  expect(workOrderOf(url("?order=sideways"), "xso-needs-order=oldest")).toBe("newest");
});

test("a cursor from before the listed time (version 2, which paged by last change) is refused, and the list restarts whole", () => {
  const fresh = workIndexPage(store, NOW, access, { view: "needs-you", limit: 40 }).nextCursor!;
  const decoded = JSON.parse(Buffer.from(fresh, "base64url").toString()) as Record<string, unknown>;
  expect(decoded["version"]).toBe(3);
  // The same place, as a page opened before the deploy wrote it: its own version, its time a last change.
  const old = Buffer.from(JSON.stringify({ ...decoded, version: 2, at: NOW.toISOString() })).toString("base64url");
  expect(() => workIndexPage(store, NOW, access, { view: "needs-you", limit: 40, cursor: old })).toThrow(WorkIndexCursorError);
  // From page 1 again: every decision once, the one edited after its ask included only once.
  const restarted = pages("newest").flat();
  expect(restarted.length).toBe(DECISIONS);
  expect(new Set(restarted).size).toBe(DECISIONS);
  expect(restarted.filter(id => id === "plan-99")).toEqual(["plan-99"]);
});
