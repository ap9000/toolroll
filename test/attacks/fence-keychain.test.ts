import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fenceFor, runFolders, serverGrantsOf, signInGrants, taskBoundary, trustedWorktreeBinding, type FenceGrants, type FenceKind } from "../../src/agent-fence.js";
import { guardRestrictions, SEATBELT_NO_KEYCHAIN } from "../../src/toolroll-guard.js";
import { git, needs, repository, seatbelt, underSandbox, useScratch, write } from "./harness.js";

const scratch = useScratch("keychain");

function launches() {
  const root = scratch();
  const state = join(root, "toolroll");
  const pool = join(state, "worktrees");
  const main = repository(join(root, "shop"));
  const worktree = join(pool, "shop", "task-1-0123abcd");
  git(main, "worktree", "add", "-q", "-b", "t1", worktree);
  const home = join(root, "home");
  write(join(state, "orders.db"), "db");
  const binding = trustedWorktreeBinding(main, worktree, [pool]);
  return { root, home, worktree, launch: (kind: FenceKind, provider?: string, thread?: true) => fenceFor(kind, { databaseFile: join(state, "orders.db"), worktree, home, binding, runFolders: runFolders(null), poolRoots: [pool], policy: 2,
    boundary: taskBoundary({ worktree, provider: "command", home, binding, policy: 2 }), ...(provider ? { provider } : {}), ...(thread ? { thread } : {}) }) };
}

describe("attack: the keychain from inside the fence", () => {
  test("only the building agent and a Claude reviewer have Keychain access", () => {
    const { home, worktree, launch } = launches();
    const build = launch("build");
    const check = launch("check");
    const profile = (grants: FenceGrants) => guardRestrictions(grants.guard!).rules;
    for (const allowed of [build, launch("review", "claude")]) {
      expect(profile(allowed.fenceGrants)).not.toContain(SEATBELT_NO_KEYCHAIN);
    }
    const denied = [launch("command"), check, launch("flow"), launch("tool-server"), launch("review", "codex"),
      launch("review", "command"), launch("build", "claude", true)].map(item => item.fenceGrants);
    denied.push(serverGrantsOf(build.fenceGrants), { ...check.fenceGrants, signIns: signInGrants(home, worktree) });
    for (const grants of denied) expect(profile(grants).endsWith(SEATBELT_NO_KEYCHAIN)).toBe(true);
  });

  test("native: a synthetic keychain item is read by a build's launch, and by no other", ctx => {
    needs(ctx, seatbelt());
    const { root, launch } = launches();
    const keychain = join(root, "canary.keychain-db");
    const canary = `synthetic-keychain-canary-${randomBytes(6).toString("hex")}`;
    const security = (...args: string[]) => spawnSync("/usr/bin/security", args, { encoding: "utf8", timeout: 30_000 });
    expect(security("create-keychain", "-p", "throwaway", keychain).status).toBe(0);
    try {
      expect(security("unlock-keychain", "-p", "throwaway", keychain).status).toBe(0);
      // Any program may read it (-A): the shape of item the runtime's baseline leaves within reach.
      expect(security("add-generic-password", "-a", "toolroll-attack", "-s", "toolroll-attack", "-w", canary, "-A", keychain).status).toBe(0);
      const read = `/usr/bin/security find-generic-password -a toolroll-attack -s toolroll-attack -w ${JSON.stringify(keychain)}; echo "exit:$?"`;
      const build = launch("build");
      const allowed = underSandbox(read, build.fence, build.fenceGrants, { cwd: root });
      expect(allowed.stdout, allowed.stderr).toContain(canary);
      const reviewer = launch("review", "claude");
      expect(underSandbox(read, reviewer.fence, reviewer.fenceGrants, { cwd: root }).stdout).toContain(canary);
      for (const fence of [launch("command"), launch("check"), launch("flow"), launch("tool-server"),
        launch("review", "command"), launch("review", "codex"), launch("build", "claude", true)]) {
        const kind = fence.kind;
        const denied = underSandbox(read, fence.fence, fence.fenceGrants, { cwd: root });
        expect(denied.status, denied.stderr).toBe(0);
        expect(denied.stdout, kind).not.toContain(canary);
        expect(denied.stderr).not.toContain(canary);
        expect(denied.stdout).not.toContain("exit:0");
      }
      const server = underSandbox(read, build.fence, serverGrantsOf(build.fenceGrants), { cwd: root });
      expect(server.status, server.stderr).toBe(0);
      expect(server.stdout).not.toContain(canary);
    } finally { security("delete-keychain", keychain); }
  });
});
