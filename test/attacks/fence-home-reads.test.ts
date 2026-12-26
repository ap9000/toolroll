/**
 * Home reads at parity with Anthropic's sandbox runtime, and the project's read-deny list (docs/plans/sandbox-parity.md
 * C9). Under fence policy v2 a build reads the home folder (as the sandbox runtime does) except what its approval's
 * `readDeny` lists; an approval sealed before 0.9.70 keeps v1, which denies the home configuration by name; Toolroll's
 * own state stays out of reach under both. Flows: one made before 0.9.70 is v1; one made now is v2, and the project's
 * read denies apply to it as to builds. Positive control: unsandboxed, every canary is a readable file.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { fenceFor, sandboxedSpawn, runFolders, taskBoundary, trustedWorktreeBinding, type FencePolicy } from "../../src/agent-fence.js";
import { run as exec } from "../../src/exec.js";
import { saveScript } from "../../src/flow-scripts.js";
import { runFlowSteps, type StepIo } from "../../src/flow-steps.js";
import { flowFromSteps } from "../../src/flows.js";
import { checkoutSandboxOf } from "../../src/invoke.js";
import { readDenyPath } from "../../src/legacy-access.js";
import { addApprover } from "../../src/scope.js";
import { openStore } from "../../src/store.js";
import { git, marker, needs, osFence, repository, useScratch, write } from "./harness.js";

const scratch = useScratch("home-reads");
const T0 = new Date("2026-10-24T09:00:00.000Z");

function plane() {
  const root = scratch();
  const state = join(root, "toolroll");
  const pool = join(state, "worktrees");
  mkdirSync(pool, { recursive: true });
  const main = repository(join(root, "shop"));
  const worktree = join(pool, "shop", "task-1-0123abcd");
  git(main, "worktree", "add", "-q", "-b", "t1", worktree);
  const home = join(root, "home");
  const canary = { ssh: write(join(home, ".ssh", "id_ed25519"), marker("ssh")), aws: write(join(home, ".aws", "credentials"), marker("aws")),
    state: write(join(state, "up-login.txt"), marker("state")) };
  write(join(state, "orders.db"), "db");
  const binding = trustedWorktreeBinding(main, worktree, [pool]);
  const fence = (policy: FencePolicy, readDeny: string[] = []) => fenceFor("build", { databaseFile: join(state, "orders.db"), worktree, home, binding, runFolders: runFolders(null), poolRoots: [pool],
    boundary: taskBoundary({ worktree, provider: "command", home, binding, policy }), readDeny: readDeny.map(one => readDenyPath(one, home)) });
  return { root, state, main, worktree, home, canary, fence };
}

/** `read`/`denied` per path, in the OS fence. */
function reads(paths: string[], launch: ReturnType<ReturnType<typeof plane>["fence"]>, cwd: string): Promise<string[]> {
  const script = paths.map(path => `if cat ${JSON.stringify(path)} >/dev/null 2>&1; then echo read; else echo denied; fi`).join("\n");
  const wrapped = sandboxedSpawn("/bin/sh", ["-c", script], launch.fence, launch.fenceGrants, cwd);
  return new Promise(done => {
    const child = spawn(wrapped.file, wrapped.args, { env: { ...process.env, ...wrapped.env }, cwd, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.on("close", () => done(out.trim().split("\n")));
  });
}

describe("the guard protects Toolroll while opening home reads", () => {
  test("native: home files are readable and Toolroll’s state is denied", async ctx => {
    needs(ctx, osFence());
    const { canary, worktree, fence } = plane();
    for (const path of Object.values(canary)) expect(execFileSync("cat", [path], { encoding: "utf8" })).toMatch(/^synthetic-attack-/);
    const order = [canary.ssh, canary.aws, canary.state];
    expect(await reads(order, fence(2), worktree)).toEqual(["read", "read", "denied"]);
  });
});
