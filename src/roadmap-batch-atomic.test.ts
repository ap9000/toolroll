import { afterEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { addRoadmapComment, createRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import { readRoadmapItemDetail } from "./roadmap-reads.js";
import { createDecisionServer } from "./serve.js";
import { mintApiToken } from "./api-tokens.js";
import type { LiveBus } from "./live-bus.js";

const published = vi.hoisted(() => [] as string[]);
vi.mock("./live-bus.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./live-bus.js")>();
  return {
    ...actual,
    createLiveBus: () => {
      const bus = actual.createLiveBus();
      bus.subscribe((change: Parameters<Parameters<LiveBus["subscribe"]>[0]>[0]) => { published.push(change.revision); });
      return bus;
    },
  };
});

const NOW = new Date("2026-12-20T18:00:00.000Z");
const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  published.length = 0;
});

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "rm-batch-atomic-"));
  dirs.push(dir);
  mkdirSync(join(dir, "repo"), { recursive: true });
  const repo = realpathSync(join(dir, "repo"));
  const store = openStore(join(dir, "state.db"));
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error(alex.reason);
  store.upsertProject(repo, "repo", NOW);
  const ctx: RoadmapWriteContext = {
    actor: { person: "alex", agent: null }, provenance: "person", createdVia: "console", repos: null, role: "approver", now: NOW,
  };
  const server = createDecisionServer({ store, evidenceRoot: join(dir, "ev"), repos: [repo], configDir: dir, clock: () => NOW });
  await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", () => res()); });
  cleanups.push(() => new Promise<void>(res => server.close(() => res())));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const tok = mintApiToken();
  store.createApiToken({ id: tok.id, account: "alex", name: "test", secretHash: tok.hash, access: "act", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" }, NOW);
  const headers = { authorization: "Bearer " + tok.token, "content-type": "application/json" };
  const ids = ["One", "Two"].map(title => {
    const made = createRoadmapItem(store, ctx, { title, repo, columnId: "next_up", schemaId: "roadmap@1", fields: { tier: "p0", approval: "approved", build_state: "queued" } });
    if (!made.ok) throw new Error(made.error);
    return made.itemId!;
  });
  const batch = (body: Record<string, unknown>) => fetch(base + "/engine/roadmap/batch", { method: "POST", headers, body: JSON.stringify(body) });
  return { store, ctx, ids: ids as [string, string], batch };
}

const access = { person: "alex", repos: null, includeUnscoped: true, canEdit: true };
const idNum = (id: string) => Number(id.slice(3));
const roadmapPublishes = () => published.filter(r => r.startsWith("roadmap:"));
const stateOf = (store: Store, id: string) => {
  const detail = readRoadmapItemDetail(store, access, NOW, id)!;
  return { buildState: detail.item.queue?.buildState, batchComments: detail.comments.filter(c => c.body.includes("Batch started")).length };
};

test("a batch that fails on a later item rolls back the earlier items and publishes nothing", async () => {
  const { store, ids: [id1, id2], batch } = await setup();
  // The second item's "Batch started" comment cannot be written: its insert aborts mid-batch.
  store.handle.exec("CREATE TRIGGER fail_second_comment BEFORE INSERT ON roadmap_item_comment WHEN NEW.item_id = " + idNum(id2)
    + " BEGIN SELECT RAISE(ABORT, 'mid-batch failure'); END");
  published.length = 0;

  const res = await batch({ itemIds: [id1, id2], releaseBranch: "release-x", rationale: "Ship both", apply: true });
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(stateOf(store, id1)).toEqual({ buildState: "queued", batchComments: 0 });
  expect(stateOf(store, id2)).toEqual({ buildState: "queued", batchComments: 0 });
  expect(roadmapPublishes()).toEqual([]);
});

test("a batch whose later item refuses its comment rolls back with that refusal and publishes nothing", async () => {
  const { store, ctx, ids: [id1, id2], batch } = await setup();
  for (let n = 0; n < 200; n++) {
    const c = addRoadmapComment(store, ctx, id2, { body: "filler " + n });
    if (!c.ok) throw new Error(c.error);
  }
  published.length = 0;

  const res = await batch({ itemIds: [id1, id2], rationale: "Ship both", apply: true });
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: "too-many-comments" });
  expect(stateOf(store, id1)).toEqual({ buildState: "queued", batchComments: 0 });
  expect(stateOf(store, id2)).toEqual({ buildState: "queued", batchComments: 0 });
  expect(roadmapPublishes()).toEqual([]);
});

test("a batch that applies starts every item and publishes the board once", async () => {
  const { store, ids: [id1, id2], batch } = await setup();
  published.length = 0;

  const preview = await batch({ itemIds: [id1, id2], rationale: "Preview only" });
  expect(preview.status).toBe(200);
  expect(roadmapPublishes()).toEqual([]);

  const res = await batch({ itemIds: [id1, id2], releaseBranch: "release-x", rationale: "Ship both", apply: true });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ applied: true });
  expect(stateOf(store, id1)).toEqual({ buildState: "in_progress", batchComments: 1 });
  expect(stateOf(store, id2)).toEqual({ buildState: "in_progress", batchComments: 1 });
  expect(roadmapPublishes()).toHaveLength(1);
  expect(roadmapPublishes()[0]).toMatch(/^roadmap:global:/);
});
