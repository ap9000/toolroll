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
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fileCoordinatorProposal, mintCoordinator } from "./coordinator.js";
import { proposeAsCoordinator } from "./coordinator-proposals.js";
import { runRoadmapCommand } from "./roadmap-cli.js";
import { applyRoadmapImport, previewRoadmapImport } from "./roadmap-import.js";
import { listRoadmapBoards, readRoadmapBoard, readRoadmapItemDetail, readRoadmapSchema, readRoadmapViews } from "./roadmap-reads.js";
import {
  bulkUpdateRoadmapItems,
  createRoadmapItem,
  deleteRoadmapView,
  moveRoadmapItem,
  mutateRoadmapDep,
  mutateRoadmapLabels,
  previewRoadmapPromote,
  promoteRoadmapItem,
  saveRoadmapView,
  splitProjectBoard,
  updateRoadmapConfig,
  updateRoadmapItem,
  type RoadmapWriteContext,
} from "./roadmap.js";
import { openStore, type Store } from "./store.js";
import { hashPassword } from "./scope.js";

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

  test("Person-run Markdown imports count toward the person bucket for active caps while keeping external quarantine and non-person caps intact", async () => {
    const { store, repoA, now } = setupStore();
    try {
      const batch = (prefix: string, count: number): string =>
        Array.from({ length: count }, (_, i) => `- [ ] ${prefix} item ${i + 1}`).join("\n");

      // A person importing 60 items (35 + 25) into one repo must NOT be blocked by activeNonPersonPerRepo (50).
      const first = applyRoadmapImport(store, personCtx(now), { markdown: batch("BatchA", 35), repo: repoA });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.createdIds).toHaveLength(35);

      const second = applyRoadmapImport(store, personCtx(now), { markdown: batch("BatchB", 25), repo: repoA });
      expect(second.ok, second.ok ? "" : second.message).toBe(true);
      if (!second.ok) return;
      expect(second.createdIds).toHaveLength(25);

      // Every imported item still carries external provenance (quarantine unchanged) and actor_agent IS NULL.
      const provRows = store.handle.prepare(
        "SELECT DISTINCT created_via, content_provenance, actor_agent FROM roadmap_item WHERE repo = ?",
      ).all(repoA) as { created_via: string; content_provenance: string; actor_agent: string | null }[];
      expect(provRows).toEqual([{ created_via: "import", content_provenance: "external", actor_agent: null }]);

      const promoPrev = previewRoadmapPromote(
        store,
        { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true },
        first.createdIds[0]!,
        { repo: repoA },
      );
      expect(promoPrev.ok).toBe(true);
      if (promoPrev.ok) expect(promoPrev.preview.quarantined).toBe(true);

      // Person-run imports must not consume the non-person 50/repo cap, and agent/non-person items still hit 50/repo.
      const mcpCtx = (t: Date): RoadmapWriteContext => ({
        actor: { person: "alex", agent: "mcp-person" },
        createdVia: "mcp-person",
        provenance: "agent",
        repos: [repoA],
        includeUnscoped: false,
        role: "approver",
        now: t,
      });
      for (let i = 0; i < 50; i++) {
        const res = createRoadmapItem(store, mcpCtx(new Date(now.getTime() + Math.floor(i / 25) * 3_700_000)), {
          title: `Agent item ${i + 1}`,
          repo: repoA,
        });
        expect(res.ok, res.ok ? "" : res.message).toBe(true);
      }
      const blocked51 = createRoadmapItem(store, mcpCtx(new Date(now.getTime() + 8_000_000)), {
        title: "Agent item 51",
        repo: repoA,
      });
      expect(blocked51.ok).toBe(false);
      if (!blocked51.ok) {
        expect(blocked51.status).toBe(429);
        expect(blocked51.reason).toBe("repo-cap");
        expect(blocked51.limit).toBe(50);
        expect(blocked51.current).toBe(50);
      }

      // Even with 50 active agent items on repoA, a person can still run another import via CLI without hitting repo-cap.
      const third = applyRoadmapImport(store, personCtx(now), { markdown: "- [ ] Person import after agent cap", repo: repoA });
      expect(third.ok, third.ok ? "" : third.message).toBe(true);

      const cliMdPath = join(repoA, "cli-import.md");
      writeFileSync(cliMdPath, "- [ ] CLI person import after 50 agent items\n", "utf8");
      store.handle.prepare("UPDATE approver SET credential_hash = ? WHERE name = 'alex'").run(hashPassword("import-pass"));
      const cliOut: string[] = [];
      const cliCode = await runRoadmapCommand(
        ["import", cliMdPath],
        new Map<string, string | true | string[]>([["repo", repoA], ["yes", true]]),
        {
          store,
          write: l => cliOut.push(l),
          json: false,
          clock: () => now,
          credentials: { name: "alex", token: "import-pass" },
          projects: [repoA],
          remote: null,
        },
      );
      expect(cliCode, cliOut.join("\n")).toBe(0);
      expect(cliOut.join("\n")).toContain("Imported 1 Roadmap item(s)");
    } finally {
      store.close();
    }
  });
});

describe("Roadmap security & integrity regressions (batch A core)", () => {
  test("BLOCKER 3: secret scanning covers saved-view spec, promotion touches, and acceptance how/evidence", () => {
    const { store, repoA, now } = setupStore();
    try {
      const secret = `ghp_${"A".repeat(36)}`;

      // Saved-view spec must reject secrets in any string field
      const badView = saveRoadmapView(store, personCtx(now), {
        name: "Safe name",
        shared: false,
        spec: { filter: { q: `token ${secret}` } },
      });
      expect(badView.ok).toBe(false);
      if (!badView.ok) expect(badView.error).toBe("secret-detected");

      const item = createRoadmapItem(store, personCtx(now), { title: "Safe item", repo: repoA });
      expect(item.ok).toBe(true);
      if (!item.ok || !item.itemId) return;

      // Promotion preview and commit must reject secrets in touches
      const badTouchesPreview = previewRoadmapPromote(
        store,
        { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true },
        item.itemId,
        { repo: repoA, touches: [`src/${secret}.ts`] },
      );
      expect(badTouchesPreview.ok).toBe(false);
      if (!badTouchesPreview.ok) expect(badTouchesPreview.error).toBe("secret-detected");

      // Promotion preview and commit must reject secrets in acceptance `how`
      const badHowPreview = previewRoadmapPromote(
        store,
        { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true },
        item.itemId,
        {
          repo: repoA,
          acceptance: [{ id: "a1", statement: "Clean statement", how: `curl -H "Authorization: Bearer ${secret}"`, evidence: ["check"] }],
        },
      );
      expect(badHowPreview.ok).toBe(false);
      if (!badHowPreview.ok) expect(badHowPreview.error).toBe("secret-detected");

      const goodPreview = previewRoadmapPromote(
        store,
        { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true },
        item.itemId,
        { repo: repoA },
      );
      expect(goodPreview.ok).toBe(true);
      if (!goodPreview.ok) return;

      const badTouchesCommit = promoteRoadmapItem(store, personCtx(now), item.itemId, {
        itemVersion: goodPreview.preview.itemVersion,
        proposalDigest: goodPreview.preview.proposalDigest,
        repo: repoA,
        title: goodPreview.preview.title,
        goal: goodPreview.preview.goal,
        touches: [`src/${secret}.ts`],
        acceptance: goodPreview.preview.acceptance,
      });
      expect(badTouchesCommit.ok).toBe(false);
      if (!badTouchesCommit.ok) expect(badTouchesCommit.error).toBe("secret-detected");

      const badHowCommit = promoteRoadmapItem(store, personCtx(now), item.itemId, {
        itemVersion: goodPreview.preview.itemVersion,
        proposalDigest: goodPreview.preview.proposalDigest,
        repo: repoA,
        title: goodPreview.preview.title,
        goal: goodPreview.preview.goal,
        acceptance: [{ id: "a1", statement: "Clean statement", how: `use ${secret}`, evidence: ["check"] }],
      });
      expect(badHowCommit.ok).toBe(false);
      if (!badHowCommit.ok) expect(badHowCommit.error).toBe("secret-detected");
    } finally {
      store.close();
    }
  });

  test("BLOCKER 4: restricted approver cannot overwrite or delete hidden-project or global shared views", () => {
    const { store, repoA, repoB, now } = setupStore();
    try {
      store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES (?, 'hash', ?, 'approver')").run("sam", now.toISOString());
      store.setAccountProjects("sam", [repoA], "alex", now);

      const splitB = splitProjectBoard(store, personCtx(now), { repo: repoB });
      expect(splitB.ok).toBe(true);
      if (!splitB.ok || !splitB.boardId) return;

      const viewB = saveRoadmapView(store, personCtx(now), {
        boardId: splitB.boardId,
        name: "Beta shared view",
        shared: true,
        spec: { filter: { priorities: [3] } },
      });
      expect(viewB.ok).toBe(true);
      if (!viewB.ok || !viewB.viewId) return;

      const globalView = saveRoadmapView(store, personCtx(now), {
        boardId: "global",
        name: "Global shared view",
        shared: true,
        spec: { filter: { priorities: [2] } },
      });
      expect(globalView.ok).toBe(true);
      if (!globalView.ok || !globalView.viewId) return;

      const samCtx: RoadmapWriteContext = {
        actor: { person: "sam", agent: null },
        createdVia: "console",
        provenance: "person",
        repos: [repoA],
        includeUnscoped: false,
        role: "approver",
        now,
      };

      // Sam tries to overwrite project B's view by claiming boardId: "global"
      const overwriteB = saveRoadmapView(store, samCtx, {
        id: viewB.viewId,
        boardId: "global",
        name: "Hijacked",
        shared: true,
        spec: { filter: {} },
      });
      expect(overwriteB.ok).toBe(false);

      // Sam tries to delete project B's view
      const deleteB = deleteRoadmapView(store, samCtx, viewB.viewId);
      expect(deleteB.ok).toBe(false);

      // Sam tries to create, overwrite, or delete a shared view on global board
      expect(saveRoadmapView(store, samCtx, { boardId: "global", name: "Sam shared", shared: true, spec: { filter: {} } }).ok).toBe(false);
      expect(saveRoadmapView(store, samCtx, { id: globalView.viewId, boardId: "global", name: "Sam hijack", shared: true, spec: { filter: {} } }).ok).toBe(false);
      expect(deleteRoadmapView(store, samCtx, globalView.viewId).ok).toBe(false);

      // Project B's view and global view remain intact
      const bViews = readRoadmapViews(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, { boardId: splitB.boardId });
      expect(bViews?.views.find(v => v.id === viewB.viewId)?.name).toBe("Beta shared view");
      const gViews = readRoadmapViews(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, { boardId: "global" });
      expect(gViews?.views.find(v => v.id === globalView.viewId)?.name).toBe("Global shared view");
    } finally {
      store.close();
    }
  });

  test("BLOCKER 5: restricted approver cannot reconfigure the global board (columns, schemas, statusSync)", () => {
    const { store, repoA, repoB, now } = setupStore();
    try {
      store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES (?, 'hash', ?, 'approver')").run("sam", now.toISOString());
      store.setAccountProjects("sam", [repoA], "alex", now);

      expect(createRoadmapItem(store, personCtx(now), { title: "Hidden beta item", repo: repoB, columnId: "next_up" }).ok).toBe(true);

      const samCtx: RoadmapWriteContext = {
        actor: { person: "sam", agent: null },
        createdVia: "console",
        provenance: "person",
        repos: [repoA],
        includeUnscoped: false,
        role: "approver",
        now,
      };

      const cfgSync = updateRoadmapConfig(store, samCtx, { boardId: "global", statusSync: true });
      expect(cfgSync.ok).toBe(false);
      if (!cfgSync.ok) expect(cfgSync.status).toBe(403);

      const cfgMigrate = updateRoadmapConfig(store, samCtx, {
        boardId: "global",
        columns: [
          { id: "inbox", name: "Inbox", role: "inbox", position: 1000 },
          { id: "next_up", name: "Next up", role: "next_up", position: 2000, archived: true },
          { id: "in_progress", name: "In progress", role: "in_progress", position: 3000 },
          { id: "done", name: "Done", role: "done", position: 4000 },
        ],
        migrateToColumnId: "inbox",
      });
      expect(cfgMigrate.ok).toBe(false);

      // Beta item was NOT moved
      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, "rm-1");
      expect(detail?.item.columnId).toBe("next_up");

      // Sam CAN still configure a dedicated project board for repoA
      const splitA = splitProjectBoard(store, samCtx, { repo: repoA });
      expect(splitA.ok).toBe(true);
      if (splitA.ok && splitA.boardId) {
        expect(updateRoadmapConfig(store, samCtx, { boardId: splitA.boardId, name: "Alpha Board", statusSync: true }).ok).toBe(true);
      }
    } finally {
      store.close();
    }
  });

  test("BLOCKER 9: refused mutations roll back completely (labels, config, bulk, import)", () => {
    const { store, repoA, now } = setupStore();
    try {
      // 1) Refused label mutation must NOT commit its prior deletes
      const labels16 = Array.from({ length: 16 }, (_, i) => `k${i}=v${i}`);
      const created = createRoadmapItem(store, personCtx(now), { title: "Max labels", repo: repoA, labels: labels16 });
      expect(created.ok).toBe(true);
      if (!created.ok || !created.itemId) return;

      const badLabels = mutateRoadmapLabels(store, personCtx(now), created.itemId, {
        remove: ["k0=v0"],
        add: ["extra1=a", "extra2=b"],
      });
      expect(badLabels.ok).toBe(false);
      const afterLabels = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, created.itemId)!;
      expect(afterLabels.item.allLabels).toHaveLength(16);
      expect(afterLabels.item.allLabels.some(l => l.k === "k0" && l.v === "v0")).toBe(true);

      // 2) Refused config update must NOT retain renamed columns written earlier in the loop
      const badCfg = updateRoadmapConfig(store, personCtx(now), {
        boardId: "global",
        columns: [
          { id: "inbox", name: "Renamed Inbox Should Rollback", role: "inbox", position: 1000 },
          { id: "next_up", name: "Next up", role: "next_up", position: 2000 },
          { id: "in_progress", name: "In progress", role: "in_progress", position: 3000 },
          { id: "done", name: "Done", role: "done", position: 4000 },
        ],
        agentInboxColumnId: "nonexistent_col",
      });
      expect(badCfg.ok).toBe(false);
      const schemaAfter = readRoadmapSchema(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true })!;
      expect(schemaAfter.columns.find(c => c.id === "inbox")?.name).toBe("Inbox");

      // 3) Refused bulk update must NOT commit earlier items' changes
      const item2 = createRoadmapItem(store, personCtx(now), { title: "Bulk 1", repo: repoA, labels: ["a=1"] });
      expect(item2.ok).toBe(true);
      if (!item2.ok || !item2.itemId) return;
      const badBulk = bulkUpdateRoadmapItems(store, personCtx(now), {
        itemIds: [item2.itemId, created.itemId],
        priority: 3,
        addLabels: ["overflow=yes"],
      });
      expect(badBulk.ok).toBe(false);
      const item2After = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, item2.itemId)!;
      expect(item2After.item.priority).toBe(0);
      expect(item2After.item.allLabels).toEqual([{ k: "a", v: "1" }]);

      // 4) Refused multi-item import (hitting an idempotency conflict on item 4) must NOT keep items 1-3
      const conflictKey = `imp:${createHash("sha256").update("rollback-imp:4").digest("hex").slice(0, 24)}`;
      const exp = new Date(now.getTime() + 86_400_000).toISOString();
      store.handle.prepare(
        "INSERT INTO roadmap_idempotency (scope, key, request_digest, item_id, task_id, created_at, expires_at) VALUES (?, ?, ?, NULL, NULL, ?, ?)",
      ).run("create:global", conflictKey, "0".repeat(64), now.toISOString(), exp);
      const beforeCount = Number((store.handle.prepare("SELECT COUNT(*) AS n FROM roadmap_item").get() as { n: number }).n);
      const fourItemMd = "- [ ] Import 1\n- [ ] Import 2\n- [ ] Import 3\n- [ ] Import 4\n";
      const badImport = applyRoadmapImport(store, personCtx(now), { markdown: fourItemMd, repo: repoA, idempotencyKey: "rollback-imp" });
      expect(badImport.ok).toBe(false);
      if (!badImport.ok) expect(badImport.error).toBe("idempotency-conflict");
      const afterCount = Number((store.handle.prepare("SELECT COUNT(*) AS n FROM roadmap_item").get() as { n: number }).n);
      expect(afterCount).toBe(beforeCount);
    } finally {
      store.close();
    }
  });

  test("BLOCKER 10: saved-view spec is strictly validated on write AND sanitized on read", () => {
    const { store, now } = setupStore();
    try {
      const badQ = saveRoadmapView(store, personCtx(now), {
        name: "Bad filter type",
        shared: false,
        spec: { filter: { q: 123 } },
      });
      expect(badQ.ok).toBe(false);

      const badUnknown = saveRoadmapView(store, personCtx(now), {
        name: "Unknown top-level key",
        shared: false,
        spec: { bogus: true },
      });
      expect(badUnknown.ok).toBe(false);

      // Even if legacy/corrupt JSON is already stored in DB, readRoadmapViews sanitizes it to valid contract shape
      const okView = saveRoadmapView(store, personCtx(now), {
        name: "Good view",
        shared: false,
        spec: { filter: { q: "valid", priorities: [2] } },
      });
      expect(okView.ok).toBe(true);
      if (!okView.ok || !okView.viewId) return;
      store.handle.prepare("UPDATE roadmap_view SET spec_json = ? WHERE id = ?")
        .run(JSON.stringify({ filter: { q: 123, priorities: ["bad", 2, 99], unknownKey: "x" }, display: { layout: "invalid" } }), okView.viewId);
      const read = readRoadmapViews(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now);
      const v = read?.views.find(one => one.id === okView.viewId);
      expect(v).toBeDefined();
      if (!v) return;
      expect(v.spec.filter.q).toBeUndefined();
      expect(v.spec.filter.priorities).toEqual([2]);
      expect((v.spec.filter as Record<string, unknown>)["unknownKey"]).toBeUndefined();
      expect(v.spec.display.layout).toBe("board");
    } finally {
      store.close();
    }
  });

  test("BLOCKER 20: dependency limits bound BOTH source and destination incident edges", () => {
    const { store, repoA, now } = setupStore();
    try {
      const target = createRoadmapItem(store, personCtx(now), { title: "Hub target", repo: repoA });
      expect(target.ok).toBe(true);
      if (!target.ok || !target.itemId) return;

      for (let i = 1; i <= 20; i++) {
        const src = createRoadmapItem(store, personCtx(now), { title: `Blocker ${i}`, repo: repoA });
        expect(src.ok).toBe(true);
        if (!src.ok || !src.itemId) return;
        expect(mutateRoadmapDep(store, personCtx(now), src.itemId, { action: "add", kind: "blocks", targetItemId: target.itemId }).ok).toBe(true);
      }
      const src21 = createRoadmapItem(store, personCtx(now), { title: "Blocker 21", repo: repoA });
      expect(src21.ok).toBe(true);
      if (!src21.ok || !src21.itemId) return;
      const dep21 = mutateRoadmapDep(store, personCtx(now), src21.itemId, { action: "add", kind: "blocks", targetItemId: target.itemId });
      expect(dep21.ok).toBe(false);
      if (!dep21.ok) expect(dep21.error).toBe("too-many-deps");
    } finally {
      store.close();
    }
  });

  test("FOLLOW-UP 25 & 26: bulk moves set sync_override_at and retired schemas retain field-type immutability", () => {
    const { store, repoA, now } = setupStore();
    try {
      const created = createRoadmapItem(store, personCtx(now), { title: "Bulk override", repo: repoA, columnId: "inbox" });
      expect(created.ok).toBe(true);
      if (!created.ok || !created.itemId) return;
      expect(bulkUpdateRoadmapItems(store, personCtx(now), { itemIds: [created.itemId], columnId: "next_up" }).ok).toBe(true);
      const overrideRow = store.handle.prepare("SELECT sync_override_at FROM roadmap_item WHERE id = 1").get() as { sync_override_at: string | null };
      expect(overrideRow.sync_override_at).toBe(now.toISOString());

      // Define custom@1 with text value, retire it, then try reintroducing custom@1 with number value -> must refuse
      expect(updateRoadmapConfig(store, personCtx(now), {
        schemas: [{ id: "custom@1", title: "Custom", fields: [{ name: "value", kind: "text", required: false }] }],
      }).ok).toBe(true);
      expect(updateRoadmapConfig(store, personCtx(now), { schemas: [] }).ok).toBe(true);
      const reintro = updateRoadmapConfig(store, personCtx(now), {
        schemas: [{ id: "custom@1", title: "Custom", fields: [{ name: "value", kind: "number", required: false }] }],
      });
      expect(reintro.ok).toBe(false);
      if (!reintro.ok) expect(reintro.error).toBe("schema-immutable");
    } finally {
      store.close();
    }
  });
});
