/**
 * Regression tests for B1: every dedicated reviewer (including Codex and OpenRouter on Linux)
 * MUST run inside an outer OS fence (`macos-sandbox` or `linux-bubblewrap`) on the real
 * `invokeAgent` launch path (`runner === undefined`), and unsupported platforms MUST refuse
 * unconditionally (never falling back to `codex-profile`, `claude-rules`, or `unfencedAgentsAllowed`).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as fencing from "./agent-fence.js";
import { resetAttestationCache } from "./attest.js";
import { storeEvidence } from "./evidence.js";
import * as command from "./exec.js";
import type { ExecResult, RunOptions } from "./exec.js";
import { invokeAgent } from "./invoke.js";
import { prepareReviewBrokerArgs, startReviewBroker } from "./review-broker.js";
import { register } from "./runner.js";
import { openStore, type Store } from "./store.js";

vi.mock("./exec.js", { spy: true });
vi.mock("./agent-fence.js", { spy: true });

const T0 = new Date("2026-12-10T20:00:00.000Z");
const OK: ExecResult = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const RUNNER = "rev-fence-worker";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeDedicatedReviewFixture(root: string): {
  store: Store;
  repo: string;
  poolRoot: string;
  checkout: string;
  head: string;
  home: string;
  evidenceRoot: string;
  openReviewerRun: (provider: "codex" | "openrouter" | "claude" | "gemini") => number;
} {
  const stateDir = join(root, "toolroll");
  const poolRoot = join(stateDir, "review-worktrees");
  const evidenceRoot = join(stateDir, "evidence");
  const home = join(root, "home");
  const repo = join(root, "proj");
  for (const d of [stateDir, poolRoot, evidenceRoot, home, repo, join(home, ".codex")]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ token: "test-token" }), { mode: 0o600 });

  git(repo, "init", "-q");
  writeFileSync(join(repo, "app.ts"), "export const x = 1;\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "init");
  const head = git(repo, "rev-parse", "HEAD");
  const checkout = join(poolRoot, "review-1");
  git(repo, "worktree", "add", "--detach", "-q", checkout, head);

  const store = openStore(join(stateDir, "orders.db"));
  register(store, { name: RUNNER, host: "test", capacity: 4, repos: [repo], now: T0, newToken: () => "tok-rev" });
  store.createTask({ id: "t-rev", title: "Review fence test" }, T0);
  const taskRef = store.lookupRef("t-rev")!.id;
  store.placeTask(taskRef, repo);

  const openReviewerRun = (provider: "codex" | "openrouter" | "claude" | "gemini"): number => {
    const bRun = store.startRun({
      taskRef,
      leaseId: `lease-${provider}`,
      runner: RUNNER,
      branch: "so/t-rev",
      worktree: repo,
      route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" },
      now: T0,
    });
    storeEvidence(store, evidenceRoot, bRun, "terminal-diff", "terminal-diff.patch", Buffer.from("diff --git a/app.ts b/app.ts\n"), "git diff", T0, { captureStatus: "ok" });
    store.finishRun(bRun, { outcome: "built", committed: true, now: T0 });
    const req = store.requestReview(bRun, "automatic review", T0, undefined, "automatic", "primary", true);
    if (!req.ok) throw new Error(`requestReview failed: ${req.reason}`);
    const adm = store.admitReview(req.id, { runner: RUNNER, token: "tok-rev", provider, model: null }, T0);
    if (!adm.ok) throw new Error(`admitReview failed: ${adm.reason}`);
    return adm.reviewerRunId;
  };

  return { store, repo, poolRoot, checkout, head, home, evidenceRoot, openReviewerRun };
}

function codexReviewStdout(): string {
  return [
    JSON.stringify({ type: "thread.started", thread_id: "rev-thread-1" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"version":1,"findings":[]}' } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
  ].join("\n") + "\n";
}

function claudeReviewStdout(): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    session_id: "rev-claude-1",
    structured_output: { version: 1, findings: [] },
    result: '{"version":1,"findings":[]}',
  }) + "\n";
}

const VERSION_FOR = {
  codex: "0.156.0\n",
  openrouter: "0.156.0\n",
  claude: "2.1.290\n",
  gemini: "0.57.0\n",
} as const;

describe("B1: dedicated reviewer outer OS fence on invokeAgent launch path", () => {
  const dirs: string[] = [];
  const stores: Store[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    resetAttestationCache();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    for (const s of stores.splice(0)) s.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test.each(["codex", "openrouter", "claude"] as const)(
    "Linux (bubblewrap available, no macOS): %s dedicated reviewer launches inside linux-bubblewrap outer OS fence (never codex-profile)",
    async (provider) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "so-b1-linux-")));
      dirs.push(root);
      const fx = makeDedicatedReviewFixture(root);
      stores.push(fx.store);
      const runId = fx.openReviewerRun(provider);

      const broker = await startReviewBroker({ checkout: fx.checkout, head: fx.head });
      const brokerTools = prepareReviewBrokerArgs(broker, provider);

      vi.mocked(fencing.macosFenceAvailable).mockReturnValue(false);
      vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(true);

      const gitProbes: { file: string; args: readonly string[]; options: RunOptions | undefined }[] = [];
      vi.mocked(command.run).mockImplementation(async (file, args, options) => {
        gitProbes.push({ file, args, options });
        return OK;
      });

      let capturedSpawn: { file: string; args: readonly string[]; options: RunOptions | undefined; codexHomeReal?: string; cfgText?: string } | null = null;
      const captureAtSpawn = (file: string, args: readonly string[], options?: RunOptions) => {
        const codexHome = options?.env?.["CODEX_HOME"];
        const cfgFile = join(brokerTools.privateDir!, provider === "claude" ? "mcp.json" : "toolroll-review.json");
        capturedSpawn = {
          file,
          args,
          options,
          ...(codexHome ? { codexHomeReal: realpathSync(codexHome) } : {}),
          ...(existsSync(cfgFile) ? { cfgText: readFileSync(cfgFile, "utf8") } : {}),
        };
      };
      if (provider === "claude") {
        vi.mocked(command.runClaudeStreamJsonl).mockImplementation(async (file, args, options) => {
          captureAtSpawn(file, args, options);
          return { ...OK, stdout: claudeReviewStdout() };
        });
      } else {
        vi.mocked(command.runStreamJsonl).mockImplementation(async (file, args, options) => {
          captureAtSpawn(file, args, options);
          return { ...OK, stdout: codexReviewStdout() };
        });
      }

      try {
        const result = await invokeAgent(
          fx.store,
          runId,
          { provider, model: null },
          { phase: "review", brief: "Review this change.", permissionMode: "plan", skipPermissions: false, resumeSession: null },
          {
            cwd: fx.checkout,
            keyHome: fx.home,
            evidenceRoot: fx.evidenceRoot,
            clock: () => T0,
            versionProbe: async () => ({ code: 0, stdout: VERSION_FOR[provider], stderr: "", timedOut: false, notFound: false }),
            reviewLaunch: {
              repo: fx.repo,
              checkout: fx.checkout,
              poolRoot: fx.poolRoot,
              brokerTools,
            },
          },
        );
        expect(result.kind, result.kind === "refused" ? (result.diagnostic ?? "") : "").toBe("ran");
        expect(capturedSpawn).not.toBeNull();
        expect(capturedSpawn!.options?.confinement).toBe("required");
        expect(capturedSpawn!.options?.fence?.length ?? 0).toBeGreaterThan(0);
        expect(fx.store.runFence(runId)).toMatchObject({ method: "linux-bubblewrap" });
        // Checkout and primary repo must be held read-only in the outer OS fence grants.
        expect(capturedSpawn!.options?.fenceGrants?.readOnly).toContain(realpathSync(fx.checkout));
        expect(capturedSpawn!.options?.fenceGrants?.readOnly).toContain(realpathSync(fx.repo));
        expect(capturedSpawn!.options?.fenceGrants?.guard).toMatchObject({
          readOnly: realpathSync(fx.checkout), primary: realpathSync(fx.repo), databaseFile: fx.store.databaseFile(),
        });
        expect(capturedSpawn!.options?.fenceGrants?.network).toEqual({ mode: "open" });
        expect(capturedSpawn!.cfgText).toContain(broker.url);
        if (provider === "codex" || provider === "openrouter") {
          expect(capturedSpawn!.codexHomeReal).toBeTruthy();
          expect(capturedSpawn!.options?.fenceGrants?.runFolders?.alsoOwn).toContain(capturedSpawn!.codexHomeReal);
          // Git preflight probe must run via the OS fence, NOT `codex sandbox`.
          expect(gitProbes.some(p => p.args[0] === "sandbox")).toBe(false);
          expect(gitProbes.some(p => p.options?.confinement === "required" && (p.options?.fence?.length ?? 0) > 0)).toBe(true);
        }
      } finally {
        brokerTools.cleanup();
        broker.close();
      }
    },
  );

  test.each(["codex", "openrouter", "claude", "gemini"] as const)(
    "Unsupported platform (no macOS sandbox, no Linux bubblewrap): %s dedicated reviewer REFUSES even when unfencedAgentsAllowed is true",
    async (provider) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "so-b1-unsup-")));
      dirs.push(root);
      const fx = makeDedicatedReviewFixture(root);
      stores.push(fx.store);
      // Enable unconfined agents globally — dedicated reviewers MUST STILL REFUSE!
      fx.store.setUnfencedAgentsAllowed(true, "alex", T0);
      expect(fx.store.unfencedAgentsAllowed()).toBe(true);

      const runId = fx.openReviewerRun(provider);
      const broker = await startReviewBroker({ checkout: fx.checkout, head: fx.head });
      const brokerTools = prepareReviewBrokerArgs(broker, provider);
      const privateDir = brokerTools.privateDir!;
      expect(existsSync(privateDir)).toBe(true);

      vi.mocked(fencing.macosFenceAvailable).mockReturnValue(false);
      vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(false);

      const streamSpy = vi.mocked(command.runStreamJsonl).mockResolvedValue(OK);
      const claudeSpy = vi.mocked(command.runClaudeStreamJsonl).mockResolvedValue(OK);
      const geminiSpy = vi.mocked(command.runGeminiStreamJsonl).mockResolvedValue(OK);

      const savedPath = process.env["PATH"];
      if (provider === "gemini") {
        const binDir = join(root, "fake-bin");
        mkdirSync(binDir, { recursive: true });
        const fakeGemini = join(binDir, "gemini");
        writeFileSync(fakeGemini, "#!/bin/sh\necho 0.57.0\n");
        chmodSync(fakeGemini, 0o755);
        process.env["PATH"] = `${binDir}:${savedPath ?? ""}`;
      }

      try {
        const result = await invokeAgent(
          fx.store,
          runId,
          { provider, model: null },
          { phase: "review", brief: "Review this change.", permissionMode: "plan", skipPermissions: false, resumeSession: null },
          {
            cwd: fx.checkout,
            keyHome: fx.home,
            evidenceRoot: fx.evidenceRoot,
            clock: () => T0,
            versionProbe: async () => ({ code: 0, stdout: VERSION_FOR[provider], stderr: "", timedOut: false, notFound: false }),
            reviewLaunch: {
              repo: fx.repo,
              checkout: fx.checkout,
              poolRoot: fx.poolRoot,
              brokerTools,
            },
          },
        );
        expect(result).toMatchObject({ kind: "refused", reason: "containment" });
        if (result.kind === "refused") {
          expect(result.diagnostic).toMatch(/confine a dedicated reviewer/i);
        }
        // Zero provider processes spawned; run never stamped started; private broker dir cleaned up.
        expect(streamSpy).not.toHaveBeenCalled();
        expect(claudeSpy).not.toHaveBeenCalled();
        expect(geminiSpy).not.toHaveBeenCalled();
        expect(fx.store.getRun(runId)?.providerStartedAt).toBeNull();
        expect(existsSync(privateDir)).toBe(false);
      } finally {
        if (savedPath !== undefined) process.env["PATH"] = savedPath;
        else delete process.env["PATH"];
        brokerTools.cleanup();
        broker.close();
      }
    },
  );

  test.each(["codex", "openrouter", "claude"] as const)(
    "macOS (Seatbelt available): %s dedicated reviewer launches inside macos-sandbox outer OS fence",
    async (provider) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "so-b1-macos-")));
      dirs.push(root);
      const fx = makeDedicatedReviewFixture(root);
      stores.push(fx.store);
      const runId = fx.openReviewerRun(provider);

      const broker = await startReviewBroker({ checkout: fx.checkout, head: fx.head });
      const brokerTools = prepareReviewBrokerArgs(broker, provider);

      vi.mocked(fencing.macosFenceAvailable).mockReturnValue(true);
      vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(false);
      vi.mocked(command.run).mockResolvedValue(OK);

      let capturedOptions: RunOptions | undefined;
      let capturedCfgText = "";
      const captureAtSpawn = (options?: RunOptions) => {
        capturedOptions = options;
        const cfgFile = join(brokerTools.privateDir!, provider === "claude" ? "mcp.json" : "toolroll-review.json");
        if (existsSync(cfgFile)) capturedCfgText = readFileSync(cfgFile, "utf8");
      };
      if (provider === "claude") {
        vi.mocked(command.runClaudeStreamJsonl).mockImplementation(async (_f, _a, options) => {
          captureAtSpawn(options);
          return { ...OK, stdout: claudeReviewStdout() };
        });
      } else {
        vi.mocked(command.runStreamJsonl).mockImplementation(async (_f, _a, options) => {
          captureAtSpawn(options);
          return { ...OK, stdout: codexReviewStdout() };
        });
      }

      try {
        const result = await invokeAgent(
          fx.store,
          runId,
          { provider, model: null },
          { phase: "review", brief: "Review this change.", permissionMode: "plan", skipPermissions: false, resumeSession: null },
          {
            cwd: fx.checkout,
            keyHome: fx.home,
            evidenceRoot: fx.evidenceRoot,
            clock: () => T0,
            versionProbe: async () => ({ code: 0, stdout: VERSION_FOR[provider], stderr: "", timedOut: false, notFound: false }),
            reviewLaunch: {
              repo: fx.repo,
              checkout: fx.checkout,
              poolRoot: fx.poolRoot,
              brokerTools,
            },
          },
        );
        expect(result.kind, result.kind === "refused" ? (result.diagnostic ?? "") : "").toBe("ran");
        expect(capturedOptions?.confinement).toBe("required");
        expect(capturedOptions?.fence?.length ?? 0).toBeGreaterThan(0);
        expect(fx.store.runFence(runId)).toMatchObject({ method: "macos-sandbox" });
        // Verify broker config file still has real loopback URL on macOS (not rewritten to 1080).
        expect(capturedCfgText).toContain(`127.0.0.1:${broker.port}`);
      } finally {
        brokerTools.cleanup();
        broker.close();
      }
    },
  );
});
