/**
 * HTTP + Engine API + SSE tests for Roadmap (`/roadmap`, `/roadmap/:id`, `/engine/roadmap*`, `GET /live?room=roadmap`).
 * Covers cookie + bearer auth, viewer read-only enforcement, project-limited account/token isolation,
 * stale-safe digest-bound promotion, and repo-filtered SSE live room wakeups.
 */
import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionServer } from "../serve.js";
import { fileTaskProposal } from "../proposal.js";
import { addApprover, propose } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { mintApiToken } from "../api-tokens.js";
import {
  roadmapBoardSchema,
  roadmapColumnPageSchema,
  roadmapEventsSchema,
  roadmapItemDetailSchema,
  roadmapMutatedSchema,
  roadmapPromotedSchema,
  roadmapPromotePreviewSchema,
  roadmapSchemaReadSchema,
} from "../contracts/engine-api.js";

const NOW = new Date("2026-12-01T12:00:00.000Z");

type Harness = {
  base: string;
  store: Store;
  repoA: string;
  repoB: string;
  signIn: (account: string) => Promise<{ cookie: string; csrf: string }>;
  close: () => Promise<void>;
};

const activeHarnesses: Harness[] = [];
afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function startHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "roadmap-http-"));
  const repoA = realpathSync(mkdirSync(join(dir, "alpha"), { recursive: true }) ? join(dir, "alpha") : join(dir, "alpha"));
  const repoB = realpathSync(mkdirSync(join(dir, "beta"), { recursive: true }) ? join(dir, "beta") : join(dir, "beta"));
  const store = openStore(join(dir, "state.db"));
  const tokens = new Map<string, string>();
  const alex = addApprover(store, "alex", NOW);
  if (!alex.ok) throw new Error(alex.reason);
  tokens.set("alex", alex.token);
  const viewer = addApprover(store, "pat", NOW, { name: "alex", token: alex.token });
  if (!viewer.ok) throw new Error(viewer.reason);
  tokens.set("pat", viewer.token);
  store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = ?").run("pat");
  const scoped = addApprover(store, "sam", NOW, { name: "alex", token: alex.token });
  if (!scoped.ok) throw new Error(scoped.reason);
  tokens.set("sam", scoped.token);
  store.setAccountProjects("sam", [repoA], "alex", NOW);

  store.upsertProject(repoA, "alpha", NOW);
  store.upsertProject(repoB, "beta", NOW);

  const server = createDecisionServer({
    store,
    evidenceRoot: join(dir, "evidence"),
    repos: [repoA, repoB],
    configDir: dir,
    clock: () => NOW,
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function signIn(account: string): Promise<{ cookie: string; csrf: string }> {
    const token = tokens.get(account);
    if (!token) throw new Error(`no token for ${account}`);
    const res = await fetch(base + "/login", {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: base, "sec-fetch-site": "same-origin" },
      body: new URLSearchParams({ name: account, token }).toString(),
    });
    const cookie = res.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
    const page = await (await fetch(base + "/tasks/new", { headers: { cookie } })).text();
    const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page)?.[1] ?? "";
    if (!cookie || !csrf) throw new Error(`sign-in failed for ${account}`);
    return { cookie, csrf };
  }

  const h: Harness = {
    base,
    store,
    repoA,
    repoB,
    signIn,
    close: async () => {
      await new Promise<void>(resolve => (server as Server).close(() => resolve()));
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  activeHarnesses.push(h);
  return h;
}

async function apiJson(
  base: string,
  method: string,
  path: string,
  auth: { cookie: string; csrf: string } | { bearer: string },
  body?: unknown,
) {
  const headers: Record<string, string> = {};
  if ("cookie" in auth) {
    headers["cookie"] = auth.cookie;
    headers["origin"] = base;
    headers["sec-fetch-site"] = "same-origin";
    if (method !== "GET") headers["x-csrf-token"] = auth.csrf;
  } else {
    headers["authorization"] = `Bearer ${auth.bearer}`;
  }
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, {
    method,
    redirect: "manual",
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* plain text refusal */ }
  return { status: res.status, json, text };
}

describe("Roadmap HTTP, Engine API, and SSE", () => {
  test("unseeded GET is read-only; full CRUD, bulk, views, config, events, and pages round-trip against the contract", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");

    // Quiet GET on unseeded store
    const initial = await apiJson(h.base, "GET", "/engine/roadmap", alex);
    expect(initial.status).toBe(200);
    const board0 = roadmapBoardSchema.parse(initial.json);
    expect(board0.columns.map(c => c.name)).toEqual(["Inbox", "Next up", "In progress", "Done"]);
    expect(board0.totalCount).toBe(0);
    expect(Number((h.store.handle.prepare("SELECT COUNT(*) AS n FROM roadmap_board").get() as { n: number }).n)).toBe(0);

    const schemaRes = await apiJson(h.base, "GET", "/engine/roadmap/schema", alex);
    expect(schemaRes.status).toBe(200);
    expect(roadmapSchemaReadSchema.parse(schemaRes.json).columns).toHaveLength(4);

    // Create item 1 (global) and item 2 (repoA)
    const c1 = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Add keyboard board navigation",
      body: "Support `j`/`k` and **Enter**.",
      priority: 2,
      labels: ["area=web", "kind=feature"],
      idempotencyKey: "k-create-1",
    });
    expect(c1.status).toBe(201);
    const m1 = roadmapMutatedSchema.parse(c1.json);
    expect(m1.ok).toBe(true);
    expect(m1.itemId).toBe("rm-1");

    const c2 = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Fix retry flicker",
      repo: h.repoA,
      columnId: "next_up",
      priority: 3,
    });
    expect(c2.status).toBe(201);
    expect(roadmapMutatedSchema.parse(c2.json).itemId).toBe("rm-2");

    // Edit + move + labels + deps + comments
    const u1 = await apiJson(h.base, "PATCH", "/engine/roadmap/items/rm-1", alex, {
      version: 1,
      title: "Add Linear keyboard navigation",
      repo: h.repoA,
    });
    expect(u1.status).toBe(200);
    expect(roadmapMutatedSchema.parse(u1.json).itemVersion).toBe(2);

    const mv = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/move", alex, {
      columnId: "in_progress",
    });
    expect(mv.status).toBe(200);
    expect(roadmapMutatedSchema.parse(mv.json).ok).toBe(true);

    const lbl = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/labels", alex, {
      add: ["release=1a"],
      remove: ["area=web"],
    });
    expect(lbl.status).toBe(200);

    const dep = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/deps", alex, {
      action: "add",
      kind: "blocks",
      targetItemId: "rm-2",
    });
    expect(dep.status).toBe(200);

    const cmt = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/comments", alex, {
      body: "Ship this before Slice 1B.",
    });
    expect(cmt.status).toBe(201);

    // Detail + column page + events
    const det = await apiJson(h.base, "GET", "/engine/roadmap/items/rm-1", alex);
    expect(det.status).toBe(200);
    const detail = roadmapItemDetailSchema.parse(det.json);
    expect(detail.item.title).toBe("Add Linear keyboard navigation");
    expect(detail.comments).toHaveLength(1);
    expect(detail.deps).toHaveLength(1);

    const colPage = await apiJson(h.base, "GET", "/engine/roadmap/column/in_progress", alex);
    expect(colPage.status).toBe(200);
    expect(roadmapColumnPageSchema.parse(colPage.json).items.map(i => i.id)).toEqual(["rm-1"]);

    const evRes = await apiJson(h.base, "GET", "/engine/roadmap/events?since=0", alex);
    expect(evRes.status).toBe(200);
    expect(roadmapEventsSchema.parse(evRes.json).events.length).toBeGreaterThanOrEqual(5);

    // Bulk + PUT view + PATCH config
    const bulk = await apiJson(h.base, "POST", "/engine/roadmap/items/bulk", alex, {
      itemIds: ["rm-1", "rm-2"],
      priority: 3,
      addLabels: ["sprint=now"],
    });
    expect(bulk.status).toBe(200);
    expect(roadmapMutatedSchema.parse(bulk.json).affected).toBe(2);

    const viewPut = await apiJson(h.base, "PUT", "/engine/roadmap/views", alex, {
      name: "Active bugs",
      shared: false,
      spec: { filter: { labels: ["kind=bug"] } },
    });
    expect(viewPut.status).toBe(200);
    expect(roadmapMutatedSchema.parse(viewPut.json).ok).toBe(true);

    const cfgPatch = await apiJson(h.base, "PATCH", "/engine/roadmap/config", alex, {
      name: "Product Roadmap",
    });
    expect(cfgPatch.status).toBe(200);
    expect(roadmapMutatedSchema.parse(cfgPatch.json).ok).toBe(true);

    // Web SSR pages
    const boardHtml = await fetch(h.base + "/roadmap", { headers: { cookie: alex.cookie, accept: "text/html" } });
    expect(boardHtml.status).toBe(200);
    expect(await boardHtml.text()).toContain("Product Roadmap");

    const itemHtml = await fetch(h.base + "/roadmap/rm-1", { headers: { cookie: alex.cookie, accept: "text/html" } });
    expect(itemHtml.status).toBe(200);
    expect(await itemHtml.text()).toContain("Add Linear keyboard navigation");

    const missingHtml = await fetch(h.base + "/roadmap/rm-999", { headers: { cookie: alex.cookie, accept: "text/html" } });
    expect(missingHtml.status).toBe(404);
  });

  test("viewer is read-only; project-limited approver and scoped bearer token are isolated", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");
    const pat = await h.signIn("pat");
    const sam = await h.signIn("sam");

    // Alex seeds items in repoA, repoB, and global (repo=null)
    await apiJson(h.base, "POST", "/engine/roadmap/items", alex, { title: "Alpha work", repo: h.repoA });
    await apiJson(h.base, "POST", "/engine/roadmap/items", alex, { title: "Beta secret work", repo: h.repoB });
    await apiJson(h.base, "POST", "/engine/roadmap/items", alex, { title: "Global work" });

    // Viewer can read, gets canEdit: false, refused on writes
    const patBoard = await apiJson(h.base, "GET", "/engine/roadmap", pat);
    expect(patBoard.status).toBe(200);
    expect(roadmapBoardSchema.parse(patBoard.json).canEdit).toBe(false);
    const patWrite = await apiJson(h.base, "POST", "/engine/roadmap/items", pat, { title: "Nope", repo: h.repoA });
    expect(patWrite.status).toBe(403);

    // Project-limited approver Sam sees ONLY repoA (not repoB, not global repo=null)
    const samBoard = await apiJson(h.base, "GET", "/engine/roadmap", sam);
    expect(samBoard.status).toBe(200);
    const samParsed = roadmapBoardSchema.parse(samBoard.json);
    expect(samParsed.totalCount).toBe(1);
    expect(samParsed.columns[0]!.items.map(i => i.title)).toEqual(["Alpha work"]);

    // Sam cannot read or edit rm-2 (repoB) or create a global (repo=null) item
    expect((await apiJson(h.base, "GET", "/engine/roadmap/items/rm-2", sam)).status).toBe(404);
    expect((await apiJson(h.base, "PATCH", "/engine/roadmap/items/rm-2", sam, { title: "Hacked" })).status).toBe(404);
    expect((await apiJson(h.base, "POST", "/engine/roadmap/items", sam, { title: "Unscoped" })).status).toBe(403);

    // Project-limited API token (v111 invariant: refused on console routes, never widens)
    const futureIso = new Date(Date.now() + 86_400_000).toISOString();
    const limitedTok = mintApiToken();
    h.store.createApiToken({ id: limitedTok.id, account: "alex", name: "limited-tok", secretHash: limitedTok.hash, access: "act", expiresAt: futureIso, by: "alex", projects: [h.repoA] }, NOW);
    expect((await apiJson(h.base, "GET", "/engine/roadmap", { bearer: limitedTok.token })).status).toBe(303);
    expect((await apiJson(h.base, "POST", "/engine/roadmap/items", { bearer: limitedTok.token }, { title: "Limited", repo: h.repoA })).status).toBe(403);

    // Bearer API token for project-limited account Sam (act scope) works for repoA and refuses repoB
    const tok = mintApiToken();
    h.store.createApiToken({ id: tok.id, account: "sam", name: "sam-cli", secretHash: tok.hash, access: "act", expiresAt: futureIso, by: "alex" }, NOW);
    const tokBoard = await apiJson(h.base, "GET", "/engine/roadmap", { bearer: tok.token });
    expect(tokBoard.status).toBe(200);
    expect(roadmapBoardSchema.parse(tokBoard.json).totalCount).toBe(1);
    expect((await apiJson(h.base, "POST", "/engine/roadmap/items", { bearer: tok.token }, { title: "CLI beta", repo: h.repoB })).status).toBe(403);
    const tokCreate = await apiJson(h.base, "POST", "/engine/roadmap/items", { bearer: tok.token }, { title: "CLI alpha", repo: h.repoA });
    expect(tokCreate.status).toBe(201);

    // Read-only bearer token cannot mutate
    const roTok = mintApiToken();
    h.store.createApiToken({ id: roTok.id, account: "sam", name: "sam-ro", secretHash: roTok.hash, access: "read", expiresAt: futureIso, by: "alex" }, NOW);
    expect((await apiJson(h.base, "GET", "/engine/roadmap", { bearer: roTok.token })).status).toBe(200);
    expect((await apiJson(h.base, "POST", "/engine/roadmap/items", { bearer: roTok.token }, { title: "RO fail", repo: h.repoA })).status).toBe(403);
  });

  test("stale-safe Turn into task refuses 409 on edit drift and promotes after fresh preview", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");
    await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Fix queue stall",
      body: "Ensure stalled leases release cleanly.",
      repo: h.repoA,
    });

    const p1 = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/promote-preview", alex, {});
    expect(p1.status).toBe(200);
    const prev1 = roadmapPromotePreviewSchema.parse(p1.json);

    // Edit item after preview -> stale 409
    await apiJson(h.base, "PATCH", "/engine/roadmap/items/rm-1", alex, { title: "Fix queue stall under load" });
    const stale = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/promote", alex, {
      itemVersion: prev1.itemVersion,
      proposalDigest: prev1.proposalDigest,
      repo: prev1.repo!,
      title: prev1.title,
      goal: prev1.goal,
      acceptance: prev1.acceptance,
    });
    expect(stale.status).toBe(409);
    expect(roadmapPromotedSchema.parse(stale.json).error).toBe("stale-proposal");

    // Re-preview and promote cleanly
    const p2 = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/promote-preview", alex, {});
    expect(p2.status).toBe(200);
    const prev2 = roadmapPromotePreviewSchema.parse(p2.json);
    const ok = await apiJson(h.base, "POST", "/engine/roadmap/items/rm-1/promote", alex, {
      itemVersion: prev2.itemVersion,
      proposalDigest: prev2.proposalDigest,
      repo: prev2.repo!,
      title: prev2.title,
      goal: prev2.goal,
      acceptance: prev2.acceptance,
    });
    expect(ok.status).toBe(201);
    const promoted = roadmapPromotedSchema.parse(ok.json);
    expect(promoted.ok).toBe(true);
    expect(promoted.taskId).toBeTruthy();
    expect(promoted.taskHref).toMatch(/^\/t\//);
  });

  test("SSE room=roadmap wakes on visible mutation and stays silent for out-of-scope mutations", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");
    const sam = await h.signIn("sam");

    const openSse = async (cookie: string) => {
      const controller = new AbortController();
      const res = await fetch(`${h.base}/live?room=roadmap`, {
        headers: { cookie, accept: "text/event-stream", "x-toolroll-live": "1" },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let closed = false;
      const waiters = new Set<() => void>();
      const notify = () => { for (const fn of waiters) fn(); };
      void (async () => {
        try {
          while (!closed) {
            const { done, value } = await reader.read();
            if (done || !value) break;
            buf += dec.decode(value, { stream: true });
            notify();
          }
        } catch { /* aborted on close */ } finally {
          closed = true;
          notify();
        }
      })();
      const readUntil = async (predicate: (text: string) => boolean, maxMs: number): Promise<boolean> => {
        if (predicate(buf)) return true;
        return await new Promise<boolean>(resolve => {
          const check = () => {
            if (predicate(buf)) { cleanup(); resolve(true); }
            else if (closed) { cleanup(); resolve(false); }
          };
          const cleanup = () => { clearTimeout(timer); waiters.delete(check); };
          const timer = setTimeout(() => { cleanup(); resolve(predicate(buf)); }, maxMs); // guard: bound SSE wakeup ceiling
          waiters.add(check);
        });
      };
      // Wait for initial `synced` event, then clear the initial snapshot buffer so subsequent checks observe only new frames.
      expect(await readUntil(s => s.includes("event: synced"), 3000)).toBe(true);
      buf = "";
      return {
        readUntil,
        text: () => buf,
        close: () => { closed = true; controller.abort(); void reader.cancel().catch(() => {}); },
      };
    };

    const alexStream = await openSse(alex.cookie);
    const samStream = await openSse(sam.cookie);
    try {
      // Mutation in repoB: Alex wakes, Sam stays silent
      await apiJson(h.base, "POST", "/engine/roadmap/items", alex, { title: "Beta only", repo: h.repoB });
      expect(await alexStream.readUntil(s => s.includes("event: change"), 3000)).toBe(true);
      expect(await samStream.readUntil(s => s.includes("event: change"), 400)).toBe(false);

      // Mutation in repoA: Sam wakes!
      await apiJson(h.base, "POST", "/engine/roadmap/items", alex, { title: "Alpha visible", repo: h.repoA });
      expect(await samStream.readUntil(s => s.includes("event: change"), 3000)).toBe(true);
    } finally {
      alexStream.close();
      samStream.close();
    }
  });

  test("Slice 1B Engine API: views list/delete, AI filter preview (read-only), Markdown import preview/apply, project-board split, and typed board filters", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");
    const pat = await h.signIn("pat");
    const sam = await h.signIn("sam");

    // Seed typed items across repoA and repoB
    await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Fix webhook replay bug",
      repo: h.repoA,
      schemaId: "bug@1",
      priority: 3,
      fields: { severity: "high" },
      labels: ["area=security"],
    });
    await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Beta feature",
      repo: h.repoB,
      schemaId: "feature@1",
      priority: 1,
    });

    // 1. Extended typed filter params on GET /engine/roadmap
    const filtered = await apiJson(h.base, "GET", "/engine/roadmap?priority=3&schema=bug@1", alex);
    expect(filtered.status).toBe(200);
    expect(roadmapBoardSchema.parse(filtered.json).totalCount).toBe(1);

    // 2. Save views (Personal + Everyone), list via GET /engine/roadmap/views, viewer sees shared only and cannot delete
    const putShared = await apiJson(h.base, "PUT", "/engine/roadmap/views", alex, {
      name: "High bugs",
      shared: true,
      spec: { filter: { priorities: [3], schemas: ["bug@1"] }, display: { layout: "list", grouping: "priority" } },
    });
    expect(putShared.status).toBe(200);
    const putPersonal = await apiJson(h.base, "PUT", "/engine/roadmap/views", alex, {
      name: "My triage",
      shared: false,
      spec: { filter: { columns: ["inbox"] } },
    });
    expect(putPersonal.status).toBe(200);

    const alexViews = await apiJson(h.base, "GET", "/engine/roadmap/views", alex);
    expect(alexViews.status).toBe(200);
    const avJson = alexViews.json as { views: { id: string; name: string; owner: string | null }[]; boards: unknown[]; schemas: unknown[] };
    expect(avJson.views.map(v => v.name).sort()).toEqual(["High bugs", "My triage"]);
    expect(avJson.schemas.length).toBeGreaterThanOrEqual(5);

    const patViews = await apiJson(h.base, "GET", "/engine/roadmap/views", pat);
    expect(patViews.status).toBe(200);
    const pvJson = patViews.json as { views: { id: string; name: string; owner: string | null }[] };
    expect(pvJson.views.map(v => v.name)).toEqual(["High bugs"]);

    const sharedViewId = pvJson.views[0]!.id;
    expect((await apiJson(h.base, "DELETE", `/engine/roadmap/views/${encodeURIComponent(sharedViewId)}`, pat)).status).toBe(403);
    expect((await apiJson(h.base, "DELETE", `/engine/roadmap/views/${encodeURIComponent(sharedViewId)}`, alex)).status).toBe(200);

    // 3. Read-only AI filter preview works for viewers too, never writes, and respects repo isolation
    const aiPreview = await apiJson(h.base, "POST", "/engine/roadmap/filter-preview", pat, {
      prompt: "high priority bugs in Inbox",
    });
    expect(aiPreview.status).toBe(200);
    const aiJson = aiPreview.json as { filter: { priorities?: number[]; schemas?: string[]; columns?: string[] }; matchCount: number; explanation: string };
    expect(aiJson.filter.priorities).toContain(3);
    expect(aiJson.filter.schemas).toContain("bug@1");
    expect(aiJson.matchCount).toBe(1);

    // Project-limited Sam runs AI filter preview -> matchCount never includes repoB
    const samAi = await apiJson(h.base, "POST", "/engine/roadmap/filter-preview", sam, { prompt: "features" });
    expect(samAi.status).toBe(200);
    expect((samAi.json as { matchCount: number }).matchCount).toBe(0);

    // 4. Markdown import: preview first (no writes), then apply (external provenance); viewer refused
    const md = "## Next up\n- Imported item one #area=docs [high]\n- Imported item two\n";
    const impPreview = await apiJson(h.base, "POST", "/engine/roadmap/import", alex, {
      markdown: md,
      repo: h.repoA,
      apply: false,
    });
    expect(impPreview.status).toBe(200);
    expect((impPreview.json as { applied: boolean; validCount: number }).applied).toBe(false);
    expect((impPreview.json as { validCount: number }).validCount).toBe(2);

    expect((await apiJson(h.base, "POST", "/engine/roadmap/import", pat, { markdown: md, repo: h.repoA, apply: true })).status).toBe(403);

    const impApply = await apiJson(h.base, "POST", "/engine/roadmap/import", alex, {
      markdown: md,
      repo: h.repoA,
      apply: true,
      idempotencyKey: "imp-http-1",
    });
    expect(impApply.status).toBe(201);
    const impIds = (impApply.json as { createdIds: string[] }).createdIds;
    expect(impIds).toHaveLength(2);
    const impDetail = await apiJson(h.base, "GET", `/engine/roadmap/items/${impIds[0]}`, alex);
    expect(roadmapItemDetailSchema.parse(impDetail.json).item.contentProvenance).toBe("external");

    // 5. Project-board split: viewer refused, approver atomically splits repoA onto proj:<hash>
    expect((await apiJson(h.base, "POST", "/engine/roadmap/split", pat, { repo: h.repoA })).status).toBe(403);
    const splitRes = await apiJson(h.base, "POST", "/engine/roadmap/split", alex, { repo: h.repoA, name: "Alpha Board" });
    expect(splitRes.status).toBe(201);
    const splitJson = splitRes.json as { boardId: string; movedItems: number; name: string };
    expect(splitJson.boardId).toMatch(/^proj:[0-9a-f]{16}$/);
    expect(splitJson.movedItems).toBe(3);

    const splitBoard = await apiJson(h.base, "GET", `/engine/roadmap?board=${encodeURIComponent(splitJson.boardId)}`, alex);
    expect(splitBoard.status).toBe(200);
    expect(roadmapBoardSchema.parse(splitBoard.json).totalCount).toBe(3);

    // BLOCKER 13: project board (`proj:<16hex>`) joins its SSE room (authorized viewer succeeds, hidden viewer gets 404)
    const projRoomName = `roadmap:${splitJson.boardId}`;
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${h.base}/live?room=${encodeURIComponent(projRoomName)}`, {
      headers: { cookie: alex.cookie },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    sseAbort.abort();

    // Split repoB and verify Sam (restricted to repoA) gets 404 trying to join repoB's SSE room
    const splitB = await apiJson(h.base, "POST", "/engine/roadmap/split", alex, { repo: h.repoB });
    expect(splitB.status).toBe(201);
    const boardBId = (splitB.json as { boardId: string }).boardId;
    const deniedSse = await fetch(`${h.base}/live?room=${encodeURIComponent(`roadmap:${boardBId}`)}`, {
      headers: { cookie: sam.cookie },
    });
    expect(deniedSse.status).toBe(404);
  });

  test("BLOCKER 16 & 18: column endpoint applies active filters and link endpoint honors action='unlink'", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");

    // Seed tasks and items
    h.store.createTask({ id: "t-unlink-1", title: "Task to unlink" }, NOW);
    const tref = h.store.refFor("built-in", "t-unlink-1");
    h.store.placeTask(tref.id, h.repoA, {}, NOW);

    const a1 = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "High priority bug",
      repo: h.repoA,
      priority: 3,
      labels: ["area=api"],
    });
    const a2 = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Low priority doc",
      repo: h.repoA,
      priority: 1,
      labels: ["area=docs"],
    });
    expect(a1.status).toBe(201);
    expect(a2.status).toBe(201);
    const id1 = (a1.json as { itemId: string }).itemId;

    // BLOCKER 16: GET /engine/roadmap/column/inbox with priority=3&where=area=api returns only matching items
    const colPage = await apiJson(h.base, "GET", "/engine/roadmap/column/inbox?priority=3&where=area%3Dapi", alex);
    expect(colPage.status).toBe(200);
    const parsedPage = roadmapColumnPageSchema.parse(colPage.json);
    expect(parsedPage.totalCount).toBe(1);
    expect(parsedPage.items.map(i => i.id)).toEqual([id1]);

    // BLOCKER 18: POST /engine/roadmap/items/:id/link with { action: "link" } links, then { action: "unlink" } unlinks!
    const linked = await apiJson(h.base, "POST", `/engine/roadmap/items/${id1}/link`, alex, {
      action: "link",
      taskId: "t-unlink-1",
      relation: "related",
    });
    expect(linked.status).toBe(200);
    const afterLink = roadmapItemDetailSchema.parse((await apiJson(h.base, "GET", `/engine/roadmap/items/${id1}`, alex)).json);
    expect(afterLink.item.allLinkedTasks.map(t => t.taskId)).toEqual(["t-unlink-1"]);

    const unlinked = await apiJson(h.base, "POST", `/engine/roadmap/items/${id1}/link`, alex, {
      action: "unlink",
      taskId: "t-unlink-1",
    });
    expect(unlinked.status).toBe(200);
    const afterUnlink = roadmapItemDetailSchema.parse((await apiJson(h.base, "GET", `/engine/roadmap/items/${id1}`, alex)).json);
    expect(afterUnlink.item.allLinkedTasks).toEqual([]);
  });

  test("server-side grouping, sorting, display filters, and per-group cursor pagination cover all matching items and preserve repo isolation", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");
    const sam = await h.signIn("sam");

    // Seed 3 High-priority items in repoA (plus 1 in repoB), 1 Low-priority item with 3 labels (testing label beyond 2-chip card cap), 1 sub-item, 1 done item.
    const r1 = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "High one",
      repo: h.repoA,
      priority: 3,
      dueAt: "2026-12-25T00:00:00.000Z",
      labels: ["k1=v1", "k2=v2", "area=core"],
    });
    const r2 = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "High two",
      repo: h.repoA,
      priority: 3,
      dueAt: "2026-12-15T00:00:00.000Z",
    });
    const r3 = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "High three",
      repo: h.repoA,
      priority: 3,
      dueAt: "2026-12-20T00:00:00.000Z",
    });
    const rBeta = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Beta high",
      repo: h.repoB,
      priority: 3,
    });
    const rDone = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Shipped item",
      repo: h.repoA,
      columnId: "done",
      priority: 1,
    });
    const id1 = (r1.json as { itemId: string }).itemId;
    const id2 = (r2.json as { itemId: string }).itemId;
    const id3 = (r3.json as { itemId: string }).itemId;
    const idBeta = (rBeta.json as { itemId: string }).itemId;
    const idDone = (rDone.json as { itemId: string }).itemId;

    const rSub = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
      title: "Sub-item under High one",
      repo: h.repoA,
      parentItemId: id1,
      priority: 2,
    });
    const idSub = (rSub.json as { itemId: string }).itemId;

    // Link a task awaiting plan approval to id2 to exercise hasLinks=needs-you
    const filed = fileTaskProposal(h.store, { id: "t-needs-1", title: "Needs approval", repo: h.repoA, filedVia: "cli", planning: "skip" }, NOW);
    expect(filed.ok).toBe(true);
    const prop = propose(h.store, {
      taskId: "t-needs-1",
      goal: "Needs approval",
      touches: ["src/a.ts"],
      acceptance: [{ id: "c1", statement: "Works", how: null, evidence: ["manual-review"] }],
      now: NOW,
    });
    expect(prop.digest).toBeTruthy();
    const linkRes = await apiJson(h.base, "POST", `/engine/roadmap/items/${id2}/link`, alex, {
      action: "link",
      taskId: "t-needs-1",
      relation: "related",
    });
    expect(linkRes.status).toBe(200);

    // 1. groupBy=priority&sort=due&limit=2 -> High group has 4 total, 2 shown, cursor paginates to remaining 2 in exact due order
    const p1 = await apiJson(h.base, "GET", "/engine/roadmap?groupBy=priority&sort=due&limit=2", alex);
    expect(p1.status).toBe(200);
    const b1 = roadmapBoardSchema.parse(p1.json);
    expect(b1.groups).toBeDefined();
    expect(b1.columns.every(c => c.items.length === 0)).toBe(true);
    const highGroup = b1.groups!.find(g => g.id === "3")!;
    expect(highGroup.name).toBe("High");
    expect(highGroup.totalCount).toBe(4);
    expect(highGroup.shownCount).toBe(2);
    expect(highGroup.hasMore).toBe(true);
    expect(highGroup.nextCursor).toBeTruthy();
    expect(highGroup.items.map(i => i.id)).toEqual([id2, id3]);

    const p2 = await apiJson(
      h.base,
      "GET",
      `/engine/roadmap/column/_group?groupBy=priority&groupKey=3&sort=due&limit=2&cursor=${encodeURIComponent(highGroup.nextCursor!)}`,
      alex,
    );
    expect(p2.status).toBe(200);
    const page2 = roadmapColumnPageSchema.parse(p2.json);
    expect(page2.totalCount).toBe(4);
    expect(page2.hasMore).toBe(false);
    expect(page2.items.map(i => i.id)).toEqual([id1, idBeta]);

    // 2. groupBy=label&groupLabelKey=area groups id1 under area=core even though area=core is its 3rd label (beyond 2-chip card cap)
    const byLabel = await apiJson(h.base, "GET", "/engine/roadmap?groupBy=label&groupLabelKey=area&showEmptyGroups=0", alex);
    expect(byLabel.status).toBe(200);
    const bl = roadmapBoardSchema.parse(byLabel.json);
    const coreGroup = bl.groups!.find(g => g.id === "area=core");
    expect(coreGroup).toBeDefined();
    expect(coreGroup!.items.map(i => i.id)).toEqual([id1]);

    // 3. groupBy=project, groupBy=actor
    const byProj = await apiJson(h.base, "GET", "/engine/roadmap?groupBy=project&showEmptyGroups=0", alex);
    expect(roadmapBoardSchema.parse(byProj.json).groups!.map(g => g.id).sort()).toEqual([h.repoA, h.repoB].sort());

    const byActor = await apiJson(h.base, "GET", "/engine/roadmap?groupBy=actor&showEmptyGroups=0", alex);
    expect(roadmapBoardSchema.parse(byActor.json).groups!.some(g => g.id === "alex")).toBe(true);

    // 4. Display filters: showCompleted=hide, showSubItems=0, hasLinks=needs-you
    const noDone = roadmapBoardSchema.parse((await apiJson(h.base, "GET", "/engine/roadmap?showCompleted=hide", alex)).json);
    expect(noDone.columns.flatMap(c => c.items).some(i => i.id === idDone)).toBe(false);

    const noSubs = roadmapBoardSchema.parse((await apiJson(h.base, "GET", "/engine/roadmap?showSubItems=0", alex)).json);
    expect(noSubs.columns.flatMap(c => c.items).some(i => i.id === idSub)).toBe(false);

    const needsYou = roadmapBoardSchema.parse((await apiJson(h.base, "GET", "/engine/roadmap?hasLinks=needs-you", alex)).json);
    expect(highGroup.items[0]!.linkedTasks).toHaveLength(1);
    expect(highGroup.items[0]!.linkedTasks[0]!.needsYou).toBe(true);
    expect(needsYou.columns.flatMap(c => c.items).map(i => i.id)).toEqual([id2]);

    // 5. Repo isolation: Sam (repoA only) sees only 3 High items (never repoB) on both board and _group page
    const samGrouped = roadmapBoardSchema.parse((await apiJson(h.base, "GET", "/engine/roadmap?groupBy=priority&limit=2", sam)).json);
    const samHigh = samGrouped.groups!.find(g => g.id === "3")!;
    expect(samHigh.totalCount).toBe(3);
    const samPage2 = roadmapColumnPageSchema.parse((await apiJson(
      h.base,
      "GET",
      `/engine/roadmap/column/_group?groupBy=priority&groupKey=3&limit=2&cursor=${encodeURIComponent(samHigh.nextCursor!)}`,
      sam,
    )).json);
    expect(samPage2.totalCount).toBe(3);
    expect([...samHigh.items, ...samPage2.items].some(i => i.id === idBeta)).toBe(false);
  });

  test("stale column pagination cursor restarts cleanly after concurrent moves instead of repeating or omitting items", async () => {
    const h = await startHarness();
    const alex = await h.signIn("alex");

    const ids: string[] = [];
    for (const label of ["First", "Second", "Third", "Fourth"]) {
      const created = await apiJson(h.base, "POST", "/engine/roadmap/items", alex, {
        title: `Concurrent move ${label}`,
        repo: h.repoA,
        columnId: "inbox",
      });
      expect(created.status).toBe(201);
      ids.push((created.json as { itemId: string }).itemId);
    }
    const [id1, id2, id3, id4] = ids as [string, string, string, string];

    const page1Resp = await apiJson(h.base, "GET", "/engine/roadmap?limit=2", alex);
    expect(page1Resp.status).toBe(200);
    const board1 = roadmapBoardSchema.parse(page1Resp.json);
    const inbox1 = board1.columns.find(c => c.id === "inbox")!;
    expect(inbox1.items.map(i => i.id)).toEqual([id1, id2]);
    expect(inbox1.hasMore).toBe(true);
    const staleCursor = inbox1.nextCursor!;

    // Concurrent moves across the page boundary: seen item 1 moves past item 3, unseen item 3 moves before item 2.
    expect((await apiJson(h.base, "POST", `/engine/roadmap/items/${id1}/move`, alex, { columnId: "inbox", position: 3500 })).status).toBe(200);
    expect((await apiJson(h.base, "POST", `/engine/roadmap/items/${id3}/move`, alex, { columnId: "inbox", position: 500 })).status).toBe(200);

    // Paging with the stale cursor resets cleanly instead of returning [id1, id4] and silently dropping id3.
    const stalePageResp = await apiJson(
      h.base,
      "GET",
      `/engine/roadmap/column/inbox?limit=2&cursor=${encodeURIComponent(staleCursor)}`,
      alex,
    );
    expect(stalePageResp.status).toBe(200);
    const stalePage = roadmapColumnPageSchema.parse(stalePageResp.json);
    expect(stalePage.reset).toBe(true);
    expect(stalePage.items.map(i => i.id)).toEqual([id3, id2]);
    expect(stalePage.hasMore).toBe(true);
    expect(stalePage.nextCursor).toBeTruthy();

    // Continuing with the fresh cursor covers all four items with zero repeats and zero omissions.
    const nextPageResp = await apiJson(
      h.base,
      "GET",
      `/engine/roadmap/column/inbox?limit=2&cursor=${encodeURIComponent(stalePage.nextCursor!)}`,
      alex,
    );
    expect(nextPageResp.status).toBe(200);
    const nextPage = roadmapColumnPageSchema.parse(nextPageResp.json);
    expect(nextPage.reset).toBeUndefined();
    expect(nextPage.items.map(i => i.id)).toEqual([id1, id4]);
    expect(nextPage.hasMore).toBe(false);
  });
});
