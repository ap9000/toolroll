import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { LEAD_TOOLS, type LeadToolContext } from "./lead-tools.js";
import { openStore, type Store } from "./store.js";
import { verifyApproverStanding } from "./principal.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function temp(name: string) { const d = realpathSync(mkdtempSync(join(tmpdir(), "pages-lead-" + name + "-"))); dirs.push(d); return d; }

test("Lead page tools list, create, read, write and link Pages, recording the Lead and its rationale", () => {
  const store: Store = openStore(join(temp("db"), "state.db"));
  const repo = temp("repo"), other = temp("other");
  const now = new Date("2026-12-21T11:00:00.000Z");
  store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES (?, 'hash', ?, 'approver')").run("alex", now.toISOString());
  store.upsertProject(repo, "repo", now);
  store.upsertProject(other, "other", now);
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo, other]);
  if (!verified.ok) throw new Error(verified.reason);
  const ctx = { store, who: verified.who, now, step: 1, readDecisions: new Map(), draft: () => null } as unknown as LeadToolContext;
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = LEAD_TOOLS.find(t => t.name === name);
    if (!tool) throw new Error("Missing lead tool " + name);
    const parsed = tool.read(ctx, args);
    if (!parsed.ok) return { ok: false as const, message: parsed.issues.map(i => i.line).join("; ") };
    return tool.handle(ctx, parsed.value);
  };

  expect(call("page_list", {})).toMatchObject({ ok: false });
  expect(call("page_create", { repo: "r1", slug: "spec-a", genre: "spec", title: "Spec A" })).toMatchObject({ ok: false });
  expect(call("page_create", { repo: "r1", slug: "../x", rationale: "bad" })).toMatchObject({ ok: false });
  expect(call("page_create", { repo: "r9", slug: "spec-a", rationale: "bad repo" })).toMatchObject({ ok: false });
  const made = call("page_create", { repo: "r1", slug: "spec-a", genre: "spec", title: "Spec A", rationale: "draft the spec" });
  expect(made.ok, JSON.stringify(made)).toBe(true);
  expect(readFileSync(join(repo, "docs", "pages", "spec-a.md"), "utf8")).toContain('updated_by: "lead for alex"');
  expect(call("page_create", { repo: "r1", slug: "notes", body: "See [[spec-a]]\n", rationale: "notes" }).ok).toBe(true);
  expect(call("page_link", { repo: "r1", slug: "spec-a", target: "notes", rationale: "relate" })).toMatchObject({ ok: true, body: { added: true } });
  const written = call("page_write", { repo: "r1", slug: "notes", status: "active", rationale: "reviewed" });
  expect(written.ok, JSON.stringify(written)).toBe(true);
  const read = call("page_read", { repo: "r1", slug: "spec-a" });
  expect(read.ok, JSON.stringify(read)).toBe(true);
  if (read.ok) {
    const body = read.body as { page: { frontmatter: { links: string[] } }; backlinks: { slug: string }[] };
    expect(body.page.frontmatter.links).toEqual(["notes"]);
    expect(body.backlinks.map(b => b.slug)).toEqual(["notes"]);
  }
  const list = call("page_list", { repo: "r1" });
  expect(list.ok && (list.body as { pages: unknown[] }).pages).toHaveLength(2);
  const elsewhere = call("page_list", { repo: "r2" });
  expect(elsewhere.ok && (elsewhere.body as { pages: unknown[] }).pages).toHaveLength(0);
});

test("Lead page tools attach Pages to a Direct Chat thread and a task, list by each, and choose an A/B/C option", () => {
  const store: Store = openStore(join(temp("db2"), "state.db"));
  const repo = temp("repo2");
  const now = new Date("2026-12-21T11:00:00.000Z"), thread = "d".repeat(32);
  store.handle.prepare("INSERT INTO approver (name, credential_hash, added_at, role) VALUES (?, 'hash', ?, 'approver')").run("alex", now.toISOString());
  store.upsertProject(repo, "repo", now);
  const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [repo]);
  if (!verified.ok) throw new Error(verified.reason);
  const ctx = { store, who: verified.who, now, step: 1, readDecisions: new Map(), draft: () => null } as unknown as LeadToolContext;
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = LEAD_TOOLS.find(t => t.name === name);
    if (!tool) throw new Error("Missing lead tool " + name);
    const parsed = tool.read(ctx, args);
    if (!parsed.ok) return { ok: false as const, message: parsed.issues.map(i => i.line).join("; ") };
    return tool.handle(ctx, parsed.value);
  };
  const body = "# UX\n\n## Option A: Drawer\n\n## Option B: Sheet\n\n## Option C: Focus\n";
  expect(call("page_create", { repo: "r1", slug: "ux", genre: "ab-decision", body, thread_id: thread, rationale: "plan" }).ok).toBe(true);
  expect(call("page_create", { repo: "r1", slug: "plain", rationale: "plain" }).ok).toBe(true);
  expect(call("page_attach", { repo: "r1", slug: "ux", task_id: "t-4", rationale: "task" })).toMatchObject({ ok: true, body: { changed: true } });
  expect(call("page_attach", { repo: "r1", slug: "ux", task_id: "t-4", rationale: "again" })).toMatchObject({ ok: true, body: { changed: false } });
  expect(call("page_attach", { repo: "r1", slug: "ux", thread_id: "bad", rationale: "bad" })).toMatchObject({ ok: false });
  const byThread = call("page_list", { repo: "r1", thread_id: thread });
  expect(byThread.ok && (byThread.body as { pages: { slug: string }[] }).pages.map(p => p.slug)).toEqual(["ux"]);
  const byTask = call("page_list", { repo: "r1", task_id: "t-4" });
  expect(byTask.ok && (byTask.body as { pages: { slug: string }[] }).pages.map(p => p.slug)).toEqual(["ux"]);
  expect(call("page_write", { repo: "r1", slug: "ux", chosen_option: "C", rationale: "pick C" }).ok).toBe(true);
  const read = call("page_read", { repo: "r1", slug: "ux" });
  expect(read.ok, JSON.stringify(read)).toBe(true);
  if (read.ok) {
    const b = read.body as { page: { frontmatter: { chosen_option: string } }; options: { key: string }[]; returns: { kind: string; id: string }[] };
    expect(b.page.frontmatter.chosen_option).toBe("C");
    expect(b.options.map(o => o.key)).toEqual(["A", "B", "C"]);
    expect(b.returns.map(r => [r.kind, r.id])).toEqual([["thread", thread], ["task", "t-4"]]);
  }
  expect(call("page_attach", { repo: "r1", slug: "ux", thread_id: thread, detach: true, rationale: "detach" })).toMatchObject({ ok: true, body: { changed: true } });
  const none = call("page_list", { repo: "r1", thread_id: thread });
  expect(none.ok && (none.body as { pages: unknown[] }).pages).toHaveLength(0);
});
