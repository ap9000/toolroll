/**
 * CLI and console HTTP contracts for Move to Roadmap and the Archive third place (v219):
 * - CLI `task move-to-roadmap`: preview-first, `--yes --digest`, bulk digest binding,
 *   `--item rm-N` linking, `task show` moved label, `task restore` unmove, and lead/agent refusal.
 * - HTTP: `GET /archive` (listing, `?q=` search, Restore, exclusion of moved tasks),
 *   `POST /work/move-to-roadmap/preview`, `POST /work/move-to-roadmap` (digest-bound),
 *   `POST /t/:id/move-to-roadmap`, `GET /t/:id/steps` moved state, and viewer/bearer/CSRF refusals.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { archiveOf, archiveTaskFamily, movedToRoadmapOf, openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { createRoadmapItem, previewRoadmapPromote, promoteRoadmapItem } from "./roadmap.js";
import { runOperate } from "./operate.js";
import { createDecisionServer } from "./serve.js";
import { workspaceOf } from "../test/serve-kit.js";
import type { BrowserArchiveView, BrowserTaskView } from "./browser-workspace.js";

const NOW = new Date("2026-12-10T22:00:00.000Z");

describe("CLI task move-to-roadmap", () => {
  let dir: string;
  let repo: string;
  let db: string;
  let token: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-moveto-cli-")));
    repo = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-moveto-repo-")));
    db = join(dir, "orders.db");
    const store = openStore(db);
    const alex = addApprover(store, "alex", NOW);
    if (!alex.ok) throw new Error("bootstrap failed");
    token = alex.token;
    store.upsertProject(repo, "moveto", NOW);
    for (const [id, title] of [["task-alpha", "Ship billing retry"], ["task-beta", "Improve search indexing"], ["task-archived", "Old cleanup"]] as const) {
      store.createTask({ id, title }, NOW);
      const ref = store.refFor("built-in", id, "ours").id;
      store.placeTask(ref, repo);
    }
    archiveTaskFamily(store, "task-archived", { by: "alex", byKind: "person", rule: null, reason: "Done with it" }, NOW);
    store.close();
  });

  afterEach(() => {
    delete process.env["TOOLROLL_LEAD_TOKEN"];
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  async function run(argv: string[]): Promise<{ code: number; out: string }> {
    const lines: string[] = [];
    const code = await runOperate("task", argv, line => lines.push(line), { databaseFile: db, now: NOW } as Parameters<typeof runOperate>[3]);
    return { code, out: lines.join("\n") };
  }
  const parseJson = (out: string) => JSON.parse(out) as Record<string, unknown>;
  const as = ["--as", "alex", "--token"];

  test("preview-first is read-only and prints a digest; bulk --yes requires matching --digest", async () => {
    const previewRes = await run(["move-to-roadmap", "task-alpha", "task-beta", "--reason", "Next quarter", "--json"]);
    expect(previewRes.code).toBe(0);
    const preview = parseJson(previewRes.out);
    expect(preview).toMatchObject({ ok: true, preview: true });
    const digest = String(preview["digest"]);
    expect(digest).toMatch(/^[0-9a-f]{32}$/);
    expect(String(preview["next"])).toContain(`--yes --digest ${digest}`);

    // Bulk without --digest is refused as usage
    expect((await run(["move-to-roadmap", "task-alpha", "task-beta", "--yes", "--json", ...as, token])).code).toBe(2);

    // Stale digest is refused with fresh digest and changes nothing
    const stale = await run(["move-to-roadmap", "task-alpha", "task-beta", "--reason", "Next quarter", "--yes", "--digest", "0".repeat(32), "--json", ...as, token]);
    expect(stale.code).toBe(3);
    expect(parseJson(stale.out)).toMatchObject({ ok: false, reason: "changed", digest });

    // Valid digest moves both tasks
    const applied = await run(["move-to-roadmap", "task-alpha", "task-beta", "--reason", "Next quarter", "--yes", "--digest", digest, "--json", ...as, token]);
    expect(applied.code).toBe(0);
    const body = parseJson(applied.out) as { moved: { rootId: string; itemId: string }[] };
    expect(body.moved).toHaveLength(2);
    const alphaItem = body.moved.find(m => m.rootId === "task-alpha")!.itemId;

    // task show displays Moved to Roadmap → rm-N
    const shown = await run(["show", "task-alpha"]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Moved to Roadmap → ${alphaItem}`);

    // Moved tasks are NOT in archived view; archived task still is
    const archivedList = parseJson((await run(["list", "--view", "archived", "--json"])).out) as { tasks: { id: string }[] };
    expect(archivedList.tasks.map(t => t.id)).toEqual(["task-archived"]);

    // Restore brings task-alpha back from Roadmap
    const restored = await run(["restore", "task-alpha", "--json", ...as, token]);
    expect(restored.code).toBe(0);
    expect(parseJson(restored.out)).toMatchObject({ ok: true, restored: ["task-alpha"], fromRoadmap: { "task-alpha": alphaItem } });
  });

  test("links to an existing --item rm-N and refuses lead/agent tokens", async () => {
    const store = openStore(db);
    const created = createRoadmapItem(store, { actor: { person: "alex", agent: null }, role: "approver", createdVia: "cli", provenance: "person", repos: null, includeUnscoped: true, now: NOW }, { title: "Q3 reliability", repo });
    if (!created.ok || created.itemId === null) throw new Error(created.message ?? "failed to create roadmap item");
    const targetItemId = created.itemId;
    const lead = store.mintLeadCredential("alex", "alex", NOW).token;
    store.close();

    // Lead token is refused by flag and by env
    const byFlag = await run(["move-to-roadmap", "task-alpha", "--item", targetItemId, "--yes", "--json", "--token", lead]);
    expect(byFlag.code).toBe(3);
    expect(parseJson(byFlag.out)).toMatchObject({ ok: false, reason: "person-only" });
    process.env["TOOLROLL_LEAD_TOKEN"] = lead;
    const byEnv = await run(["move-to-roadmap", "task-alpha", "--item", targetItemId, "--yes", "--json", ...as, token]);
    delete process.env["TOOLROLL_LEAD_TOKEN"];
    expect(byEnv.code).toBe(3);
    expect(parseJson(byEnv.out)).toMatchObject({ ok: false, reason: "person-only" });

    // Person links both tasks to the existing Roadmap item
    const preview = parseJson((await run(["move-to-roadmap", "task-alpha", "task-beta", "--item", targetItemId, "--json"])).out);
    const applied = await run(["move-to-roadmap", "task-alpha", "task-beta", "--item", targetItemId, "--yes", "--digest", String(preview["digest"]), "--json", ...as, token]);
    expect(applied.code).toBe(0);
    const body = parseJson(applied.out) as { moved: { rootId: string; itemId: string; created: boolean }[] };
    expect(body.moved).toEqual([
      expect.objectContaining({ rootId: "task-alpha", itemId: targetItemId, created: false }),
      expect.objectContaining({ rootId: "task-beta", itemId: targetItemId, created: false }),
    ]);
  });

  test("CLI task restore refuses an A-only approver when linked Roadmap item is in project B", async () => {
    const repoB = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-moveto-repo-b-")));
    try {
      const store = openStore(db);
      store.upsertProject(repoB, "project-b", NOW);
      const alice = addApprover(store, "alice", NOW, { name: "alex", token });
      if (!alice.ok) throw new Error("alice failed");
      expect(store.setAccountProjects("alice", [repo], "alex", NOW).ok).toBe(true);
      const created = createRoadmapItem(store, { actor: { person: "alex", agent: null }, role: "approver", createdVia: "cli", provenance: "person", repos: null, includeUnscoped: true, now: NOW }, { title: "Project B item", repo: repoB });
      if (!created.ok || created.itemId === null) throw new Error("item B failed");
      const itemBId = created.itemId;
      store.close();

      // Unrestricted approver Alex moves project A task onto project B Roadmap item.
      const moved = await run(["move-to-roadmap", "task-alpha", "--item", itemBId, "--yes", "--json", ...as, token]);
      expect(moved.code).toBe(0);

      // A-only approver Alice cannot restore task-alpha because itemBId belongs to project B.
      const refused = await run(["restore", "task-alpha", "--json", "--as", "alice", "--token", alice.token]);
      expect(refused.code).toBe(3);
      expect(parseJson(refused.out)).toMatchObject({ ok: false, reason: "blocked" });

      const check = openStore(db);
      try {
        const itemBNum = Number(itemBId.slice(3));
        expect(movedToRoadmapOf(check, "task-alpha")?.roadmapItemId).toBe(itemBId);
        expect(check.handle.prepare("SELECT relation FROM roadmap_item_task WHERE item_id = ? AND task_id = 'task-alpha'").get(itemBNum)).toEqual({ relation: "moved-from" });
        expect(check.handle.prepare("SELECT version FROM roadmap_item WHERE id = ?").get(itemBNum)).toEqual({ version: 2 });
      } finally {
        check.close();
      }
    } finally {
      rmSync(repoB, { recursive: true, force: true });
    }
  });
});

describe("Console HTTP Archive third place & Move to Roadmap", () => {
  let store: Store;
  let server: Server | null = null;
  let base: string;
  let repo: string;
  let evidenceRoot: string;
  let alexToken: string;
  let veraToken: string;

  const url = (path: string) => `${base}${path}`;
  const loginAs = async (name: string, password: string): Promise<string> => {
    const res = await fetch(url("/login"), { method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual" });
    expect(res.status).toBe(303);
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  const csrfOf = (html: string): string => /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(html)?.[1] ?? "";
  const get = (cookie: string, path: string, headers: Record<string, string> = {}) =>
    fetch(url(path), { headers: { ...(cookie ? { cookie } : {}), ...headers }, redirect: "manual" });
  const postJson = (cookie: string, path: string, csrf: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    fetch(url(path), {
      method: "POST",
      headers: { ...(cookie ? { cookie } : {}), "content-type": "application/json", "x-csrf-token": csrf, ...headers },
      body: JSON.stringify(payload),
      redirect: "manual",
    });

  beforeEach(async () => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-http-repo-")));
    evidenceRoot = mkdtempSync(join(tmpdir(), "toolroll-http-ev-"));
    store = openStore(":memory:");
    const alex = addApprover(store, "alex", NOW);
    if (!alex.ok) throw new Error("bootstrap failed");
    alexToken = alex.token;
    const vera = addApprover(store, "vera", NOW, { name: "alex", token: alexToken });
    if (!vera.ok) throw new Error("viewer failed");
    store.raw().prepare("UPDATE approver SET role = 'viewer' WHERE name = 'vera'").run();
    veraToken = vera.token;
    store.upsertProject(repo, "moveto", NOW);
    for (const [id, title] of [
      ["t-move-1", "Refactor auth tokens"],
      ["t-move-2", "Audit rate limiter"],
      ["t-arch-1", "Old migration script"],
      ["t-arch-2", "Legacy telemetry cleanup"],
    ] as const) {
      store.createTask({ id, title }, NOW);
      const ref = store.refFor("built-in", id, "ours").id;
      store.placeTask(ref, repo);
    }
    archiveTaskFamily(store, "t-arch-1", { by: "alex", byKind: "person", rule: null, reason: "Replaced by new script" }, NOW);
    archiveTaskFamily(store, "t-arch-2", { by: "alex", byKind: "person", rule: null, reason: "No longer needed" }, NOW);
    server = createDecisionServer({ store, evidenceRoot, clock: () => NOW, repo });
    await new Promise<void>(done => server!.listen(0, "127.0.0.1", done));
    const addr = server!.address();
    if (typeof addr !== "object" || addr === null) throw new Error("no addr");
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (server !== null) await new Promise<void>(done => server!.close(() => done()));
    server = null;
    store.close();
    rmSync(repo, { recursive: true, force: true });
    rmSync(evidenceRoot, { recursive: true, force: true });
  });

  test("GET /archive lists archived tasks with search, reason, who/when, and Restore; excludes moved tasks", async () => {
    const alex = await loginAs("alex", alexToken);
    const homeHtml = await (await get(alex, "/")).text();
    const csrf = csrfOf(homeHtml);

    // Move t-move-1 to Roadmap first
    const moveRes = await postJson(alex, "/t/t-move-1/move-to-roadmap", csrf, { reason: "Defer to Q3" });
    expect(moveRes.status).toBe(200);
    const movedBody = await moveRes.json() as { ok: true; itemId: string };
    expect(movedBody.ok).toBe(true);

    // GET /archive shows both archived tasks, never the moved task
    const archRes = await get(alex, "/archive");
    expect(archRes.status).toBe(200);
    const archWs = workspaceOf(await archRes.text());
    const archView = archWs.view as BrowserArchiveView;
    expect(archView.kind).toBe("archive");
    expect(archView.rows.map(r => r.id).sort()).toEqual(["t-arch-1", "t-arch-2"]);
    expect(archView.rows.find(r => r.id === "t-arch-1")).toMatchObject({
      by: "alex",
      reason: "Replaced by new script",
      restore: { action: "/t/t-arch-1/restore", returnTo: "/archive" },
    });

    // Search filters by title and reason
    const searchWs = workspaceOf(await (await get(alex, "/archive?q=telemetry")).text());
    const searchView = searchWs.view as BrowserArchiveView;
    expect(searchView.rows.map(r => r.id)).toEqual(["t-arch-2"]);

    // Restore from Archive brings it back to Work
    const restoreRes = await fetch(url("/t/t-arch-1/restore"), {
      method: "POST",
      headers: { cookie: alex, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams([["csrf", csrf], ["return", "/archive"]]),
      redirect: "manual",
    });
    expect(restoreRes.status).toBe(303);
    expect(restoreRes.headers.get("location")).toBe("/archive");
    expect(archiveOf(store, "t-arch-1")).toBeNull();
  });

  test("bulk preview/apply binds digest; viewer, bearer token, and bad CSRF are refused; steps & task page show moved state", async () => {
    const alex = await loginAs("alex", alexToken);
    const alexCsrf = csrfOf(await (await get(alex, "/")).text());
    const vera = await loginAs("vera", veraToken);
    const veraCsrf = csrfOf(await (await get(vera, "/")).text());

    // Viewer & bearer refused
    expect((await postJson(vera, "/work/move-to-roadmap/preview", veraCsrf, { taskIds: ["t-move-1"] })).status).toBe(403);
    expect((await postJson(vera, "/work/move-to-roadmap", veraCsrf, { taskIds: ["t-move-1"], digest: "a".repeat(32) })).status).toBe(403);
    expect((await postJson("", "/work/move-to-roadmap", alexCsrf, { taskIds: ["t-move-1"], digest: "a".repeat(32) }, { authorization: `Bearer alex:${alexToken}` })).status).toBe(403);
    expect((await postJson(alex, "/work/move-to-roadmap", "0".repeat(64), { taskIds: ["t-move-1"], digest: "a".repeat(32) })).status).toBe(403);

    // Preview returns digest
    const prevRes = await postJson(alex, "/work/move-to-roadmap/preview", alexCsrf, { taskIds: ["t-move-1", "t-move-2"], reason: "Track together" });
    expect(prevRes.status).toBe(200);
    const prevJson = await prevRes.json() as { ok: true; preview: { digest: string; eligible: { rootId: string }[] } };
    expect(prevJson.preview.eligible).toHaveLength(2);

    // Stale digest refused
    const staleRes = await postJson(alex, "/work/move-to-roadmap", alexCsrf, { taskIds: ["t-move-1", "t-move-2"], reason: "Track together", digest: "f".repeat(32) });
    expect(staleRes.status).toBe(409);

    // Valid digest succeeds
    const applyRes = await postJson(alex, "/work/move-to-roadmap", alexCsrf, { taskIds: ["t-move-1", "t-move-2"], reason: "Track together", digest: prevJson.preview.digest });
    expect(applyRes.status).toBe(200);
    const applied = await applyRes.json() as { ok: true; moved: { rootId: string; itemId: string }[] };
    expect(applied.moved).toHaveLength(2);
    const itemId = applied.moved.find(m => m.rootId === "t-move-1")!.itemId;
    expect(movedToRoadmapOf(store, "t-move-1")?.roadmapItemId).toBe(itemId);

    // Task page view shows movedToRoadmap and suppresses moveToRoadmap
    const taskWs = workspaceOf(await (await get(alex, "/t/t-move-1")).text());
    const taskView = taskWs.view as BrowserTaskView;
    expect(taskView.movedToRoadmap).toMatchObject({ itemId, label: `Moved to Roadmap → ${itemId}` });
    expect(taskView.moveToRoadmap).toBeUndefined();

    // Engine API GET /t/:id/steps shows headline and movedToRoadmap
    const stepsRes = await get(alex, "/t/t-move-1/steps");
    expect(stepsRes.status).toBe(200);
    const stepsJson = await stepsRes.json() as { headline: string; movedToRoadmap: { itemId: string; by: string } };
    expect(stepsJson.headline).toBe(`Moved to Roadmap → ${itemId}`);
    expect(stepsJson.movedToRoadmap).toMatchObject({ itemId, by: "alex" });

    // Search page finds the moved task with its Moved to Roadmap chip (no 500)
    const searchRes = await get(alex, `/search?q=${encodeURIComponent(itemId)}`);
    expect(searchRes.status).toBe(200);
    const searchWs = workspaceOf(await searchRes.text());
    expect(searchWs.view?.kind).toBe("search");
    if (searchWs.view?.kind === "search") {
      expect(searchWs.view.tasks.some(t => t.id === "t-move-1" && t.chip.word === `Moved to Roadmap → ${itemId}`)).toBe(true);
    }
  });

  test("POST /t/:id/restore refuses an A-only approver when the task is linked to a Roadmap item in project B", async () => {
    const repoB = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-http-repo-b-")));
    let multiServer: Server | null = null;
    try {
      store.upsertProject(repoB, "project-b", NOW);
      const alice = addApprover(store, "alice", NOW, { name: "alex", token: alexToken });
      if (!alice.ok) throw new Error("alice failed");
      expect(store.setAccountProjects("alice", [repo], "alex", NOW).ok).toBe(true);

      const itemB = createRoadmapItem(store, { actor: { person: "alex", agent: null }, role: "approver", createdVia: "console", provenance: "person", repos: null, includeUnscoped: true, now: NOW }, { title: "Secret B epic", repo: repoB });
      if (!itemB.ok || itemB.itemId === null) throw new Error("itemB failed");
      const itemBId = itemB.itemId;
      const itemBNum = Number(itemBId.slice(3));

      multiServer = createDecisionServer({ store, evidenceRoot, clock: () => NOW, repos: [repo, repoB] });
      await new Promise<void>(done => multiServer!.listen(0, "127.0.0.1", done));
      const addr = multiServer.address();
      if (typeof addr !== "object" || addr === null) throw new Error("no multi addr");
      const multiBase = `http://127.0.0.1:${addr.port}`;

      const loginMulti = async (name: string, password: string): Promise<string> => {
        const res = await fetch(`${multiBase}/login`, { method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual" });
        expect(res.status).toBe(303);
        return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
      };
      const alexMulti = await loginMulti("alex", alexToken);
      const alexCsrf = csrfOf(await (await fetch(`${multiBase}/`, { headers: { cookie: alexMulti } })).text());

      // Unrestricted approver Alex moves t-move-1 (project A) onto itemB (project B).
      const moveRes = await fetch(`${multiBase}/t/t-move-1/move-to-roadmap`, {
        method: "POST",
        headers: { cookie: alexMulti, "content-type": "application/json", "x-csrf-token": alexCsrf },
        body: JSON.stringify({ itemId: itemBId, reason: "Track in B" }),
        redirect: "manual",
      });
      expect(moveRes.status).toBe(200);

      const versionBefore = Number((store.handle.prepare("SELECT version FROM roadmap_item WHERE id = ?").get(itemBNum) as { version: number }).version);
      const eventsBefore = store.handle.prepare("SELECT seq, kind, detail_json FROM roadmap_event WHERE item_id = ? ORDER BY seq").all(itemBNum);

      // A-only approver Alice attempts POST /t/t-move-1/restore -> MUST be refused with 403 and leave B untouched.
      const aliceMulti = await loginMulti("alice", alice.token);
      const aliceCsrf = csrfOf(await (await fetch(`${multiBase}/`, { headers: { cookie: aliceMulti } })).text());
      const restoreRefused = await fetch(`${multiBase}/t/t-move-1/restore`, {
        method: "POST",
        headers: { cookie: aliceMulti, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams([["csrf", aliceCsrf], ["return", "/t/t-move-1"]]),
        redirect: "manual",
      });
      expect(restoreRefused.status).toBe(403);
      expect(movedToRoadmapOf(store, "t-move-1")?.roadmapItemId).toBe(itemBId);
      expect(Number((store.handle.prepare("SELECT version FROM roadmap_item WHERE id = ?").get(itemBNum) as { version: number }).version)).toBe(versionBefore);
      expect(store.handle.prepare("SELECT relation FROM roadmap_item_task WHERE item_id = ? AND task_id = 't-move-1'").get(itemBNum)).toEqual({ relation: "moved-from" });
      expect(store.handle.prepare("SELECT seq, kind, detail_json FROM roadmap_event WHERE item_id = ? ORDER BY seq").all(itemBNum)).toEqual(eventsBefore);

      // Server-ceiling check too: Alex on the A-only `server` (ceiling = [repo]) cannot touch B's item via restore.
      const alexSingle = await loginAs("alex", alexToken);
      const alexSingleCsrf = csrfOf(await (await get(alexSingle, "/")).text());
      const ceilingRefused = await fetch(url("/t/t-move-1/restore"), {
        method: "POST",
        headers: { cookie: alexSingle, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams([["csrf", alexSingleCsrf], ["return", "/t/t-move-1"]]),
        redirect: "manual",
      });
      expect(ceilingRefused.status).toBe(403);
      expect(movedToRoadmapOf(store, "t-move-1")?.roadmapItemId).toBe(itemBId);

      // Unrestricted approver Alex on the two-project server succeeds.
      const restoreOk = await fetch(`${multiBase}/t/t-move-1/restore`, {
        method: "POST",
        headers: { cookie: alexMulti, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams([["csrf", alexCsrf], ["return", "/t/t-move-1"]]),
        redirect: "manual",
      });
      expect(restoreOk.status).toBe(303);
      expect(movedToRoadmapOf(store, "t-move-1")).toBeNull();
      expect(Number((store.handle.prepare("SELECT version FROM roadmap_item WHERE id = ?").get(itemBNum) as { version: number }).version)).toBe(versionBefore + 1);
    } finally {
      if (multiServer !== null) await new Promise<void>(done => multiServer!.close(() => done()));
      rmSync(repoB, { recursive: true, force: true });
    }
  });

  test("GET /engine/roadmap/events and /engine/roadmap/items/:id redact private earlierTasks across projects", async () => {
    const repoB = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-http-ev-b-")));
    let multiServer: Server | null = null;
    try {
      store.upsertProject(repoB, "project-b", NOW);
      const bob = addApprover(store, "bob", NOW, { name: "alex", token: alexToken });
      if (!bob.ok) throw new Error("bob failed");
      expect(store.setAccountProjects("bob", [repoB], "alex", NOW).ok).toBe(true);

      const itemB = createRoadmapItem(store, { actor: { person: "alex", agent: null }, role: "approver", createdVia: "console", provenance: "person", repos: null, includeUnscoped: true, now: NOW }, { title: "B promotion target", repo: repoB });
      if (!itemB.ok || itemB.itemId === null) throw new Error("itemB failed");
      const itemBId = itemB.itemId;

      multiServer = createDecisionServer({ store, evidenceRoot, clock: () => NOW, repos: [repo, repoB] });
      await new Promise<void>(done => multiServer!.listen(0, "127.0.0.1", done));
      const addr = multiServer.address();
      if (typeof addr !== "object" || addr === null) throw new Error("no multi addr");
      const multiBase = `http://127.0.0.1:${addr.port}`;

      const loginMulti = async (name: string, password: string): Promise<string> => {
        const res = await fetch(`${multiBase}/login`, { method: "POST", body: new URLSearchParams({ name, token: password }), redirect: "manual" });
        expect(res.status).toBe(303);
        return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
      };
      const alexMulti = await loginMulti("alex", alexToken);
      const alexCsrf = csrfOf(await (await fetch(`${multiBase}/`, { headers: { cookie: alexMulti } })).text());

      // Move private project-A task onto project-B item, then promote project-B item into a new task in B.
      const moveRes = await fetch(`${multiBase}/t/t-move-1/move-to-roadmap`, {
        method: "POST",
        headers: { cookie: alexMulti, "content-type": "application/json", "x-csrf-token": alexCsrf },
        body: JSON.stringify({ itemId: itemBId }),
        redirect: "manual",
      });
      expect(moveRes.status).toBe(200);

      const prev = previewRoadmapPromote(store, { person: "alex", repos: null, includeUnscoped: true, canEdit: true, canPromote: true }, itemBId, { repo: repoB });
      if (!prev.ok) throw new Error(prev.message);
      const prom = promoteRoadmapItem(store, { actor: { person: "alex", agent: null }, createdVia: "console", provenance: "person", repos: null, includeUnscoped: true, role: "approver", now: NOW }, itemBId, {
        itemVersion: prev.preview.itemVersion,
        proposalDigest: prev.preview.proposalDigest,
        repo: repoB,
        title: prev.preview.title,
        goal: prev.preview.goal,
        acceptance: prev.preview.acceptance,
      });
      if (!prom.ok || !prom.taskId) throw new Error("promote failed");

      // Unrestricted Alex sees earlierTasks in events API.
      const alexEvRes = await fetch(`${multiBase}/engine/roadmap/events?since=0`, { headers: { cookie: alexMulti } });
      expect(alexEvRes.status).toBe(200);
      const alexEvJson = await alexEvRes.json() as { events: { kind: string; itemId: string | null; detail: Record<string, string> }[] };
      expect(alexEvJson.events.find(e => e.kind === "promoted" && e.itemId === itemBId)?.detail["earlierTasks"]).toBe("t-move-1");

      // Project-B-only Bob sees the promoted event on both events and item-detail APIs, with private A task ID redacted.
      const bobMulti = await loginMulti("bob", bob.token);
      const bobEvRes = await fetch(`${multiBase}/engine/roadmap/events?since=0`, { headers: { cookie: bobMulti } });
      expect(bobEvRes.status).toBe(200);
      const bobEvText = await bobEvRes.text();
      expect(bobEvText).not.toContain("t-move-1");
      const bobEvJson = JSON.parse(bobEvText) as { events: { kind: string; itemId: string | null; detail: Record<string, string> }[] };
      const bobProm = bobEvJson.events.find(e => e.kind === "promoted" && e.itemId === itemBId);
      expect(bobProm?.detail["taskId"]).toBe(prom.taskId);
      expect(bobProm?.detail["earlierTasks"]).toBeUndefined();

      const bobItemRes = await fetch(`${multiBase}/engine/roadmap/items/${encodeURIComponent(itemBId)}`, { headers: { cookie: bobMulti } });
      expect(bobItemRes.status).toBe(200);
      const bobItemText = await bobItemRes.text();
      expect(bobItemText).not.toContain("t-move-1");
    } finally {
      if (multiServer !== null) await new Promise<void>(done => multiServer!.close(() => done()));
      rmSync(repoB, { recursive: true, force: true });
    }
  });
});
