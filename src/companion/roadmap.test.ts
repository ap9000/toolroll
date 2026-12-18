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
import { createRoadmapItem } from "../roadmap.js";
import { createLiveHandlers } from "../server/live.js";
import { requestContext } from "../server/request-context.js";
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

function makeRuntime(opts?: { ceilingRepos?: string[] | null }): CompanionReadRuntime & Pick<ServerRuntime, "admissionList"> {
  const ceilingRepos = opts?.ceilingRepos === undefined ? [repoA, repoB] : opts.ceilingRepos;
  const visible = (r: string | null): boolean => {
    const actor = requestContext.getStore()?.actor;
    const inCeiling = r === null || ceilingRepos === null || ceilingRepos.includes(r);
    return inCeiling && (actor === undefined || store.accountCanAccess(actor, r));
  };
  const admissionList = (): string[] | null => {
    const actor = requestContext.getStore()?.actor;
    const accountProjects = actor === undefined ? null : (store.accountOf(actor)?.projects ?? null);
    if (accountProjects !== null) return accountProjects.filter(repo => visible(repo));
    return ceilingRepos === null ? null : [...ceilingRepos];
  };
  return {
    store,
    clock: () => NOW,
    evidenceRoot: join(dir, "evidence"),
    visible,
    familyOf: (id: string) => store.taskFamilyOf(id, null, true),
    runVisible: () => true,
    taskRepoOf: (ref: number) => store.refById(ref)?.repo ?? null,
    workAccess: () => ({ principal: "operator" as const, repos: admissionList(), includeUnplaced: true, viewer: null }),
    options: {} as never,
    liveCeiling: () => ({ repos: ceilingRepos ?? [], roots: ceilingRepos === null ? [] : [] }),
    managedRepos: () => ceilingRepos === null ? [repoA, repoB] : [...ceilingRepos],
    admissionList,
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
        reason: "Deleted from iPhone",
        fromSwipe: true,
        idempotencyKey: KEY(11),
      }),
    ) as RoadmapMutatedRead;
    expect(archived.ok).toBe(true);
    const included = await roadmap.call(alex, "roadmap.board", { includeArchived: true }) as RoadmapBoardRead;
    expect(included.columns.flatMap(c => c.items).find(c => c.id === created3.itemId)?.archivedAt).toBeTruthy();
    const restored = await roadmap.call(alex, "roadmap.item.update", {
      itemId: created3.itemId!, version: archived.itemVersion!, archived: false, idempotencyKey: KEY(12),
    }) as RoadmapMutatedRead;
    expect(restored.ok).toBe(true);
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
        // /live folds the project-identity generation into each device's scope tag.
        identities: { generation: () => 0 },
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

  test("unrestricted account on an A-only console cannot read, write, or receive live events for repoB data, while keeping unscoped access", async () => {
    // Seed repoA, repoB (including a security-finding in repoB), and an unscoped item in the shared store.
    store.upsertProject(repoA, "alpha", NOW);
    store.upsertProject(repoB, "beta", NOW);
    const seedCtx = {
      actor: { person: "alex", agent: null },
      createdVia: "console" as const,
      provenance: "person" as const,
      repos: null,
      includeUnscoped: true,
      role: "approver" as const,
      now: NOW,
    };
    const itemA = createRoadmapItem(store, seedCtx, { title: "Alpha item", repo: repoA });
    const itemB = createRoadmapItem(store, seedCtx, { title: "Secret beta item", repo: repoB });
    const itemBSec = createRoadmapItem(store, seedCtx, { title: "Secret beta finding", repo: repoB, schemaId: "security-finding@1", fields: { severity: "high" } });
    const itemUnscoped = createRoadmapItem(store, seedCtx, { title: "Unscoped global item" });
    expect(itemA.ok && itemB.ok && itemBSec.ok && itemUnscoped.ok).toBe(true);
    if (!itemA.ok || !itemB.ok || !itemBSec.ok || !itemUnscoped.ok) return;

    // Unrestricted account (projects === null) connected to a console whose ceiling only admits repoA.
    const runtimeA = makeRuntime({ ceilingRepos: [repoA] });
    const alex = pairDevice("alex", "dev_rm_a_only", { role: "approver", projects: null });
    const roadmapA = createCompanionRoadmap({ runtime: runtimeA });
    const workA = createCompanionWork({ runtime: runtimeA });

    // Reads: board hides repoB items, counts, and project name; keeps repoA and unscoped items.
    const board = (await roadmapA.call(alex, "roadmap.board", { groupBy: "column" })) as RoadmapBoardRead;
    const visibleIds = board.columns.flatMap(c => c.items.map(i => i.id));
    expect(visibleIds).toContain(itemA.itemId);
    expect(visibleIds).toContain(itemUnscoped.itemId);
    expect(visibleIds).not.toContain(itemB.itemId);
    expect(visibleIds).not.toContain(itemBSec.itemId);
    expect(board.projects.map(p => p.path)).toEqual([repoA]);
    expect(board.columns.reduce((sum, c) => sum + c.totalCount, 0)).toBe(2);

    const colPage = (await roadmapA.call(alex, "roadmap.column", { columnId: "inbox" })) as RoadmapColumnPageRead;
    expect(colPage.items.map(i => i.id)).not.toContain(itemB.itemId);
    expect(colPage.items.map(i => i.id)).not.toContain(itemBSec.itemId);

    await expect(roadmapA.call(alex, "roadmap.item", { itemId: itemB.itemId! })).rejects.toMatchObject({ code: "not_found" });
    const unscopedDetail = (await roadmapA.call(alex, "roadmap.item", { itemId: itemUnscoped.itemId! })) as RoadmapItemDetailRead;
    expect(unscopedDetail.item.id).toBe(itemUnscoped.itemId);

    const events = (await roadmapA.call(alex, "roadmap.events", { sinceSeq: 0 })) as RoadmapEventsRead;
    expect(events.events.map(e => e.itemId)).not.toContain(itemB.itemId);
    expect(events.events.map(e => e.itemId)).not.toContain(itemBSec.itemId);

    // Writes: repoB creation and item-ID writes on repoB fail closed with not_found (even swipe on security-finding).
    await expect(
      roadmapA.call(alex, "roadmap.item.create", { title: "Bad beta", repo: repoB, idempotencyKey: KEY(701) }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      roadmapA.call(alex, "roadmap.item.update", { itemId: itemB.itemId!, title: "Hijack", idempotencyKey: KEY(702) }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      roadmapA.call(alex, "roadmap.move", { itemId: itemB.itemId!, columnId: "next", idempotencyKey: KEY(703) }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      roadmapA.call(alex, "roadmap.archive", { itemId: itemBSec.itemId!, fromSwipe: true, idempotencyKey: KEY(704) }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      roadmapA.call(alex, "roadmap.label", { itemId: itemB.itemId!, add: ["area=sec"], idempotencyKey: KEY(705) }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      roadmapA.call(alex, "roadmap.dep", { itemId: itemB.itemId!, targetItemId: itemA.itemId!, kind: "blocks", action: "add", idempotencyKey: KEY(706) }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      roadmapA.call(alex, "roadmap.comment", { itemId: itemB.itemId!, body: "Peek", idempotencyKey: KEY(707) }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      roadmapA.call(alex, "roadmap.promote.preview", { itemId: itemB.itemId! }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      workA.call(alex, "roadmap.promote.preview", { itemId: itemB.itemId! }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      workA.call(alex, "roadmap.archive", { itemId: itemBSec.itemId!, fromSwipe: true, idempotencyKey: KEY(708) }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Unscoped create still works for an unrestricted account on an A-only console.
    const unscopedCreated = (await roadmapA.call(alex, "roadmap.item.create", {
      title: "Another unscoped item",
      idempotencyKey: KEY(709),
    })) as RoadmapMutatedRead;
    expect(unscopedCreated.ok).toBe(true);

    // Live events: A-only console roadmap room never pushes a signal for a repoB write, and does for repoA + unscoped writes.
    const bus = createLiveBus();
    const workspaceRevision = prepareWorkspaceRevision(store);
    const liveHandlers = createLiveHandlers(
      {
        ...runtimeA,
        identify: () => null,
        sessions: { hashOf: () => null } as never,
        taskRooms: { join: () => {} } as never,
        flowRooms: { join: () => {} } as never,
        leadPrincipal: null,
        taskChatFocus: () => null,
        chatScopeOf: () => ({ kind: "global" }),
        liveTurns: new Map(),
        team: {} as never,
        // /live folds the project-identity generation into each device's scope tag.
        identities: { generation: () => 0 },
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
    const stream = liveHandlers.deviceStream(
      { name: alex.accountName, stands: () => true, as: fn => fn() },
      ["roadmap"],
      rec => alexRecords.push(rec),
      () => {},
    );
    expect(stream.ok).toBe(true);
    alexRecords.length = 0;

    // Also open an unscoped watcher on the same bus so we have a deterministic fact-based wait for the repoB event settle.
    const runtimeFull = makeRuntime({ ceilingRepos: null });
    const liveHandlersFull = createLiveHandlers(
      {
        ...runtimeFull,
        identify: () => null,
        sessions: { hashOf: () => null } as never,
        taskRooms: { join: () => {} } as never,
        flowRooms: { join: () => {} } as never,
        leadPrincipal: null,
        taskChatFocus: () => null,
        chatScopeOf: () => ({ kind: "global" }),
        liveTurns: new Map(),
        team: {} as never,
        // /live folds the project-identity generation into each device's scope tag.
        identities: { generation: () => 0 },
      } as unknown as ServerRuntime,
      {
        bus,
        workspaceRevision,
        chatProjectOf: () => null,
        projectSummaryFor: () => null,
        projectScopeFor: () => null,
      },
    );
    const fullRecords: LiveDeviceRecord[] = [];
    const fullStream = liveHandlersFull.deviceStream(
      { name: alex.accountName, stands: () => true, as: fn => fn() },
      ["roadmap"],
      rec => fullRecords.push(rec),
      () => {},
    );
    expect(fullStream.ok).toBe(true);
    fullRecords.length = 0;

    const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 2_000; // guard: bound live room settle window (250ms minIntervalMs)
      while (!predicate()) {
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise(resolve => setTimeout(resolve, 25)); // guard: bound poll tick inside fact wait
      }
    };

    // Write directly to repoB in the shared store and publish on the bus: full watcher sees it, A-only console stays silent.
    const extraB = createRoadmapItem(store, seedCtx, { title: "Later beta item", repo: repoB });
    expect(extraB.ok).toBe(true);
    bus.publish({ revision: `roadmap:global:${extraB.ok ? extraB.seq : 999}` });
    await waitFor(() => fullRecords.some(r => r.k === "change" && r.room === "roadmap"), "unscoped watcher repoB change");
    expect(alexRecords.some(r => r.k === "change" && r.room === "roadmap")).toBe(false);

    const visibleUpdate = (await roadmapA.call(alex, "roadmap.item.update", {
      itemId: itemA.itemId!,
      title: "Alpha updated",
      idempotencyKey: KEY(710),
    })) as RoadmapMutatedRead;
    bus.publish({ revision: `roadmap:global:${visibleUpdate.seq}` });
    await waitFor(() => alexRecords.some(r => r.k === "change" && r.room === "roadmap"), "visible repoA roadmap change");
    expect(alexRecords.some(r => r.k === "change" && r.room === "roadmap")).toBe(true);

    if (fullStream.ok) fullStream.close();
    liveHandlersFull.close();
    if (stream.ok) stream.close();
    liveHandlers.close();
  });

  test("roadmap.item.update forwards links and fields and hashes archiveReason in idempotency receipts", async () => {
    const runtime = makeRuntime();
    const alex = pairDevice("alex", "dev_rm_update_fields");
    const roadmap = createCompanionRoadmap({ runtime });

    const created = (await roadmap.call(alex, "roadmap.item.create", {
      title: "Needs links and fields",
      repo: repoA,
      schemaId: "feature@1",
      idempotencyKey: KEY(801),
    })) as RoadmapMutatedRead;
    expect(created.ok).toBe(true);

    const updated = (await roadmap.call(alex, "roadmap.item.update", {
      itemId: created.itemId!,
      links: [{ label: "Spec", url: "https://example.com/spec" }],
      fields: { impact: "medium" },
      idempotencyKey: KEY(802),
    })) as RoadmapMutatedRead;
    expect(updated.ok).toBe(true);

    const detail = (await roadmap.call(alex, "roadmap.item", { itemId: created.itemId! })) as RoadmapItemDetailRead;
    expect(detail.item.links).toEqual([{ label: "Spec", url: "https://example.com/spec" }]);
    expect(detail.item.fields).toMatchObject({ impact: "medium" });

    // Secret in links or fields is refused.
    await expect(
      roadmap.call(alex, "roadmap.item.update", {
        itemId: created.itemId!,
        links: [{ label: "Leak", url: "https://example.com/?token=ghp_1234567890abcdef1234567890abcdef1234" }],
        idempotencyKey: KEY(803),
      }),
    ).rejects.toMatchObject({ code: "secret_in_message" });

    // archiveReason is included in idempotency hash: same key with a different reason conflicts.
    const archived = (await roadmap.call(alex, "roadmap.item.update", {
      itemId: created.itemId!,
      archived: true,
      archiveReason: "Duplicate of another item",
      idempotencyKey: KEY(804),
    })) as RoadmapMutatedRead;
    expect(archived.ok).toBe(true);

    await expect(
      roadmap.call(alex, "roadmap.item.update", {
        itemId: created.itemId!,
        archived: true,
        archiveReason: "Different reason",
        idempotencyKey: KEY(804),
      }),
    ).rejects.toMatchObject({ code: "idempotency_key_conflict" });
  });

  test("accepts iPhone boardRequest payloads (boolean showCompleted, boardId default/global, legacy dep otherItemId) while failing closed on invalid inputs and repo boundaries", async () => {
    const runtime = makeRuntime();
    const alex = pairDevice("alex", "dev_rm_phone_compat");
    const sam = pairDevice("sam", "dev_rm_phone_compat_sam", { role: "viewer", projects: [repoA] });
    const roadmap = createCompanionRoadmap({ runtime });

    const inboxA = (await roadmap.call(alex, "roadmap.item.create", {
      boardId: "default",
      title: "Open alpha item",
      repo: repoA,
      idempotencyKey: KEY(901),
    })) as RoadmapMutatedRead;
    const doneA = (await roadmap.call(alex, "roadmap.item.create", {
      title: "Completed alpha item",
      columnId: "done",
      repo: repoA,
      idempotencyKey: KEY(902),
    })) as RoadmapMutatedRead;
    const secretB = (await roadmap.call(alex, "roadmap.item.create", {
      title: "Hidden beta item",
      repo: repoB,
      idempotencyKey: KEY(903),
    })) as RoadmapMutatedRead;
    expect(inboxA.ok && doneA.ok && secretB.ok).toBe(true);

    // Exact default iPhone RoadmapView.boardRequest payload (boardId: "default", showCompleted: true)
    const phoneShowAll = checkEngineResponse(
      "roadmapBoard",
      await roadmap.call(alex, "roadmap.board", {
        boardId: "default",
        groupBy: "column",
        sort: "manual",
        orderCompletedByRecency: true,
        showCompleted: true,
      }),
    ) as RoadmapBoardRead;
    const allIds = phoneShowAll.columns.flatMap(c => c.items.map(i => i.id));
    expect(phoneShowAll.board.id).toBe("global");
    expect(allIds).toContain(inboxA.itemId);
    expect(allIds).toContain(doneA.itemId);
    expect(allIds).toContain(secretB.itemId);

    // Toggling Show completed OFF (both boolean false and canonical "hide") hides Done column items
    for (const showCompleted of [false, "hide"] as const) {
      const hidden = checkEngineResponse(
        "roadmapBoard",
        await roadmap.call(alex, "roadmap.board", {
          boardId: "default",
          groupBy: "column",
          sort: "manual",
          orderCompletedByRecency: true,
          showCompleted,
        }),
      ) as RoadmapBoardRead;
      const ids = hidden.columns.flatMap(c => c.items.map(i => i.id));
      expect(ids).toContain(inboxA.itemId);
      expect(ids).not.toContain(doneA.itemId);
    }

    // Column pagination with boardId: "default" and boolean showCompleted works and filters done items
    const donePageHidden = checkEngineResponse(
      "roadmapColumnPage",
      await roadmap.call(alex, "roadmap.column", {
        boardId: "default",
        columnId: "done",
        groupBy: "column",
        sort: "manual",
        orderCompletedByRecency: true,
        showCompleted: false,
      }),
    ) as RoadmapColumnPageRead;
    expect(donePageHidden.items).toHaveLength(0);

    const donePageShown = checkEngineResponse(
      "roadmapColumnPage",
      await roadmap.call(alex, "roadmap.column", {
        boardId: "global",
        columnId: "done",
        showCompleted: "all",
      }),
    ) as RoadmapColumnPageRead;
    expect(donePageShown.items.map(i => i.id)).toContain(doneA.itemId);

    // Schema, views, and events accept "default" as alias for "global" while keeping viewer repo isolation
    const samBoard = (await roadmap.call(sam, "roadmap.board", {
      boardId: "default",
      showCompleted: true,
    })) as RoadmapBoardRead;
    const samIds = samBoard.columns.flatMap(c => c.items.map(i => i.id));
    expect(samIds).toContain(inboxA.itemId);
    expect(samIds).not.toContain(secretB.itemId);
    expect(samBoard.canEdit).toBe(false);

    const schema = (await roadmap.call(sam, "roadmap.schema", { boardId: "default" })) as RoadmapSchemaRead;
    expect(schema.board.id).toBe("global");
    const views = (await roadmap.call(sam, "roadmap.views", { boardId: "default" })) as RoadmapViewsRead;
    expect(views.boardId).toBe("global");
    const events = (await roadmap.call(sam, "roadmap.events", { boardId: "default", since: 0 })) as RoadmapEventsRead;
    expect(events.boardId).toBe("global");
    expect(events.events.map(e => e.itemId)).not.toContain(secretB.itemId);

    // Invalid types and unknown board IDs still fail closed
    await expect(
      roadmap.call(alex, "roadmap.board", { boardId: "global", showCompleted: 123 }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      roadmap.call(alex, "roadmap.board", { boardId: "nonexistent-board", showCompleted: "all" }),
    ).rejects.toMatchObject({ code: "not_found" });

    // roadmap.dep accepts legacy otherItemId as well as canonical targetItemId, and refuses mismatches
    const depLegacy = checkEngineResponse(
      "roadmapMutated",
      await roadmap.call(alex, "roadmap.dep", {
        itemId: inboxA.itemId!,
        otherItemId: doneA.itemId!,
        kind: "relates",
        action: "add",
        idempotencyKey: KEY(904),
      }),
    ) as RoadmapMutatedRead;
    expect(depLegacy.ok).toBe(true);

    await expect(
      roadmap.call(alex, "roadmap.dep", {
        itemId: inboxA.itemId!,
        targetItemId: doneA.itemId!,
        otherItemId: secretB.itemId!,
        kind: "relates",
        action: "add",
        idempotencyKey: KEY(905),
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });
  });
});
