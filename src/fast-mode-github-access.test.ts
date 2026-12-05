/**
 * Slice B item 9 (Owner decision 7): GitHub access in fast mode for builds and checks (gh keyring / GH_TOKEN,
 * git push credentials, macOS trustd), restricted secure mode, preserved lead-token stripping & state fence,
 * Settings -> General warning, and PR merge head-moved refusal.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { githubSignInGrants, srtTermsOf } from "./agent-fence.js";
import { FAST_GITHUB_ENV_ALLOWLIST, SETUP_ENV_ALLOWLIST, SETUP_ENV_DENYLIST, setupEnvAllowlistFor } from "./builder.js";
import { acquire } from "./claim.js";
import { fastGithubEnv, githubKeychainSignIns, invokeAgent } from "./invoke.js";
import { OWNER_MODE_WARNING, setOwnerMode } from "./owner-mode.js";
import { mergePullRequest } from "./pull-request-flow.js";
import { register } from "./runner.js";
import { hashPassword } from "./scope.js";
import { openStore, type Store } from "./store.js";

const NOW = new Date("2026-12-04T17:00:00.000Z");

let dir = "";
let repo = "";
let store: Store;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-fast-gh-")));
  repo = join(dir, "shop");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

  store = openStore(join(dir, "orders.db"));
  expect(store.bootstrapApproverIfNone("alex", hashPassword("owner-password-1"), NOW)).toEqual({ ok: true });
  store.upsertProject(repo, "shop", NOW);
  register(store, { name: "mac", host: "fixture", capacity: 2, repos: [repo], now: NOW, newToken: () => "tok" });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Decision 7: GitHub access in fast mode vs secure mode", () => {
  test("setupEnvAllowlistFor includes GitHub & git-push env in fast mode, stays restricted in secure mode, and keeps lead tokens in SETUP_ENV_DENYLIST", () => {
    setOwnerMode(store, "fast", "alex", NOW);
    const fast = setupEnvAllowlistFor(store);
    for (const key of FAST_GITHUB_ENV_ALLOWLIST) expect(fast).toContain(key);
    expect(SETUP_ENV_DENYLIST).toContain("TOOLROLL_LEAD_TOKEN");
    expect(SETUP_ENV_DENYLIST).toContain("STANDING_ORDERS_LEAD_TOKEN");

    setOwnerMode(store, "secure", "alex", NOW);
    const secure = setupEnvAllowlistFor(store);
    expect(secure).toEqual(SETUP_ENV_ALLOWLIST);
    for (const key of FAST_GITHUB_ENV_ALLOWLIST) expect(secure).not.toContain(key);
  });

  test("githubKeychainSignIns and fastGithubEnv read only gh:github.com (never Claude credentials) and never carry lead tokens", () => {
    const fake: Record<string, string> = {
      "Claude Code-credentials": JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat01-never-here" } }),
      "gh:github.com": `go-keyring-base64:${Buffer.from("gho_fastmode_token_123456").toString("base64")}`,
    };
    const fromKeychain = githubKeychainSignIns("darwin", service => fake[service] ?? null);
    expect(fromKeychain).toEqual({ GH_TOKEN: "gho_fastmode_token_123456" });
    expect(fromKeychain).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");

    const env = fastGithubEnv(
      { TOOLROLL_LEAD_TOKEN: "lead-secret", STANDING_ORDERS_LEAD_TOKEN: "lead-secret-2" },
      { home: dir, platform: "darwin", readKeychain: service => fake[service] ?? null },
    );
    expect(env).toEqual({
      GH_CONFIG_DIR: join(dir, ".config", "gh"),
      XDG_CONFIG_HOME: join(dir, ".config"),
      GH_TOKEN: "gho_fastmode_token_123456",
    });
    expect(env).not.toHaveProperty("TOOLROLL_LEAD_TOKEN");
    expect(env).not.toHaveProperty("STANDING_ORDERS_LEAD_TOKEN");

    // Existing GH_TOKEN in baseEnv wins over keychain read.
    let readCalled = false;
    const explicit = fastGithubEnv(
      { GH_TOKEN: "ghp_already_set" },
      { home: dir, platform: "darwin", readKeychain: () => { readCalled = true; return "gho_unused"; } },
    );
    expect(readCalled).toBe(false);
    expect(explicit).not.toHaveProperty("GH_TOKEN");
  });

  test("githubSignInGrants admits real gh/git files and macOS trustd while refusing symlinks and never granting keychain directly", () => {
    const fakeHome = join(dir, "home");
    mkdirSync(join(fakeHome, ".config", "gh"), { recursive: true });
    writeFileSync(join(fakeHome, ".config", "gh", "hosts.yml"), "github.com:\n  user: alex\n");
    writeFileSync(join(fakeHome, ".gitconfig"), "[user]\n\tname = Alex\n");
    // Symlink planted at .git-credentials pointing into Toolroll's state must be refused.
    writeFileSync(join(dir, "secret.txt"), "top-secret");
    symlinkSync(join(dir, "secret.txt"), join(fakeHome, ".git-credentials"));

    const grants = githubSignInGrants(fakeHome, "darwin");
    expect(grants.read).toContain(join(fakeHome, ".config", "gh", "hosts.yml"));
    expect(grants.read).toContain(join(fakeHome, ".gitconfig"));
    expect(grants.read).not.toContain(join(fakeHome, ".git-credentials"));
    expect(grants.mach).toEqual(["com.apple.trustd.agent"]);

    const terms = srtTermsOf([join(dir, "orders.db")], { readable: [], readOnly: [], lookup: [], signIns: grants });
    expect(terms.allowMachLookup).toContain("com.apple.trustd.agent");
    expect(terms.keychain).toBeUndefined();
  });

  test("invokeAgent gives fast-mode builds GitHub env while STILL stripping lead tokens, and keeps secure-mode builds restricted", async () => {
    const keyHome = join(dir, "key-home");
    mkdirSync(keyHome, { recursive: true });
    store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", NOW);

    const runOnce = async (mode: "fast" | "secure") => {
      const taskId = `t-gh-${mode}`;
      store.createTask({ id: taskId, title: `GH build ${mode}` }, NOW);
      const ref = store.lookupRef(taskId)!.id;
      store.placeTask(ref, repo);
      const worktree = join(dir, `wt-gh-${mode}`);
      execFileSync("git", ["worktree", "add", "-q", "-b", `task/${taskId}`, worktree, "main"], { cwd: repo });
      store.saveWorktree({
        path: worktree,
        repo,
        branch: `task/${taskId}`,
        runner: "mac",
        taskRef: ref,
        createdAt: NOW.toISOString(),
        leasedAt: NOW.toISOString(),
        releasedAt: null,
        verified: false,
        leaseEpoch: "1",
      });
      setOwnerMode(store, mode, "alex", NOW);
      const leaseId = `lease-${mode}`;
      const lease = acquire(store, ref, "mac", { token: "tok", newLeaseId: () => leaseId, ttlMs: 600_000, now: NOW });
      if (!lease.ok) throw new Error(`lease failed: ${lease.reason}`);
      const runId = store.startRun({
        taskRef: ref,
        leaseId,
        runner: "mac",
        branch: `task/${taskId}`,
        worktree,
        route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "claude-sonnet-5-5", chosen: "legacy" },
        now: NOW,
      });
      let seenEnv: Record<string, string | undefined> | undefined;
      let seenOmit: readonly string[] | undefined;
      const oldLead = process.env["TOOLROLL_LEAD_TOKEN"];
      process.env["TOOLROLL_LEAD_TOKEN"] = "lead-token-never-in-build";
      try {
        const res = await invokeAgent(
          store,
          runId,
          { provider: "claude", model: "claude-sonnet-5-5" },
          { phase: "build", brief: "say hi", maxTurns: 1, permissionMode: "auto", skipPermissions: false, resumeSession: null },
          {
            cwd: worktree,
            keyHome,
            clock: () => NOW,
            env: { GH_TOKEN: "ghp_owner_token_for_build" },
            runner: async (_file, _args, opts) => {
              seenEnv = opts?.env;
              seenOmit = opts?.omitEnv;
              return { code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", result: "ok" }), stderr: "", timedOut: false, notFound: false };
            },
          },
        );
        expect(res.kind, res.kind === "refused" ? res.diagnostic ?? "" : "").toBe("ran");
      } finally {
        store.finishRun(runId, { outcome: "built", committed: false, now: NOW });
        if (oldLead === undefined) delete process.env["TOOLROLL_LEAD_TOKEN"];
        else process.env["TOOLROLL_LEAD_TOKEN"] = oldLead;
      }
      return { seenEnv, seenOmit };
    };

    const fastRun = await runOnce("fast");
    expect(fastRun.seenEnv?.["GH_CONFIG_DIR"]).toMatch(/\.config\/gh$/);
    expect(fastRun.seenEnv?.["GH_TOKEN"]).toBe("ghp_owner_token_for_build");
    expect(fastRun.seenEnv?.["TOOLROLL_LEAD_TOKEN"]).toBeUndefined();
    expect(fastRun.seenOmit).toContain("TOOLROLL_LEAD_TOKEN");

    const secureRun = await runOnce("secure");
    expect(secureRun.seenEnv?.["GH_CONFIG_DIR"]).toBeUndefined();
    expect(secureRun.seenEnv?.["TOOLROLL_LEAD_TOKEN"]).toBeUndefined();
    expect(secureRun.seenOmit).toContain("TOOLROLL_LEAD_TOKEN");
  });

  test("OWNER_MODE_WARNING matches the Decision 7 plain warning", () => {
    expect(OWNER_MODE_WARNING).toBe("Agents run with your sign-ins. A task's checkout isn't a security sandbox. Choose Secure to restrict them.");
  });

  test("mergePullRequest refuses when the PR head moved since it was checked (Decision 7 T3 guard)", async () => {
    store.createTask({ id: "t-pr", title: "Ship feature" }, NOW);
    const ref = store.lookupRef("t-pr")!.id;
    store.placeTask(ref, repo);
    const checkedSha = "a".repeat(40);
    const movedSha = "b".repeat(40);
    const runId = store.startRun({
      taskRef: ref,
      leaseId: "lease-pr",
      runner: "mac",
      branch: "task/t-pr",
      worktree: repo,
      route: { routeDigest: "legacy", phase: "build", provider: "claude", model: "claude-sonnet-5-5", chosen: "legacy" },
      now: NOW,
    });
    store.recordOutcomeFacts(runId, { headRevision: checkedSha, handoff: "Shipped." });
    store.finishRun(runId, { outcome: "built", committed: true, now: NOW });
    store.savePublicationGrant(
      {
        repo,
        githubRepo: "acme/shop",
        remote: "origin",
        headPrefix: "task/",
        base: "main",
        capabilities: ["push-branch", "open-pr"],
        selector: "ours",
        draft: false,
        grantedBy: "alex",
        merge: true,
        mergeMethod: "squash",
        mergeDeleteBranch: true,
      },
      NOW,
    );
    const pubId = store.createPublicationIntent(
      {
        run: runId,
        taskRef: ref,
        githubRepo: "acme/shop",
        remote: "origin",
        base: "main",
        head: "task/t-pr",
        headSha: checkedSha,
        bodyHash: "0".repeat(64),
        draft: false,
      },
      NOW,
    );
    store.markPublicationPushed(pubId, NOW);
    store.markPublicationOpened(pubId, 42, "https://github.com/acme/shop/pull/42", NOW);
    store.handle.prepare("INSERT OR IGNORE INTO pull_request_follow (publication, flow_card, revisions, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)")
      .run(pubId, NOW.toISOString(), NOW.toISOString());

    const commands: string[][] = [];
    const movedResult = await mergePullRequest(store, {
      runId,
      by: "alex",
      anyway: true,
      clock: () => NOW,
      exec: async (_file, args) => {
        commands.push([...args]);
        return {
          code: 0,
          stdout: JSON.stringify({
            state: "OPEN",
            isDraft: false,
            headRefOid: movedSha,
            statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
            mergeCommit: null,
            baseRefName: "main",
            url: "https://github.com/acme/shop/pull/42",
          }),
          stderr: "",
          timedOut: false,
          notFound: false,
        };
      },
    });
    expect(movedResult).toMatchObject({ ok: false, reason: "moved" });
    expect(commands.some(args => args.includes("merge"))).toBe(false);

    // Even if publication.headSha matches movedSha while run.headRevision (the checked commit) is checkedSha, still refuse!
    store.handle.prepare("UPDATE publication SET head_sha = ? WHERE id = ?").run(movedSha, pubId);
    const checkedMoved = await mergePullRequest(store, {
      runId,
      by: "alex",
      anyway: true,
      clock: () => NOW,
      exec: async (_file, args) => {
        commands.push([...args]);
        return {
          code: 0,
          stdout: JSON.stringify({
            state: "OPEN",
            isDraft: false,
            headRefOid: movedSha,
            statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
            mergeCommit: null,
            baseRefName: "main",
            url: "https://github.com/acme/shop/pull/42",
          }),
          stderr: "",
          timedOut: false,
          notFound: false,
        };
      },
    });
    expect(checkedMoved).toMatchObject({ ok: false, reason: "moved", message: expect.stringContaining("checked") });
    expect(commands.some(args => args.includes("merge"))).toBe(false);
  });
});
