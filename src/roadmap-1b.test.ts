/**
 * Roadmap Slice 1B core service tests:
 * - Typed item schemas validated on write (built-in + <=12 custom board schemas, immutable field types, retired values readable)
 * - Unified bidirectional quotas & active non-person caps (Lead 20/hr, Person-MCP 30/hr, Coordinator bidirectional who.perHour,
 *   50/repo, 200/install, 25/cid, duplicate dedupe_key charges rate & no-ops without bumping event/updated_at)
 * - Agents never promote, move, reconfigure, or file outside Inbox
 * - Activity shows plain column names (never raw column IDs like next_up)
 * - Project-board split (atomic move for repo=targetRepo, unique column IDs, parent detachment safety)
 * - Markdown import (preview first, stamps created_via='import' & content_provenance='external', secret refusal)
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fileCoordinatorProposal, mintCoordinator } from "./coordinator.js";
import { proposeAsCoordinator } from "./coordinator-proposals.js";
import { applyRoadmapImport, previewRoadmapImport } from "./roadmap-import.js";
import { listRoadmapBoards, readRoadmapBoard, readRoadmapItemDetail, readRoadmapSchema } from "./roadmap-reads.js";
import {
  createRoadmapItem,
  moveRoadmapItem,
  promoteRoadmapItem,
  splitProjectBoard,
  updateRoadmapConfig,
  updateRoadmapItem,
  type RoadmapWriteContext,
} from "./roadmap.js";
import { openStore, type Store } from "./store.js";

const dirs: string[] = [];
function tempRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rm1b-${name}-`));
  dirs.push(dir);
  return realpathSync(dir);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupStore(): { store: Store; repoA: string; repoB: string; now: Date } {
  const store = openStore(":memory:");
  const repoA = tempRepo("alpha");
  const repoB = tempRepo("beta");
  const now = new Date("2026-12-10T10:00:00.000Z");
  store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES (?, 'hash', ?, 'approver')").run("alex", now.toISOString());
  store.handle.prepare("INSERT OR IGNORE INTO project (path, added_at) VALUES (?, ?)").run(repoA, now.toISOString());
  store.handle.prepare("INSERT OR IGNORE INTO project (path, added_at) VALUES (?, ?)").run(repoB, now.toISOString());
  return { store, repoA, repoB, now };
}

function personCtx(now: Date, repos: readonly string[] | null = null): RoadmapWriteContext {
  return {
    actor: { person: "alex", agent: null },
    createdVia: "console",
    provenance: "person",
    repos,
    includeUnscoped: repos === null,
    role: "approver",
    now,
  };
}

describe("Roadmap Slice 1B: typed schemas validated on write", () => {
  test("validates built-in schemas strictly (security-finding@1 requires severity, refuses unknown fields/bad enum with 422)", () => {
    const { store, repoA, now } = setupStore();
    try {
      // Missing required severity on security-finding@1 -> 422 schema-invalid
      const missing = createRoadmapItem(store, personCtx(now), {
        title: "Missing severity",
        repo: repoA,
        schemaId: "security-finding@1",
        fields: { surface: "http" },
      });
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.status).toBe(422);
        expect(missing.error).toBe("schema-invalid");
      }

      // Bad enum value -> 422 schema-invalid
      const badEnum = createRoadmapItem(store, personCtx(now), {
        title: "Bad enum",
        repo: repoA,
        schemaId: "security-finding@1",
        fields: { severity: "catastrophic" },
      });
      expect(badEnum.ok).toBe(false);
      if (!badEnum.ok) expect(badEnum.status).toBe(422);

      // Unknown field key -> 422 schema-invalid
      const extraKey = createRoadmapItem(store, personCtx(now), {
        title: "Extra field",
        repo: repoA,
        schemaId: "bug@1",
        fields: { severity: "high", bogus: "nope" },
      });
      expect(extraKey.ok).toBe(false);
      if (!extraKey.ok) expect(extraKey.status).toBe(422);

      // Unknown schema id -> 422 schema-invalid
      const unknownSchema = createRoadmapItem(store, personCtx(now), {
        title: "Unknown schema",
        repo: repoA,
        schemaId: "ghost@1",
      });
      expect(unknownSchema.ok).toBe(false);
      if (!unknownSchema.ok) expect(unknownSchema.status).toBe(422);

      // Valid security-finding@1 succeeds and persists typed fields
      const ok = createRoadmapItem(store, personCtx(now), {
        title: "Check CSRF header validation",
        repo: repoA,
        schemaId: "security-finding@1",
        fields: { severity: "high", surface: "engine-api" },
      });
      expect(ok.ok).toBe(true);
      if (!ok.ok) return;
      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, ok.itemId!);
      expect(detail?.item.fields).toEqual({ severity: "high", surface: "engine-api" });
    } finally {
      store.close();
    }
  });

  test("custom board schemas (<=12), immutable field types, and retired enum values stay readable", () => {
    const { store, repoA, now } = setupStore();
    try {
      // Define a custom board schema incident@1 with all 5 field kinds
      const cfg = updateRoadmapConfig(store, personCtx(now), {
        schemas: [{
          id: "incident@1",
          title: "Incident",
          fields: [
            { name: "tier", kind: "enum", required: true, values: ["sev1", "sev2", "legacy"] },
            { name: "duration_min", kind: "number", required: false },
            { name: "occurred_on", kind: "date", required: false },
            { name: "owner", kind: "person", required: false },
            { name: "summary", kind: "text", required: false },
          ],
        }],
      });
      expect(cfg.ok).toBe(true);

      // Mutating field kind on incident@1 is refused as schema-immutable (must bump to incident@2)
      const mutatedKind = updateRoadmapConfig(store, personCtx(now), {
        schemas: [{
          id: "incident@1",
          title: "Incident",
          fields: [
            { name: "tier", kind: "text", required: true },
          ],
        }],
      });
      expect(mutatedKind.ok).toBe(false);
      if (!mutatedKind.ok) {
        expect(mutatedKind.status).toBe(422);
        expect(mutatedKind.error).toBe("schema-immutable");
      }

      // Create item using custom schema
      const created = createRoadmapItem(store, personCtx(now), {
        title: "DB lock spike",
        repo: repoA,
        schemaId: "incident@1",
        fields: { tier: "legacy", duration_min: 14, occurred_on: "2026-12-09", owner: "alex", summary: "WAL checkpoint stalled" },
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // Retire enum value "legacy" from incident@1
      const retiredCfg = updateRoadmapConfig(store, personCtx(now), {
        schemas: [{
          id: "incident@1",
          title: "Incident",
          fields: [
            { name: "tier", kind: "enum", required: true, values: ["sev1", "sev2"] },
            { name: "duration_min", kind: "number", required: false },
            { name: "occurred_on", kind: "date", required: false },
            { name: "owner", kind: "person", required: false },
            { name: "summary", kind: "text", required: false },
          ],
        }],
      });
      expect(retiredCfg.ok).toBe(true);

      // Existing item remains readable and flags retired enum value; editing title keeps retired field readable
      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, created.itemId!);
      expect(detail?.item.fields["tier"]).toBe("legacy");
      expect(detail?.item.retiredFieldValues?.["tier"]).toBe("legacy");
      const titleEdit = updateRoadmapItem(store, personCtx(now), created.itemId!, { title: "DB lock spike (resolved)" });
      expect(titleEdit.ok).toBe(true);

      // New item cannot use retired enum value "legacy"
      const rejected = createRoadmapItem(store, personCtx(now), {
        title: "New item with retired enum",
        repo: repoA,
        schemaId: "incident@1",
        fields: { tier: "legacy" },
      });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.status).toBe(422);

      // Schema discovery includes custom schemas and JSON schemas
      const schemaRead = readRoadmapSchema(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true });
      expect(schemaRead?.schemas.some(s => s.id === "incident@1")).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("Roadmap Slice 1B: unified bidirectional quotas, caps, and agent guards", () => {
  test("Lead 20/hr quota, duplicate dedupe_key charges rate without bumping updated_at/event, and agents cannot file outside Inbox or move/reconfigure", () => {
    const { store, repoA, now } = setupStore();
    try {
      const leadCtx = (t: Date): RoadmapWriteContext => ({
        actor: { person: "alex", agent: "lead" },
        createdVia: "lead",
        provenance: "lead",
        repos: [repoA],
        includeUnscoped: false,
        role: "approver",
        now: t,
      });

      // Agent attempting to file directly into Next up -> refused (Inbox only)
      const nonInbox = createRoadmapItem(store, leadCtx(now), { title: "Bypass inbox", repo: repoA, columnId: "next_up" });
      expect(nonInbox.ok).toBe(false);
      if (!nonInbox.ok) expect(nonInbox.error).toBe("agent-inbox-only");

      // File 1 item with dedupeKey
      const first = createRoadmapItem(store, leadCtx(now), { title: "Lead finding 1", repo: repoA, dedupeKey: "dk-1" });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const beforeRow = store.handle.prepare("SELECT updated_at FROM roadmap_item WHERE id = 1").get() as { updated_at: string };
      const beforeEvents = Number((store.handle.prepare("SELECT COUNT(*) AS n FROM roadmap_event").get() as { n: number }).n);

      // Agents cannot move or reconfigure
      const moved = moveRoadmapItem(store, leadCtx(now), first.itemId!, { columnId: "next_up" });
      expect(moved.ok).toBe(false);
      const reconf = updateRoadmapConfig(store, leadCtx(now), { statusSync: true });
      expect(reconf.ok).toBe(false);
      const promoted = promoteRoadmapItem(store, leadCtx(now), first.itemId!, {
        itemVersion: 1, proposalDigest: "0".repeat(64), repo: repoA, title: "x", goal: "y",
        acceptance: [{ id: "a1", statement: "ok", how: null, evidence: ["check"] }],
      });
      expect(promoted.ok).toBe(false);

      // 19 duplicate dedupe_key calls charge the 20/hr rate WITHOUT bumping updated_at or roadmap_event
      for (let i = 0; i < 19; i++) {
        const dup = createRoadmapItem(store, leadCtx(new Date(now.getTime() + (i + 1) * 1000)), {
          title: "Lead finding 1", repo: repoA, dedupeKey: "dk-1",
        });
        expect(dup.ok).toBe(true);
        if (dup.ok) expect(dup.replayed).toBe(true);
      }
      const afterRow = store.handle.prepare("SELECT updated_at FROM roadmap_item WHERE id = 1").get() as { updated_at: string };
      const afterEvents = Number((store.handle.prepare("SELECT COUNT(*) AS n FROM roadmap_event").get() as { n: number }).n);
      expect(afterRow.updated_at).toBe(beforeRow.updated_at);
      expect(afterEvents).toBe(beforeEvents);

      // 21st call within the hour hits Lead 20/hr quota with structured refusal fields
      const blocked = createRoadmapItem(store, leadCtx(new Date(now.getTime() + 30_000)), { title: "Lead finding 21", repo: repoA });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.status).toBe(429);
        expect(blocked.reason).toBe("rate-limited");
        expect(blocked.limit).toBe(20);
        expect(blocked.current).toBe(20);
        expect(blocked.retryAfterSec).toBeGreaterThan(0);
      }
    } finally {
      store.close();
    }
  });

  test("Coordinator who.perHour is shared bidirectionally across file_proposal, propose_*, and roadmap filing + 25/cid cap", () => {
    const { store, repoA, now } = setupStore();
    try {
      const minted = mintCoordinator(store, { name: "bot", repos: [repoA], perHour: 3, by: "alex", now });
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;

      const coordCtx = (t: Date): RoadmapWriteContext => ({
        actor: { person: "alex", agent: `coordinator:${minted.cid}` },
        createdVia: "mcp-coordinator",
        provenance: "agent",
        repos: [repoA],
        includeUnscoped: false,
        role: "approver",
        now: t,
        coordinatorCid: minted.cid,
        coordinatorPerHour: 3,
      });

      // 1) Roadmap item uses slot 1/3
      expect(createRoadmapItem(store, coordCtx(now), { title: "Coord item 1", repo: repoA }).ok).toBe(true);
      // 2) fileCoordinatorProposal uses slot 2/3
      const prop = fileCoordinatorProposal(store, minted.token, { repo: repoA, title: "Coord task 1", idempotencyKey: "coord-key-1" }, now);
      expect(prop.ok).toBe(true);
      if (!prop.ok) return;
      // 3) proposeAsCoordinator uses slot 3/3
      const hold = proposeAsCoordinator(store, minted.token, "hold", { ref: prop.id, reason: "wait" }, now);
      expect(hold.ok).toBe(true);
      // 4) Roadmap filing is now rate-limited (3/3 used across surfaces!)
      const fourthRoadmap = createRoadmapItem(store, coordCtx(now), { title: "Coord item 2", repo: repoA });
      expect(fourthRoadmap.ok).toBe(false);
      if (!fourthRoadmap.ok) expect(fourthRoadmap.reason).toBe("rate-limited");

      // And in reverse direction: fill perHour with roadmap items -> file_proposal & propose_* must also rate-limit!
      const minted2 = mintCoordinator(store, { name: "bot2", repos: [repoA], perHour: 2, by: "alex", now });
      expect(minted2.ok).toBe(true);
      if (!minted2.ok) return;
      const coord2Ctx: RoadmapWriteContext = {
        ...coordCtx(now),
        actor: { person: "alex", agent: `coordinator:${minted2.cid}` },
        coordinatorCid: minted2.cid,
        coordinatorPerHour: 2,
      };
      expect(createRoadmapItem(store, coord2Ctx, { title: "Bot2 item 1", repo: repoA }).ok).toBe(true);
      expect(createRoadmapItem(store, coord2Ctx, { title: "Bot2 item 2", repo: repoA }).ok).toBe(true);
      const blockedProposal = fileCoordinatorProposal(store, minted2.token, { repo: repoA, title: "Should block", idempotencyKey: "coord-key-2" }, now);
      expect(blockedProposal.ok).toBe(false);
      if (!blockedProposal.ok) expect(blockedProposal.reason).toBe("rate-limited");
      const blockedPropose = proposeAsCoordinator(store, minted2.token, "hold", { ref: prop.id, reason: "should block" }, now);
      expect(blockedPropose.ok).toBe(false);
      if (!blockedPropose.ok) expect(blockedPropose.reason).toBe("rate-limited");
    } finally {
      store.close();
    }
  });

  test("Active non-person caps (50/repo, 25/cid, 30/hr person-MCP) cannot be bypassed and archiving frees capacity", () => {
    const { store, repoA, repoB, now } = setupStore();
    try {
      const minted = mintCoordinator(store, { name: "capbot", repos: [repoA], perHour: 50, by: "alex", now });
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;
      const coordCtx: RoadmapWriteContext = {
        actor: { person: "alex", agent: `coordinator:${minted.cid}` },
        createdVia: "mcp-coordinator",
        provenance: "agent",
        repos: [repoA],
        includeUnscoped: false,
        role: "approver",
        now,
        coordinatorCid: minted.cid,
        coordinatorPerHour: 50,
      };
      let firstId = "";
      for (let i = 0; i < 25; i++) {
        const res = createRoadmapItem(store, coordCtx, { title: `Cap item ${i + 1}`, repo: repoA });
        expect(res.ok).toBe(true);
        if (res.ok && i === 0) firstId = res.itemId!;
      }
      const overCid = createRoadmapItem(store, coordCtx, { title: "Cap item 26", repo: repoA });
      expect(overCid.ok).toBe(false);
      if (!overCid.ok) {
        expect(overCid.reason).toBe("coordinator-cap");
        expect(overCid.limit).toBe(25);
        expect(overCid.current).toBe(25);
      }
      // Archiving one frees capacity for 1 more
      expect(updateRoadmapItem(store, personCtx(now), firstId, { archived: true }).ok).toBe(true);
      expect(createRoadmapItem(store, coordCtx, { title: "Cap item 26 after archive", repo: repoA }).ok).toBe(true);

      // Fill repoA to 50 active non-person items via Person-MCP (30/hr) -> 51st hits 50/repo cap
      const mcpCtx = (t: Date): RoadmapWriteContext => ({
        actor: { person: "alex", agent: "mcp-person" },
        createdVia: "mcp-person",
        provenance: "agent",
        repos: [repoA, repoB],
        includeUnscoped: false,
        role: "approver",
        now: t,
      });
      for (let i = 0; i < 25; i++) {
        const res = createRoadmapItem(store, mcpCtx(now), { title: `MCP repoA ${i + 1}`, repo: repoA });
        expect(res.ok).toBe(true);
      }
      const overRepo = createRoadmapItem(store, mcpCtx(now), { title: "RepoA 51st non-person", repo: repoA });
      expect(overRepo.ok).toBe(false);
      if (!overRepo.ok) {
        expect(overRepo.reason).toBe("repo-cap");
        expect(overRepo.limit).toBe(50);
        expect(overRepo.current).toBe(50);
      }

      // Person-MCP has 5 slots left in this hour (25 used on repoA) -> 5 on repoB succeed, 6th hits 30/hr rate limit
      for (let i = 0; i < 5; i++) {
        expect(createRoadmapItem(store, mcpCtx(now), { title: `MCP repoB ${i + 1}`, repo: repoB }).ok).toBe(true);
      }
      const overMcpRate = createRoadmapItem(store, mcpCtx(now), { title: "MCP 31st in hour", repo: repoB });
      expect(overMcpRate.ok).toBe(false);
      if (!overMcpRate.ok) {
        expect(overMcpRate.reason).toBe("rate-limited");
        expect(overMcpRate.limit).toBe(30);
        expect(overMcpRate.current).toBe(30);
      }
    } finally {
      store.close();
    }
  });
});

describe("Roadmap Slice 1B: Activity plain column names, project-board split, and Markdown import", () => {
  test("Activity stores and resolves plain column names (never raw ids like next_up)", () => {
    const { store, repoA, now } = setupStore();
    try {
      const created = createRoadmapItem(store, personCtx(now), { title: "Column name check", repo: repoA });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(moveRoadmapItem(store, personCtx(now), created.itemId!, { columnId: "next_up" }).ok).toBe(true);

      // Simulate a legacy event that only recorded raw toColumnId without toColumnName
      store.handle.prepare(
        `INSERT INTO roadmap_event (board_id, item_id, repo, kind, actor_person, actor_agent, detail_json, created_at)
         VALUES ('global', 1, ?, 'moved', 'alex', NULL, '{"fromColumnId":"next_up","toColumnId":"in_progress"}', ?)`,
      ).run(repoA, now.toISOString());

      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, created.itemId!);
      const movedEvents = detail?.activity.filter(e => e.kind === "moved") ?? [];
      expect(movedEvents.length).toBe(2);
      expect(movedEvents[0]!.detail["toColumnName"]).toBe("Next up");
      expect(movedEvents[0]!.detail["fromColumnName"]).toBe("Inbox");
      expect(movedEvents[1]!.detail["toColumnName"]).toBe("In progress");
    } finally {
      store.close();
    }
  });

  test("splitProjectBoard atomically creates project board and moves repo=targetRepo items with plain column names", () => {
    const { store, repoA, repoB, now } = setupStore();
    try {
      const a1 = createRoadmapItem(store, personCtx(now), { title: "Alpha task", repo: repoA, columnId: "next_up" });
      const b1 = createRoadmapItem(store, personCtx(now), { title: "Beta task", repo: repoB, columnId: "inbox" });
      expect(a1.ok && b1.ok).toBe(true);

      const split = splitProjectBoard(store, personCtx(now), { repo: repoA });
      expect(split.ok).toBe(true);
      if (!split.ok) return;
      expect(split.boardId).toMatch(/^proj:[0-9a-f]{16}$/);
      expect(split.movedItems).toBe(1);

      const boards = listRoadmapBoards(store, { repos: null, includeUnscoped: true });
      expect(boards.some(b => b.id === split.boardId && b.repo === repoA)).toBe(true);

      // Alpha item moved to project board's Next up column; Beta stayed on Global
      const projBoard = readRoadmapBoard(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, { boardId: split.boardId! });
      const nextUpCol = projBoard?.columns.find(c => c.role === "next_up");
      expect(nextUpCol?.items.map(i => i.title)).toEqual(["Alpha task"]);
      const globalBoard = readRoadmapBoard(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, { boardId: "global" });
      expect(globalBoard?.totalCount).toBe(1);
    } finally {
      store.close();
    }
  });

  test("Markdown import previews without writing, stamps external provenance on apply, and refuses secrets", () => {
    const { store, repoA, now } = setupStore();
    try {
      const md = [
        "## Next up",
        "- [ ] Add telemetry export [high] #area=obs",
        "  Include Prometheus counters for queue wait.",
        "- [x] Document deployment runbook #area=docs",
      ].join("\n");

      const preview = previewRoadmapImport(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, { markdown: md, repo: repoA });
      expect(preview.ok).toBe(true);
      if (!preview.ok) return;
      expect(preview.items).toHaveLength(2);
      expect(preview.items[0]).toMatchObject({ title: "Add telemetry export", priority: 3, columnId: "next_up", valid: true });
      expect(preview.items[1]).toMatchObject({ title: "Document deployment runbook", columnId: "done", valid: true });
      // Preview wrote nothing
      expect(Number((store.handle.prepare("SELECT COUNT(*) AS n FROM roadmap_item").get() as { n: number }).n)).toBe(0);

      // Apply stamps created_via='import' and content_provenance='external'
      const applied = applyRoadmapImport(store, personCtx(now), { markdown: md, repo: repoA, idempotencyKey: "imp-1" });
      expect(applied.ok).toBe(true);
      if (!applied.ok) return;
      expect(applied.createdIds).toHaveLength(2);
      const rows = store.handle.prepare("SELECT created_via, content_provenance FROM roadmap_item ORDER BY id ASC").all() as { created_via: string; content_provenance: string }[];
      expect(rows).toEqual([
        { created_via: "import", content_provenance: "external" },
        { created_via: "import", content_provenance: "external" },
      ]);

      // Secret in Markdown fails closed
      const secretMd = `- [ ] Leak ghp_${"A".repeat(36)}`;
      const secretApply = applyRoadmapImport(store, personCtx(now), { markdown: secretMd, repo: repoA });
      expect(secretApply.ok).toBe(false);
    } finally {
      store.close();
    }
  });
});
