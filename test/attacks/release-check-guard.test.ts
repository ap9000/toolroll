/** Only the deploy check of a main release a person approved with their passkey starts outside the agent guard. Its
 * script starts a stricter sandbox of its own, which macOS refuses inside another. Real launches of the real runner. */
import { renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { linuxFenceAvailable, macosFenceAvailable } from "../../src/agent-fence.js";
import { GUARD_REFUSAL } from "../../src/toolroll-guard.js";
import { launchInlineCheck } from "../../src/builder.js";
import { run } from "../../src/exec.js";
import { releaseCheckPurposeFor } from "../../src/release-carry.js";
import { passkeyDeployCheckOf, propose, type ExecutionProfile } from "../../src/scope.js";
import { boundCheckout } from "../bound-checkout.js";
import { approveReleaseWithPasskey, releaseFixture, RELEASE_NOW, VERSION, type ReleaseFixture } from "../release-fixture.js";

const FENCED = macosFenceAvailable() || linuxFenceAvailable();
const PROFILE: ExecutionProfile = {
  provider: "claude", model: "claude-sonnet-4-6", permissionArgv: "auto", maxTurns: 1, repairMaxTurns: 1, timeoutSeconds: 300,
  repairTimeoutSeconds: 300, repairModel: "inherit", checkAccess: "unsandboxed", fencePolicy: 3, writes: "anywhere",
  network: { version: 1, mode: "open", hosts: [], loopback: "any" },
};
let f: ReleaseFixture;
beforeEach(() => { f = releaseFixture({ approve: false, termsless: true }); });
afterEach(() => { f.close(); });

/** The release filed as `toolroll release` files it from main; returns the digest a person sees. */
function file(check: "deploy" | "full" | null): string {
  const made = releaseCheckPurposeFor(f.store, { repo: f.repo, version: VERSION, branch: "release-0.9.71", pr: 240, candidate: f.approved, ...(check === null ? {} : { main: { check } }) });
  if (!made.ok) throw new Error(made.why);
  return propose(f.store, { taskId: f.taskId, goal: `Check ${VERSION}`, candidate: f.approved, releaseCheck: made.purpose, now: RELEASE_NOW }).digest;
}
const approve = (digest: string) => expect(approveReleaseWithPasskey(f.store, f.taskId, "alex", RELEASE_NOW, digest)).toMatchObject({ ok: true });
const allowed = (sha = f.approved, tree: string | null = null) => passkeyDeployCheckOf(f.store, f.taskId, { sha, tree }, f.store.liveVerifyCommand(f.repo)!);

describe("which check may start its own sandbox", () => {
  test("the deploy check a passkey approved, for that commit alone", () => {
    const digest = file("deploy");
    expect(allowed()).toBe(false);
    approve(digest);
    expect(allowed()).toBe(true);
    expect(allowed("f".repeat(40))).toBe(false);
    // A build's own commit counts only with exactly the approved files.
    expect(allowed("f".repeat(40), f.git("rev-parse", `${f.approved}^{tree}`))).toBe(true);
    expect(allowed("f".repeat(40), "e".repeat(40))).toBe(false);
  });

  test.each(["full", null] as const)("never another release check (%s)", check => {
    approve(file(check));
    expect(allowed()).toBe(false);
  });

  test("never a check command changed or taken back since the approval", () => {
    approve(file("deploy"));
    const named = f.store.liveVerifyCommand(f.repo)!;
    f.store.setVerifyCommand({ repo: f.repo, command: "node scripts/other.mjs", timeoutMs: 60_000, approvedBy: "alex" }, RELEASE_NOW);
    expect(allowed()).toBe(false);
    expect(passkeyDeployCheckOf(f.store, f.taskId, { sha: f.approved, tree: null }, named)).toBe(false);
  });

  test("never after the words changed", () => {
    approve(file("deploy"));
    propose(f.store, { taskId: f.taskId, goal: "Something else", candidate: f.approved, releaseCheck: f.store.getScope(f.taskId)!.releaseCheck!, now: RELEASE_NOW });
    expect(allowed()).toBe(false);
  });

  test.each(["password", "chat", "lead-token", "passkey-fresh"])("never on an approval proved by %s", method => {
    approve(file("deploy"));
    f.store.handle.exec("DROP TRIGGER IF EXISTS action_ledger_no_update");
    expect(f.store.handle.prepare("UPDATE action_ledger SET outcome = ? WHERE task_id = ? AND outcome = 'passkey'").run(method, f.taskId).changes).toBe(1);
    expect(allowed()).toBe(false);
  });

  test.each(["auto-check", "auto-green", "lead", "grant"])("never on an approval Toolroll or the Lead made (%s)", basis => {
    approve(file("deploy"));
    f.store.handle.prepare("UPDATE task_scope SET approval_basis = ? WHERE task_id = ?").run(basis, f.taskId);
    expect(allowed()).toBe(false);
  });
});

describe.skipIf(!FENCED)("where it starts (real launches)", () => {
  /** Reads the plane's database and, on a Mac, starts a sandbox of its own. */
  const probe = () => [`cat '${f.databaseFile}' > /dev/null 2>&1 && echo database-read || echo database-refused`,
    ...(process.platform === "darwin" ? ["/usr/bin/sandbox-exec -p '(version 1)(allow default)' /bin/echo own-sandbox 2>/dev/null || echo no-sandbox"] : []),
    `echo "token=$GH_TOKEN"`].join("\n");
  const launch = async (ownSandbox?: () => boolean, checkAccess: ExecutionProfile["checkAccess"] = "unsandboxed") => {
    const checkout = boundCheckout(f.store, f.repo, join(f.dir, "state", "worktrees", "project", "check-00000001"));
    const taskRef = f.store.refFor("built-in", f.taskId).id, route = f.store.routeAuthorityFor(taskRef, "builder");
    if (!route?.ok) throw new Error("no sealed route");
    const runId = f.store.startRun({ taskRef, leaseId: "lease", runner: "local", branch: "main", worktree: checkout, route: route.stamp, now: RELEASE_NOW });
    const saved = process.env["GH_TOKEN"];
    process.env["GH_TOKEN"] = "canary";
    try {
      const ran = await launchInlineCheck({ store: f.store, runId, profile: { ...PROFILE, checkAccess: checkAccess! }, runner: run, file: "/bin/sh", args: ["-c", probe()],
        cwd: checkout, timeoutMs: 30_000, taskBase: "HEAD", ...(ownSandbox === undefined ? {} : { ownSandbox }) });
      expect(ran.code, ran.stderr).toBe(0);
      return ran.stdout.trim().split("\n");
    } finally {
      if (saved === undefined) delete process.env["GH_TOKEN"]; else process.env["GH_TOKEN"] = saved;
      rmSync(checkout, { recursive: true, force: true });
    }
  };
  const mac = (line: string) => process.platform === "darwin" ? [line] : [];

  test("the approved deploy check starts its own sandbox, still without the sign-ins in the environment", async () => {
    approve(file("deploy"));
    expect(await launch(allowed)).toEqual(["database-read", ...mac("own-sandbox"), "token="]);
  });

  test("the same check on an approval Toolroll made itself stays inside the guard", async () => {
    approve(file("deploy"));
    expect(await launch(() => {
      f.store.handle.prepare("UPDATE task_scope SET approval_basis = 'auto-check' WHERE task_id = ?").run(f.taskId);
      return allowed();
    })).toEqual(["database-refused", ...mac("no-sandbox"), "token="]);
  });

  test("any other command of the approved release stays inside the guard", async () => {
    approve(file("deploy"));
    expect(await launch()).toEqual(["database-refused", ...mac("no-sandbox"), "token="]);
  });

  test("a checkout reached through a link is refused before the command starts", async () => {
    approve(file("deploy"));
    const pool = join(f.dir, "state", "worktrees");
    await expect(launch(() => { renameSync(pool, `${pool}-real`); symlinkSync(`${pool}-real`, pool); return allowed(); })).rejects.toThrow(GUARD_REFUSAL);
  });

  test("a project whose checks are sandboxed gets no exception", async () => {
    approve(file("deploy"));
    expect((await launch(allowed, "sandboxed"))[0]).toBe("database-refused");
  });
});
