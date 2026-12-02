/** Flexible threads' own repositories (`git-workspace.ts`). */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flexibleKeepRef, flexibleThread, prepareFlexibleThread, removeFlexibleThread } from "./git-workspace.js";
import { run, type ExecResult } from "../exec.js";
import { objectsInventory, tgit, threadWorld, type ThreadWorld } from "../../test/flexible-thread-world.js";

vi.mock("./guards.js", async orig => ({ ...await orig<typeof import("./guards.js")>(), flexibleAvailable: () => true }));

const NOW = new Date("2026-11-14T12:00:00.000Z");
let world: ThreadWorld;
beforeEach(() => { world = threadWorld(); });
afterEach(() => { world.store.close(); rmSync(world.dir, { recursive: true, force: true }); });

async function made(base = "HEAD") {
  const t = await prepareFlexibleThread(world.store, { repo: world.project, base, by: "alex", now: NOW });
  if (!t.ok) throw new Error(t.message); return t;
}

describe("a thread's own repository", () => {
  test("isolated branch at base, own object store, keep-ref GC survival, setup errors, removal CAS & write-once", async () => {
    const refsBefore = tgit(world.project, "for-each-ref", "--format=%(refname) %(objectname)");
    const { thread, paths } = await made("release");
    expect(thread).toMatchObject({ repo: world.project, baseSha: world.first, keepRef: flexibleKeepRef(thread.id), folder: paths.folder, state: "ready", createdBy: "alex" });
    expect(paths.folder).toBe(join(world.state, "threads", thread.id));
    expect(readFileSync(join(paths.repo, ".git", "objects", "info", "alternates"), "utf8")).toBe(`${world.objects}\n`);
    expect(existsSync(join(paths.repo, ".git", "commondir"))).toBe(false);
    expect(tgit(paths.repo, "symbolic-ref", "HEAD")).toBe(`refs/heads/toolroll/code-${thread.id}`);
    expect(tgit(paths.repo, "rev-parse", "HEAD")).toBe(world.first);
    expect(tgit(paths.repo, "status", "--porcelain")).toBe("");
    expect(existsSync(join(paths.repo, "README.md")) && !existsSync(join(paths.repo, "app.js"))).toBe(true);
    expect(tgit(paths.repo, "remote")).toBe("");
    expect(readFileSync(join(paths.repo, ".git", "config"), "utf8")).not.toMatch(/\[remote|url\s*=|insteadOf|hooksPath|fsmonitor/i);
    expect(existsSync(join(paths.repo, ".git", "hooks")) && tgit(paths.repo, "rev-parse", "--git-path", "hooks").endsWith("hooks")).toBe(true);
    expect(tgit(world.project, "for-each-ref", "--format=%(refname) %(objectname)")).toBe([refsBefore, `${flexibleKeepRef(thread.id)} ${world.first}`].sort().join("\n"));
    expect(world.store.handle.prepare("SELECT action, outcome FROM action_ledger WHERE action LIKE 'flexible thread%'").all().map(r => ({ ...r }))).toEqual([{ action: "flexible thread repository made", outcome: "ready" }]);

    const headThread = await made(), before = objectsInventory(world.objects);
    writeFileSync(join(headThread.paths.repo, "new.txt"), "thread work\n"); tgit(headThread.paths.repo, "add", "new.txt"); tgit(headThread.paths.repo, "commit", "-qm", "thread work");
    tgit(headThread.paths.repo, "gc", "-q", "--prune=now"); tgit(headThread.paths.repo, "repack", "-a", "-d", "-q");
    expect(tgit(headThread.paths.repo, "log", "--format=%s")).toBe("thread work\nsecond\nfirst");
    expect(objectsInventory(world.objects)).toEqual(before);
    expect(() => tgit(world.project, "cat-file", "-e", tgit(headThread.paths.repo, "rev-parse", "HEAD"))).toThrow();

    expect(await removeFlexibleThread(world.store, { id: thread.id, by: "alex", now: NOW })).toEqual({ ok: true, keepRef: "removed" });
    expect(await removeFlexibleThread(world.store, { id: headThread.thread.id, by: "alex", now: NOW })).toEqual({ ok: true, keepRef: "removed" });
    expect(existsSync(paths.folder)).toBe(false); expect(tgit(world.project, "for-each-ref", "refs/toolroll")).toBe("");
    expect(flexibleThread(world.store, thread.id)).toMatchObject({ state: "removed", endedAt: NOW.toISOString() });
    expect(await removeFlexibleThread(world.store, { id: thread.id, by: "alex", now: NOW })).toMatchObject({ ok: false, reason: "thread-not-ready" });
    const two = await made();
    tgit(world.project, "update-ref", flexibleKeepRef(two.thread.id), world.first);
    expect(await removeFlexibleThread(world.store, { id: two.thread.id, by: "alex", now: NOW })).toEqual({ ok: true, keepRef: "moved" });
    expect(tgit(world.project, "rev-parse", flexibleKeepRef(two.thread.id))).toBe(world.first);

    const three = await made();
    for (const sql of ["UPDATE flexible_thread SET repo = '/elsewhere' WHERE id = ?", "UPDATE flexible_thread SET folder = '/elsewhere' WHERE id = ?", "UPDATE flexible_thread SET base_sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' WHERE id = ?", "UPDATE flexible_thread SET state = 'preparing' WHERE id = ?"]) {
      expect(() => world.store.handle.prepare(sql).run(three.thread.id), sql).toThrow(/written once/);
    }
    expect(() => world.store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES ('x', 'r', 'aa', 'k', 'f', 'a', 'b', 'ready')").run()).toThrow();
  });

  test("the keep-ref holds the base when the branch is deleted and pruned; unreadable config & mid-setup failure clean up", async () => {
    const feature = (name: string) => {
      tgit(world.project, "checkout", "-q", "-b", name); writeFileSync(join(world.project, `${name}.txt`), `${name}\n`);
      tgit(world.project, "add", `${name}.txt`); tgit(world.project, "commit", "-qm", name);
      const sha = tgit(world.project, "rev-parse", "HEAD"); tgit(world.project, "checkout", "-q", "main"); return sha;
    };
    const kept = feature("kept"), lost = feature("lost"), one = await made("kept"), two = await made("lost");
    tgit(world.project, "update-ref", "-d", flexibleKeepRef(two.thread.id));
    tgit(world.project, "branch", "-D", "kept", "lost"); tgit(world.project, "reflog", "expire", "--expire=now", "--all"); tgit(world.project, "gc", "-q", "--prune=now");
    expect(tgit(world.project, "cat-file", "-t", kept)).toBe("commit"); expect(tgit(one.paths.repo, "rev-parse", "HEAD^{tree}")).toMatch(/^[0-9a-f]{40}$/);
    expect(() => tgit(world.project, "cat-file", "-e", lost)).toThrow(); expect(() => tgit(two.paths.repo, "cat-file", "-e", "HEAD^{tree}")).toThrow();

    const w2 = threadWorld();
    try {
      const unreadable = async (file: string, args: readonly string[], options?: Parameters<typeof run>[2]): Promise<ExecResult> =>
        args.includes("--show-scope") ? { code: 128, stdout: "", stderr: "fatal: bad config line 1 \u001b[31mred\u202e\nsecond line\n", timedOut: false, notFound: false } : run(file, args, options);
      const r1 = await prepareFlexibleThread(w2.store, { repo: w2.project, base: "HEAD", by: "alex", now: NOW, runner: unreadable });
      expect(r1).toMatchObject({ ok: false, reason: "repository-unusable" });
      if (!r1.ok) { expect(r1.message).toContain("its git config couldn't be read: "); expect(r1.message).toContain("fatal: bad config line 1 [31mred)"); expect(r1.message).not.toMatch(/[\u0000-\u001f\u202e]|second line/); }
      expect(w2.store.handle.prepare("SELECT COUNT(*) AS n FROM flexible_thread").get()!["n"]).toBe(0);

      const failing = async (file: string, args: readonly string[], options?: Parameters<typeof run>[2]): Promise<ExecResult> =>
        args.includes("reset") ? { code: 1, stdout: "", stderr: "simulated", timedOut: false, notFound: false } : run(file, args, options);
      const r2 = await prepareFlexibleThread(w2.store, { repo: w2.project, base: "HEAD", by: "alex", now: NOW, runner: failing });
      expect(r2).toMatchObject({ ok: false, reason: "setup-failed" });
      const row = w2.store.handle.prepare("SELECT * FROM flexible_thread").get()!;
      expect(row["state"]).toBe("failed"); expect(existsSync(String(row["folder"]))).toBe(false); expect(tgit(w2.project, "for-each-ref", "refs/toolroll")).toBe("");
    } finally { w2.store.close(); rmSync(w2.dir, { recursive: true, force: true }); }
  }, 30_000);

  test.each([
    ["unknown project", (w: ThreadWorld) => ({ repo: join(w.dir, "projects", "unknown"), base: "HEAD" }), "not-a-project"],
    ["option base", (w: ThreadWorld) => ({ repo: w.project, base: "--output=/tmp/x" }), "base-unknown"],
    ["missing base", (w: ThreadWorld) => ({ repo: w.project, base: "no-such-branch" }), "base-unknown"],
    ["range base", (w: ThreadWorld) => ({ repo: w.project, base: "main..release" }), "base-unknown"],
  ])("refused input: %s", async (_n, input, reason) => {
    expect(await prepareFlexibleThread(world.store, { ...input(world), by: "alex", now: NOW })).toMatchObject({ ok: false, reason });
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM flexible_thread").get()!["n"]).toBe(0);
  });

  test.each([
    ["partial clone", (w: ThreadWorld) => tgit(w.project, "config", "extensions.partialClone", "origin")],
    ["promisor remote", (w: ThreadWorld) => { tgit(w.project, "config", "remote.origin.url", "https://example.invalid/x.git"); tgit(w.project, "config", "remote.origin.promisor", "true"); }],
    ["alternates", (w: ThreadWorld) => writeFileSync(join(w.objects, "info", "alternates"), `${join(w.dir, "elsewhere")}\n`)],
    ["linked .git", (w: ThreadWorld) => { renameSync(join(w.project, ".git"), join(w.dir, "moved.git")); symlinkSync(join(w.dir, "moved.git"), join(w.project, ".git")); }],
    ["sshCommand", (w: ThreadWorld) => tgit(w.project, "config", "core.sshCommand", "touch /tmp/pwned")],
  ])("refused host repo, nothing made: %s", async (_n, spoil) => {
    spoil(world);
    expect(await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW })).toMatchObject({ ok: false, reason: expect.stringMatching(/^(repository-unusable|base-unknown)$/) });
    expect(existsSync(join(world.state, "threads")) ? readdirSync(join(world.state, "threads")) : []).toEqual([]);
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM flexible_thread WHERE state IN ('preparing', 'ready')").get()!["n"]).toBe(0);
  });
});
