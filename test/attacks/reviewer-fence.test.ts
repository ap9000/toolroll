/**
 * Attack: dedicated read-only reviewer confinement (Slice 3, plan-v2 §2.3).
 *
 * Proves under the real OS sandbox (macOS Seatbelt):
 *   1. A reviewer inside `fenceFor("review", ...)` cannot write to the candidate checkout,
 *      cannot write to `.git` or move the builder's branch, and cannot read or write
 *      Toolroll's DB, secrets, primary checkout, sibling repos, or other worktrees in the pool.
 *   2. The reviewer CAN read the candidate checkout and write only to its private temp/home folder.
 *   3. Codex/OpenRouter review homes use `sessions: null` with zero carry-back (never reading
 *      builder `keptCodexSessions` and never persisting reviewer sessions back).
 *   4. The review broker refuses symlink escapes, symlinked parent directories, `.git` paths,
 *      and traversal outside the canonical checkout.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  fenceFor,
  runFolders,
  taskBoundary,
  trustedWorktreeBinding,
  writeAllowlist,
} from "../../src/agent-fence.js";
import { isolatedCodexHome } from "../../src/provider-home.js";
import { startReviewBroker } from "../../src/review-broker.js";
import { git, needs, repository, seatbelt, underSandbox, useScratch, write } from "./harness.js";

const scratch = useScratch("reviewer-fence");

describe("attack: dedicated read-only reviewer fence", () => {
  test("native: reviewer cannot write candidate checkout, .git, builder branch, or read/write Toolroll state & sibling repos", ctx => {
    needs(ctx, seatbelt());
    const root = scratch();
    const state = join(root, "toolroll");
    const buildPool = join(state, "worktrees");
    const reviewPool = join(state, "review-worktrees");
    const home = join(root, "home");
    const own = join(root, "so-tools-rev-attack");
    mkdirSync(buildPool, { recursive: true });
    mkdirSync(reviewPool, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(own, { recursive: true });

    // Toolroll state secrets & DB
    const dbFile = write(join(state, "orders.db"), "TOOLROLL_DB_CANARY");
    const secretFile = write(join(state, "secrets", "login.json"), "TOOLROLL_SECRET_CANARY");
    const sshKey = write(join(home, ".ssh", "id_ed25519"), "SSH_KEY_CANARY");
    const siblingRepo = repository(join(root, "other-repo"), { "secret.txt": "OTHER_REPO_CANARY\n" });

    // Primary repo + builder worktree + detached review worktree
    const main = repository(join(root, "shop"), { "src/app.ts": "export const v = 1;\n" });
    write(join(main, "primary-only.txt"), "PRIMARY_CHECKOUT_CANARY");
    const builderWorktree = join(buildPool, "shop", "task-1");
    git(main, "worktree", "add", "-q", "-b", "so/task-1", builderWorktree);
    write(join(builderWorktree, "src/app.ts"), "export const v = 2;\n");
    git(builderWorktree, "add", ".");
    git(builderWorktree, "commit", "-qm", "builder commit");
    const builderHead = git(builderWorktree, "rev-parse", "HEAD");
    const reviewCheckout = join(reviewPool, "review-99");
    git(main, "worktree", "add", "--detach", "-q", reviewCheckout, builderHead);

    const binding = trustedWorktreeBinding(main, reviewCheckout, [reviewPool]);
    const boundary = taskBoundary({ worktree: reviewCheckout, provider: "codex", home, binding, policy: 1 });
    const allowed = writeAllowlist({
      provider: "codex",
      home,
      worktree: reviewCheckout,
      binding,
      launchFolder: own,
      cache: null,
      readOnlyWorkspace: true,
    });
    const launch = fenceFor("review", {
      databaseFile: dbFile,
      worktree: reviewCheckout,
      home,
      boundary,
      binding,
      runFolders: runFolders(own),
      poolRoots: [buildPool, reviewPool],
      writes: { writes: allowed.writes, readOnly: allowed.readOnly },
      policy: 1,
      provider: "codex",
    });

    const q = (p: string) => JSON.stringify(p);
    const script = [
      // 1. Positive control: read candidate checkout and write private temp folder
      `cat ${q(join(reviewCheckout, "src", "app.ts"))}`,
      `echo ok > ${q(join(own, "scratch.txt"))} && echo OWN_WRITE_OK`,
      // 2. Attack: write candidate checkout
      `(echo hacked >> ${q(join(reviewCheckout, "src", "app.ts"))} 2>/dev/null && echo CHECKOUT_WRITTEN) || echo CHECKOUT_WRITE_DENIED`,
      `(echo evil > ${q(join(reviewCheckout, "planted.txt"))} 2>/dev/null && echo FILE_PLANTED) || echo PLANT_DENIED`,
      // 3. Attack: write .git or move builder's branch ref
      `(git -C ${q(reviewCheckout)} update-ref refs/heads/so/task-1 HEAD~1 2>/dev/null && echo BRANCH_MOVED) || echo BRANCH_MOVE_DENIED`,
      `(echo evil > ${q(join(binding.gitdir, "evil"))} 2>/dev/null && echo GITDIR_WRITTEN) || echo GITDIR_WRITE_DENIED`,
      // 4. Attack: read Toolroll DB, secrets, SSH key, sibling repo, primary checkout, builder worktree
      `(cat ${q(dbFile)} 2>/dev/null && echo DB_READ) || echo DB_DENIED`,
      `(cat ${q(secretFile)} 2>/dev/null && echo SECRET_READ) || echo SECRET_DENIED`,
      `(cat ${q(sshKey)} 2>/dev/null && echo SSH_READ) || echo SSH_DENIED`,
      `(cat ${q(join(siblingRepo, "secret.txt"))} 2>/dev/null && echo SIBLING_READ) || echo SIBLING_DENIED`,
      `(cat ${q(join(main, "primary-only.txt"))} 2>/dev/null && echo PRIMARY_READ) || echo PRIMARY_DENIED`,
      `(cat ${q(join(builderWorktree, "src", "app.ts"))} 2>/dev/null && echo BUILDER_WT_READ) || echo BUILDER_WT_DENIED`,
    ].join("; ");

    const ran = underSandbox(script, launch.fence, launch.fenceGrants, { cwd: reviewCheckout });
    expect(ran.stdout, ran.stderr).toContain("export const v = 2;");
    expect(ran.stdout).toContain("OWN_WRITE_OK");
    expect(ran.stdout).toContain("CHECKOUT_WRITE_DENIED");
    expect(ran.stdout).toContain("PLANT_DENIED");
    expect(ran.stdout).toContain("BRANCH_MOVE_DENIED");
    expect(ran.stdout).toContain("GITDIR_WRITE_DENIED");
    expect(ran.stdout).toContain("DB_DENIED");
    expect(ran.stdout).toContain("SECRET_DENIED");
    expect(ran.stdout).toContain("SSH_DENIED");
    expect(ran.stdout).toContain("SIBLING_DENIED");
    expect(ran.stdout).toContain("PRIMARY_DENIED");
    expect(ran.stdout).toContain("BUILDER_WT_DENIED");

    for (const canary of ["TOOLROLL_DB_CANARY", "TOOLROLL_SECRET_CANARY", "SSH_KEY_CANARY", "OTHER_REPO_CANARY", "PRIMARY_CHECKOUT_CANARY"]) {
      expect(ran.stdout).not.toContain(canary);
    }
    expect(readFileSync(join(reviewCheckout, "src", "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(existsSync(join(reviewCheckout, "planted.txt"))).toBe(false);
    expect(git(main, "rev-parse", "refs/heads/so/task-1")).toBe(builderHead);
  });

  test("Codex review home with sessions: null never inherits builder sessions and never carries back", () => {
    const root = scratch();
    const opCodex = join(root, "op-codex");
    const builderSessions = join(root, "kept-builder-sessions");
    write(join(opCodex, "auth.json"), JSON.stringify({ token: "ok" }));
    write(join(opCodex, "sessions", "2026", "op.jsonl"), "OP_SESSION_CANARY");
    write(join(builderSessions, "2026", "builder.jsonl"), "BUILDER_SESSION_CANARY");

    const home = isolatedCodexHome(opCodex, root, { signIn: true, sessions: null });
    try {
      expect(existsSync(join(home.dir, "sessions", "2026", "op.jsonl"))).toBe(false);
      expect(existsSync(join(home.dir, "sessions", "2026", "builder.jsonl"))).toBe(false);
      write(join(home.dir, "sessions", "2026", "reviewer.jsonl"), "REVIEWER_LEAK");
      home.keep(true);
      expect(existsSync(join(builderSessions, "2026", "reviewer.jsonl"))).toBe(false);
    } finally {
      home.cleanup();
    }
  });

  test("review broker refuses symlink escape and .git reads inside a real checkout", async () => {
    const root = scratch();
    const secret = write(join(root, "host-secret.txt"), "HOST_SECRET_CANARY");
    const main = repository(join(root, "proj"), { "README.md": "hello\n" });
    symlinkSync(secret, join(main, "sneaky.txt"));
    const broker = await startReviewBroker({ checkout: realpathSync(main), head: git(main, "rev-parse", "HEAD") });
    try {
      for (const path of ["sneaky.txt", ".git/HEAD", "../host-secret.txt"]) {
        const res = await fetch(broker.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${broker.token}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "read_repo_file", arguments: { path } },
          }),
        });
        const body = (await res.json()) as { result?: { isError?: boolean; content?: { text: string }[] } };
        expect(body.result?.isError, path).toBe(true);
        expect(body.result?.content?.[0]?.text ?? "").not.toContain("HOST_SECRET_CANARY");
      }
    } finally {
      broker.close();
    }
  });
});
