/**
 * Attack: change a release while the plane reads its commits. They are read before the seal's transaction, so anything
 * that is different by the time it opens, or a reading that didn't finish, must never approve (release-auto.ts sealAutoGreen).
 */
import { renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { holdApprovalForCi, sealAutoGreen, setReleaseApproval } from "../../src/release-auto.js";
import { releaseAuthorityOfTask, revokeRelease } from "../../src/store.js";
import { EVIDENCE, type ReleaseFixture } from "../release-fixture.js";
import { LATER, authorize, basis, check, digestOf, green, open, receiptOf, seal } from "../auto-approve-world.js";

/** Do `change` once, after the commits were read and just before the seal's transaction opens. */
function justBeforeTheSave(f: ReleaseFixture, change: () => void): { changed: () => boolean } {
  const db = f.store.handle, exec = db.exec.bind(db);
  let done = false;
  vi.spyOn(db, "exec").mockImplementation(sql => {
    if (!done && sql.startsWith("BEGIN IMMEDIATE")) { done = true; change(); }
    exec(sql);
  });
  return { changed: () => done };
}
/** A checked release with a change of its own, ready to approve itself. */
function ready() {
  const f = open({ intermediate: { "docs/first.md": "First.\n" }, candidate: { "src/added.js": "export const added = 1;\n" } });
  expect(f.approved).not.toBe(f.base);
  expect(authorize(f)).toMatchObject({ ok: true });
  return { f, run: check(f) };
}
const nothingApproved = (f: ReleaseFixture) => {
  expect(basis(f)).toBeNull();
  expect(releaseAuthorityOfTask(f.store, f.taskId)?.authority ?? null).toBeNull();
};

describe("what changes between reading the commits and saving the approval", () => {
  test("nothing changed: it approves", () => {
    const { f, run } = ready(), between = justBeforeTheSave(f, () => {});
    expect(seal(f, run)).toMatchObject({ ok: true });
    expect(between.changed()).toBe(true);
    expect(basis(f)).toBe("auto-green");
  });

  test.each([
    ["the build's commit", (f: ReleaseFixture, run: number) => f.store.handle.prepare("UPDATE run SET head_revision = ? WHERE id = ?").run(f.base, run)],
    ["the release's commit", (f: ReleaseFixture) => f.store.handle.prepare("UPDATE task_scope SET candidate = ? WHERE task_id = ?").run(f.base, f.taskId)],
  ] as const)("%s changed: it doesn't approve", (_name, change) => {
    const { f, run } = ready(), between = justBeforeTheSave(f, () => { expect(change(f, run).changes).toBe(1); });
    expect(seal(f, run)).toMatchObject({ ok: false });
    expect(between.changed()).toBe(true);
    nothingApproved(f);
  });

  test("the commit it is compared with changed, everything else in order: what was read doesn't count", () => {
    const { f, run } = ready(), other = f.git("rev-parse", `${f.approved}^`);
    expect(other).not.toBe(f.base);
    const between = justBeforeTheSave(f, () => {
      setReleaseApproval(f.store, f.repo, false, "alex", LATER);
      setReleaseApproval(f.store, f.repo, true, "alex", LATER);
      expect(authorize(f, other)).toMatchObject({ ok: true, already: false });
    });
    expect(seal(f, run)).toMatchObject({ ok: false, why: "the release changed while its commits were being read, so a person decides" });
    expect(between.changed()).toBe(true);
    nothingApproved(f);
  });

  test("the release stopped by a person: it doesn't approve", () => {
    const { f, run } = ready(), between = justBeforeTheSave(f, () => {
      expect(seal(f, run)).toMatchObject({ ok: true });
      expect(revokeRelease(f.store, releaseAuthorityOfTask(f.store, f.taskId)!.authority.id, "alex", LATER)).toMatchObject({ ok: true });
    });
    expect(seal(f, run)).toMatchObject({ ok: false, why: expect.stringContaining("was stopped before") });
    expect(between.changed()).toBe(true);
    expect(basis(f)).toBeNull();
    expect(releaseAuthorityOfTask(f.store, f.taskId)!.authority.state).toBe("revoked");
  });

  test("the setting switched off: it doesn't approve", () => {
    const { f, run } = ready(), between = justBeforeTheSave(f, () => setReleaseApproval(f.store, f.repo, false, "alex", LATER));
    expect(seal(f, run)).toMatchObject({ ok: false, why: "this project's releases aren't approved automatically" });
    expect(between.changed()).toBe(true);
    nothingApproved(f);
  });

  test("the release's CI put on hold: it doesn't approve", () => {
    const { f, run } = ready(), between = justBeforeTheSave(f, () => holdApprovalForCi(f.store, { taskId: f.taskId, candidate: f.approved, now: LATER }));
    expect(seal(f, run)).toMatchObject({ ok: false, why: expect.stringContaining("put on hold") });
    expect(between.changed()).toBe(true);
    nothingApproved(f);
  });

  test("GitHub's reading of the checks went stale while the commits were read: it doesn't approve", () => {
    const { f, run } = ready();
    // Fresh by a hair when the seal starts; the reading of the commits takes longer than that.
    const observed = new Date(LATER.getTime() - 5 * 60_000 + 1);
    expect(seal(f, run, green(f.approved, observed))).toMatchObject({ ok: false, why: expect.stringContaining("isn't fresh") });
    nothingApproved(f);
  });
});

describe("a reading that didn't finish", () => {
  test("the project's Git objects can't be read: it doesn't approve", () => {
    const { f, run } = ready(), objects = join(f.repo, ".git", "objects");
    // Read with git there, so only the commits are missing when it approves.
    const digest = digestOf(f), receipt = receiptOf(f);
    renameSync(objects, `${objects}-away`);
    try {
      expect(sealAutoGreen(f.store, { taskId: f.taskId, digest, candidate: f.approved, run, receipt, ci: green(f.approved), evidenceRoot: EVIDENCE(f), now: LATER, mainUpToDate: true }))
        .toMatchObject({ ok: false, why: expect.stringContaining("can't be read") });
    } finally { renameSync(`${objects}-away`, objects); }
    nothingApproved(f);
  });

  test("the reading throws halfway: it doesn't approve, and the check's own approval is taken back", () => {
    const { f, run } = ready();
    expect(basis(f)).toBe("auto-check");
    // The changed file can't be turned into text, after the tests' imports were read and while the change is judged.
    const text = Reflect.get(Buffer.prototype, "toString") as (...args: unknown[]) => string;
    let thrown = 0;
    const spy = vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (this: Buffer, ...args: unknown[]) {
      if (args[0] === "utf8" && new Error().stack!.includes("storeRewriteProblem")) { thrown++; throw new Error("out of memory"); }
      return text.apply(this, args);
    });
    try {
      expect(seal(f, run)).toMatchObject({ ok: false, why: "the candidate's change couldn't be read, so a person decides" });
    } finally { spy.mockRestore(); }
    expect(thrown).toBe(1);
    nothingApproved(f);
  });
});
