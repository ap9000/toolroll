/**
 * Roadmap Slice 1B agent surfaces & binary-served skill tests:
 * - Lead tools: roadmap_schema, list_roadmap, roadmap_add (-> Inbox), roadmap_update (own unpromoted Inbox direct,
 *   else confirmation card via draftSharedAction), propose_roadmap_task (stale-safe confirmation card)
 * - propose_task: optional builder & reviewer validated via validateTaskAgentChoice and persisted on confirm
 * - Coordinator MCP: get_roadmap_schema, list_roadmap, get_roadmap_item, file_roadmap_item (Inbox only, bidirectional quota,
 *   repo isolation, no promote/move/config tools)
 * - Person MCP: roadmap_schema, roadmap_list, roadmap_show, roadmap_events, roadmap_add (Inbox only, agent provenance,
 *   30/hr quota), roadmap_label (monotonically raises provenance); viewers & read-only tokens refused on writes
 * - Binary-served `roadmap` skill (`toolroll skills list`, `toolroll skills get roadmap`, linked from `operating`)
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { mintApiToken } from "./api-tokens.js";
import { prepareSharedAction } from "./chat-actions.js";
import { main } from "./cli.js";
import { credentialKeyOf } from "./converse.js";
import { mintCoordinator } from "./coordinator.js";
import { guideNamed } from "./guides.js";
import { confirmLeadProposal } from "./lead-doors.js";
import { LEAD_TOOLS, type LeadToolContext } from "./lead-tools.js";
import { callCoordinatorTool, TOOLS as GATEWAY_TOOLS } from "./mcp-core.js";
import { callPersonTool, personTools, type Person } from "./mcp-person.js";
import { runOperateAs, type Principal } from "./operate.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { createRoadmapItem, moveRoadmapItem, type RoadmapWriteContext } from "./roadmap.js";
import { runRoadmapCommand } from "./roadmap-cli.js";
import { readRoadmapItemDetail } from "./roadmap-reads.js";
import { openStore, type Store } from "./store.js";
import { roadmapQuarantineOf } from "./task-source.js";

const dirs: string[] = [];
function tempRepo(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `rm1b-agents-${name}-`));
  dirs.push(dir);
  return realpathSync(dir);
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setupWorld() {
  const dbDir = tempRepo("db");
  const store = openStore(join(dbDir, "state.db"));
  const repoA = tempRepo("alpha");
  const repoB = tempRepo("beta");
  const now = new Date("2026-12-10T11:00:00.000Z");
  store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES (?, 'hash', ?, 'approver')").run("alex", now.toISOString());
  store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES (?, 'hash', ?, 'viewer')").run("sam", now.toISOString());
  store.upsertProject(repoA, "alpha", now);
  store.upsertProject(repoB, "beta", now);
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

const LEAD_CREDENTIAL = credentialKeyOf("anthropic-api", "sk-test-rm1b");

function makeLeadCtx(store: Store, repos: readonly string[], now: Date) {
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [...repos]);
  if (!verified.ok) throw new Error(verified.reason);
  const who: VerifiedApprover = verified.who;
  store.mintLeadSession({
    approver: "alex",
    approverGeneration: who.generation,
    credentialKey: LEAD_CREDENTIAL,
    ceilingMicrousd: 5_000_000,
    ceilingDigest: who.ceilingDigest,
    termsDigest: "t".repeat(64),
  }, now);
  const { thread } = store.openLeadThread("alex", who.ceilingDigest, now);
  const live = store.activeLeadSession("alex")!;
  const opened = store.openLeadTurn({
    approver: "alex",
    session: live.id,
    thread: thread.id,
    credentialKey: LEAD_CREDENTIAL,
    reservedMicrousd: 10,
    dailyTurns: 50,
    weeklyCeilingMicrousd: 25_000_000,
    deadlineMs: 60_000,
  }, now);
  if (!opened.ok) throw new Error(opened.reason);
  const started = store.startLeadTurn(opened.id, now);
  if (!started.ok) throw new Error("startLeadTurn failed");
  const turn = opened.id;
  const drafted: { id: number; kind: string; payload: Record<string, unknown> }[] = [];
  const ctx: LeadToolContext = {
    store,
    who,
    now,
    step: 1,
    readDecisions: new Map(),
    draft: (kind, payload) => {
      const id = store.draftLeadProposal({ thread: thread.id, turn, kind, payload, ceilingDigest: who.ceilingDigest }, now);
      drafted.push({ id, kind, payload });
      return id;
    },
  };
  const finishTurn = () => {
    store.finalizeLeadTurn(turn, started.generation, { state: "answered", settledMicrousd: 1, tokensIn: 1, tokensOut: 1 }, now);
  };
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = LEAD_TOOLS.find(t => t.name === name);
    if (!tool) throw new Error(`Missing lead tool ${name}`);
    const parsed = tool.read(ctx, args);
    if (!parsed.ok) return { ok: false as const, message: parsed.issues.map(i => i.line).join("; ") };
    return tool.handle(ctx, parsed.value);
  };
  return { ctx, who, drafted, call, finishTurn, thread, turn };
}

describe("Lead Roadmap tools & propose_task builder/reviewer", () => {
  test("roadmap_schema, list_roadmap, roadmap_add (Inbox only), roadmap_update (own unpromoted Inbox vs draftSharedAction), and propose_roadmap_task", () => {
    const { store, repoA, repoB, now } = setupWorld();
    try {
      // Seed one human item in repoA and one in repoB (outside Lead's [repoA] ceiling)
      const humanA = createRoadmapItem(store, personCtx(now), { title: "Human item in alpha", repo: repoA });
      const humanB = createRoadmapItem(store, personCtx(now), { title: "Secret beta item", repo: repoB });
      expect(humanA.ok && humanB.ok).toBe(true);
      if (!humanA.ok) return;

      const lead = makeLeadCtx(store, [repoA], now);

      // 1. roadmap_schema returns r1 (never raw path repoA) and built-in schemas
      const schemaRes = lead.call("roadmap_schema", {});
      expect(schemaRes.ok).toBe(true);
      if (schemaRes.ok) {
        const serialized = JSON.stringify(schemaRes.body);
        expect(serialized).not.toContain(repoA);
        expect(serialized).not.toContain(repoB);
        expect(serialized).toContain("security-finding@1");
      }

      // 2. roadmap_add lands in Inbox with lead provenance and validates schema
      const badSchema = lead.call("roadmap_add", {
        repo: "r1",
        title: "Missing severity",
        schema: "security-finding@1",
      });
      expect(badSchema.ok).toBe(false);

      const added = lead.call("roadmap_add", {
        repo: "r1",
        title: "Tighten webhook signature TTL",
        schema: "security-finding@1",
        fields: { severity: "high", surface: "webhooks" },
        labels: ["area=security"],
      });
      expect(added.ok).toBe(true);
      if (!added.ok) return;
      const addedId = String((added.body as { itemId: string }).itemId);
      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, addedId);
      expect(detail?.item.columnId).toBe("inbox");
      expect(detail?.item.createdVia).toBe("lead");
      expect(detail?.item.contentProvenance).toBe("lead");
      expect(detail?.item.actor).toEqual({ person: "alex", agent: "lead" });

      // 3. list_roadmap filters to repoA only (never leaks repoB) and fences untrusted data
      const listed = lead.call("list_roadmap", {});
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        const text = JSON.stringify(listed.body);
        expect(text).toContain(addedId);
        expect(text).not.toContain("Secret beta item");
        expect(text).not.toContain(repoA);
      }

      // 4. roadmap_update on Lead's OWN unpromoted Inbox item updates directly
      const directEdit = lead.call("roadmap_update", {
        item: addedId,
        title: "Tighten webhook signature TTL to 5 minutes",
        priority: 3,
      });
      expect(directEdit.ok).toBe(true);
      if (directEdit.ok) {
        expect((directEdit.body as { executed?: boolean }).executed).toBe(true);
      }
      const afterDirect = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, addedId);
      expect(afterDirect?.item.title).toBe("Tighten webhook signature TTL to 5 minutes");
      expect(afterDirect?.item.priority).toBe(3);

      // 5. roadmap_update on a HUMAN item drafts a confirmation card via draftSharedAction (does NOT mutate!)
      const humanEdit = lead.call("roadmap_update", {
        item: humanA.itemId!,
        title: "Lead-suggested title",
      });
      expect(humanEdit.ok).toBe(true);
      if (humanEdit.ok) {
        expect((humanEdit.body as { executed?: boolean }).executed).toBe(false);
        expect(typeof (humanEdit.body as { proposal?: number }).proposal).toBe("number");
      }
      // Title unchanged until person confirms
      expect(readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, humanA.itemId!)?.item.title).toBe("Human item in alpha");

      // Move Lead's item out of Inbox -> roadmap_update now ALSO drafts a confirmation card instead of direct write!
      expect(moveRoadmapItem(store, personCtx(now), addedId, { columnId: "next_up" }).ok).toBe(true);
      const movedEdit = lead.call("roadmap_update", { item: addedId, priority: 1 });
      expect(movedEdit.ok).toBe(true);
      if (movedEdit.ok) {
        expect((movedEdit.body as { executed?: boolean }).executed).toBe(false);
      }

      // 6. propose_roadmap_task drafts a confirmation card bound to itemVersion + proposalDigest
      const promo = lead.call("propose_roadmap_task", {
        item: addedId,
        repo: "r1",
      });
      expect(promo.ok).toBe(true);
      if (!promo.ok) return;
      expect((promo.body as { executed?: boolean }).executed).toBe(false);
      const promoProposalId = (promo.body as { proposal: number }).proposal;
      lead.finishTurn();
      const confirmed = confirmLeadProposal(store, lead.who, promoProposalId, now, { authority: "full", via: "web" });
      expect(confirmed.ok).toBe(true);
      const linkedTasks = store.handle.prepare("SELECT task_id FROM roadmap_item_task WHERE relation = 'promoted'").all() as { task_id: string }[];
      expect(linkedTasks).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("propose_task validates and forwards optional builder and reviewer onto task_ref", () => {
    const { store, repoA, now } = setupWorld();
    try {
      // Configure an allowed builder and reviewer for repoA
      store.setPhaseConfig(repoA, "build", "claude", "claude-sonnet-4-6", "alex", now);
      store.setPhaseConfig(repoA, "review", "codex", "gpt-5.3-codex", "alex", now);
      const lead = makeLeadCtx(store, [repoA], now);

      // Unconfigured builder fails closed
      const bad = lead.call("propose_task", {
        repo: "r1",
        title: "Add health endpoint",
        goal: "Add a lightweight health endpoint.",
        acceptance: [{ id: "c1", statement: "GET /health returns 200", evidence: ["check"] }],
        builder: "gemini:gemini-2.5-flash",
      });
      expect(bad.ok).toBe(false);

      // Configured builder & reviewer draft and persist on confirmation
      const good = lead.call("propose_task", {
        repo: "r1",
        title: "Add health endpoint",
        goal: "Add a lightweight health endpoint.",
        acceptance: [{ id: "c1", statement: "GET /health returns 200", evidence: ["check"] }],
        builder: "claude:claude-sonnet-4-6",
        reviewer: "codex:gpt-5.3-codex",
      });
      expect(good.ok).toBe(true);
      if (!good.ok) return;
      const proposalId = (good.body as { proposal: number }).proposal;
      lead.finishTurn();
      const confirmed = confirmLeadProposal(store, lead.who, proposalId, now, { authority: "full", via: "web" });
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok || !confirmed.taskId) return;
      const ref = store.lookupRef(confirmed.taskId);
      expect(ref?.builderProvider).toBe("claude");
      expect(ref?.builderModel).toBe("claude-sonnet-4-6");
      expect(ref?.reviewerProvider).toBe("codex");
      expect(ref?.reviewerModel).toBe("gpt-5.3-codex");
    } finally {
      store.close();
    }
  });
});

describe("Coordinator MCP & Person MCP Roadmap tools", () => {
  test("Coordinator MCP exposes read + file_roadmap_item (Inbox only, repo-isolated, no promote/move/config)", () => {
    const { store, repoA, repoB, now } = setupWorld();
    try {
      const names = GATEWAY_TOOLS.map(t => t.name);
      expect(names).toEqual(expect.arrayContaining(["get_roadmap_schema", "list_roadmap", "get_roadmap_item", "file_roadmap_item"]));
      expect(names.some(n => /roadmap_(move|promote|config|delete|archive)/.test(n))).toBe(false);

      const minted = mintCoordinator(store, { name: "coord-rm", repos: [repoA], perHour: 10, by: "alex", now });
      expect(minted.ok).toBe(true);
      if (!minted.ok) return;

      // Seed item in repoB (outside coordinator allowlist) and unscoped item (repo=null)
      const foreign = createRoadmapItem(store, personCtx(now), { title: "Beta only", repo: repoB });
      const unscoped = createRoadmapItem(store, personCtx(now), { title: "Global unscoped", repo: null });
      expect(foreign.ok && unscoped.ok).toBe(true);

      const call = (name: string, args: Record<string, unknown>) =>
        callCoordinatorTool({ store, token: minted.token, enrolled: [repoA, repoB], clock: () => now, readDecisions: new Set() }, { name, arguments: args });

      // File into repoA -> succeeds in Inbox with coordinator provenance
      const filed = call("file_roadmap_item", {
        repo: repoA,
        title: "Verify retry jitter",
        schema: "bug@1",
        fields: { severity: "medium" },
        labels: ["area=worker"],
        idempotency_key: "coord-rm-key-1",
      });
      expect(filed.kind).toBe("result");
      if (filed.kind !== "result") return;
      expect(filed.result["isError"]).toBeUndefined();
      const body = JSON.parse((filed.result["content"] as { text: string }[])[0]!.text) as { itemId: string; columnId: string };
      expect(body.columnId).toBe("inbox");

      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, body.itemId);
      expect(detail?.item.createdVia).toBe("mcp-coordinator");
      expect(detail?.item.contentProvenance).toBe("agent");
      expect(detail?.item.actor.agent).toBe(`coordinator:${minted.cid}`);

      // Filing into repoB refused
      const badRepo = call("file_roadmap_item", { repo: repoB, title: "Sneak into beta", idempotency_key: "coord-rm-key-2" });
      expect(badRepo.kind === "result" && badRepo.result["isError"]).toBe(true);

      // list_roadmap sees only repoA item, never repoB or unscoped
      const listed = call("list_roadmap", {});
      expect(listed.kind).toBe("result");
      if (listed.kind === "result") {
        const txt = (listed.result["content"] as { text: string }[])[0]!.text;
        expect(txt).toContain("Verify retry jitter");
        expect(txt).not.toContain("Beta only");
        expect(txt).not.toContain("Global unscoped");
      }

      // get_roadmap_item on foreign item returns not-found
      if (foreign.ok) {
        const foreignRead = call("get_roadmap_item", { id: foreign.itemId! });
        expect(foreignRead.kind === "result" && foreignRead.result["isError"]).toBe(true);
      }
    } finally {
      store.close();
    }
  });

  test("Person MCP exposes read + roadmap_add (Inbox, agent provenance) + roadmap_label and refuses viewers/read tokens", async () => {
    const { store, repoA, now } = setupWorld();
    try {
      const makeToken = (account: string, name: string, access: "read" | "act"): Principal => {
        const minted = mintApiToken();
        store.createApiToken({ id: minted.id, account, name, secretHash: minted.hash, access, expiresAt: "2027-01-01T00:00:00.000Z", by: account }, now);
        return { kind: "person", account, generation: store.accountOf(account)!.generation, scope: access, tokenId: minted.id, projects: [repoA] };
      };
      const actPerson: Person = { principal: makeToken("alex", "tok-act", "act"), role: "approver", tokenName: "tok-act" };
      const readPerson: Person = { principal: makeToken("alex", "tok-read", "read"), role: "approver", tokenName: "tok-read" };
      const viewerPerson: Person = { principal: makeToken("sam", "tok-viewer", "read"), role: "viewer", tokenName: "tok-viewer" };
      const runAs: typeof runOperateAs = (argv, opts) => runOperateAs(argv, { ...opts, options: { now } });

      const actNames = personTools(actPerson).map(t => t.name);
      expect(actNames).toEqual(expect.arrayContaining(["roadmap_schema", "roadmap_list", "roadmap_show", "roadmap_events", "roadmap_add", "roadmap_label"]));
      expect(actNames.some(n => /roadmap_(move|promote|config)/.test(n))).toBe(false);
      expect(personTools(readPerson).map(t => t.name)).not.toContain("roadmap_add");
      expect(personTools(viewerPerson).map(t => t.name)).not.toContain("roadmap_add");

      // Person MCP roadmap_add stamps created_via='mcp-person' & content_provenance='agent'
      const added = await callPersonTool(actPerson, store, runAs, {
        name: "roadmap_add",
        arguments: {
          title: "Person MCP filing",
          repo: repoA,
          schema: "feature@1",
          labels: ["area=cli"],
          idempotency_key: "pmcp-key-1",
        },
      });
      expect(added.kind).toBe("result");
      if (added.kind !== "result") return;
      expect(added.result["isError"], JSON.stringify(added.result)).toBeUndefined();
      const env = JSON.parse((added.result["content"] as { text: string }[])[0]!.text) as { ok: boolean; itemId: string };
      expect(env.ok).toBe(true);

      const detail = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, env.itemId);
      expect(detail?.item.createdVia).toBe("mcp-person");
      expect(detail?.item.contentProvenance).toBe("agent");
      expect(detail?.item.actor).toEqual({ person: "alex", agent: "mcp-person" });

      // roadmap_label works and keeps provenance monotonic
      const labeled = await callPersonTool(actPerson, store, runAs, {
        name: "roadmap_label",
        arguments: { id: env.itemId, add: ["kind=ux"] },
      });
      expect(labeled.kind === "result" && labeled.result["isError"]).toBeUndefined();

      // Read-only token refused on roadmap_add
      const denied = await callPersonTool(readPerson, store, runAs, {
        name: "roadmap_add",
        arguments: { title: "Denied", repo: repoA, idempotency_key: "pmcp-key-2" },
      });
      expect(denied.kind === "result" && denied.result["isError"]).toBe(true);

      // CLI roadmap show/move print plain column names, and roadmap import previews before applying
      const mdPath = join(repoA, "backlog.md");
      writeFileSync(mdPath, "## Next up\n- Ship webhook audit #area=security [high]\n", "utf8");
      const previewLines: string[] = [];
      const prevCode = await runRoadmapCommand(["import", mdPath], new Map([["repo", repoA]]), {
        store, write: l => previewLines.push(l), json: false, clock: () => now, credentials: null, projects: [repoA], remote: null,
      });
      expect(prevCode).toBe(0);
      expect(previewLines.join("\n")).toContain("[Next up]");
      expect(previewLines.join("\n")).toContain("Nothing was created");
    } finally {
      store.close();
    }
  });
});

describe("Binary-served roadmap skill", () => {
  test("toolroll skills list & skills get roadmap serve the roadmap guide and operating links to it", async () => {
    const guide = guideNamed("roadmap");
    expect(guide).not.toBeNull();
    expect(guide?.content).toContain("roadmap schema --json");
    expect(guide?.content).toContain("roadmap add");
    expect(guide?.content).toContain("roadmap wait");
    expect(guide?.content).toContain("data");
    expect(guideNamed("operating")?.content).toContain("skills get roadmap");

    const listOut: string[] = [];
    expect(await main(["skills", "list", "--json"], line => listOut.push(line))).toBe(0);
    const listed = JSON.parse(listOut.join("\n")) as { guides: { name: string }[] };
    expect(listed.guides.some(g => g.name === "roadmap")).toBe(true);

    const getOut: string[] = [];
    expect(await main(["skills", "get", "roadmap"], line => getOut.push(line))).toBe(0);
    expect(getOut.join("\n")).toContain("roadmap wait");
  });
});

describe("Lead Roadmap provenance & confirmation terms regressions (BLOCKER 1 & 2)", () => {
  test("BLOCKER 1: Lead promotion overrides on a person item preserve lead provenance, quarantine, proposedVia, and task_source", () => {
    const { store, repoA, now } = setupWorld();
    try {
      const personItem = createRoadmapItem(store, personCtx(now), {
        title: "Human roadmap item",
        body: "Original person body",
        repo: repoA,
      });
      expect(personItem.ok).toBe(true);
      if (!personItem.ok || !personItem.itemId) return;

      const lead = makeLeadCtx(store, [repoA], now);
      const drafted = lead.call("propose_roadmap_task", {
        item: personItem.itemId,
        repo: "r1",
        title: "Lead-authored replacement title",
        goal: "Lead-authored replacement goal",
      });
      expect(drafted.ok).toBe(true);
      if (!drafted.ok) return;
      const proposalId = (drafted.body as { proposal: number }).proposal;
      const propRow = store.handle.prepare("SELECT payload_json FROM lead_proposal WHERE id = ?").get(proposalId) as { payload_json: string };
      const parsed = JSON.parse(propRow.payload_json) as { terms: string[] };
      expect(parsed.terms.some(t => t.includes("Contains agent or external text"))).toBe(true);

      lead.finishTurn();
      const confirmed = confirmLeadProposal(store, lead.who, proposalId, now, { authority: "full", via: "web" });
      expect(confirmed.ok).toBe(true);
      if (!confirmed.ok || !confirmed.taskId) return;

      expect(store.filedViaOf(confirmed.taskId)).toBe("roadmap:lead");
      expect(store.getScope(confirmed.taskId)?.proposedVia).toBe("mate");
      expect(roadmapQuarantineOf(store, confirmed.taskId)).toBe("lead");
      expect(store.taskSourceOf(confirmed.taskId)).not.toBeNull();

      // Lead edit confirmation on a person item raises provenance monotonically to "lead" (and never lowers "agent")
      const lead2 = makeLeadCtx(store, [repoA], now);
      const editCard = lead2.call("roadmap_update", { item: personItem.itemId, title: "Lead-edited title" });
      expect(editCard.ok).toBe(true);
      if (!editCard.ok) return;
      const editProposalId = (editCard.body as { proposal: number }).proposal;
      lead2.finishTurn();
      const confirmedEdit = confirmLeadProposal(store, lead2.who, editProposalId, now, { authority: "full", via: "web" });
      expect(confirmedEdit.ok).toBe(true);
      const afterLeadEdit = readRoadmapItemDetail(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true }, now, personItem.itemId);
      expect(afterLeadEdit?.item.contentProvenance).toBe("lead");
    } finally {
      store.close();
    }
  });

  test("BLOCKER 2: chat confirmation terms include every material change without truncation (update & promote)", () => {
    const { store, repoA, now } = setupWorld();
    try {
      store.setPhaseConfig(repoA, "build", "claude", "claude-sonnet-4-6", "alex", now);
      store.setPhaseConfig(repoA, "review", "codex", "gpt-5.3-codex", "alex", now);

      const personItem = createRoadmapItem(store, personCtx(now), {
        title: "Short human title",
        schemaId: "bug@1",
        repo: repoA,
      });
      expect(personItem.ok).toBe(true);
      if (!personItem.ok || !personItem.itemId) return;

      const lead = makeLeadCtx(store, [repoA], now);
      const longTitle = `${"Long title prefix ".repeat(9)}TAIL_MARKER_TITLE`.slice(0, 195);
      const fullBody = "Exact description text that the approver must see verbatim with SECRET_FREE_MARKER_99.";
      const upd = lead.call("roadmap_update", {
        item: personItem.itemId,
        title: longTitle,
        body: fullBody,
        priority: 3,
        due: "2026-12-31",
        fields: { severity: "high", repro: "Click save twice" },
        labels_add: ["area=security"],
      });
      expect(upd.ok).toBe(true);
      if (!upd.ok) return;
      const updPropId = (upd.body as { proposal: number }).proposal;
      const updPayload = JSON.parse((store.handle.prepare("SELECT payload_json FROM lead_proposal WHERE id = ?").get(updPropId) as { payload_json: string }).payload_json) as { terms: string[] };
      const updJoined = updPayload.terms.join("\n");
      expect(updJoined).toContain("TAIL_MARKER_TITLE");
      expect(updJoined).toContain("SECRET_FREE_MARKER_99");
      expect(updJoined).toContain("2026-12-31");
      expect(updJoined).toContain("severity");
      expect(updJoined).toContain("Click save twice");

      const longGoal = `${"Detailed promotion goal paragraph. ".repeat(12)}GOAL_END_MARKER_42`;
      const prom = lead.call("propose_roadmap_task", {
        item: personItem.itemId,
        repo: "r1",
        title: "Promote full terms test",
        goal: longGoal,
        planning: "required",
        deliverable: "report",
        checks: "full",
        builder: "claude:claude-sonnet-4-6",
        reviewer: "codex:gpt-5.3-codex",
      });
      expect(prom.ok).toBe(true);
      if (!prom.ok) return;
      const promPropId = (prom.body as { proposal: number }).proposal;
      const promPayload = JSON.parse((store.handle.prepare("SELECT payload_json FROM lead_proposal WHERE id = ?").get(promPropId) as { payload_json: string }).payload_json) as { terms: string[] };
      const promJoined = promPayload.terms.join("\n");
      expect(promJoined).toContain("GOAL_END_MARKER_42");
      expect(promJoined).toContain("full");
      expect(promJoined).toContain("claude:claude-sonnet-4-6");
      expect(promJoined).toContain("codex:gpt-5.3-codex");
      expect(promJoined).toContain("required");
      expect(promJoined).toContain("report");
    } finally {
      store.close();
    }
  });

  test("BLOCKER 3: Lead roadmap_update proposals run secret scan and write-time validation before persisting any proposal", () => {
    const { store, repoA, now } = setupWorld();
    try {
      const personItem = createRoadmapItem(store, personCtx(now), {
        title: "Human item for validation",
        schemaId: "bug@1",
        repo: repoA,
      });
      expect(personItem.ok).toBe(true);
      if (!personItem.ok || !personItem.itemId) return;

      const lead = makeLeadCtx(store, [repoA], now);
      const fakeTok = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
      const proposalCount = () =>
        Number((store.handle.prepare("SELECT COUNT(*) AS n FROM lead_proposal").get() as { n: number }).n);

      // Secret in every writable string field is refused plainly BEFORE any lead_proposal row is created
      const secretCases: Record<string, unknown>[] = [
        { item: personItem.itemId, title: `Leak ${fakeTok}` },
        { item: personItem.itemId, body: `Token: ${fakeTok}` },
        { item: personItem.itemId, fields: { repro: `Paste ${fakeTok}` } },
        { item: personItem.itemId, fields: { [fakeTok]: "value" } },
        { item: personItem.itemId, labels_add: [`area=${fakeTok}`] },
        { item: personItem.itemId, labels_remove: [`area=${fakeTok}`] },
        { item: personItem.itemId, due: fakeTok },
      ];
      for (const args of secretCases) {
        const res = lead.call("roadmap_update", args);
        expect(res.ok, JSON.stringify(args)).toBe(false);
        if (!res.ok) {
          expect(res.message).toMatch(/secret|token|private key/i);
          expect(res.message).not.toContain(fakeTok);
        }
        expect(proposalCount()).toBe(0);
      }

      // Direct prepareSharedAction also refuses secrets before building or returning a proposal payload
      expect(() =>
        prepareSharedAction(store, lead.who, "roadmap_update", { item: personItem.itemId, body: fakeTok }, undefined, now),
      ).toThrow(/secret|token|private key/i);
      expect(proposalCount()).toBe(0);

      // Write-time schema, date, text-safety, and label validations also run before proposal creation
      const invalidCases: Record<string, unknown>[] = [
        { item: personItem.itemId, title: "   " },
        { item: personItem.itemId, title: "Safe\u202etitle" },
        { item: personItem.itemId, due: "2026-02-31" },
        { item: personItem.itemId, fields: { unknown_field: "x" } },
        { item: personItem.itemId, fields: { severity: "extreme" } },
        { item: personItem.itemId, labels_add: ["Bad Space!"] },
      ];
      for (const args of invalidCases) {
        const res = lead.call("roadmap_update", args);
        expect(res.ok, JSON.stringify(args)).toBe(false);
        expect(proposalCount()).toBe(0);
      }

      // Label cap (16) is also enforced before proposal creation
      const fullLabels = Array.from({ length: 16 }, (_, i) => `tag=k${i}`);
      const cappedItem = createRoadmapItem(store, personCtx(now), {
        title: "Full labels item",
        repo: repoA,
        labels: fullLabels,
      });
      expect(cappedItem.ok).toBe(true);
      if (!cappedItem.ok || !cappedItem.itemId) return;
      const overCap = lead.call("roadmap_update", { item: cappedItem.itemId, labels_add: ["tag=overflow"] });
      expect(overCap.ok).toBe(false);
      expect(proposalCount()).toBe(0);

      // A clean valid edit still drafts a confirmation proposal cleanly
      const clean = lead.call("roadmap_update", {
        item: personItem.itemId,
        title: "Clean validated title",
        body: "Clean description",
        due: "2026-12-31",
        fields: { severity: "high", repro: "Steps without secrets" },
        labels_add: ["area=security"],
      });
      expect(clean.ok).toBe(true);
      expect(proposalCount()).toBe(1);
    } finally {
      store.close();
    }
  });
});
