import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createPage, updatePage } from "../../pages.js";
import { stageVersion } from "./read.js";
import { clearPageDrafts, draftKey, readPageDraft, startPageDrafts } from "./page-drafts.js";

test("a historical draft keeps the current save base and cannot replace unsaved work", ({ onTestFinished }) => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "page-restore-")));
  onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
  const current = createPage(repo, "receipt", { title: "Receipt", actor: "Test", rationale: "Start", now: new Date(0), body: "Local" });
  if (!current.ok) throw Error(current.message);
  const { page } = current;
  const file = join(repo, page.path), original = readFileSync(file, "utf8");
  const ref = "first", body = "## Option A\nTotal\n## Option B\nDetails\n";
  const version = { state: "version", ref, title: "Totals", body } as const;
  const detail = { canEdit: true, draftScope: "reader", project: { id: "shop", name: "Shop" }, page };
  const data: Record<string, string> = {};
  vi.stubGlobal("sessionStorage", Object.assign(data, {
    getItem: (key: string) => data[key] ?? null,
    setItem: (key: string, value: string) => { data[key] = value; },
    removeItem: (key: string) => { delete data[key]; },
  }));
  try {
    startPageDrafts("session");
    const key = draftKey("reader", "shop", page.slug);
    expect(() => stageVersion({ ...detail, canEdit: false }, ref, version)).toThrow();
    expect(() => stageVersion(detail, "other", version)).toThrow();
    expect(readPageDraft(key)).toBeNull();
    stageVersion(detail, ref, version);
    expect(() => stageVersion(detail, ref, { ...version, body: "Different" })).toThrow();
    const draft = readPageDraft(key);
    expect(draft).toMatchObject({ title: "Totals", body, slug: page.slug, digest: page.digest, idempotencyKey: expect.any(String) });
    expect(readFileSync(file, "utf8")).toBe(original);
    writeFileSync(file, original + "Concurrent edit");
    expect(updatePage(repo, page.slug, { expectedDigest: draft.digest, title: draft.title, body: draft.body,
      actor: "Test", rationale: "Edit", now: new Date(1) })).toMatchObject({ ok: false, error: "stale" });
    expect(readFileSync(file, "utf8")).toBe(original + "Concurrent edit");
  } finally { clearPageDrafts(); vi.unstubAllGlobals(); }
});
