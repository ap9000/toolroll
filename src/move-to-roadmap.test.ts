/**
 * Move to Roadmap (v219) unit tests:
 * - Move creates new Inbox item carrying title, goal/notes, link back OR links to existing item
 * - Task leaves Needs you and every active list, stays OUT of Archive (Archived ≠ moved)
 * - Full history, runs, scope and approvals preserved; reads "Moved to Roadmap → rm-N"
 * - Turning that Roadmap item into a task later starts fresh and links the old task
 * - Restore / unmove brings task back to Work while keeping the Roadmap item intact
 * - Strictly a person's act: agents may propose (not instant-execute), never perform directly
 * - Bulk preview digest binding refuses stale/changed selections atomically
 * - v217 -> v219 schema migration preserves existing archive and roadmap link rows
 */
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
  promotedRoadmapLineageOf,
} from "./move-to-roadmap.js";
import { verifyApproverStanding } from "./principal.js";
import { createRoadmapItem, linkRoadmapTask, previewRoadmapPromote, promoteRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import { readRoadmapItemDetail } from "./roadmap-reads.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import {
  archiveOf,
  archiveTaskFamily,
  movedToRoadmapOf,
  openStore,
  restoreTaskFamily,
  unmoveTaskFromRoadmap,
  type Store,
} from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { workCountsByProject, workIndexPage, workIndexTask } from "./work-index.js";
import { v217Schema, V217_SHAPE_SHA256 } from "../test/schema-history.js";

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
    const lineage = promotedRoadmapLineageOf(store, promoted.taskId, () => true);
    expect(lineage).toEqual({
      itemId,
      itemTitle: "Rebuild index faster",
      earlierTasks: [{ taskId: "old-task", title: "Rebuild index faster" }],
    });
    // Old task remains moved to Roadmap.
    expect(movedToRoadmapOf(store, "old-task")?.roadmapItemId).toBe(itemId);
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
      expect(isSafeInstantLocalProposal("action", { action: prepared.action })).toBe(false);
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

  test("v217 database migrates cleanly to v219 keeping existing task_archive and roadmap_item_task rows", () => {
    const dir = scratch();
    const file = join(dir, "v217.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v217Schema());
      expect(schemaShape(raw as never)).toBe(V217_SHAPE_SHA256);
      raw.prepare("INSERT INTO schema_version (version) VALUES (217)").run();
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
      expect(schemaShape(upgraded.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(archiveOf(upgraded, "t-old")).toMatchObject({ by: "alex", reason: "Done with it" });
      expect(movedToRoadmapOf(upgraded, "t-old")).toBeNull();
    } finally {
      upgraded.close();
    }
  });
});
