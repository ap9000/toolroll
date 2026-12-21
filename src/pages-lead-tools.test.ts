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
