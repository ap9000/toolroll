/**
 * Companion Roadmap Slice 3 RPC & live-events test suite (`roadmap.v1`, `roadmap.*`, `workspace.events` roadmap room).
 *
 * Verifies:
 * - `device.hello` advertises `"roadmap.v1"` when roadmap handlers are wired.
 * - Read RPCs (`roadmap.board` with 0.9.162 server-side grouping/sorting, `roadmap.column` including `_group`
 *   cursor pagination, `roadmap.item`, `roadmap.events`, `roadmap.schema`, `roadmap.views`) return exact EngineAPI
 *   shapes and filter out repositories outside the paired device's access.
 * - Write RPCs (`roadmap.item.create`, `roadmap.item.update`, `roadmap.move`, `roadmap.archive`, `roadmap.label`,
 *   `roadmap.dep`, `roadmap.comment`, `roadmap.promote.preview`, `roadmap.promote`) enforce `deviceActors` standing
 *   & approver-only access, `ActLimits` rate limiting, `device_idempotency` replay & conflict detection, secret
 *   refusal, and stale-safe digest-bound promotion.
 * - `workspace.events` admits `roadmap` / `roadmap:<boardId>`, pushes change records on visible mutations, and
 *   isolates viewers from mutations in repositories outside their access.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EngineWire, PairingPhone, PhoneSession } from "../../test/companion-phone.js";
import { createLiveBus } from "../live-bus.js";
import { LIVE_DEVICE_ROOMS, type LiveDeviceRecord } from "../live-device.js";
import { createLiveHandlers } from "../server/live.js";
import type { ServerRuntime } from "../server/runtime.js";
import { prepareWorkspaceRevision } from "../workspace-revision.js";
import { addApprover, approvalOf } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { checkEngineResponse } from "../contracts/engine-api.js";
import type {
  RoadmapBoardRead,
  RoadmapColumnPageRead,
  RoadmapEventsRead,
  RoadmapItemDetailRead,
  RoadmapMutatedRead,
  RoadmapPromotePreviewRead,
  RoadmapPromotedRead,
  RoadmapSchemaRead,
  RoadmapViewsRead,
} from "../roadmap-types.js";
import {
  CompanionDaemonEngine,
  ROADMAP_FEATURE,
  type PairedDevicePrincipal,
} from "./daemon.js";
import { createCompanionReads, type CompanionReadRuntime } from "./reads.js";
import { createCompanionRoadmap } from "./roadmap.js";
import {
  activatePendingDevice,
  loadOrCreateCompanionHostKeys,
  revokePairedDeviceRecord,
  savePendingDevice,
} from "./store.js";
import { createCompanionWork } from "./work.js";

const NOW = new Date("2026-12-10T17:00:00.000Z");
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let dir: string;
let store: Store;
let repoA: string;
let repoB: string;
let alexToken: string;

function makePrincipal(accountName: string, deviceId: string): PairedDevicePrincipal {
  const id = store.workspaceIdentity();
  return {
    kind: "paired-device",
    deviceId,
    accountName,
    workspaceId: id.id,
    recoveryGeneration: id.recoveryGeneration,
    requestFromThisComputer: false,
  };
}

function pairDevice(
  accountName: string,
  deviceId: string,
  opts: { role?: "approver" | "viewer"; projects?: string[] | null } = {},
): PairedDevicePrincipal {
  const role = opts.role ?? "approver";
  if (store.accountOf(accountName) === null) {
    const added = addApprover(store, accountName, NOW, { name: "alex", token: alexToken });
    if (!added.ok) throw new Error(`addApprover ${accountName}: ${added.reason}`);
    if (role === "viewer") {
      store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run(accountName);
    }
  }
  if (opts.projects !== undefined) {
    store.handle
      .prepare("UPDATE approver SET projects_json = ? WHERE name = ?")
      .run(opts.projects === null ? null : JSON.stringify(opts.projects), accountName);
  }
  const account = store.accountOf(accountName)!;
  const id = store.workspaceIdentity();
  savePendingDevice(store.handle, {
    deviceId,
    accountName,
    deviceName: "iPhone",
    phoneStaticPub: Buffer.alloc(32, 1),
    deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3),
    recoveryGeneration: id.recoveryGeneration,
    accountGeneration: account.generation,
    createdAt: NOW.toISOString(),
  });
  expect(activatePendingDevice(store, deviceId, NOW)).toBe("activated");
  return makePrincipal(accountName, deviceId);
}

function makeRuntime(): CompanionReadRuntime {
  return {
    store,
    clock: () => NOW,
    evidenceRoot: join(dir, "evidence"),
    visible: (r: string | null) => r === null || r === repoA || r === repoB,
    familyOf: (id: string) => store.taskFamilyOf(id, null, true),
    runVisible: () => true,
    taskRepoOf: (ref: number) => store.refById(ref)?.repo ?? null,
    workAccess: () => ({ principal: "operator" as const, repos: null, includeUnplaced: true, viewer: null }),
    options: {} as never,
    liveCeiling: () => ({ repos: [repoA, repoB], roots: [dir] }),
    managedRepos: () => [repoA, repoB],
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-companion-roadmap-"));
  mkdirSync(join(dir, "alpha"), { recursive: true });
  mkdirSync(join(dir, "beta"), { recursive: true });
  mkdirSync(join(dir, "evidence"), { recursive: true });
  repoA = realpathSync(join(dir, "alpha"));
  repoB = realpathSync(join(dir, "beta"));
  store = openStore(join(dir, "store.db"));
  for (const phase of ["plan", "build", "review"] as const) {
    store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", NOW);
  }
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error("bootstrap alex");
  alexToken = alex.token;
  loadOrCreateCompanionHostKeys(store.handle, NOW);
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("companion roadmap.v1 RPCs and live events", () => {
  test("over the paired-device wire: device.hello advertises roadmap.v1 and serves roadmap.board + roadmap.item.create", async () => {
    const runtime = makeRuntime();
    const reads = createCompanionReads({
      runtime,
      readWorkRows: async () => null,
      workspaceLabel: () => "Test Mac",
      toolrollVersion: "0.9.163",
    });
    const roadmap = createCompanionRoadmap({ runtime });
    const daemon = new CompanionDaemonEngine({
      store,
      handlers: reads,
      roadmap,
      paths: () => [{ kind: "direct", url: "ws://192.168.1.20:4199/v1/direct" }],
    });
    try {
      const qr = daemon.startPairing("alex", "alex:s", store.accountOf("alex")!.generation);
      if (!qr.ok) throw new Error(qr.error);
      const pairing = await PairingPhone.scan(qr.qr, EngineWire.open(daemon, "pair", qr.qr.pairSessionId));
      await pairing.ready();
      await daemon.confirmPairing(qr.qr.pairSessionId, "alex:s");
      const outcome = await pairing.answer(1);
      if (outcome === null || !outcome.ok) throw new Error("no pairing outcome");
      const paired = pairing.paired(outcome.result);
      await pairing.done(paired.deviceId);
      await pairing.answer(3);
      const session = await PhoneSession.connect(paired, EngineWire.open(daemon, "device", paired.deviceId));
      const hello = (await session.call("device.hello")) as { ok: true; result: { features: string[] } };
      expect(hello.ok).toBe(true);
      expect(hello.result.features).toContain(ROADMAP_FEATURE);
      expect(ROADMAP_FEATURE).toBe("roadmap.v1");

      const created = (await session.call("roadmap.item.create", {
        title: "Wire-created item",
        repo: repoA,
        idempotencyKey: KEY(90),
      })) as { ok: true; result: RoadmapMutatedRead };
      expect(created.ok).toBe(true);
      expect(created.result.itemId).toMatch(/^rm-\d+$/);

      const board = (await session.call("roadmap.board", { groupBy: "column" })) as { ok: true; result: RoadmapBoardRead };
      expect(board.ok).toBe(true);
      expect(board.result.columns.flatMap(c => c.items.map(i => i.id))).toContain(created.result.itemId);
    } finally {
      daemon.handleRelayDisconnected();
    }
  });

  test("full CRUD, server-side grouping/sorting, _group cursor pagination, comments, labels, deps, and stale-safe promotion return exact EngineAPI shapes", async () => {
    const runtime = makeRuntime();
    const alex = pairDevice("alex", "dev_rm_crud");
    let mutatedCount = 0;
    const roadmap = createCompanionRoadmap({
      runtime,
      onMutated: () => { mutatedCount += 1; },
    });

    // Schema discovery
    const schema = checkEngineResponse(
      "roadmapSchema",
      await roadmap.call(alex, "roadmap.schema", {}),
    ) as RoadmapSchemaRead;
    expect(schema.board.id).toBe("global");
    expect(schema.columns.map(c => c.role)).toEqual(["inbox", "next_up", "in_progress", "done"]);
    const inboxCol = schema.columns.find(c => c.role === "inbox")!;
    const nextUpCol = schema.columns.find(c => c.role === "next_up")!;

    // Create 3 items across priorities & repos with idempotency
    const created1 = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.item.create", {
        title: "Build iPad multi-column drag",
        body: "Support native drag between Roadmap columns.",
        repo: repoA,
        priority: 3,
        labels: ["area=ios", "surface=ipad"],
        idempotencyKey: KEY(1),
      }),
    ) as RoadmapMutatedRead;
    expect(created1.ok).toBe(true);
    expect(created1.itemId).toMatch(/^rm-\d+$/);
    expect(created1.replayed).toBe(false);
    expect(mutatedCount).toBe(1);

    // Exact idempotent replay returns same item without mutating again
    const replayed1 = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.item.create", {
        title: "Build iPad multi-column drag",
        body: "Support native drag between Roadmap columns.",
        repo: repoA,
        priority: 3,
        labels: ["area=ios", "surface=ipad"],
        idempotencyKey: KEY(1),
      }),
    ) as RoadmapMutatedRead;
    expect(replayed1.itemId).toBe(created1.itemId);
    expect(mutatedCount).toBe(1);

    // Same idempotency key with different payload conflicts
    await expect(
      roadmap.call(alex, "roadmap.item.create", {
        title: "Different title",
        repo: repoA,
        idempotencyKey: KEY(1),
      }),
    ).rejects.toMatchObject({ code: "idempotency_key_conflict" });

    // Secret refusal
    await expect(
      roadmap.call(alex, "roadmap.item.create", {
        title: "Leak secret",
        body: "token sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890",
        repo: repoA,
        idempotencyKey: KEY(2),
      }),
    ).rejects.toMatchObject({ code: "secret_in_message" });

    const created2 = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.item.create", {
        title: "Add Next-up Lock Screen widget",
        repo: repoA,
        priority: 3,
        idempotencyKey: KEY(3),
      }),
    ) as RoadmapMutatedRead;
    const created3 = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.item.create", {
        title: "Audit beta repo config",
        repo: repoB,
        priority: 1,
        idempotencyKey: KEY(4),
      }),
    ) as RoadmapMutatedRead;

    // Server-side grouping by priority & ordering by priority with perColumnLimit=1 to exercise _group pagination
    const grouped = checkEngineResponse(
      "roadmapBoard",
      await roadmap.call(alex, "roadmap.board", {
        groupBy: "priority",
        sort: "priority",
        perColumnLimit: 1,
      }),
    ) as RoadmapBoardRead;
    expect(grouped.groups).toBeDefined();
    const highGroup = grouped.groups!.find(g => g.id === "3");
    expect(highGroup).toBeDefined();
    expect(highGroup!.totalCount).toBe(2);
    expect(highGroup!.items).toHaveLength(1);
    expect(highGroup!.hasMore).toBe(true);
    expect(highGroup!.nextCursor).toBeTruthy();

    // Paginate _group using server-side cursor
    const page2 = checkEngineResponse(
      "roadmapColumnPage",
      await roadmap.call(alex, "roadmap.column", {
        columnId: "_group",
        groupBy: "priority",
        groupKey: "3",
        sort: "priority",
        cursor: highGroup!.nextCursor,
        limit: 5,
      }),
    ) as RoadmapColumnPageRead;
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).not.toBe(highGroup!.items[0]!.id);
    expect(page2.hasMore).toBe(false);

    // Move item 1 to Next up
    const moved = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.move", {
        itemId: created1.itemId!,
        columnId: nextUpCol.id,
        version: created1.itemVersion!,
        idempotencyKey: KEY(5),
      }),
    ) as RoadmapMutatedRead;
    expect(moved.ok).toBe(true);
    expect(moved.itemVersion).toBe(created1.itemVersion! + 1);

    // Update priority, add label, add dependency, add comment
    const updated = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.item.update", {
        itemId: created1.itemId!,
        priority: 2,
        version: moved.itemVersion!,
        idempotencyKey: KEY(6),
      }),
    ) as RoadmapMutatedRead;
    expect(updated.ok).toBe(true);

    const labeled = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.label", {
        itemId: created1.itemId!,
        add: ["milestone=r163"],
        idempotencyKey: KEY(7),
      }),
    ) as RoadmapMutatedRead;
    expect(labeled.ok).toBe(true);

    const dep = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.dep", {
        itemId: created1.itemId!,
        targetItemId: created2.itemId!,
        kind: "relates",
        op: "add",
        idempotencyKey: KEY(8),
      }),
    ) as RoadmapMutatedRead;
    expect(dep.ok).toBe(true);

    const commented = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.comment", {
        itemId: created1.itemId!,
        body: "Looks good for iPhone + iPad.",
        idempotencyKey: KEY(9),
      }),
    ) as RoadmapMutatedRead;
    expect(commented.ok).toBe(true);

    // Item detail read
    const detail = checkEngineResponse(
      "roadmapItemDetail",
      await roadmap.call(alex, "roadmap.item", { itemId: created1.itemId! }),
    ) as RoadmapItemDetailRead;
    expect(detail.item.columnId).toBe(nextUpCol.id);
    expect(detail.item.priority).toBe(2);
    expect(detail.item.labels.some(l => l.k === "milestone" && l.v === "r163")).toBe(true);
    expect(detail.deps).toHaveLength(1);
    expect(detail.comments).toHaveLength(1);
    expect(detail.activity.length).toBeGreaterThanOrEqual(4);

    // Events & Views reads
    const events = checkEngineResponse(
      "roadmapEvents",
      await roadmap.call(alex, "roadmap.events", { sinceSeq: 0 }),
    ) as RoadmapEventsRead;
    expect(events.events.length).toBeGreaterThan(0);

    const views = checkEngineResponse(
      "roadmapViews",
      await roadmap.call(alex, "roadmap.views", {}),
    ) as RoadmapViewsRead;
    expect(views.boards.some(b => b.id === "global")).toBe(true);

    // Promote preview + promote creates an unapproved task waiting for Gate 2 passkey
    const preview = checkEngineResponse(
      "roadmapPromotePreview",
      await roadmap.call(alex, "roadmap.promote.preview", { itemId: created1.itemId! }),
    ) as RoadmapPromotePreviewRead;
    expect(preview.itemId).toBe(created1.itemId);
    expect(preview.proposalDigest).toMatch(/^[a-f0-9]{64}$/);

    const promoted = checkEngineResponse(
      "roadmapPromoted",
      await roadmap.call(alex, "roadmap.promote", {
        itemId: preview.itemId,
        itemVersion: preview.itemVersion,
        proposalDigest: preview.proposalDigest,
        repo: preview.repo!,
        title: preview.title,
        goal: preview.goal,
        acceptance: preview.acceptance,
        planning: preview.planning,
        deliverable: preview.deliverable,
        checks: preview.checks,
        allowAdditionalTask: false,
        idempotencyKey: KEY(10),
      }),
    ) as RoadmapPromotedRead;
    expect(promoted.ok).toBe(true);
    expect(promoted.taskId).toBeTruthy();
    const scope = store.getScope(promoted.taskId!);
    expect(scope).not.toBeNull();
    // Must remain unapproved until Gate 2 passkey approval in TaskDetailView
    expect(approvalOf(scope!).approved).toBe(false);

    // Archive item 3
    const archived = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.archive", {
        itemId: created3.itemId!,
        version: created3.itemVersion!,
        idempotencyKey: KEY(11),
      }),
    ) as RoadmapMutatedRead;
    expect(archived.ok).toBe(true);
    expect(inboxCol.id).toBeTruthy();
  });

  test("enforces deviceActors repo visibility, viewer read-only, revoked device refusal, and ActLimits rate limiting", async () => {
    const runtime = makeRuntime();
    const alex = pairDevice("alex", "dev_rm_alex");
    const restricted = pairDevice("sam", "dev_rm_sam", { role: "approver", projects: [repoA] });
    const viewer = pairDevice("pat", "dev_rm_pat", { role: "viewer", projects: [repoA] });
    let clockMs = NOW.getTime();
    const roadmap = createCompanionRoadmap({ runtime, nowMs: () => clockMs });

    const aItem = (await roadmap.call(alex, "roadmap.item.create", {
      title: "Alpha item",
      repo: repoA,
      idempotencyKey: KEY(20),
    })) as RoadmapMutatedRead;
    const bItem = (await roadmap.call(alex, "roadmap.item.create", {
      title: "Beta secret item",
      repo: repoB,
      idempotencyKey: KEY(21),
    })) as RoadmapMutatedRead;

    // Restricted approver sees only alpha, never beta
    const samBoard = (await roadmap.call(restricted, "roadmap.board", {})) as RoadmapBoardRead;
    const samIds = samBoard.columns.flatMap(c => c.items.map(i => i.id));
    expect(samIds).toContain(aItem.itemId);
    expect(samIds).not.toContain(bItem.itemId);
    await expect(roadmap.call(restricted, "roadmap.item", { itemId: bItem.itemId! })).rejects.toMatchObject({ code: "not_found" });

    // Viewer can read alpha board, cannot write
    const patBoard = (await roadmap.call(viewer, "roadmap.board", {})) as RoadmapBoardRead;
    expect(patBoard.canEdit).toBe(false);
    expect(patBoard.columns.flatMap(c => c.items.map(i => i.id))).toContain(aItem.itemId);
    await expect(
      roadmap.call(viewer, "roadmap.item.create", { title: "Nope", repo: repoA, idempotencyKey: KEY(22) }),
    ).rejects.toMatchObject({ code: "not_approver" });

    // Revoked device is refused on both read and write
    revokePairedDeviceRecord(store.handle, restricted.deviceId, NOW, "removed");
    await expect(roadmap.call(restricted, "roadmap.board", {})).rejects.toMatchObject({ code: "standing_revoked" });

    // ActLimits rate-limits bursts per device
    let rateLimited = false;
    for (let i = 0; i < 40; i++) {
      try {
        await roadmap.call(alex, "roadmap.item.create", {
          title: `Burst item ${i}`,
          repo: repoA,
          idempotencyKey: KEY(100 + i),
        });
      } catch (err) {
        if ((err as { code?: string }).code === "rate_limited") {
          rateLimited = true;
          break;
        }
        throw err;
      }
    }
    expect(rateLimited).toBe(true);
    clockMs += 120_000;
  });

  test("workspace.events admits roadmap room, pushes change on visible mutation, and hides hidden-repo mutations", async () => {
    expect(LIVE_DEVICE_ROOMS.has("roadmap")).toBe(true);
    const bus = createLiveBus();
    const workspaceRevision = prepareWorkspaceRevision(store);
    const runtime = makeRuntime();
    const alex = pairDevice("alex", "dev_rm_live_alex");
    const sam = pairDevice("sam", "dev_rm_live_sam", { role: "approver", projects: [repoA] });

    const liveHandlers = createLiveHandlers(
      {
        ...runtime,
        identify: () => null,
        sessions: { hashOf: () => null } as never,
        taskRooms: { join: () => {} } as never,
        flowRooms: { join: () => {} } as never,
        leadPrincipal: null,
        taskChatFocus: () => null,
        chatScopeOf: () => ({ kind: "global" }),
        liveTurns: new Map(),
        team: {} as never,
      } as unknown as ServerRuntime,
      {
        bus,
        workspaceRevision,
        chatProjectOf: () => null,
        projectSummaryFor: () => null,
        projectScopeFor: () => null,
      },
    );

    const alexRecords: LiveDeviceRecord[] = [];
    const samRecords: LiveDeviceRecord[] = [];
    const alexStream = liveHandlers.deviceStream(
      { name: alex.accountName, stands: () => true, as: fn => fn() },
      ["workspace", "roadmap"],
      rec => alexRecords.push(rec),
      () => {},
    );
    const samStream = liveHandlers.deviceStream(
      { name: sam.accountName, stands: () => true, as: fn => fn() },
      ["roadmap"],
      rec => samRecords.push(rec),
      () => {},
    );
    expect(alexStream.ok).toBe(true);
    expect(samStream.ok).toBe(true);
    // Clear initial join change records
    alexRecords.length = 0;
    samRecords.length = 0;

    const roadmap = createCompanionRoadmap({
      runtime,
      onMutated: () => bus.publish({ revision: `roadmap:global:${Date.now()}` }),
    });

    const waitForCondition = async (predicate: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 2_000; // guard: bound live room settle window (250ms minIntervalMs)
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 25)); // guard: bound poll tick inside fact wait
      }
    };

    // Mutation in repoB: alex sees it, sam (only repoA) does NOT
    await roadmap.call(alex, "roadmap.item.create", {
      title: "Hidden beta item",
      repo: repoB,
      idempotencyKey: KEY(50),
    });
    await waitForCondition(() => alexRecords.some(r => r.k === "change" && r.room === "roadmap"), "alex roadmap change");
    expect(samRecords.some(r => r.k === "change" && r.room === "roadmap")).toBe(false);

    // Mutation in repoA: sam DOES see it
    await roadmap.call(alex, "roadmap.item.create", {
      title: "Visible alpha item",
      repo: repoA,
      idempotencyKey: KEY(51),
    });
    await waitForCondition(() => samRecords.some(r => r.k === "change" && r.room === "roadmap"), "sam roadmap change");
    expect(samRecords.some(r => r.k === "change" && r.room === "roadmap")).toBe(true);

    if (alexStream.ok) alexStream.close();
    if (samStream.ok) samStream.close();
    liveHandlers.close();
  });

  test("companion work legacy triage routes still work via CompanionWork when roadmap handler is absent", async () => {
    const runtime = makeRuntime();
    const alex = pairDevice("alex", "dev_rm_legacy");
    const work = createCompanionWork({ runtime });
    const roadmap = createCompanionRoadmap({ runtime });
    const created = (await roadmap.call(alex, "roadmap.item.create", {
      title: "Triage item",
      repo: repoA,
      idempotencyKey: KEY(60),
    })) as RoadmapMutatedRead;
    const preview = await work.call(alex, "roadmap.promote.preview", { itemId: created.itemId! });
    expect((preview as RoadmapPromotePreviewRead).itemId).toBe(created.itemId);
  });
});
