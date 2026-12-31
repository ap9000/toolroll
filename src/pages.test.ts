import { readPageBlocks } from "./page-blocks.js";
import { recordDecision } from "./project-memory.js";
import { ReadExecutor, attachReadExecutor } from "./read-executor.js";
import { changeSection, pageSections } from "./page-sections.js";
import fs, { Dir, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  attachPage, createPage, linkPage, listPages, pageBacklinks, pageBase, pageOptions, pageReturns, pageSlugProblem, pageView, parseWikiLinks, readPage, recentPages, resolvePageDataBinding,
  resolvePageLinks, roadmapItemBacklinks, updatePage, type PageDataScope, type PageDataSource,
} from "./pages.js";
import { historyReader, pageProjectId } from "./page-history.js";
import { gitIn } from "../test/warm-pool.js";
import { applyLine, pageParts, plainPreview, PAGE_APP_FALLBACK } from "./contracts/canvas-page.js";
import { libraryActor } from "./library/access.js";
import { indexLibrary } from "./library/indexer.js";
import { libraryList } from "./library/search.js";
import { createRoadmapItem, ensureGlobalBoard } from "./roadmap.js";
import { openStore, recordCiChecks } from "./store.js";
import { lockWaits } from "../test/lock-waits.js";

const T0 = new Date("2026-12-21T12:00:00.000Z");
const dirs: string[] = [];
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pages-")));
  dirs.push(base);
  const repo = join(base, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const store = openStore(join(base, "state.db"));
  store.upsertProject(repo, "Repo", T0);
  store.handle.prepare("INSERT INTO approver(name,credential_hash,added_at) VALUES('alex','unused','t')").run();
  return { base, repo, store };
}
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
const who = { actor: "alex", rationale: "test", now: T0 };

test.each(["invalid encoding", "metadata overflow", "leading blank lines"])("Page edits preserve file bytes across %s", scenario => {
  const { repo, store } = world();
  try {
    const made = createPage(repo, "notes", { ...who, body: "Original" });
    if (!made.ok) throw Error(made.message);
    const path = join(repo, made.page.path);
    const input = { ...who, expectedDigest: made.page.digest };
    if (scenario === "invalid encoding") {
      writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from([255])]));
      expect(readPage(repo, "notes").ok).toBe(false);
    } else if (scenario === "metadata overflow") {
      expect(updatePage(repo, "notes", { ...input, body: "a".repeat(256 * 1024) }).ok).toBe(false);
      expect(readPage(repo, "notes")).toEqual(made);
    } else {
      const body = "\n\nStart here.\n";
      expect(updatePage(repo, "notes", { ...input, body })).toMatchObject({ page: { body } });
    }
  } finally { store.close(); }
});
const access = { person: "alex", repos: null, includeUnscoped: true, canEdit: false };
const personCtx = () => ({ actor: { person: "alex", agent: null }, createdVia: "console" as const, provenance: "person" as const,
  repos: null, includeUnscoped: true, role: "approver" as const, now: T0 });

describe("git-file Pages store", () => {
  test("creates every starter genre as docs/pages/<slug>.md with page/v1 frontmatter, reads, edits and lists", () => {
    const { repo } = world();
    for (const genre of ["note", "spec", "roadmap", "user-journey", "design", "ab-decision", "deck"]) {
      const made = createPage(repo, "g-" + genre, { ...who, genre, title: "Title " + genre });
      expect(made.ok, genre).toBe(true);
      const text = readFileSync(join(repo, "docs", "pages", "g-" + genre + ".md"), "utf8");
      expect(text.startsWith("---\ntoolroll: page/v1\n")).toBe(true);
      expect(text).toContain("genre: " + genre);
      expect(text).toContain('updated_by: "alex"');
      if (made.ok) expect(made.page.body).toContain("# Title " + genre);
    }
    expect(readFileSync(join(repo, "docs", "pages", "g-spec.md"), "utf8")).toContain("## Requirements");
    expect(readFileSync(join(repo, "docs", "pages", "g-roadmap.md"), "utf8")).toContain("[[roadmap:board=global view=board]]");
    expect(listPages(repo).pages.map(p => p.slug)).toHaveLength(7);
    expect(createPage(repo, "g-note", who)).toMatchObject({ ok: false, status: 409 });
    expect(createPage(repo, "bad", { ...who, genre: "novel" })).toMatchObject({ ok: false, error: "bad-genre" });
    expect(createPage(repo, "norat", { ...who, rationale: " " })).toMatchObject({ ok: false, error: "rationale-required" });
    const before = readPage(repo, "g-note");
    const edited = updatePage(repo, "g-note", { ...who, actor: "lead for alex", body: "# Changed\n", status: "active", rationale: "tighten" });
    expect(edited.ok && edited.page.body).toBe("# Changed\n");
    expect(edited.ok && edited.page.frontmatter).toMatchObject({ status: "active", title: "Title note", updated_by: "lead for alex", rationale: "tighten" });
    if (before.ok) expect(updatePage(repo, "g-note", { ...who, body: "x", expectedDigest: before.page.digest })).toMatchObject({ ok: false, status: 409, error: "stale" });
    expect(readPage(repo, "missing")).toMatchObject({ ok: false, status: 404 });
  });

  test("rejects slugs that could leave docs/pages, and never follows links", () => {
    const { base, repo } = world();
    for (const bad of ["../secret", "..", "a/b", "a\\b", ".hidden", "Upper", "-lead", "", "a.md", "%2e%2e", "a b", "x".repeat(81), null, 5]) {
      expect(pageSlugProblem(bad), String(bad)).not.toBeNull();
      expect(readPage(repo, bad)).toMatchObject({ ok: false, status: 400 });
      expect(createPage(repo, bad, who)).toMatchObject({ ok: false, status: 400 });
    }
    writeFileSync(join(base, "secret.md"), "---\ntoolroll: page/v1\ntitle: secret\n---\n");
    expect(readPage(repo, "../../secret")).toMatchObject({ ok: false, status: 400 });
    mkdirSync(join(repo, "docs", "pages"), { recursive: true });
    symlinkSync(join(base, "secret.md"), join(repo, "docs", "pages", "linked.md"));
    expect(readPage(repo, "linked")).toMatchObject({ ok: false, status: 404 });
    expect(listPages(repo).pages).toEqual([]);
    const other = join(base, "linked-repo");
    mkdirSync(other);
    symlinkSync(join(repo, "docs"), join(other, "docs"));
    expect(createPage(other, "x", who)).toMatchObject({ ok: false, error: "pages-folder" });
  });
});

test("Page enumeration stops after 500 directory entries, including unrelated files", () => {
  const { repo, store } = world();
  try {
    const dir = join(repo, "docs/pages");
    mkdirSync(dir, { recursive: true });
    for (let n = 0; n < 510; n++) writeFileSync(join(dir, n + ".txt"), "");
    const reads = vi.spyOn(Dir.prototype, "readSync");
    try {
      expect(listPages(repo)).toMatchObject({ pages: [], invalid: [], truncated: true });
      expect(reads).toHaveBeenCalledTimes(501);
      reads.mockClear();
      expect(recentPages([{ path: repo, id: "one" }, { path: repo, id: "two" }])).toEqual({ pages: [], truncated: true });
      expect(reads).toHaveBeenCalledTimes(501);
    } finally { reads.mockRestore(); }
  } finally { store.close(); }
});

test("Recent Pages reuse unchanged titles across projects and recheck replaced files", () => {
  const { base, store } = world();
  const projects = Array.from({ length: 5 }, (_, n) => ({ path: join(base, String(n)), id: String(n) }));
  const opens = vi.spyOn(fs, "openSync");
  syncBuiltinESMExports();
  try {
    for (const { path, id } of projects) {
      mkdirSync(join(path, "docs/pages"), { recursive: true });
      writeFileSync(join(path, "docs/pages/0.md"), "---\ntoolroll: page/v1\ntitle: Plan " + id + "\n---\nDetails");
    }
    opens.mockClear();
    const first = recentPages(projects);
    expect(first.pages).toHaveLength(projects.length);
    expect(first.truncated).toBe(false);
    expect(opens.mock.calls).toHaveLength(projects.length);
    opens.mockClear();
    expect(recentPages(projects)).toEqual(first);
    expect(opens).not.toHaveBeenCalled();
    writeFileSync(join(base, "0/docs/pages/0.md"), "---\ntoolroll: page/v1\ntitle: Revised\n---\n");
    expect(recentPages(projects).pages).toContainEqual({ project: "0", slug: "0", title: "Revised", status: "draft" });
  } finally {
    opens.mockRestore();
    syncBuiltinESMExports();
    store.close();
  }
});

test("a list of long Page summaries reports the cut before overflowing the phone response", () => {
  const { repo, store } = world();
  try {
    const body = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", key => "## Option " + key + ": Example\n" + "\u0001".repeat(280)).join("\n");
    for (let n = 0; n < 26; n++) expect(createPage(repo, "plan-" + n, { ...who, body }).ok).toBe(true);
    const result = listPages(repo);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(1024 * 1024);
    expect(result).toMatchObject({ truncated: true });
    expect(result.pages.length).toBeGreaterThan(0);
  } finally { store.close(); }
});

test("Roadmap links and boards cannot cross a Page boundary even for an unrestricted reader", () => {
  const { repo, store, base } = world();
  try {
    const other = join(base, "other");
    mkdirSync(join(other, ".git"), { recursive: true });
    store.upsertProject(other, "Other", T0);
    for (const [title, project] of [["Own", repo], ["Foreign", other], ["Loose", null]] as const) {
      const item = createRoadmapItem(store, personCtx(), { title, repo: project, idempotencyKey: title });
      expect(item.ok, JSON.stringify(item)).toBe(true);
    }
    store.handle.prepare("INSERT INTO roadmap_board(id,repo,name,created_at,updated_at) VALUES(?,?,'Foreign board','t','t')")
      .run("proj:0123456789abcdef", other);
    const made = createPage(repo, "plan", { ...who, body: "[[rm-2]] [[rm-3]]\n[[roadmap:board=global view=list]]\n[[roadmap:board=proj:0123456789abcdef view=list]]" });
    if (!made.ok) throw Error(made.message);
    const links = resolvePageLinks(store, repo, made.page, access, T0);
    expect.soft(links.map(l => l.exists)).toEqual([false, false, true, false]);
    expect.soft(JSON.stringify(links)).not.toMatch(/Foreign|Loose/);
    const board = links[2];
    expect.soft(board?.kind === "roadmap-embed" && board.columns.reduce((n, c) => n + c.total, 0)).toBe(1);
    const binding = (board: string) => resolvePageDataBinding(store, { project: repo, source: "roadmap_items", filter: { board } }, { ...access, now: T0 });
    expect(binding("proj:0123456789abcdef")).toEqual(binding("missing"));
  } finally { store.close(); }
});

test("bad binding limits never reach a source query", () => {
  const { repo, store } = world();
  try {
    for (const limit of [NaN, Infinity, -1, 0, 1.5, 101]) {
      expect(resolvePageDataBinding(store, { project: repo, source: "roadmap_items", limit }, { ...access, now: T0 }))
        .toMatchObject({ ok: false, status: 400 });
    }
  } finally { store.close(); }
});

describe("wiki-links, backlinks and live roadmap links", () => {
  test("parses page links, [[rm-N]] and [[roadmap:...]] embeds", () => {
    expect(parseWikiLinks("See [[alpha]], [[beta|B]], [[rm-12]], [[roadmap:board=global view=list]] and [[../x]]")).toEqual([
      { kind: "page", target: "alpha", label: null },
      { kind: "page", target: "beta", label: "B" },
      { kind: "roadmap-item", target: "rm-12", label: null },
      { kind: "roadmap-embed", board: "global", view: "list" },
    ]);
  });

  test("a Page board shares space across columns and counts all active items in this project", () => {
    const { repo, store } = world();
    try {
      ensureGlobalBoard(store, T0);
      const add = store.handle.prepare(`INSERT INTO roadmap_item
        (board_id,column_id,repo,title,position,created_via,content_provenance,actor_person,created_at,updated_at)
        VALUES('global',?,?,?,?,'console','person','reader','t','t')`);
      for (const column of ["in_progress", "inbox", "done"]) {
        for (let n = 1; n <= (column === "in_progress" ? 5 : 25); n++) add.run(column, repo, column + n, n);
        for (const other of [null, "/elsewhere"]) add.run(column, other, "Private", 0);
      }
      const made = createPage(repo, "board", { ...who, genre: "roadmap" });
      if (!made.ok) throw Error(made.message);
      const [board] = resolvePageLinks(store, repo, made.page, access, T0);
      if (board?.kind !== "roadmap-embed") throw Error("Missing board");
      expect(board.truncated).toBe(true);
      expect(board.columns.map(c => [c.id, c.total, c.items.length, c.items[0]?.title])).toEqual([
        ["inbox", 25, 7, "inbox1"], ["next_up", 0, 0, undefined], ["in_progress", 5, 5, "in_progress1"], ["done", 25, 8, "done1"],
      ]);
    } finally { store.close(); }
  });

  test("Roadmap options keep their order-independent defaults and spacing", () => {
    const views = ["roadmap:", "roadmap:view=board", "roadmap:board=global", "roadmap:view=list",
      "roadmap:view=list board=global", "  roadmap:  board=global   view=list  "];
    expect(parseWikiLinks(views.map(v => "[[" + v + "]]").join(" "))).toEqual(views.map(v =>
      ({ kind: "roadmap-embed", board: "global", view: v.includes("list") ? "list" : "board" })));
  });

  test("a Page reports omitted embeds and keeps later links after inline code", () => {
    const { repo, store } = world();
    try {
      const body = [...Array(7).fill("[[roadmap:board=global]]"), "```[[example]]```", "[[details]]"].join("\n");
      const made = createPage(repo, "plan", { ...who, body });
      if (!made.ok) throw Error(made.message);
      const view = pageView(store, repo, { id: pageProjectId(repo)!, name: "Project" }, "plan", access, T0);
      if (!view.ok) throw Error(view.message);
      expect.soft(view).toMatchObject({ truncated: true });
      expect(view.links.filter(l => l.kind === "roadmap-embed")).toHaveLength(6);
      expect(view.links.filter(l => l.kind === "page").map(l => l.target)).toEqual(["details"]);
    } finally { store.close(); }
  });

  test("computes backlinks and resolves roadmap references from the live roadmap store", () => {
    const { repo, store } = world();
    const created = createRoadmapItem(store, personCtx(), { title: "Canvas Phase 1", repo, idempotencyKey: "k1" });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.itemId! : "";
    createPage(repo, "alpha", { ...who, body: "Alpha links [[beta]] and [[" + id + "]]\n" });
    createPage(repo, "beta", { ...who, genre: "roadmap" });
    createPage(repo, "gamma", { ...who, body: "Gamma\n" });
    expect(linkPage(repo, "gamma", "beta", who)).toMatchObject({ ok: true, added: true });
    expect(linkPage(repo, "gamma", "beta", who)).toMatchObject({ ok: true, added: false });
    expect(linkPage(repo, "gamma", "../x", who)).toMatchObject({ ok: false, status: 400 });
    expect(pageBacklinks(repo, "beta").map(b => b.slug)).toEqual(["alpha", "gamma"]);
    expect(roadmapItemBacklinks(repo, id).map(b => b.slug)).toEqual(["alpha"]);
    const beta = readPage(repo, "beta");
    if (!beta.ok) throw new Error("beta");
    const links = resolvePageLinks(store, repo, beta.page, access, T0);
    const embed = links.find(l => l.kind === "roadmap-embed");
    expect(embed).toMatchObject({ kind: "roadmap-embed", board: "global", exists: true });
    expect(embed?.kind === "roadmap-embed" && embed.columns.flatMap(c => c.items.map(i => i.title))).toContain("Canvas Phase 1");
    const alpha = readPage(repo, "alpha");
    if (!alpha.ok) throw new Error("alpha");
    expect(resolvePageLinks(store, repo, alpha.page, access, T0)).toEqual([
      { kind: "page", target: "beta", label: null, exists: true, title: "beta" },
      { kind: "roadmap-item", target: id, label: null, exists: true, title: "Canvas Phase 1", column: expect.any(String), href: "/roadmap/" + id },
    ]);
    createPage(repo, "delta", { ...who, body: "[[nowhere]] [[rm-999]] [[roadmap:board=nope]]\n" });
    const delta = readPage(repo, "delta");
    if (!delta.ok) throw new Error("delta");
    expect(resolvePageLinks(store, repo, delta.page, access, T0).map(l => l.exists)).toEqual([false, false, false]);
    // Hidden roadmap items stay hidden from a reader whose repos exclude them.
    expect(resolvePageLinks(store, repo, alpha.page, { ...access, repos: [] }, T0)[1]).toMatchObject({ exists: false });
  });
});

describe("live data-binding contract", () => {
  test("reads each of the 7 live sources, scoped to the reader's projects", () => {
    const { repo, store } = world();
    createRoadmapItem(store, personCtx(), { title: "Live idea", repo, idempotencyKey: "k2" });
    store.createTask({ id: "t1", title: "Adjust spacing" }, T0);
    const scope = { repos: null, person: "alex", now: T0 };
    const sources: PageDataSource[] = ["roadmap_items", "tasks_runs", "pr_ci_budgets", "spend_tokens", "agent_sessions", "decisions", "project_memory"];
    for (const source of sources) {
      const result = resolvePageDataBinding(store, { source }, scope);
      expect("rows" in result, source).toBe(true);
    }
    const roadmap = resolvePageDataBinding(store, { source: "roadmap_items" }, scope);
    expect("rows" in roadmap && roadmap.rows.map(r => r["title"])).toContain("Live idea");
    store.placeTask(store.lookupRef("t1")!.id, repo, {}, T0);
    const tasks = resolvePageDataBinding(store, { source: "tasks_runs", project: repo }, scope);
    expect("rows" in tasks && tasks.rows.map(r => r["title"])).toEqual(["Adjust spacing"]);
    expect(resolvePageDataBinding(store, { source: "tasks_runs", project: "/elsewhere" }, { ...scope, repos: [repo] })).toMatchObject({ ok: false, status: 404 });
    expect(resolvePageDataBinding(store, { source: "secrets" as PageDataSource }, scope)).toMatchObject({ ok: false, status: 400 });
  });

  test("an operator reading one project sees its CI, tasks and spend, never another project's or work with no project", async () => {
    const { base, repo, store } = world();
    const other = join(base, "other");
    store.upsertProject(other, "Other", T0);
    // Both projects publish to one GitHub repository, so only the task behind each pull request tells them apart.
    for (const [n, id, at] of [[1, "mine", repo], [2, "theirs", other], [3, "loose", null]] as const) {
      store.createTask({ id, title: id }, T0);
      const ref = Number(store.lookupRef(id)?.id ?? store.handle.prepare("INSERT INTO task_ref(external_id) VALUES(?)").run(id).lastInsertRowid);
      store.handle.prepare("UPDATE task_ref SET repo = ? WHERE id = ?").run(at, ref);
      const run = Number(store.handle.prepare("INSERT INTO run(task_ref, lease_id, runner, branch, worktree, started_at) VALUES(?, ?, 'r', ?, ?, 't')").run(ref, "l" + n, id, id).lastInsertRowid);
      store.handle.prepare("INSERT INTO run_spend(run, microusd, source, billing, priced_at) VALUES(?, NULL, 'unpriced', 'api-key', 't')").run(run);
      store.handle.prepare("INSERT INTO publication(run, task_ref, github_repo, remote, base, head, head_sha, body_hash, draft, state, pr_number, created_at, updated_at)"
        + " VALUES(?, ?, 'acme/mono', 'origin', 'main', ?, ?, 'h', 0, 'opened', ?, 't', 't')").run(run, ref, id, "sha" + n, n);
      recordCiChecks(store, "acme/mono", n, "sha" + n, [{ name: "unit", workflow: null, state: "passed", startedAt: null, completedAt: null, url: null }], T0);
    }
    recordCiChecks(store, "acme/mono", 4, "sha4", [{ name: "unit", workflow: null, state: "failed", startedAt: null, completedAt: null, url: null }], T0);
    const seen = (scope: Partial<PageDataScope>, project?: string) => {
      const read = (source: PageDataSource, field: string) => {
        const result = resolvePageDataBinding(store, { source, ...(project ? { project } : {}) }, { repos: [repo], person: "alex", now: T0, ...scope });
        if (!("rows" in result)) throw new Error(result.error);
        return result.rows.map(row => String(row[field])).sort((a, b) => a.localeCompare(b));
      };
      return { ci: read("pr_ci_budgets", "pr"), tasks: read("tasks_runs", "task"), spend: read("spend_tokens", "repo") };
    };
    store.handle.prepare("UPDATE run_spend SET priced_at=?, source='estimated', microusd=1230000 WHERE run=1").run(T0.toISOString());
    store.handle.prepare("INSERT INTO approver(name,credential_hash,added_at,projects_json) VALUES('reader','unused','t',?)").run(JSON.stringify([repo]));
    expect(resolvePageDataBinding(store, { source: "spend_tokens", project: repo }, { person: "reader", repos: [repo], now: T0 }))
      .toMatchObject({ ok: false, status: 403 });
    gitIn(repo, "init", "-q", "-b", "main");
    recordDecision(store, { repo, actor: who.actor, draft: { claim: "Use paper receipts", why: "Offline sales" } }, T0);
    const reader = new ReadExecutor(join(base, "state.db"), 1);
    const detach = attachReadExecutor(store, reader);
    try {
      const live = (viewer: string) => readPageBlocks(store, repo,
        "[[live:pr-ci limit=5]]\n[[live:spend period=month limit=10]]\n[[live:memory limit=6]]",
        { project: "a".repeat(64), slug: "work", digest: "b".repeat(64), blocks: "dashboard:0,1,2" }, T0, undefined, viewer);
      const ci = { rows: [{ title: expect.stringContaining("#1"), status: expect.stringContaining("1 passed") }] };
      const memory = { rows: [{ title: "Use paper receipts" }] };
      expect((await live("reader"))?.blocks).toMatchObject([ci, { restricted: true, rows: [] }, memory]);
      expect((await live(who.actor))?.blocks).toMatchObject([ci, { rows: [{ status: expect.stringContaining("$1.23") }] }, memory]);
      store.handle.prepare("UPDATE publication SET head_sha='next' WHERE pr_number=1").run();
      expect((await live(who.actor))?.blocks[0]?.rows).toMatchObject([{ title: expect.stringContaining("next"), status: "No checks reported" }]);
      store.handle.prepare("UPDATE run_spend SET source='unpriced', microusd=NULL WHERE run=1").run();
      expect((await live(who.actor))?.blocks[1]?.rows).toMatchObject([{ status: "Unmeasured" }]);
      store.handle.prepare("UPDATE run_spend SET priced_at='2026-11-30T23:59:59.000Z' WHERE run=1").run();
      expect((await live(who.actor))?.blocks[1]?.rows).toEqual([]);
      const pending = live(who.actor);
      store.handle.prepare("UPDATE approver SET projects_json=? WHERE name=?").run(JSON.stringify([repo]), who.actor);
      expect((await pending)?.blocks[1]).toMatchObject({ restricted: true, rows: [] });
      store.handle.prepare("UPDATE approver SET projects_json=NULL WHERE name=?").run(who.actor);
    } finally { detach(); await reader.close(); }
    const mine = { ci: ["1"], tasks: ["mine"], spend: [repo] };
    expect(seen({})).toEqual(mine);
    expect(seen({ includeUnscoped: false }, repo)).toEqual(mine);
    expect(seen({ repos: [] })).toEqual({ ci: [], tasks: [], spend: [] });
    // Only a projectless lookup can include work with no project.
    expect(seen({ repos: [repo, other], includeUnscoped: true }, repo)).toEqual(mine);
    expect(seen({ repos: [repo], includeUnscoped: true })).toEqual({ ci: ["1", "3"], tasks: ["loose", "mine"], spend: [repo, "null"] });
    expect(seen({ repos: null })).toEqual({ ci: ["1", "2", "3", "4"], tasks: ["loose", "mine", "theirs"], spend: [other, repo, "null"] });
  });
});

describe("Library indexing", () => {
  test("indexes docs/pages as page and deck kinds, searchable, and hides a page once its file goes", () => {
    const { base, repo, store } = world();
    createPage(repo, "notes", { ...who, body: "Quarterly zephyr notes\n" });
    createPage(repo, "pitch", { ...who, genre: "deck", title: "Pitch deck", body: "## A: Today\n## B: Tomorrow" });
    expect(listPages(repo).pages.find(page => page.slug === "pitch")?.options).toEqual([]);
    expect(updatePage(repo, "pitch", { ...who, chosenOption: "B" })).toMatchObject({ ok: false, error: "unknown-option" });
    const alex = libraryActor(store, "alex", 1, () => true, "chat")!;
    indexLibrary(store, base, () => true);
    const rows = libraryList(alex, {}, T0).items;
    expect(rows.filter(i => i.kind === "page").map(i => i.title)).toEqual(["notes"]);
    expect(rows.filter(i => i.kind === "deck").map(i => i.title)).toEqual(["Pitch deck"]);
    expect(libraryList(alex, { q: "zephyr" }, T0).items.map(i => i.title)).toEqual(["notes"]);
    expect(libraryList(alex, { kind: "deck" }, T0).count).toBe(1);
    expect(libraryList(libraryActor(store, "alex", 1, () => false, "chat")!, { kind: "page" }, T0).count).toBe(0);
    rmSync(join(repo, "docs", "pages", "notes.md"));
    expect(libraryList(alex, { kind: "page" }, T0).count).toBe(0);
  });
});

describe("Pages attached to threads and tasks, A/B/C options", () => {
  const thread = "a".repeat(32), otherThread = "b".repeat(32);
  test("attaches a Page to threads and tasks, filters the list by each, and keeps attachments across edits and links", () => {
    const { repo } = world();
    expect(createPage(repo, "ux-options", { ...who, genre: "ab-decision", title: "UX options", threadIds: [thread], taskIds: ["t-7"] }).ok).toBe(true);
    expect(createPage(repo, "task-only", { ...who, taskIds: ["t-7", "t-8"] }).ok).toBe(true);
    expect(createPage(repo, "loose", { ...who }).ok).toBe(true);
    expect(listPages(repo, { threadId: thread }).pages.map(p => p.slug)).toEqual(["ux-options"]);
    expect(listPages(repo, { taskId: "t-7" }).pages.map(p => p.slug)).toEqual(["task-only", "ux-options"]);
    expect(listPages(repo, { taskId: "t-9" }).pages).toEqual([]);
    expect(listPages(repo).pages.find(p => p.slug === "ux-options")).toMatchObject({ threadIds: [thread], taskIds: ["t-7"] });

    expect(attachPage(repo, "loose", { threadId: otherThread }, false, who)).toMatchObject({ ok: true, changed: true });
    expect(attachPage(repo, "loose", { threadId: otherThread, taskId: "t-8" }, false, who)).toMatchObject({ ok: true, changed: true });
    expect(attachPage(repo, "loose", { taskId: "t-8" }, false, who)).toMatchObject({ ok: true, changed: false });
    expect(updatePage(repo, "loose", { ...who, title: "Loose notes" }).ok).toBe(true);
    expect(linkPage(repo, "loose", "task-only", who).ok).toBe(true);
    const loose = readPage(repo, "loose");
    expect(loose.ok && loose.page.frontmatter).toMatchObject({ title: "Loose notes", thread_ids: [otherThread], task_ids: ["t-8"], links: ["task-only"] });
    expect(attachPage(repo, "loose", { threadId: otherThread }, true, who)).toMatchObject({ ok: true, changed: true });
    expect(listPages(repo, { threadId: otherThread }).pages).toEqual([]);
    expect(attachPage(repo, "loose", {}, false, who)).toMatchObject({ ok: false, status: 400 });

    expect(createPage(repo, "bad-thread", { ...who, threadIds: ["../x"] })).toMatchObject({ ok: false, status: 400, error: "bad-thread" });
    expect(createPage(repo, "bad-task", { ...who, taskIds: ["a/b"] })).toMatchObject({ ok: false, status: 400, error: "bad-task" });
    const text = readFileSync(join(repo, "docs", "pages", "loose.md"), "utf8");
    expect(text).not.toContain("thread_ids");
  });

  test("reads A/B/C options from headings and records the chosen option", () => {
    const { repo } = world();
    const body = "# UX\n\n## Option A: Split drawer\n\n## Option B — Full sheet\n\n```\n## Option Z\n```\n\n## C. Focus\n\n## Decision\n";
    expect(pageOptions(body)).toEqual([{ key: "A", title: "Split drawer" }, { key: "B", title: "Full sheet" }, { key: "C", title: "Focus" }]);
    expect(pageOptions("## Option A: Per item\n\n## Option B: Per order (Recommended)\n")).toEqual([
      { key: "A", title: "Per item" },
      { key: "B", title: "Per order", recommended: true },
    ]);
    expect(createPage(repo, "ux", { ...who, genre: "ab-decision", body }).ok).toBe(true);
    expect(updatePage(repo, "ux", { ...who, chosenOption: "B", status: "decided" }).ok).toBe(true);
    expect(updatePage(repo, "ux", { ...who, title: "UX again" }).ok).toBe(true);
    const read = readPage(repo, "ux");
    expect(read.ok && read.page.frontmatter.chosen_option).toBe("B");
    expect(updatePage(repo, "ux", { ...who, chosenOption: "b" })).toMatchObject({ ok: false, error: "bad-option" });
    expect(updatePage(repo, "ux", { ...who, chosenOption: null }).ok).toBe(true);
    const reopened = readPage(repo, "ux");
    expect(reopened.ok && reopened.page.frontmatter.chosen_option).toBe(null);
  });

  test("returns name the attached thread and task with their addresses, and hide titles the reader may not see", () => {
    const { repo, store } = world();
    const stamp = T0.toISOString();
    store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at)
      VALUES (?, 'alex', 1, 'Plan the canvas', ?, '/tmp/clone', 'main', 'abc', 'claude', 'm', ?, ?)`).run(thread, repo, stamp, stamp);
    store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at)
      VALUES (?, 'sam', 1, 'Someone else', ?, '/tmp/clone2', 'main', 'abc', 'claude', 'm', ?, ?)`).run(otherThread, repo, stamp, stamp);
    store.handle.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-7', 'Build the drawer', 'queued', ?, ?), ('t-8', 'No project yet', 'queued', ?, ?)").run(stamp, stamp, stamp, stamp);
    store.handle.prepare("INSERT INTO task_ref (backend, external_id, repo) VALUES ('local', 't-7', ?)").run(repo);
    const made = createPage(repo, "ux", { ...who, threadIds: [thread, otherThread], taskIds: ["t-7", "t-8", "t-missing"] });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(pageReturns(store, repo, made.page, "alex", false)).toEqual([
      { kind: "thread", id: thread, href: "/direct-chats/" + thread, title: "Plan the canvas", visible: true },
      { kind: "thread", id: otherThread, href: "/direct-chats/" + otherThread, title: null, visible: false },
      { kind: "task", id: "t-7", href: "/t/t-7", title: "Build the drawer", visible: true },
      { kind: "task", id: "t-8", href: "/t/t-8", title: null, visible: false },
      { kind: "task", id: "t-missing", href: "/t/t-missing", title: null, visible: false },
    ]);
    expect(pageReturns(store, repo, made.page, "alex", true)[3]).toMatchObject({ id: "t-8", title: "No project yet", visible: true });
  });
});

test.each(["committed", "app", "subfolder", "uncommitted", "unborn", "no git", "symlink", "oversized", "invalid UTF-8"])("Page at HEAD — %s", async mode => {
  const { repo, store } = world();
  store.close();
  const project = mode === "subfolder" ? join(repo, "packages", "site [one]") : repo;
  mkdirSync(project, { recursive: true });
  if (mode === "no git") rmSync(join(repo, ".git"), { recursive: true });
  else gitIn(repo, "init", "-q", "-b", "main");
  const path = join(project, "docs", "pages", "notes.md");
  createPage(project, "notes", mode === "app"
    ? { ...who, genre: "app", body: "<html><script>parent.document.write('hidden')</script></html>" }
    : { ...who, body: "Original\n" });
  if (mode === "symlink") {
    rmSync(path);
    symlinkSync("../../README.md", path);
  }
  if (mode === "invalid UTF-8") writeFileSync(path, Buffer.concat([readFileSync(path), Buffer.from([0xff])]));
  if (mode === "oversized") writeFileSync(path, "x".repeat(256 * 1024 + 1));
  if (mode !== "no git" && mode !== "unborn") {
    if (mode !== "uncommitted") gitIn(repo, "add", ".");
    gitIn(repo, "commit", "-qm", "Save notes", "--allow-empty");
  }
  rmSync(path);
  const current = createPage(project, "notes", { ...who, body: "Local edit\n" });
  if (!current.ok) throw Error(current.message);
  if (mode === "no git" || mode === "unborn" || mode === "uncommitted") {
    const result = await historyReader()(project, "notes", pageProjectId(project)!, "reader",
      { history: "list", digest: current.page.digest }, () => {});
    expect(result).toEqual(mode === "uncommitted" ? { state: "list", entries: [], limited: false }
      : { state: mode === "unborn" ? "unborn" : "no-git" });
  }
  const base = await pageBase(project, "notes");
  if (mode === "app") {
    expect(base).toMatchObject({ state: "ok", body: PAGE_APP_FALLBACK });
  } else if (mode === "committed" || mode === "subfolder") {
    expect(base).toEqual({ state: "ok", commit: gitIn(repo, "rev-parse", "HEAD"), committedAt: gitIn(repo, "log", "-1", "--format=%cI"), body: "Original\n" });
  } else expect(base).toEqual({ state: mode === "uncommitted" || mode === "no git" || mode === "unborn" ? "none" : "unreadable" });
});

test("Page summaries and decisions track the actual file even when size and modification time are restored", () => {
  const { repo, store } = world();
  store.close();
  const body = "# Context\n~~~~\n```\n## Z: Sample\n~~~~\n## A: Wide\nFirst\n## B: Tall\nSecond\n## Decision\nLater\n";
  createPage(repo, "notes", { ...who, body });
  const path = join(repo, "docs", "pages", "notes.md");
  utimesSync(path, T0, T0);
  const first = listPages(repo).pages[0]!;
  expect(pageParts(body)).toEqual({ before: body.split("## A:")[0], after: "## Decision\nLater\n",
    options: [{ key: "A", title: "Wide", body: "First\n" }, { key: "B", title: "Tall", body: "Second\n" }] });
  expect(applyLine(first, first.options[1])).toBe("Go with option B: Tall (docs/pages/notes.md).");
  expect(applyLine(first, null)).toBe("Use docs/pages/notes.md: notes.");
  expect(updatePage(repo, "notes", { ...who, chosenOption: "Z" })).toMatchObject({ error: "unknown-option" });
  writeFileSync(path, readFileSync(path, "utf8").replace("Second", "Edited"));
  utimesSync(path, T0, T0);
  const edited = listPages(repo).pages[0]!;
  expect(edited.options[1]?.preview).toBe("Edited");
  expect(plainPreview("## Tasks\n[[live:tasks limit=8]]\n[[roadmap:board=global]]\nSee [[notes|the notes]]", 280)).toBe("Tasks See the notes");
  const read = readPage(repo, "notes");
  expect(read.ok && read.page.digest, "Apply from a card names the version it shows").toBe(edited.digest);
  expect(edited.digest).not.toBe(first.digest);
  rmSync(path);
  symlinkSync("../private", path);
  expect(listPages(repo)).toMatchObject({ pages: [], invalid: [{ slug: "notes" }] });
});

test.each(JSON.parse(readFileSync(new URL("../test/fixtures/canvas-page-parts.json", import.meta.url), "utf8")) as
  { name: string; body: string; before: string; sections: Record<string, string>; after: string }[],
)("a Page splits the same here and in the Mac and iPhone apps: $name", ({ body, before, sections, after }) => {
  const parts = pageParts(body);
  expect([parts.before, parts.after]).toEqual([before, after]);
  expect(parts.options.map(({ key, body }) => [key, body])).toEqual(
    Object.entries(sections).map(([key, section]) => [key, section.replace(/^.*(?:\r?\n|$)?/, "")]));
});

test("two processes saving the same digest cannot both pass the final comparison", async () => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { checkedEnv } = await import("../scripts/e2e-kit.mjs");
  const { repo, store } = world();
  store.close();
  const made = createPage(repo, "race", { ...who, body: "original" });
  if (!made.ok) throw Error(made.message);
  const writers: ReturnType<typeof spawn>[] = [];
  const writer = (first: boolean) => {
    const code = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { DatabaseSync } from "node:sqlite";
      import { updatePage } from ${JSON.stringify(new URL("../dist/pages.js", import.meta.url).href)};
      const rename = fs.renameSync, exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (!${first} && sql.includes("BEGIN EXCLUSIVE")) process.send("waiting");
        return exec.call(this, sql);
      };
      fs.renameSync = (...args) => {
        process.send("renaming");
        if (${first}) { fs.readSync(0, Buffer.alloc(1), 0, 1, null); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
        rename(...args);
      };
      syncBuiltinESMExports();
      const save = () => updatePage(${JSON.stringify(repo)}, "race", {
        now: new Date(0), actor: "editor", rationale: "Notes", body: "${first ? "one" : "two"}",
        expectedDigest: "${made.page.digest}" });
      // The page's own wait is 100 ms, and the first writer holds it longer, as on a slow computer: ask again, as told,
      // 100 times at most. Still busy after that ends with 1, never with a loop.
      let result = save();
      for (let again = 0; !${first} && result.error === "busy" && again < 100; again++) result = save();
      process.exitCode = result.ok ? 0 : result.error === "stale" ? 2 : 1;
      process.disconnect();
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code],
      { env: checkedEnv(process.env), stdio: ["pipe", "inherit", "inherit", "ipc"] });
    writers.push(child);
    const exit = once(child, "exit");
    return { child, exit, ready: Promise.race([once(child, "message"), exit]) };
  };
  const first = writer(true);
  try {
    expect((await first.ready)[0]).toBe("renaming");
    const waits = lockWaits();
    const busy = updatePage(repo, "race", { ...who, body: "blocked" });
    expect(waits.asked()).toBe(100);
    expect(busy).toMatchObject({ ok: false, error: "busy", message: "The page is busy. Try again." });
    const other = writer(false);
    await other.ready;
    first.child.stdin!.end("1");
    expect((await first.exit)[0]).toBe(0);
    expect((await other.exit)[0]).toBe(2);
    expect(readPage(repo, "race")).toMatchObject({ page: { body: "one" } });
  } finally { for (const child of writers) child.kill("SIGKILL"); }
});

test.each(["\r", "\u2028", "\u2029"])("a line break of any kind can't slip an option past a section edit (%j)", mark => {
  const body = "## Plan\nShip it.\n\n## Option A: Now\nFast.\n";
  const [plan] = pageSections(body);
  const edit = { sectionId: plan!.sectionId, sectionDigest: plan!.sectionDigest, operation: "append" as const };
  expect(changeSection(body, { ...edit, value: `Done.${mark}## Option B: Later\nSlow.` })).toBeNull();
  expect(changeSection(body, { ...edit, value: `One.${mark}Two.` })).toBe("## Plan\nShip it.\n\nOne.\nTwo.\n## Option A: Now\nFast.\n");
  // One already in the file is a section of its own, as the Page shows it.
  expect(pageSections(`Intro${mark}## Option B: Later${mark}Slow.`).map(s => s.path)).toEqual([["Option B: Later"]]);
});

test.each([
  ["a list at the margin", "toolroll: page/v1\ntitle: Plan # ours\nlinks:\n- notes\nteam: web\n"],
  ["a key with no value", "toolroll: page/v1\ntitle: Plan # ours\n? rationale\nteam: web\n"],
  ["one line", "{ toolroll: page/v1, title: Plan, team: web, rationale }\n"],
])("a header written by hand with %s can still be edited", (_what, header) => {
  const { repo, store } = world();
  store.close();
  const made = createPage(repo, "plan", { ...who, body: "One" });
  if (!made.ok) throw Error(made.message);
  const file = join(repo, "docs/pages/plan.md");
  writeFileSync(file, "---\n" + header + "---\nOne\n");
  expect(createPage(repo, "other", who).ok).toBe(true);
  expect(linkPage(repo, "plan", "other", who)).toMatchObject({ ok: true, added: true });
  expect(updatePage(repo, "plan", { ...who, body: "Two\n" })).toMatchObject({ ok: true, page: { body: "Two\n",
    frontmatter: { title: "Plan", updated_by: who.actor, links: expect.arrayContaining(["other"]) } } });
  expect(readFileSync(file, "utf8")).toMatch(/team: web/);
});

test("a save refused because the file just changed never uses up Undo", () => {
  const { repo, store } = world();
  store.close();
  const made = createPage(repo, "plan", { ...who, body: "One" });
  if (!made.ok) throw Error(made.message);
  const file = join(repo, "docs/pages/plan.md");
  let checks = 0, prepared = 0;
  const saved = updatePage(repo, "plan", { ...who, body: "Two", prepare: () => { prepared++; return () => {}; },
    // Another app saves after Toolroll read the file, just before it is replaced.
    allowed: () => { if (++checks === 2) writeFileSync(file, readFileSync(file, "utf8") + "Theirs"); return true; } });
  expect(saved).toMatchObject({ ok: false, error: "stale" });
  expect(prepared).toBe(0);
  expect(readFileSync(file, "utf8")).toContain("Theirs");
});
