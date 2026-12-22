import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  attachPage, createPage, linkPage, listPages, pageBacklinks, pageBase, pageOptions, pageReturns, pageSlugProblem, parseWikiLinks, readPage, resolvePageDataBinding,
  resolvePageLinks, roadmapItemBacklinks, updatePage, type PageDataSource,
} from "./pages.js";
import { gitIn } from "../test/warm-pool.js";
import { applyLine, pageParts } from "./contracts/canvas-page.js";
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
      { kind: "task", id: "t-7", href: "/tasks/t-7", title: "Build the drawer", visible: true },
      { kind: "task", id: "t-8", href: "/tasks/t-8", title: null, visible: false },
      { kind: "task", id: "t-missing", href: "/tasks/t-missing", title: null, visible: false },
    ]);
    expect(pageReturns(store, repo, made.page, "alex", true)[3]).toMatchObject({ id: "t-8", title: "No project yet", visible: true });
  });
});

test.each(["committed", "subfolder", "uncommitted", "unborn", "no git", "symlink", "oversized"])("Page at HEAD — %s", async mode => {
  const { repo, store } = world();
  store.close();
  const project = mode === "subfolder" ? join(repo, "packages", "site [one]") : repo;
  mkdirSync(project, { recursive: true });
  if (mode === "no git") rmSync(join(repo, ".git"), { recursive: true });
  else gitIn(repo, "init", "-q", "-b", "main");
  const path = join(project, "docs", "pages", "notes.md");
  createPage(project, "notes", { ...who, body: "Original\n" });
  if (mode === "symlink") {
    rmSync(path);
    symlinkSync("../../README.md", path);
  }
  if (mode === "oversized") writeFileSync(path, "x".repeat(256 * 1024 + 1));
  if (mode !== "no git" && mode !== "unborn") {
    if (mode !== "uncommitted") gitIn(repo, "add", ".");
    gitIn(repo, "commit", "-qm", "Save notes", "--allow-empty");
  }
  rmSync(path);
  createPage(project, "notes", { ...who, body: "Local edit\n" });
  const base = await pageBase(project, "notes");
  if (mode === "committed" || mode === "subfolder") {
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
