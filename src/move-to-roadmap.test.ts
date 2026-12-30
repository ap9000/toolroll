/**
 * Move to Roadmap (v220) unit tests:
 * - Move creates new Inbox item carrying title, goal/notes, link back OR links to existing item
 * - Task leaves Needs you and every active list, stays OUT of Archive (Archived ≠ moved)
 * - Full history, runs, scope and approvals preserved; reads "Moved to Roadmap → rm-N"
 * - Turning that Roadmap item into a task later starts fresh and links the old task
 * - Restore / unmove brings task back to Work while keeping the Roadmap item intact
 * - Strictly a person's act: agents may propose (not instant-execute), never perform directly
 * - Bulk preview digest binding refuses stale/changed selections atomically
 * - v217 and v219 -> v220 schema migration preserves existing archive and roadmap link rows
 */
import { asTokenRequest } from "./remote-run.js";
import { asksAPerson, keepAgentWords } from "./task-source.js";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { acquire } from "./claim.js";
import { prepareSharedAction } from "./chat-actions.js";
import { taskReadinessBlocker } from "./dispatch.js";
import { isSafeInstantLocalProposal } from "./lead-doors.js";
import {
  moveTasksToRoadmap,
  previewMoveToRoadmap,
  taskRoadmapArchiveStateOf,
} from "./move-to-roadmap.js";
import { verifyApproverStanding } from "./principal.js";
import { createRoadmapItem, linkRoadmapTask, previewRoadmapPromote, promoteRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import { readRoadmapEvents, readRoadmapItemDetail, type RoadmapViewerAccess } from "./roadmap-reads.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import {
  archiveOf,
  archiveTaskFamily,
  movedToRoadmapOf,
  openStore,
  readSchemaVersion,
  restoreTaskFamily,
  SCHEMA_VERSION,
  unmoveTaskFromRoadmap,
  UPDATE_SAFE_MIGRATIONS,
  updateSafeSchema,
  type Store,
} from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { workCountsByProject, workIndexPage, workIndexTask } from "./work-index.js";
import { v217Schema, V217_SHAPE_SHA256, v219Schema, V219_SHAPE_SHA256 } from "../test/schema-history.js";

const T0 = new Date("2026-12-10T10:00:00.000Z");
const T1 = new Date("2026-12-10T10:05:00.000Z");
let REPO: string;
const ALL = { principal: "operator" as const, repos: null, includeUnplaced: true };

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "moveto-unit-"));
  dirs.push(dir);
  return dir;
}

let store: Store;
let alexToken: string;

beforeEach(() => {
  REPO = realpathSync(scratch());
  store = openStore(":memory:");
  for (const phase of ["build", "plan", "review"]) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", T0);
  }
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error("bootstrap failed");
  alexToken = added.token;
  store.upsertProject(REPO, "moveto", T0);
  register(store, { name: "mac-mini", host: "here", capacity: 4, repos: [REPO], now: T0, newToken: () => "tok-mac" });
});

afterEach(() => {
  store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seedTask(id: string, opts: { title?: string; goal?: string; approved?: boolean } = {}): number {
  store.createTask({ id, title: opts.title ?? `Fix ${id}` }, T0);
  const ref = store.refFor("built-in", id, "ours").id;
  store.placeTask(ref, REPO);
  propose(store, { taskId: id, goal: opts.goal ?? `Implement ${id} cleanly`, now: T0 });
  if (opts.approved === true) {
    const ok = approve(store, id, "alex", T0, store.getScope(id)!.digest, alexToken);
    if (!ok.ok) throw new Error(`approve failed: ${ok.reason}`);
  }
  return ref;
}

function personActor(now = T1) {
  return {
    person: "alex",
    agent: null,
    role: "approver" as const,
    createdVia: "console" as const,
    repos: null as readonly string[] | null,
    includeUnscoped: true,
    now,
  };
}

function roadmapPersonCtx(now = T1): RoadmapWriteContext {
  return {
    actor: { person: "alex", agent: null },
    createdVia: "console",
    provenance: "person",
    repos: null,
    includeUnscoped: true,
    role: "approver",
    now,
  };
}

describe("Move to Roadmap core behaviour", () => {
  const PLAIN = { move: {}, by: <T>(run: () => T): T => run() };
  test.each<[string, (id: string) => void, string, (typeof PLAIN | { move: { reason: string; words?: "own" }; by: typeof PLAIN.by })?]>([
    ["a person's own task", () => {}, "person"],
    ["a person's own task with their reason", () => {}, "person", { move: { reason: "Not this month.", words: "own" }, by: PLAIN.by }],
    ["a person's own task with a reason nobody is known to have written", () => {}, "agent", { move: { reason: "Not this month." }, by: PLAIN.by }],
    ["a person's own task with a reason a token wrote", () => {}, "agent", { move: { reason: "Not this month.", words: "own" }, by: asTokenRequest }],
    ["a task from outside", id => store.recordTaskSource(id, { flow: 0, card: 0, entry: 0 }, JSON.stringify({ label: "GitHub", verified: "read:github", external: { id: null, url: null }, receipt: null }), T0), "external"],
    ["a task an agent wrote", id => keepAgentWords(store, id, T0), "external"],
    ["a tracker's task", id => { store.handle.prepare("UPDATE task_ref SET filed_via = 'sync' WHERE external_id = ?").run(id); }, "agent"],
    ["the Lead's task", id => { store.handle.prepare("UPDATE task_scope SET proposed_via = 'mate' WHERE task_id = ?").run(id); }, "lead"],
  ])("%s keeps whose words it holds on Roadmap, and when it is made a task again", (_whose, make, provenance, { move, by } = PLAIN) => {
    seedTask("moved", { title: "Tidy the queue", goal: "Remove the duplicate retries." });
    make("moved");
    const moved = by(() => moveTasksToRoadmap(store, personActor(), { taskIds: ["moved"], ...move }));
    if (!moved.ok) throw new Error(moved.message);
    const itemId = moved.moved[0]!.itemId;
    const shown = previewRoadmapPromote(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, itemId, {});
    if (!shown.ok) throw new Error(shown.message);
    const { itemVersion, proposalDigest, title, goal, acceptance } = shown.preview;
    const made = promoteRoadmapItem(store, roadmapPersonCtx(T1), itemId, { itemVersion, proposalDigest, repo: REPO, title, goal, acceptance });
    if (!made.ok || !made.taskId) throw new Error("not promoted");
    expect(store.handle.prepare("SELECT content_provenance AS from_ FROM roadmap_item").get()!["from_"]).toBe(provenance);
    expect([asksAPerson(store, made.taskId), store.sealScopeApproval(made.taskId, "alex", T1, {}, { kind: "mode", modeDigest: "d" })]).toEqual(provenance === "person" ? [false, true] : [true, false]);
  });

  test("creates a new Inbox item carrying title, goal/notes and link back; leaves Needs you & lists; stays out of Archive", () => {
    const ref = seedTask("auth-cleanup", { title: "Clean up session refresh", goal: "Remove duplicate refresh retries." });
    store.enqueueNotification({ dedupeKey: "n-auth", kind: "attention", subject: "Needs approval", body: "b", pushClass: "attention", source: { taskRef: ref } }, T0);
    const before = { task: store.getTask("auth-cleanup"), scope: store.getScope("auth-cleanup") };

    const moved = moveTasksToRoadmap(store, personActor(), {
      taskIds: ["auth-cleanup"],
      reason: "Defer until next milestone",
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.moved).toHaveLength(1);
    const itemId = moved.moved[0]!.itemId;
    expect(itemId).toBe("rm-1");
    expect(moved.moved[0]!.created).toBe(true);

    // Roadmap item is in Inbox, carries title, goal, move note, link back, and 'moved-from' linked task.
    const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, T1, itemId);
    expect(detail).not.toBeNull();
    expect(detail!.item.columnId).toBe("inbox");
    expect(detail!.item.title).toBe("Clean up session refresh");
    expect(detail!.item.body).toContain("Remove duplicate refresh retries.");
    expect(detail!.item.body).toContain("Defer until next milestone");
    expect(detail!.item.body).toContain("/t/auth-cleanup");
    expect(detail!.item.links).toEqual([{ label: "Original task (auth-cleanup)", url: "/t/auth-cleanup" }]);
    expect(detail!.item.allLinkedTasks).toHaveLength(1);
    expect(detail!.item.allLinkedTasks[0]).toMatchObject({
      taskId: "auth-cleanup",
      relation: "moved-from",
      statusWord: "Moved to Roadmap → rm-1",
      needsYou: false,
    });

    // Task leaves Needs you, All, and every active list, AND does NOT appear in Archive.
    const needs = workIndexPage(store, T1, ALL, { view: "needs-you" });
    expect(needs.items).toEqual([]);
    expect(needs.totals).toMatchObject({ all: 0, "needs-you": 0, archived: 0 });
    expect(workIndexPage(store, T1, ALL, { view: "all" }).items).toEqual([]);
    expect(workIndexPage(store, T1, ALL, { view: "archived" }).items).toEqual([]);
    expect(workCountsByProject(store, T1, ALL)[0]?.totals).toMatchObject({ all: 0, "needs-you": 0, archived: 0 });
    expect(store.countInboxScoped(null, T1).count).toBe(0);

    // Direct lookup reads "Moved to Roadmap → rm-1", not archived, and fails closed at claim/dispatch/approve doors.
    const direct = workIndexTask(store, "auth-cleanup", T1, ALL);
    expect(direct?.archived).toBeUndefined();
    expect(direct?.movedToRoadmap).toMatchObject({ itemId: "rm-1", by: "alex", reason: "Defer until next milestone" });
    expect(direct?.status.label).toBe("Moved to Roadmap → rm-1");
    expect(direct?.status.views).toEqual([]);
    expect(archiveOf(store, "auth-cleanup")).toBeNull();
    expect(movedToRoadmapOf(store, "auth-cleanup")).toMatchObject({ roadmapItemId: "rm-1", by: "alex" });
    expect(taskReadinessBlocker(store, ref, T1)).toMatchObject({ code: "archived" });
    expect(acquire(store, ref, "mac-mini", { token: "tok-mac", now: T1 })).toMatchObject({ ok: false, reason: "archived" });
    expect(approve(store, "auth-cleanup", "alex", T1, store.getScope("auth-cleanup")!.digest, alexToken)).toEqual({ ok: false, reason: "archived" });
    expect(store.handle.prepare("SELECT resolved_at FROM notification WHERE dedupe_key = 'n-auth'").get()?.["resolved_at"]).toBe(T1.toISOString());

    // Archiving an already-moved task is refused (Archived ≠ moved).
    expect(archiveTaskFamily(store, "auth-cleanup", { by: "alex", byKind: "person", rule: null, reason: "Archive" }, T1)).toMatchObject({ ok: false, reason: "moved" });

    // Full history (task row + scope bytes) preserved untouched.
    expect({ task: store.getTask("auth-cleanup"), scope: store.getScope("auth-cleanup") }).toEqual(before);
  });

  test("links to an existing Roadmap item picked by the person", () => {
    seedTask("dark-polish", { title: "Dark mode hover contrast" });
    const existing = createRoadmapItem(store, roadmapPersonCtx(T0), { title: "Polish dark mode tokens", repo: REPO });
    expect(existing.ok).toBe(true);
    if (!existing.ok || existing.itemId === null) return;

    const moved = moveTasksToRoadmap(store, personActor(), {
      taskIds: ["dark-polish"],
      itemId: existing.itemId,
      reason: "Grouped under existing epic",
    });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.moved[0]).toMatchObject({ taskId: "dark-polish", itemId: existing.itemId, created: false });

    const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, T1, existing.itemId);
    expect(detail!.item.allLinkedTasks).toHaveLength(1);
    expect(detail!.item.allLinkedTasks[0]).toMatchObject({ taskId: "dark-polish", relation: "moved-from" });
    expect(movedToRoadmapOf(store, "dark-polish")?.roadmapItemId).toBe(existing.itemId);
  });

  test("refuses running tasks without altering state", () => {
    const ref = seedTask("busy-task", { approved: true });
    expect(acquire(store, ref, "mac-mini", { token: "tok-mac", now: T0, ttlMs: 3_600_000 })).toMatchObject({ ok: true });

    const preview = previewMoveToRoadmap(store, T1, { taskIds: ["busy-task"], access: ALL });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.preview.eligible).toEqual([]);
      expect(preview.preview.skipped[0]).toMatchObject({ taskId: "busy-task", reason: "live" });
    }

    const moved = moveTasksToRoadmap(store, personActor(), { taskIds: ["busy-task"] });
    expect(moved.ok).toBe(false);
    if (!moved.ok) expect(moved.error).toBe("live");
    expect(movedToRoadmapOf(store, "busy-task")).toBeNull();
  });

  test("turning a moved-from Roadmap item into a task starts fresh and links the old task", () => {
    seedTask("old-task", { title: "Rebuild index faster", goal: "Avoid full scan on startup." });
    const moved = moveTasksToRoadmap(store, personActor(T0), { taskIds: ["old-task"] });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    const itemId = moved.moved[0]!.itemId;

    const preview = previewRoadmapPromote(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, itemId, { repo: REPO });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    // Moved-from does NOT count as already-promoted: turning it into a task starts fresh.
    expect(preview.preview.existingTaskIds).toEqual([]);
    expect(preview.preview.requiresAdditionalAck).toBe(false);

    const promoted = promoteRoadmapItem(store, roadmapPersonCtx(T1), itemId, {
      itemVersion: preview.preview.itemVersion,
      proposalDigest: preview.preview.proposalDigest,
      repo: REPO,
      title: preview.preview.title,
      goal: preview.preview.goal,
      acceptance: preview.preview.acceptance,
    });
    expect(promoted.ok).toBe(true);
    if (!promoted.ok || !promoted.taskId) return;
    expect(promoted.taskId).not.toBe("old-task");

    // The Roadmap item links BOTH the new promoted task and the old moved-from task.
    const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, T1, itemId);
    expect(detail!.item.allLinkedTasks.map(t => [t.taskId, t.relation])).toEqual(
      expect.arrayContaining([[promoted.taskId, "promoted"], ["old-task", "moved-from"]]),
    );
    // And the fresh task exposes lineage back to the Roadmap item and earlier moved task.
    const lineage = taskRoadmapArchiveStateOf(store, store.refFor("built-in", promoted.taskId).id, promoted.taskId, () => true).promotedFromRoadmap;
    expect(lineage).toEqual({
      itemId,
      itemTitle: "Rebuild index faster",
      earlierTasks: [{ taskId: "old-task", title: "Rebuild index faster" }],
    });
    // Old task remains moved to Roadmap.
    expect(movedToRoadmapOf(store, "old-task")?.roadmapItemId).toBe(itemId);
  });

  test("promotion events filter and redact earlierTasks from projects the viewer cannot see", () => {
    const repoB = realpathSync(scratch());
    store.upsertProject(repoB, "project-b", T0);
    const bob = addApprover(store, "bob", T0, { name: "alex", token: alexToken });
    if (!bob.ok) throw new Error("bob failed");
    expect(store.setAccountProjects("bob", [repoB], "alex", T0).ok).toBe(true);

    const alexAccess: RoadmapViewerAccess = { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true };
    const bobAccess: RoadmapViewerAccess = { person: "bob", repos: [repoB], includeUnscoped: false, canEdit: true, canPromote: true };

    // Case 1: mixed earlier tasks (one in private project A, one in visible project B), promoted by unrestricted Alex.
    seedTask("secret-a", { title: "Private A work" });
    store.createTask({ id: "visible-b", title: "Visible B work" }, T0);
    const refB = store.refFor("built-in", "visible-b", "ours").id;
    store.placeTask(refB, repoB);
    propose(store, { taskId: "visible-b", goal: "Visible B goal", now: T0 });

    const rm1 = createRoadmapItem(store, roadmapPersonCtx(T0), { title: "Shared B epic", repo: repoB });
    expect(rm1.ok && rm1.itemId).toBeTruthy();
    if (!rm1.ok || !rm1.itemId) return;
    expect(moveTasksToRoadmap(store, personActor(T0), { taskIds: ["secret-a", "visible-b"], itemId: rm1.itemId }).ok).toBe(true);

    const prev1 = previewRoadmapPromote(store, alexAccess, rm1.itemId, { repo: repoB });
    expect(prev1.ok).toBe(true);
    if (!prev1.ok) return;
    const prom1 = promoteRoadmapItem(store, roadmapPersonCtx(T1), rm1.itemId, {
      itemVersion: prev1.preview.itemVersion,
      proposalDigest: prev1.preview.proposalDigest,
      repo: repoB,
      title: prev1.preview.title,
      goal: prev1.preview.goal,
      acceptance: prev1.preview.acceptance,
    });
    expect(prom1.ok && prom1.taskId).toBeTruthy();
    if (!prom1.ok || !prom1.taskId) return;

    // Unrestricted Alex sees both earlier task IDs in detail activity and events API.
    const alexEv1 = readRoadmapEvents(store, alexAccess, { since: 0 }).events.find(e => e.kind === "promoted" && e.itemId === rm1.itemId);
    expect(alexEv1?.detail["earlierTasks"]).toContain("secret-a");
    expect(alexEv1?.detail["earlierTasks"]).toContain("visible-b");

    // Project-B-only Bob sees only visible-b, never secret-a, in BOTH readRoadmapEvents and readRoadmapItemDetail.
    const bobEvents1 = readRoadmapEvents(store, bobAccess, { since: 0 });
    const bobPromEv1 = bobEvents1.events.find(e => e.kind === "promoted" && e.itemId === rm1.itemId);
    expect(bobPromEv1?.detail["taskId"]).toBe(prom1.taskId);
    expect(bobPromEv1?.detail["earlierTasks"]).toBe("visible-b");
    expect(JSON.stringify(bobEvents1.events)).not.toContain("secret-a");

    const bobDetail1 = readRoadmapItemDetail(store, bobAccess, T1, rm1.itemId)!;
    const bobAct1 = bobDetail1.activity.find(e => e.kind === "promoted");
    expect(bobAct1?.detail["earlierTasks"]).toBe("visible-b");
    expect(JSON.stringify(bobDetail1.activity)).not.toContain("secret-a");

    // Case 2: ONLY a private project-A earlier task -> earlierTasks key is completely redacted for Bob.
    seedTask("only-secret-a", { title: "Only private A" });
    const rm2 = createRoadmapItem(store, roadmapPersonCtx(T0), { title: "Second B epic", repo: repoB });
    expect(rm2.ok && rm2.itemId).toBeTruthy();
    if (!rm2.ok || !rm2.itemId) return;
    expect(moveTasksToRoadmap(store, personActor(T0), { taskIds: ["only-secret-a"], itemId: rm2.itemId }).ok).toBe(true);

    const prev2 = previewRoadmapPromote(store, alexAccess, rm2.itemId, { repo: repoB });
    expect(prev2.ok).toBe(true);
    if (!prev2.ok) return;
    const prom2 = promoteRoadmapItem(store, roadmapPersonCtx(T1), rm2.itemId, {
      itemVersion: prev2.preview.itemVersion,
      proposalDigest: prev2.preview.proposalDigest,
      repo: repoB,
      title: prev2.preview.title,
      goal: prev2.preview.goal,
      acceptance: prev2.preview.acceptance,
    });
    expect(prom2.ok && prom2.taskId).toBeTruthy();
    if (!prom2.ok || !prom2.taskId) return;

    const bobEvents2 = readRoadmapEvents(store, bobAccess, { since: 0 });
    const bobPromEv2 = bobEvents2.events.find(e => e.kind === "promoted" && e.itemId === rm2.itemId);
    expect(bobPromEv2?.detail["taskId"]).toBe(prom2.taskId);
    expect(bobPromEv2?.detail["earlierTasks"]).toBeUndefined();
    expect(JSON.stringify(bobEvents2.events)).not.toContain("only-secret-a");

    const bobDetail2 = readRoadmapItemDetail(store, bobAccess, T1, rm2.itemId)!;
    const bobAct2 = bobDetail2.activity.find(e => e.kind === "promoted");
    expect(bobAct2?.detail["earlierTasks"]).toBeUndefined();
    expect(JSON.stringify(bobDetail2.activity)).not.toContain("only-secret-a");

    // Case 3: B-only promoter Bob promotes rm3 in B with private project-A moved task -> stored promotion event omits it.
    seedTask("hidden-before-promote", { title: "Hidden A before Bob promotes" });
    const rm3 = createRoadmapItem(store, roadmapPersonCtx(T0), { title: "Third B epic", repo: repoB });
    expect(rm3.ok && rm3.itemId).toBeTruthy();
    if (!rm3.ok || !rm3.itemId) return;
    expect(moveTasksToRoadmap(store, personActor(T0), { taskIds: ["hidden-before-promote"], itemId: rm3.itemId }).ok).toBe(true);

    const prev3 = previewRoadmapPromote(store, bobAccess, rm3.itemId, { repo: repoB });
    expect(prev3.ok).toBe(true);
    if (!prev3.ok) return;
    const bobWriteCtx: RoadmapWriteContext = {
      actor: { person: "bob", agent: null },
      createdVia: "console",
      provenance: "person",
      repos: [repoB],
      includeUnscoped: false,
      role: "approver",
      now: T1,
    };
    const prom3 = promoteRoadmapItem(store, bobWriteCtx, rm3.itemId, {
      itemVersion: prev3.preview.itemVersion,
      proposalDigest: prev3.preview.proposalDigest,
      repo: repoB,
      title: prev3.preview.title,
      goal: prev3.preview.goal,
      acceptance: prev3.preview.acceptance,
    });
    expect(prom3.ok && prom3.taskId).toBeTruthy();
    const rawDetail = String((store.handle.prepare("SELECT detail_json FROM roadmap_event WHERE item_id = ? AND kind = 'promoted' ORDER BY seq DESC LIMIT 1").get(Number(rm3.itemId.slice(3))) as { detail_json: string }).detail_json);
    expect(rawDetail).not.toContain("hidden-before-promote");
    expect(JSON.parse(rawDetail)["earlierTasks"]).toBeUndefined();
  });

  test("restore/unmove returns the task to Work while keeping the Roadmap item intact", () => {
    const ref = seedTask("revive-me", { title: "Add CSV export", approved: true });
    const before = { task: store.getTask("revive-me"), scope: store.getScope("revive-me") };
    const moved = moveTasksToRoadmap(store, personActor(T0), { taskIds: ["revive-me"] });
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    const itemId = moved.moved[0]!.itemId;

    // unmoveTaskFromRoadmap refuses a non-moved task, succeeds on a moved task.
    const restored = unmoveTaskFromRoadmap(store, "revive-me", "alex", T1);
    expect(restored).toMatchObject({ ok: true, refs: [ref], fromRoadmapItemId: itemId });
    expect(movedToRoadmapOf(store, "revive-me")).toBeNull();
    expect(archiveOf(store, "revive-me")).toBeNull();
    expect(unmoveTaskFromRoadmap(store, "revive-me", "alex", T1)).toMatchObject({ ok: false, reason: "not-moved" });

    // Task is back in Work and claimable; history & scope unchanged.
    expect(workIndexPage(store, T1, ALL, { view: "all" }).items.map(i => i.rootId)).toEqual(["revive-me"]);
    expect({ task: store.getTask("revive-me"), scope: store.getScope("revive-me") }).toEqual(before);

    // Roadmap item remains intact on the Roadmap; active 'moved-from' link cleared and unmove logged.
    const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, T1, itemId);
    expect(detail).not.toBeNull();
    expect(detail!.item.archivedAt).toBeNull();
    expect(detail!.item.allLinkedTasks).toEqual([]);
    expect(detail!.activity.some(ev => ev.kind === "linked" && ev.detail["action"] === "unmoved")).toBe(true);

    // restoreTaskFamily also handles moved tasks directly.
    const movedAgain = moveTasksToRoadmap(store, personActor(T1), { taskIds: ["revive-me"], itemId });
    expect(movedAgain.ok).toBe(true);
    const restoredAgain = restoreTaskFamily(store, "revive-me", "alex", T1);
    expect(restoredAgain).toMatchObject({ ok: true, fromRoadmapItemId: itemId });
  });

  test("restore/unmove requires access to BOTH the task project and linked Roadmap item project", () => {
    const repoB = realpathSync(scratch());
    store.upsertProject(repoB, "project-b", T0);

    const alice = addApprover(store, "alice", T0, { name: "alex", token: alexToken });
    const bob = addApprover(store, "bob", T0, { name: "alex", token: alexToken });
    const carol = addApprover(store, "carol", T0, { name: "alex", token: alexToken });
    if (!alice.ok || !bob.ok || !carol.ok) throw new Error("failed to create scoped approvers");
    expect(store.setAccountProjects("alice", [REPO], "alex", T0).ok).toBe(true);
    expect(store.setAccountProjects("bob", [repoB], "alex", T0).ok).toBe(true);
    expect(store.setAccountProjects("carol", [REPO, repoB], "alex", T0).ok).toBe(true);

    seedTask("cross-a", { title: "Task in A" });
    const itemBRes = createRoadmapItem(store, roadmapPersonCtx(T0), { title: "Epic in B", repo: repoB });
    expect(itemBRes.ok && itemBRes.itemId).toBeTruthy();
    if (!itemBRes.ok || !itemBRes.itemId) return;
    const itemBId = itemBRes.itemId;
    const itemBNum = Number(itemBId.slice(3));

    const moved = moveTasksToRoadmap(store, personActor(T0), { taskIds: ["cross-a"], itemId: itemBId });
    expect(moved.ok).toBe(true);

    const snapshotB = () => ({
      version: Number((store.handle.prepare("SELECT version FROM roadmap_item WHERE id = ?").get(itemBNum) as { version: number }).version),
      links: store.handle.prepare("SELECT task_id, relation FROM roadmap_item_task WHERE item_id = ? ORDER BY task_id").all(itemBNum),
      events: store.handle.prepare("SELECT seq, kind, detail_json FROM roadmap_event WHERE item_id = ? ORDER BY seq").all(itemBNum),
      restoredLedger: store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE task_id = 'cross-a' AND action = 'task restored'").get()?.["n"],
    });
    const beforeB = snapshotB();

    // A-only approver cannot restore or unmove a task linked to a Roadmap item in project B.
    expect(restoreTaskFamily(store, "cross-a", "alice", T1)).toMatchObject({ ok: false, reason: "blocked" });
    expect(unmoveTaskFromRoadmap(store, "cross-a", "alice", T1)).toMatchObject({ ok: false, reason: "blocked" });
    // B-only approver cannot restore or unmove a task from project A either.
    expect(restoreTaskFamily(store, "cross-a", "bob", T1)).toMatchObject({ ok: false, reason: "blocked" });
    expect(unmoveTaskFromRoadmap(store, "cross-a", "bob", T1)).toMatchObject({ ok: false, reason: "blocked" });

    // Project B's item, relation, version, event log, and task_archive are completely untouched.
    expect(movedToRoadmapOf(store, "cross-a")?.roadmapItemId).toBe(itemBId);
    expect(snapshotB()).toEqual(beforeB);

    // Unscoped global Roadmap item also refuses project-limited approver.
    seedTask("cross-global", { title: "Task in A linked to global item" });
    const globalItem = createRoadmapItem(store, roadmapPersonCtx(T0), { title: "Global epic", repo: null });
    expect(globalItem.ok && globalItem.itemId).toBeTruthy();
    if (!globalItem.ok || !globalItem.itemId) return;
    expect(moveTasksToRoadmap(store, personActor(T0), { taskIds: ["cross-global"], itemId: globalItem.itemId }).ok).toBe(true);
    expect(restoreTaskFamily(store, "cross-global", "alice", T1)).toMatchObject({ ok: false, reason: "blocked" });
    expect(movedToRoadmapOf(store, "cross-global")?.roadmapItemId).toBe(globalItem.itemId);

    // An approver with access to BOTH project A and project B succeeds.
    const restored = unmoveTaskFromRoadmap(store, "cross-a", "carol", T1);
    expect(restored).toMatchObject({ ok: true, fromRoadmapItemId: itemBId });
    expect(movedToRoadmapOf(store, "cross-a")).toBeNull();
    const afterB = snapshotB();
    expect(afterB.version).toBe(beforeB.version + 1);
    expect(afterB.links).toEqual([]);
    expect(afterB.events.length).toBe(beforeB.events.length + 1);
  });

  test("agents cannot perform the move; lead proposals are never auto-executed", () => {
    seedTask("agent-blocked");

    // Direct call with agent actor or agent createdVia is refused.
    expect(moveTasksToRoadmap(store, { ...personActor(), agent: "lead" }, { taskIds: ["agent-blocked"] })).toMatchObject({ ok: false, status: 403, error: "agent-forbidden" });
    expect(moveTasksToRoadmap(store, { ...personActor(), createdVia: "mcp-coordinator" }, { taskIds: ["agent-blocked"] })).toMatchObject({ ok: false, status: 403, error: "agent-forbidden" });
    expect(moveTasksToRoadmap(store, { ...personActor(), createdVia: "lead" }, { taskIds: ["agent-blocked"] })).toMatchObject({ ok: false, status: 403, error: "agent-forbidden" });
    expect(moveTasksToRoadmap(store, { ...personActor(), role: "viewer" }, { taskIds: ["agent-blocked"] })).toMatchObject({ ok: false, status: 403, error: "viewer-read-only" });

    // linkRoadmapTask refuses raw 'moved-from' links.
    const rm = createRoadmapItem(store, roadmapPersonCtx(T0), { title: "Existing item", repo: REPO });
    expect(rm.ok && rm.itemId).toBeTruthy();
    if (rm.ok && rm.itemId) {
      expect(linkRoadmapTask(store, roadmapPersonCtx(T1), rm.itemId, { action: "link", taskId: "agent-blocked", relation: "moved-from" })).toMatchObject({ ok: false, error: "use-move-to-roadmap" });
    }

    // Chat proposal prepares a confirmation card but is NEVER executed as a safe instant local proposal.
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      const prepared = prepareSharedAction(store, verified.who, "task_move_to_roadmap", { task: "agent-blocked", reason: "Track on roadmap" }, REPO, T1);
      expect(prepared.title).toContain("Move Fix agent-blocked to Roadmap");
      expect(isSafeInstantLocalProposal("action", { action: prepared })).toBe(false);
    }
    expect(movedToRoadmapOf(store, "agent-blocked")).toBeNull();
  });

  test("bulk preview digest binding refuses stale or mutated selections and changes nothing", () => {
    seedTask("bulk-a", { title: "First bulk task" });
    seedTask("bulk-b", { title: "Second bulk task" });

    const p1 = previewMoveToRoadmap(store, T1, { taskIds: ["bulk-a", "bulk-b"], reason: "Q1 backlog", access: ALL });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.preview.eligible.map(e => e.taskId)).toEqual(["bulk-a", "bulk-b"]);

    // Wrong digest is refused atomically.
    const bad = moveTasksToRoadmap(store, personActor(), {
      taskIds: ["bulk-a", "bulk-b"],
      reason: "Q1 backlog",
      digest: "0".repeat(32),
      requireDigest: true,
    });
    expect(bad).toMatchObject({ ok: false, status: 409, error: "changed" });
    expect(movedToRoadmapOf(store, "bulk-a")).toBeNull();
    expect(movedToRoadmapOf(store, "bulk-b")).toBeNull();

    // Changing reason invalidates digest.
    const changedReason = moveTasksToRoadmap(store, personActor(), {
      taskIds: ["bulk-a", "bulk-b"],
      reason: "Different reason",
      digest: p1.preview.digest,
      requireDigest: true,
    });
    expect(changedReason).toMatchObject({ ok: false, status: 409, error: "changed" });

    // Matching digest succeeds atomically.
    const applied = moveTasksToRoadmap(store, personActor(), {
      taskIds: ["bulk-a", "bulk-b"],
      reason: "Q1 backlog",
      digest: p1.preview.digest,
      requireDigest: true,
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.moved.map(m => m.taskId)).toEqual(["bulk-a", "bulk-b"]);
    expect(movedToRoadmapOf(store, "bulk-a")?.roadmapItemId).toBe("rm-1");
    expect(movedToRoadmapOf(store, "bulk-b")?.roadmapItemId).toBe("rm-2");
  });

  test("v217 and v219 databases migrate cleanly to current schema keeping existing task_archive and roadmap_item_task rows", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(220);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(218);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(219);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(220);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(221);
    expect(updateSafeSchema(219)).toBe(true);

    for (const [startVersion, schemaFn, expectedShape] of [
      [217, v217Schema, V217_SHAPE_SHA256],
      [219, v219Schema, V219_SHAPE_SHA256],
    ] as const) {
      const dir = scratch();
      const file = join(dir, `v${startVersion}.db`);
      const raw = new DatabaseSync(file);
      try {
        raw.exec(schemaFn());
        expect(schemaShape(raw as never)).toBe(expectedShape);
        raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(startVersion);
        raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, '11111111-1111-4111-8111-111111111111', '0123456789abcdef0123456789abcdef', ?)").run(T0.toISOString());
        raw.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-old', 'Old archived', 'done', ?, ?)").run(T0.toISOString(), T0.toISOString());
        raw.prepare("INSERT INTO task_ref (backend, external_id, origin) VALUES ('built-in', 't-old', 'ours')").run();
        const refId = Number((raw.prepare("SELECT id FROM task_ref WHERE external_id = 't-old'").get() as { id: number }).id);
        raw.prepare("INSERT INTO task_archive (task_ref, by, by_kind, rule, reason, at) VALUES (?, 'alex', 'person', NULL, 'Done with it', ?)").run(refId, T0.toISOString());
      } finally {
        raw.close();
      }

      const upgraded = openStore(file);
      try {
        expect(readSchemaVersion(upgraded.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
        expect(schemaShape(upgraded.handle)).toBe(BASELINE_SHAPE_SHA256);
        expect(archiveOf(upgraded, "t-old")).toMatchObject({ by: "alex", reason: "Done with it" });
        expect(movedToRoadmapOf(upgraded, "t-old")).toBeNull();
      } finally {
        upgraded.close();
      }
    }
  });
});
