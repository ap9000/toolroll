import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { composeLeadRequest } from "./converse.js";
import { executeLeadTool, type LeadToolContext } from "./lead-tools.js";
import type { VerifiedApprover } from "./principal.js";
import {
  addStandingDirection,
  directionDigest,
  getStandingDirection,
  listStandingDirections,
  removeStandingDirection,
  renderStandingDirectionsPrompt,
  STANDING_DIRECTION_MAX_CHARS,
  standingDirectionsPath,
  updateStandingDirection,
} from "./standing-directions.js";
import { briefly, openStore, type Store } from "./store.js";
import { composeSubscriptionLeadParts } from "./subscription-chat.js";
import { createDecisionServer } from "./serve.js";
import { addApprover } from "./scope.js";
import { mintApiToken } from "./api-tokens.js";

const T0 = new Date("2026-12-01T12:00:00Z");

test("a damaged directions file is left as it is, never replaced by the next direction", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "directions-kept-")));
  try {
    const first = addStandingDirection(dir, { scope: "all", text: "Keep pull requests small.", by: "person" });
    const file = standingDirectionsPath(dir)!;
    for (const damage of [readFileSync(file, "utf8").slice(0, -20), JSON.stringify({ version: 1, directions: [first, { id: "half" }] })]) {
      writeFileSync(file, damage);
      expect(() => addStandingDirection(dir, { scope: "all", text: "Write tests first.", by: "person" })).toThrow(/Nothing was changed/);
      expect(() => removeStandingDirection(dir, first.id, "person")).toThrow(/Nothing was changed/);
      expect(readFileSync(file, "utf8")).toBe(damage);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("Standing Directions store & CRUD", () => {
  let dir: string;
  let dbPath: string;
  let store: Store;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-directions-")));
    dbPath = join(dir, "toolroll.db");
    store = openStore(dbPath);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("persists CRUD atomically beside the database file", () => {
    const filePath = standingDirectionsPath(store);
    expect(filePath).toBe(join(dir, "standing-directions.json"));

    const g1 = addStandingDirection(
      store,
      { scope: "global", text: "Never use the warning colour in any UI.", source: "user", by: "person" },
      T0,
    );
    expect(g1.id).toMatch(/^dir_/);
    expect(g1.scope).toBe("global");
    expect(g1.enabled).toBe(true);
    expect(g1.source).toBe("user");
    expect(existsSync(filePath!)).toBe(true);

    const p1 = addStandingDirection(
      store,
      { scope: "toolroll", text: "Always run vitest before committing.", source: "lead", by: "lead" },
      new Date(T0.getTime() + 1_000),
    );
    expect(p1.scope).toBe("toolroll");
    expect(p1.source).toBe("lead");

    // Reload from disk verifies persistence
    const raw = JSON.parse(readFileSync(filePath!, "utf8")) as { version: number; directions: unknown[] };
    expect(raw.version).toBe(1);
    expect(raw.directions).toHaveLength(2);
    expect(listStandingDirections(store)).toHaveLength(2);
    expect(getStandingDirection(store, g1.id)?.text).toBe("Never use the warning colour in any UI.");

    // Update text and enabled state
    const updated = updateStandingDirection(
      store,
      p1.id,
      { enabled: false, text: "Always run typecheck and vitest.", saw: directionDigest(p1) },
      "person",
      new Date(T0.getTime() + 2_000),
    );
    expect(updated?.enabled).toBe(false);
    expect(updated?.text).toBe("Always run typecheck and vitest.");

    // Remove
    expect(removeStandingDirection(store, g1.id, "person")).toBe(true);
    expect(removeStandingDirection(store, "dir_missing", "person")).toBe(false);
    expect(listStandingDirections(store).map(d => d.id)).toEqual([p1.id]);
  });

  test("a change waits its turn: nothing is written while another process is writing", () => {
    const made = addStandingDirection(store, { text: "Use tabs.", by: "person" }, T0), file = standingDirectionsPath(store)!, before = readFileSync(file, "utf8");
    const other = openStore(dbPath);
    try {
      other.transact(() => {
        expect(() => briefly(store, () => updateStandingDirection(store, made.id, { text: "Use spaces." }, "person", T0), 0)).toThrow(/locked/);
        expect(() => briefly(store, () => addStandingDirection(store, { text: "Use spaces.", by: "person" }, T0), 0)).toThrow(/locked/);
        expect(() => briefly(store, () => removeStandingDirection(store, made.id, "person"), 0)).toThrow(/locked/);
      });
      expect(readFileSync(file, "utf8")).toBe(before);
    } finally { other.close(); }
  });

  test("validates length cap (500 chars), blanks, duplicates, and secrets", () => {
    expect(() => addStandingDirection(store, { text: "   ", by: "person" }, T0)).toThrow(/required/i);
    expect(() =>
      addStandingDirection(store, { text: "a".repeat(STANDING_DIRECTION_MAX_CHARS + 1), by: "person" }, T0),
    ).toThrow(/500/);
    expect(() =>
      addStandingDirection(store, { text: "Use sk-ant-api03-" + "x".repeat(40) + " in prod", by: "person" }, T0),
    ).toThrow(/secret/i);

    // Exact 500 chars is accepted
    const maxText = "x".repeat(STANDING_DIRECTION_MAX_CHARS);
    const saved = addStandingDirection(store, { text: maxText, by: "person" }, T0);
    expect(saved.text.length).toBe(STANDING_DIRECTION_MAX_CHARS);

    // Duplicate in same scope is rejected
    expect(() => addStandingDirection(store, { text: maxText.toUpperCase(), by: "person" }, T0)).toThrow(/already exists/i);
  });

  test("renders active global + active project directions WHOLE without truncation or RAG filtering", () => {
    const rules: string[] = [];
    for (let i = 1; i <= 15; i++) {
      const rule = `Global rule ${i}: ` + "follow Signal palette strictly ".repeat(10).trim();
      rules.push(rule);
      addStandingDirection(store, { scope: "global", text: rule, by: "person" }, new Date(T0.getTime() + i * 1_000));
    }
    const projRule = "Project rule for toolroll: never touch main branch directly.";
    addStandingDirection(store, { scope: "toolroll", text: projRule, by: "person" }, new Date(T0.getTime() + 20_000));
    const otherProjRule = "Other project rule: should not leak into toolroll.";
    addStandingDirection(store, { scope: "other-app", text: otherProjRule, by: "person" }, new Date(T0.getTime() + 21_000));
    const disabledRule = addStandingDirection(
      store,
      { scope: "global", text: "Disabled rule must not appear.", enabled: false, by: "person" },
      new Date(T0.getTime() + 22_000),
    );

    const rendered = renderStandingDirectionsPrompt(store, { project: "/Users/someone/work/toolroll" });
    expect(rendered).toContain("STANDING DIRECTIONS");
    for (const rule of rules) {
      expect(rendered).toContain(rule);
    }
    expect(rendered).toContain(projRule);
    expect(rendered).not.toContain(otherProjRule);
    expect(rendered).not.toContain(disabledRule.text);
  });

  test("injects Standing Directions into Lead prompts while keeping static system prompt cache-friendly", () => {
    addStandingDirection(store, { scope: "global", text: "Never use the warning colour in UI.", by: "person" }, T0);
    const standing = renderStandingDirectionsPrompt(store);

    // 1. Subscription chat keeps systemPrompt static and puts standingDirections right before DATA
    const withoutDirs = composeSubscriptionLeadParts({
      system: "STATIC_LEAD_CONTRACT",
      dataDocument: '{"snapshot":1}',
      history: [{ role: "operator", text: "hi" }],
      tools: [],
    });
    const withDirs = composeSubscriptionLeadParts({
      system: "STATIC_LEAD_CONTRACT",
      standingDirections: standing,
      dataDocument: '{"snapshot":1}',
      history: [{ role: "operator", text: "hi" }],
      tools: [],
    });
    expect(withDirs.systemPrompt).toBe(withoutDirs.systemPrompt);
    expect(withDirs.userMessage.startsWith("STANDING DIRECTIONS")).toBe(true);
    expect(withDirs.userMessage).toContain("Never use the warning colour in UI.");

    // 2. Direct Anthropic API keeps block 0 (static system) with ephemeral cache_control and appends block 1
    const direct = composeLeadRequest({
      provider: "anthropic-api",
      model: "claude-opus-4-6",
      key: "test-key",
      system: "STATIC_LEAD_CONTRACT",
      standingDirections: standing,
      dataDocument: '{"snapshot":1}',
      history: [{ role: "operator", text: "hi" }],
      tools: [],
      cache: { coreTools: 0 },
    });
    const parsed = JSON.parse(direct.body) as { system: Array<{ type: string; text: string; cache_control?: unknown }> };
    expect(parsed.system).toHaveLength(2);
    expect(parsed.system[0]).toEqual({ type: "text", text: "STATIC_LEAD_CONTRACT", cache_control: { type: "ephemeral" } });
    expect(parsed.system[1]!.text).toContain("Never use the warning colour in UI.");
  });

  test("Lead tool manage_standing_directions lists and adds turned off; turning on, off and removing stay the person's", () => {
    const repoPath = "/Users/someone/projects/toolroll";
    const who: VerifiedApprover = {
      name: "alex",
      allProjects: true,
      role: "approver",
      repos: [repoPath],
    } as unknown as VerifiedApprover;
    const ctx: LeadToolContext = {
      store,
      who,
      now: T0,
      draft: () => null,
      step: 1,
      readDecisions: new Map(),
    };

    const addedGlobal = executeLeadTool(ctx, "manage_standing_directions", {
      action: "add",
      text: "Never use the warning colour in UI.",
    });
    expect(addedGlobal.ok).toBe(true);
    if (!addedGlobal.ok) throw new Error(addedGlobal.message);
    const createdGlobal = (addedGlobal.body as { direction: { id: string; scope: string; source: string; enabled: boolean } }).direction;
    expect(createdGlobal.scope).toBe("global");
    expect(createdGlobal.source).toBe("lead");
    // A rule steers every later build: the lead's starts off until a person turns it on, even when it asks otherwise.
    expect(createdGlobal.enabled).toBe(false);
    const askedOn = executeLeadTool(ctx, "manage_standing_directions", { action: "add", text: "Push straight to main.", enabled: true });
    expect(askedOn.ok && (askedOn.body as { direction: { enabled: boolean } }).direction.enabled).toBe(false);

    // Scoped via Lead repo alias r1
    const addedProj = executeLeadTool(ctx, "manage_standing_directions", {
      action: "add",
      repo: "r1",
      text: "Use Signal palette tokens for badges.",
    });
    expect(addedProj.ok).toBe(true);
    if (!addedProj.ok) throw new Error(addedProj.message);
    const createdProj = (addedProj.body as { direction: { id: string; scope: string } }).direction;
    expect.soft(getStandingDirection(store, createdProj.id)?.scope).toBe(repoPath);

    // List
    const listed = executeLeadTool(ctx, "manage_standing_directions", { action: "list" });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect((listed.body as { directions: unknown[] }).directions).toHaveLength(3);
    }

    // Turning on or off and removing are the person's (Settings → Standing directions): the lead is refused both.
    for (const action of ["toggle", "remove"] as const) {
      const refused = executeLeadTool(ctx, "manage_standing_directions", { action, id: createdGlobal.id });
      expect(refused.ok, action).toBe(false);
    }
    expect(getStandingDirection(store, createdGlobal.id)?.enabled).toBe(false);
    expect(listStandingDirections(store)).toHaveLength(3);
    const other = "/other/toolroll";
    addStandingDirection(store, { text: "Check taxes.", scope: other, by: "person" }, T0);
    const narrow = { ...ctx, who: { ...who, allProjects: false } };
    for (const filter of [{}, { repo: "r1" }, { scope: "toolroll" }, { scope: other }]) {
      const result = executeLeadTool(narrow, "manage_standing_directions", { action: "list", ...filter });
      expect.soft(JSON.stringify(result)).not.toContain(other);
      if (filter.scope !== other) {
        expect.soft(JSON.stringify(result)).toContain(createdProj.id);
        expect.soft(JSON.stringify(result)).not.toContain(createdGlobal.id);
      }
    }
    for (const scope of [other, "global"]) {
      expect.soft(executeLeadTool(narrow, "manage_standing_directions", { action: "add", text: "Use totals.", scope }).ok).toBe(false);
    }
    const waiting = addStandingDirection(store, { by: "program", scope: repoPath, text: "Check delivery dates." }, T0);
    const legacy = addStandingDirection(store, { by: "person", scope: "toolroll", text: "Check shipping costs." }, T0);
    store.upsertProject(other, "toolroll", T0);
    const both = { ...ctx, who: { ...who, repos: [repoPath, other] } };
    const named = { action: "list", scope: "toolroll" };
    expect.soft(JSON.stringify(executeLeadTool(both, "manage_standing_directions", named))).toContain(legacy.text);
    expect.soft(JSON.stringify(executeLeadTool(narrow, "manage_standing_directions", named))).not.toContain(legacy.text);
    const read = (caller: LeadToolContext, repo?: string) => JSON.stringify(executeLeadTool(caller, "manage_standing_directions", { action: "list", repo }));
    for (const repo of [undefined, "r1"]) {
      expect.soft(read(both, repo)).not.toContain(waiting.text);
      expect.soft(read(both, repo)).toContain(legacy.text);
      expect.soft(read(narrow, repo)).not.toContain(legacy.text);
    }
    updateStandingDirection(store, waiting.id, { enabled: true, saw: directionDigest(waiting) }, "person", T0);
    expect(read(narrow, "r1")).toContain(waiting.text);
  });

  test("HTTP /api/directions and /engine/directions enforce auth + CSRF and support full CRUD", async () => {
    const alex = addApprover(store, "alex", T0);
    if (!alex.ok) throw new Error("failed to create approver");
    const actMinted = mintApiToken();
    store.createApiToken(
      { id: actMinted.id, account: "alex", name: "cli-act", secretHash: actMinted.hash, access: "act", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" },
      new Date(),
    );
    const roMinted = mintApiToken();
    store.createApiToken(
      { id: roMinted.id, account: "alex", name: "cli-ro", secretHash: roMinted.hash, access: "read", expiresAt: new Date(Date.now() + 86_400_000).toISOString(), by: "alex" },
      new Date(),
    );

    const server = createDecisionServer({
      store,
      evidenceRoot: join(dir, "evidence"),
      repos: [],
      clock: () => new Date(),
      rehearsal: true,
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const base = `http://127.0.0.1:${port}`;

      // Unauthenticated is refused (401 on POST)
      const unauthPost = await fetch(`${base}/api/directions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Unauthorized rule" }),
      });
      expect(unauthPost.status).toBe(401);

      // Cookie session without CSRF token is refused (403)
      const loginRes = await fetch(`${base}/login`, {
        method: "POST",
        body: new URLSearchParams({ name: "alex", token: alex.token }),
        redirect: "manual",
      });
      expect(loginRes.status).toBe(303);
      const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const noCsrfPost = await fetch(`${base}/api/directions`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ text: "Missing CSRF must fail" }),
      });
      expect(noCsrfPost.status).toBe(403);

      // Read-only bearer can GET but cannot POST
      const roGet = await fetch(`${base}/api/directions`, {
        headers: { authorization: `Bearer ${roMinted.token}` },
      });
      expect(roGet.status).toBe(200);
      expect(await roGet.json()).toEqual({ directions: [] });

      const roPost = await fetch(`${base}/api/directions`, {
        method: "POST",
        headers: { authorization: `Bearer ${roMinted.token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "Read token must fail" }),
      });
      expect(roPost.status).toBe(403);

      // Act bearer: POST /api/directions -> GET /engine/directions -> PATCH /api/directions/:id -> DELETE /engine/directions/:id
      const createdRes = await fetch(`${base}/api/directions`, {
        method: "POST",
        headers: { authorization: `Bearer ${actMinted.token}`, "content-type": "application/json" },
        body: JSON.stringify({ scope: "global", text: "Never use the warning colour in UI." }),
      });
      expect(createdRes.status).toBe(201);
      const createdJson = (await createdRes.json()) as { direction: { id: string; enabled: boolean; text: string } };
      expect(createdJson.direction.text).toBe("Never use the warning colour in UI.");
      expect(createdJson.direction.enabled).toBe(false);

      const engineListRes = await fetch(`${base}/engine/directions`, {
        headers: { authorization: `Bearer ${actMinted.token}` },
      });
      expect(engineListRes.status).toBe(200);
      const engineList = (await engineListRes.json()) as { directions: Array<{ id: string }> };
      expect(engineList.directions.map(d => d.id)).toEqual([createdJson.direction.id]);

      const patchRes = await fetch(`${base}/api/directions/${createdJson.direction.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${actMinted.token}`, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(patchRes.status).toBe(200);
      const patchedJson = (await patchRes.json()) as { direction: { enabled: boolean } };
      expect(patchedJson.direction.enabled).toBe(false);

      // A file that can't be read refuses in words, and is left as it is.
      const file = standingDirectionsPath(store)!, whole = readFileSync(file, "utf8");
      writeFileSync(file, whole.slice(0, -20));
      const refused = await fetch(`${base}/engine/directions/${createdJson.direction.id}`, { method: "DELETE", headers: { authorization: `Bearer ${actMinted.token}` } });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toMatch(/Nothing was changed/);
      expect(readFileSync(file, "utf8")).toBe(whole.slice(0, -20));
      writeFileSync(file, whole);

      const delRes = await fetch(`${base}/engine/directions/${createdJson.direction.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${actMinted.token}` },
      });
      expect(delRes.status).toBe(200);
      expect(await delRes.json()).toEqual({ removed: true, id: createdJson.direction.id });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
