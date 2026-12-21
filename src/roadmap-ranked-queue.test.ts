import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addApprover } from "./scope.js";
import { fileTaskProposal } from "./proposal.js";
import { openStore, type Store } from "./store.js";
import { createRoadmapItem, linkRoadmapTask, moveRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import { readRoadmapItemDetail, readRoadmapRankedQueue } from "./roadmap-reads.js";
import { recordReleaseCi } from "./release-approval.js";
import { evaluateGateReviewCard, evaluateRoadmapBatchCard, evaluateRoadmapChangeCard } from "./decide-deck.js";
import { createDecisionServer } from "./serve.js";
import { mintApiToken } from "./api-tokens.js";
import { roadmapBatchReadSchema, roadmapRankedSchema, roadmapReorderProposalReadSchema } from "./contracts/engine-api.js";

const NOW = new Date("2026-12-20T18:00:00.000Z");
const SHA = "a".repeat(40);
const dirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(): { store: Store; repo: string; dir: string; ctx: RoadmapWriteContext } {
  const dir = mkdtempSync(join(tmpdir(), "rm-queue-"));
  dirs.push(dir);
  const repo = realpathSync(mkdirSync(join(dir, "repo"), { recursive: true }) ? join(dir, "repo") : join(dir, "repo"));
  const store = openStore(join(dir, "state.db"));
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error(alex.reason);
  store.upsertProject(repo, "repo", NOW);
  const ctx: RoadmapWriteContext = {
    actor: { person: "alex", agent: null },
    provenance: "person",
    createdVia: "console",
    repos: null,
    role: "approver",
    now: NOW,
  };
  return { store, repo, dir, ctx };
}

describe("RM-ROADMAP-QUEUE: ranked queue, roadmap@1, live CI pills, decide-deck & APIs", () => {
  test("roadmap@1 schema validates fields, computes array-based ranks on reorder, and hydrates live CI pills", () => {
    const { store, repo, ctx } = setup();
    const bad = createRoadmapItem(store, ctx, { title: "Bad tier", repo, schemaId: "roadmap@1", fields: { tier: "p99" } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.status).toBe(422);

    const a = createRoadmapItem(store, ctx, {
      title: "First item", repo, columnId: "next_up", schemaId: "roadmap@1",
      fields: { tier: "p0", track: "quality", so_what: "Cuts CI time in half", effort: "medium", approval: "approved", build_state: "queued", page_id: "page-1" },
    });
    const b = createRoadmapItem(store, ctx, {
      title: "Second item", repo, columnId: "next_up", schemaId: "roadmap@1",
      fields: { tier: "p1", track: "canvas", so_what: "Live ranked queue", effort: "medium", approval: "proposed", build_state: "queued" },
    });
    expect(a.ok && b.ok).toBe(true);
    const idA = a.ok ? a.itemId! : "";
    const idB = b.ok ? b.itemId! : "";

    const access = { person: "alex", repos: null, includeUnscoped: true, canEdit: true };
    const r1 = readRoadmapRankedQueue(store, access, NOW)!;
    expect(r1.items.map(i => [i.rank, i.id, i.queue?.tier, i.queue?.approval])).toEqual([
      [1, idA, "p0", "approved"],
      [2, idB, "p1", "proposed"],
    ]);

    // Reorder B above A: ranks recompute automatically with zero stored rank or manual renumbering
    const moved = moveRoadmapItem(store, ctx, idB, { columnId: "next_up", position: r1.items[0]!.position - 500, version: 1 });
    expect(moved.ok).toBe(true);
    const r2 = readRoadmapRankedQueue(store, access, NOW)!;
    expect(r2.items.map(i => [i.rank, i.id])).toEqual([[1, idB], [2, idA]]);
    expect(readRoadmapRankedQueue(store, access, NOW, { tier: "p0", approval: "approved" })!.items.map(i => i.id)).toEqual([idA]);

    // Link a task and record live CI -> pill updates without editing the roadmap item
    expect(fileTaskProposal(store, { id: "t-ci-1", title: "CI task", repo, filedVia: "cli", planning: "skip" }, NOW).ok).toBe(true);
    expect(linkRoadmapTask(store, ctx, idA, { action: "link", taskId: "t-ci-1", relation: "promoted" }).ok).toBe(true);
    expect(recordReleaseCi(store, {
      taskId: "t-ci-1", candidate: SHA, state: "failed", failed: ["wire"],
      runs: [
        { id: 1, name: "unit", status: "completed", conclusion: "success" },
        { id: 2, name: "wire", status: "completed", conclusion: "failure" },
      ],
      now: NOW,
    })).toBe(true);
    const failedPill = readRoadmapRankedQueue(store, access, NOW)!.items.find(i => i.id === idA)!.linkedTasks[0]!.pr!;
    expect(failedPill).toMatchObject({ state: "failing", tone: "failed", label: "CI 1 failed", passedCount: 1, failedCount: 1, failedNames: ["wire"] });

    expect(recordReleaseCi(store, {
      taskId: "t-ci-1", candidate: SHA, state: "passed", failed: [],
      runs: [{ id: 4, name: "unit", status: "completed", conclusion: "success" }, { id: 5, name: "wire", status: "completed", conclusion: "success" }],
      now: new Date(NOW.getTime() + 60_000),
    })).toBe(true);
    const passedPill = readRoadmapRankedQueue(store, access, NOW)!.items.find(i => i.id === idA)!.linkedTasks[0]!.pr!;
    expect(passedPill).toMatchObject({ state: "passed", tone: "done", label: "CI 2 passed", passedCount: 2, failedCount: 0 });
  });

  test("decide-deck evaluators build roadmap-change, batch, and fail-closed gate-review cards", () => {
    const change = evaluateRoadmapChangeCard({
      itemId: "rm-1", boardId: "global", version: 2, title: "CI speed", actor: "lead", rationale: "Unblocks all batches",
      before: { rank: 3, columnId: "next_up", tier: "p1", approval: "proposed" },
      after: { rank: 1, columnId: "next_up", tier: "p0", approval: "approved" },
      canAct: true,
    });
    expect(change.kind).toBe("roadmap-change");
    expect(change.swipeAllowed).toBe(true);
    expect(change.facts.join(" | ")).toContain("Rank #3 → #1");

    const batch = evaluateRoadmapBatchCard({
      boardId: "global", releaseBranch: "release-0.9.209", actor: "lead", rationale: "Ship top 2", canAct: true,
      items: [
        { id: "rm-1", rank: 1, title: "A", tier: "p0", approval: "approved" },
        { id: "rm-2", rank: 2, title: "B", tier: "p1", approval: "proposed" },
      ],
    });
    expect(batch.kind).toBe("batch");
    expect(batch.swipeAllowed).toBe(false);
    expect(batch.blockCode).toBe("needs-review");

    const gate = evaluateGateReviewCard({
      taskId: "t-1", commitSha: SHA, title: "Raise bundle ceiling", trailer: "Gate-change: +500B",
      files: ["test/perf/wire-ceilings.json"], summary: "Adds lazy viewer", canAct: true,
    });
    expect(gate.kind).toBe("gate-review");
    expect(gate.swipeAllowed).toBe(false);
    expect(gate.blockCode).toBe("needs-review");
    expect(gate.chip).toContain(SHA.slice(0, 10));
  });

  test("HTTP /engine/roadmap/ranked, /proposals/reorder, and /batch endpoints enforce approval and audit", async () => {
    const { store, repo, dir, ctx } = setup();
    const server = createDecisionServer({ store, evidenceRoot: join(dir, "ev"), repos: [repo], configDir: dir, clock: () => NOW });
    await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(0, "127.0.0.1", () => res()); });
    cleanups.push(() => new Promise<void>(res => server.close(() => res())));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const tok = mintApiToken();
    store.createApiToken({ id: tok.id, account: "alex", name: "test", secretHash: tok.hash, access: "act", expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(), by: "alex" }, NOW);
    const bearer = tok.token;
    const headers = { authorization: `Bearer ${bearer}`, "content-type": "application/json" };

    const i1 = createRoadmapItem(store, ctx, { title: "One", repo, columnId: "next_up", schemaId: "roadmap@1", fields: { tier: "p0", approval: "approved", build_state: "queued" } });
    const i2 = createRoadmapItem(store, ctx, { title: "Two", repo, columnId: "next_up", schemaId: "roadmap@1", fields: { tier: "p1", approval: "proposed", build_state: "queued" } });
    const id1 = i1.ok ? i1.itemId! : "";
    const id2 = i2.ok ? i2.itemId! : "";

    const rankedRes = await fetch(`${base}/engine/roadmap/ranked`, { headers });
    expect(rankedRes.status).toBe(200);
    const ranked = roadmapRankedSchema.parse(await rankedRes.json());
    expect(ranked.items.map(i => [i.rank, i.id])).toEqual([[1, id1], [2, id2]]);

    // Proposal mode does not mutate; apply=true applies tier+approval and logs audit comment
    const propRes = await fetch(`${base}/engine/roadmap/proposals/reorder`, {
      method: "POST", headers, body: JSON.stringify({ itemId: id2, version: 1, tier: "p0", approval: "approved", rationale: "Ready now" }),
    });
    expect(propRes.status).toBe(200);
    const prop = roadmapReorderProposalReadSchema.parse(await propRes.json());
    expect(prop.applied).toBe(false);
    expect(prop.card.kind).toBe("roadmap-change");

    // Batch apply refuses while id2 is still unapproved, then succeeds after reorder apply
    const blockedBatch = await fetch(`${base}/engine/roadmap/batch`, {
      method: "POST", headers, body: JSON.stringify({ itemIds: [id1, id2], releaseBranch: "release-0.9.209", rationale: "Batch 1", apply: true }),
    });
    expect(blockedBatch.status).toBe(409);

    const applyRes = await fetch(`${base}/engine/roadmap/proposals/reorder`, {
      method: "POST", headers, body: JSON.stringify({ itemId: id2, version: 1, tier: "p0", approval: "approved", rationale: "Approved for batch", apply: true }),
    });
    expect(applyRes.status).toBe(200);
    expect(roadmapReorderProposalReadSchema.parse(await applyRes.json()).applied).toBe(true);

    const okBatch = await fetch(`${base}/engine/roadmap/batch`, {
      method: "POST", headers, body: JSON.stringify({ itemIds: [id1, id2], releaseBranch: "release-0.9.209", rationale: "Ship both", apply: true }),
    });
    expect(okBatch.status).toBe(200);
    expect(roadmapBatchReadSchema.parse(await okBatch.json()).applied).toBe(true);
    const access = { person: "alex", repos: null, includeUnscoped: true, canEdit: true };
    expect(readRoadmapItemDetail(store, access, NOW, id1)!.item.queue?.buildState).toBe("in_progress");
    expect(readRoadmapItemDetail(store, access, NOW, id2)!.comments.some(c => c.body.includes("Batch started"))).toBe(true);
  });
});
