import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  createPage, linkPage, listPages, pageBacklinks, pageSlugProblem, parseWikiLinks, readPage, resolvePageDataBinding,
  resolvePageLinks, roadmapItemBacklinks, updatePage, type PageDataSource,
} from "./pages.js";
import { libraryActor } from "./library/access.js";
import { indexLibrary } from "./library/indexer.js";
import { libraryList } from "./library/search.js";
import { createRoadmapItem } from "./roadmap.js";
import { openStore } from "./store.js";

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
const access = { person: "alex", repos: null, includeUnscoped: true, canEdit: false };
const personCtx = () => ({ actor: { person: "alex", agent: null }, createdVia: "console" as const, provenance: "person" as const,
  repos: null, includeUnscoped: true, role: "approver" as const, now: T0 });

describe("git-file Pages store", () => {
  test("creates every starter genre as docs/pages/<slug>.md with page/v1 frontmatter, reads, edits and lists", () => {
    const { repo } = world();
    for (const genre of ["note", "spec", "roadmap", "user-journey", "ab-decision", "deck"]) {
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
    expect(listPages(repo).pages.map(p => p.slug)).toHaveLength(6);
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

describe("wiki-links, backlinks and live roadmap links", () => {
  test("parses page links, [[rm-N]] and [[roadmap:...]] embeds", () => {
    expect(parseWikiLinks("See [[alpha]], [[beta|B]], [[rm-12]], [[roadmap:board=global view=list]] and [[../x]]")).toEqual([
      { kind: "page", target: "alpha", label: null },
      { kind: "page", target: "beta", label: "B" },
      { kind: "roadmap-item", target: "rm-12", label: null },
      { kind: "roadmap-embed", board: "global", view: "list" },
    ]);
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
    const tasks = resolvePageDataBinding(store, { source: "tasks_runs", project: repo }, scope);
    expect("rows" in tasks && tasks.rows.map(r => r["title"])).toEqual(["Adjust spacing"]);
    expect(resolvePageDataBinding(store, { source: "tasks_runs", project: "/elsewhere" }, { ...scope, repos: [repo] })).toMatchObject({ ok: false, status: 404 });
    expect(resolvePageDataBinding(store, { source: "secrets" as PageDataSource }, scope)).toMatchObject({ ok: false, status: 400 });
  });
});

describe("Library indexing", () => {
  test("indexes docs/pages as page and deck kinds, searchable, and hides a page once its file goes", () => {
    const { base, repo, store } = world();
    createPage(repo, "notes", { ...who, body: "Quarterly zephyr notes\n" });
    createPage(repo, "pitch", { ...who, genre: "deck", title: "Pitch deck" });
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
