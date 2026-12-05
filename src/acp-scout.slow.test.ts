/**
 * An ACP agent runs research (a --report task's scout), end to end against real git and the real ACP runner: a task
 * filed with --report, routed to Gemini through Antigravity (`antigravity`), approved, and dispatched. A checked agent
 * (here the stand-in test/fixtures/fake-acp-agent.mjs, attested as antigravity's exact files) runs a scout inside the
 * OS fence, the clean-tree proof holds, and the report is saved as evidence — never a branch. An agent with no check on
 * this runner is refused in words, and never starts.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { launchOf } from "./acp-attest.js";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { readVerifiedReport } from "./evidence.js";
import { run as exec } from "./exec.js";
import { EXIT, runOperate } from "./operate.js";
import { register } from "./runner.js";
import * as browserCheck from "./scout-browser.js";
import { openStore } from "./store.js";
import { termsArgs } from "../test/approval-terms.js";
import { initRepo } from "../test/git-identity.js";

const T0 = new Date();
const FENCED = macosFenceAvailable() || linuxFenceAvailable();
const FIXTURE = join(import.meta.dirname, "..", "test", "fixtures", "fake-acp-agent.mjs");
const MODEL = "fake/model";
const RUNNER = "builder-1";
const TOKEN = "tok-builder-1";

describe("a --report task on an ACP agent (Gemini via Antigravity)", () => {
  let base: string;
  let repo: string;
  let db: string;
  let pool: string;
  let agent: string;
  let lines: string[] = [];
  const git = (args: string[], cwd = repo) => exec("git", args, { cwd });
  const payload = () => JSON.parse(lines.join("\n"));
  const run = async (argv: string[]) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), { databaseFile: db, now: T0 });
  };

  beforeEach(async () => {
    // A stub agent never gets a real browser (and an ACP scout is offered none: its report rides the protocol file).
    vi.spyOn(browserCheck, "starterFor").mockImplementation(() => async () => ({ ok: false, reason: "no browser in tests" }));
    base = realpathSync(await mkdtemp(join(tmpdir(), "so-acp-scout-")));
    repo = join(base, "repo");
    db = join(base, "queue.db");
    pool = join(base, "pool");
    await initRepo(git, repo);
    mkdirSync(join(base, "agent"));
    agent = join(base, "agent", "fake-agy");
    copyFileSync(FIXTURE, agent);
    execFileSync("chmod", ["+x", agent]);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(base, { recursive: true, force: true });
  });

  /** A --report task whose build leg (the scout's agent) is antigravity on MODEL, approved; checked or not. */
  const setup = async (checked: boolean) => {
    {
      const store = openStore(db);
      register(store, { name: RUNNER, host: "test", capacity: 9, repos: [repo], now: T0, newToken: () => TOKEN });
      store.setPhaseConfig("installation", "build", "antigravity", MODEL, "test", T0);
      store.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", T0);
      store.setPhaseConfig("installation", "review", "claude", "sonnet", "test", T0);
      if (checked) {
        const launch = launchOf(realpathSync(agent), process.env["PATH"] ?? "");
        if ("problem" in launch) throw new Error(launch.problem);
        store.recordAcpAttestation({ provider: "antigravity", runner: RUNNER, launch, agent: { name: "FakeCode", version: "1.0.0" }, cliVersion: "1.0.0", models: [MODEL], checks: ["test"], recordedBy: "test" }, T0);
      }
      store.close();
    }
    await run(["approver", "add", "alex", "--json"]);
    const approverToken = payload().token as string;
    await run(["task", "add", "why does login flake", "--id", "flaky", "--repo", repo, "--report", "--json"]);
    expect(payload().ok).toBe(true);
    await run(["task", "scope", "flaky", "--goal", "Find out why the login test flakes on CI and say what would fix it", "--acceptance", "It is explained.|manual-review", "--json"]);
    expect(payload().ok).toBe(true);
    const store = openStore(db);
    const digest = store.getScope("flaky")?.digest as string;
    expect(store.refFor("built-in", "flaky").deliverable).toBe("report");
    store.close();
    await run(["task", "approve", "flaky", "--as", "alex", "--token", approverToken, "--digest", digest, ...termsArgs(db, "flaky"), "--yes", "--json"]);
    expect(payload()).toMatchObject({ ok: true });
  };
  const tick = () => run(["tick", "--runner", RUNNER, "--token", TOKEN, "--repo", repo, "--pool", pool, "--json"]);

  // An ACP agent runs only inside the OS fence; the unchecked refusal below comes first (admission), so it needs none.
  test.skipIf(!FENCED)("a checked agent runs the scout inside the fence and the report is saved — a report, never a branch", async () => {
    await setup(true);
    expect(await tick()).toBe(EXIT.ok);
    expect(payload().dispatched).toContainEqual(expect.objectContaining({ id: "flaky", outcome: "reported" }));
    const store = openStore(db);
    try {
      const ref = store.refFor("built-in", "flaky");
      expect(store.getTask("flaky")?.state).toBe("done");
      const runs = store.runsFor(ref.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ role: "scout", provider: "antigravity", model: MODEL, outcome: "built", reason: "report-delivered" });
      expect(runs[0]?.providerStartedAt).not.toBeNull();
      // The run says which OS fence held it (the agent never runs without one).
      const fence = store.handle.prepare("SELECT json_extract(tools_json, '$.fence.method') AS method FROM run_tool WHERE run = ?").get(runs[0]!.id) as { method: string } | undefined;
      expect(["macos-sandbox", "linux-bubblewrap"]).toContain(fence?.method);
      expect(store.latestReportArtifact(ref.id)).not.toBeNull();
      const view = readVerifiedReport(store, join(base, "evidence"), ref.id);
      expect(view).toMatchObject({ ok: true });
      if (view !== null && view.ok) expect(view.report.title).toContain("cookie races");
      // No builder branch, and the scout's disposable checkout is gone.
      expect((await git(["branch", "--list", "toolroll-scout/*"])).stdout.trim()).toBe("");
      expect(store.pendingPublications()).toHaveLength(0);
    } finally { store.close(); }
  });

  test("an agent with no check on this runner is refused in words, and never starts", async () => {
    await setup(false);
    await tick();
    // The scheduler refuses it before any run opens (the gateway's own admission, acp-gateway.slow.test.ts, is the belt).
    expect(payload().dispatched).toContainEqual({ id: "flaky", outcome: "skipped", reason: "provider-unattested", detail: "Gemini isn't checked on builder-1 — run `toolroll agents check antigravity` there" });
    const store = openStore(db);
    try {
      const ref = store.refFor("built-in", "flaky");
      expect(store.runsFor(ref.id)).toHaveLength(0);
      expect(store.getTask("flaky")?.state).not.toBe("done");
      expect(store.latestReportArtifact(ref.id)).toBeNull();
    } finally { store.close(); }
  });
});
