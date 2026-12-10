/**
 * `toolroll up` — core lifecycle, login custody, refusal ordering, remembered credentials,
 * and single-process shutdown proofs over real git, real binds, and real bounded watch loops.
 * Handoff/capacity proofs live in `src/up-handoff.slow.test.ts` and saved/hot project
 * enrollment proofs live in `src/up-projects.slow.test.ts`.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { rmSync, existsSync, statSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { runOperate } from "./operate.js";
import { DispatchCoordinator } from "./dispatch-worker.js";
import { sweepServiceRunning } from "./storage-sweep-schedule.js";
import { openStore, watchLeaseRow } from "./store.js";
import { register } from "./runner.js";
import { authenticateApprover } from "./scope.js";
import { instanceRunDir, proveLiveConsole, readInstance } from "./console-instance.js";
import { packageVersion } from "./monitoring.js";
import { shortTempDir } from "../test/short-temp.js";
import { SOCKETS_TOO_DEEP } from "../test/inside-fence.js";
import { termsArgs } from "../test/approval-terms.js";
import { freePort, freePorts, listenedPort } from "../test/free-port.js";
import { createUpFixture, type UpFixture } from "../test/up-harness.js";

let fx: UpFixture;

beforeEach(async () => {
  fx = await createUpFixture();
});
afterEach(() => {
  fx.cleanup();
});

describe("toolroll up", () => {
  test("cold start: mints the login durably, registers a worker, watches, retires cleanly", async () => {
    // While `up` runs, the database is looked at every 20 ms: some moment must show a live watch lease, and no moment
    // may show a sweep service. Checking only when the envelope line came out raced the worker's own --for 1200: on a
    // loaded runner the envelope can reach this process after the bounded watch has already given its lease back.
    // (runOperate opens and migrates the database before its first await, so the poller never sees a half-made one.)
    const running = fx.up();
    const watcher = openStore(fx.db);
    const leases: { owner: string; runner: string; repo: string }[] = [];
    const sweeps: string[] = [];
    const look = (): void => {
      const now = new Date();
      leases.push(...watcher.handle.prepare("SELECT owner, runner, repo FROM watch_lease WHERE expires_at > ?").all(now.toISOString()) as { owner: string; runner: string; repo: string }[]);
      if (sweepServiceRunning(watcher, now)) sweeps.push(now.toISOString());
    };
    const poller = setInterval(look, 20);
    let code: number;
    try { code = await running; } finally { clearInterval(poller); watcher.close(); }
    expect(code).toBe(0);
    expect(sweeps).toEqual([]);
    const answer = fx.envelope();
    // The lease seen live was this start's own worker watching this project, as a bounded watch (never a service's).
    expect(leases.length).toBeGreaterThan(0);
    expect(leases[0]).toMatchObject({ runner: String(answer["runner"]), repo: (answer["repos"] as string[])[0] });
    expect(leases[0]!.owner.startsWith("toolroll-service:")).toBe(false);
    // And the watch gave it back on the way out: no lease is live once `up` has returned.
    const after = openStore(fx.db);
    try { expect(after.handle.prepare("SELECT 1 FROM watch_lease WHERE expires_at > ?").get(new Date().toISOString())).toBeUndefined(); } finally { after.close(); }
    expect(answer).toMatchObject({ ok: true, command: "up" });
    expect(String(answer["url"])).toContain(`:${fx.port}`);
    expect((answer["repos"] as string[])[0]).toBeTruthy();

    // The login: minted, durable, 0600, and it authenticates.
    const loginFile = String(answer["passwordFile"]);
    expect(loginFile.endsWith("up-login.txt")).toBe(true);
    expect(statSync(loginFile).mode & 0o777).toBe(0o600);
    const [name = "", password = ""] = readFileSync(loginFile, "utf8").trim().split(" ");
    expect(answer["approver"]).toBe(name);
    const store = openStore(fx.db);
    try {
      expect(authenticateApprover(store, name, password).ok).toBe(true);
      // The worker retired on the way out — the next `up` reuses the name.
      const runner = store.getRunner(String(answer["runner"]));
      expect(runner?.runner.retiredAt).not.toBeNull();
    } finally {
      store.close();
    }
  });

  // Inside an older plane's macOS check fence every folder a check may write was too deep for this test's unix socket path (about 104 bytes); CI (Linux, and the tag's macOS jobs) runs it unfenced.
  test.skipIf(SOCKETS_TOO_DEEP)("a running up proves itself live to this installation's CLI (cockpit B1); stopping forgets the record and the socket", async () => {
    const [p21] = await freePorts(1);
    // A short state folder: a Unix socket path has to fit the platform's limit (~104 bytes on macOS).
    const short = shortTempDir("so-ui-");
    fx.db = join(short, "orders.db");
    try {
      let proof = null as Promise<unknown> | null;
      const code = await fx.up([], p21, () => {
        const store = openStore(fx.db);
        proof = proveLiveConsole(fx.db, store, packageVersion()).finally(() => store.close());
      });
      expect(code).toBe(0);
      // The console is its own process (isolated-checks.md, stage 1): the record names it, not the `up` that started it.
      expect(await proof).toEqual({ ok: true, url: `http://127.0.0.1:${p21}`, port: p21, pid: expect.any(Number), build: packageVersion() });
      expect((await proof as { pid: number }).pid).not.toBe(process.pid);
      const store = openStore(fx.db);
      try { expect(readInstance(store)).toBeNull(); } finally { store.close(); }
      // Its own socket went with it.
      expect(readdirSync(instanceRunDir(fx.db))).toEqual([]);
    } finally { rmSync(short, { recursive: true, force: true }); }
  });

  test("second start: adopts the existing login and reuses the retired worker name", async () => {
    await fx.up();
    const firstRunner = String(fx.envelope()["runner"]);
    fx.lines = [];
    const code = await fx.up();
    expect(code).toBe(0);
    const again = fx.envelope();
    expect(again).toMatchObject({ ok: true, approverVerified: true });
    expect(again["runner"]).toBe(firstRunner);
    expect(String(again["passwordFile"]).endsWith("up-login.txt")).toBe(true);
  });

  test("an older install's login beside the database moves into the reserved folder on the next start", async () => {
    await fx.up();
    const moved = join(fx.base, ".toolroll-secrets", "up-login.txt");
    const legacy = join(fx.base, "up-login.txt");
    // As an older version left it: the login beside the database, nothing in the reserved folder.
    const saved = readFileSync(moved, "utf8");
    rmSync(join(fx.base, ".toolroll-secrets"), { recursive: true });
    writeFileSync(legacy, saved, { mode: 0o600 });
    fx.lines = [];
    expect(await fx.up()).toBe(0);
    expect(fx.envelope()).toMatchObject({ ok: true, approverVerified: true, passwordFile: moved });
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(moved, "utf8")).toBe(saved);
    expect(statSync(moved).mode & 0o777).toBe(0o600);
    expect(statSync(join(fx.base, ".toolroll-secrets")).mode & 0o777).toBe(0o700);
  });

  test("a busy port refuses BEFORE anything mints — the world stays untouched", async () => {
    const squatter = createServer();
    const p1 = await listenedPort(squatter);
    try {
      const code = await fx.up([], p1);
      expect(code).toBe(3);
      expect(fx.envelope()).toMatchObject({ ok: false, reason: "port-busy" });
      const store = openStore(fx.db);
      try {
        expect(store.listApprovers()).toEqual([]);
        expect(store.listRunners()).toEqual([]);
      } finally {
        store.close();
      }
      expect(existsSync(join(fx.base, ".toolroll-secrets", "up-login.txt"))).toBe(false);
    } finally {
      await new Promise<void>(done => squatter.close(() => done()));
    }
  });

  test("a refused start with --project-root says the folder wasn't saved, and where to choose it (a service already runs)", async () => {
    const squatter = createServer();
    const p22 = await listenedPort(squatter);
    try {
      expect(await fx.up(["--project-root", fx.base], p22)).toBe(3);
      expect(fx.envelope()).toMatchObject({ ok: false, reason: "port-busy" });
      expect(String(fx.envelope()["message"] ?? JSON.stringify(fx.envelope()))).toContain("The projects folder wasn't saved, because this Toolroll didn't start");
      expect(existsSync(join(fx.base, "repos.json"))).toBe(false);
    } finally {
      await new Promise<void>(done => squatter.close(() => done()));
    }
  });

  test("a directory outside git refuses with both roads", async () => {
    const [p2] = await freePorts(1);
    const code = await runOperate("up", ["--repo", fx.base, "--port", String(p2), "--json"], line => fx.lines.push(line), {
      databaseFile: fx.db,
    });
    expect(code).toBe(3);
    const answer = fx.envelope();
    expect(answer).toMatchObject({ ok: false, reason: "not-a-repository" });
    expect(String(answer["message"])).toContain("demo");
  });

  test("an explicitly named live worker refuses instead of taking its work", async () => {
    const [p3] = await freePorts(1);
    const store = openStore(fx.db);
    try {
      register(store, { name: "busy-worker", host: "elsewhere", now: new Date() });
    } finally {
      store.close();
    }
    const code = await fx.up(["--runner", "busy-worker"], p3);
    expect(code).toBe(3);
    expect(fx.envelope()).toMatchObject({ ok: false, reason: "runner-alive" });
  });

  test("the remembered login answers for every operator verb: after one up, register and approve ask for nothing", async () => {
    expect(await fx.up()).toBe(0);
    const tokenFile = join(fx.base, "w2-token");
    fx.lines = [];
    const registered = await runOperate("runner", ["register", "w2", "--repo", fx.repo, "--token-file", tokenFile, "--json"], line => fx.lines.push(line), { databaseFile: fx.db });
    expect(registered).toBe(0);
    expect(fx.envelope()).toMatchObject({ ok: true, command: "runner register" });
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    // The scripted approval (--yes --digest) is answered by the file too.
    fx.lines = [];
    expect(await runOperate("task", ["add", "remembered work", "--id", "t-remembered", "--repo", fx.repo, "--json"], line => fx.lines.push(line), { databaseFile: fx.db }), fx.lines.join("\n")).toBe(0);
    const configured = openStore(fx.db);
    configured.setPhaseConfig("installation", "build", "claude", "sonnet", "test", new Date());
    configured.setPhaseConfig("installation", "plan", "claude", "sonnet", "test", new Date()); // v47: every phase names an exact model
    configured.setPhaseConfig("installation", "review", "claude", "sonnet", "test", new Date());
    configured.close();
    fx.lines = [];
    expect(await runOperate("task", ["scope", "t-remembered", "--goal", "a goal", "--acceptance", "It is fixed and verified.|manual-review", "--json"], line => fx.lines.push(line), { databaseFile: fx.db }), fx.lines.join("\n")).toBe(0);
    const digest = String((fx.envelope()["scope"] as Record<string, unknown>)["digest"]);
    fx.lines = [];
    expect(await runOperate("task", ["approve", "t-remembered", "--yes", "--digest", digest, ...termsArgs(fx.db, "t-remembered"), "--json"], line => fx.lines.push(line), { databaseFile: fx.db }), fx.lines.join("\n")).toBe(0);
    expect(fx.envelope()).toMatchObject({ ok: true, command: "task approve" });
    // Under a signed hands-off mode, the remembered login is the mode's
    // signer for the CLI's scope filing too: the scope seals escalated
    // permissions and auto-approves, exactly as the console's form does.
    fx.lines = [];
    expect(await runOperate("mode", ["set", "--repo", fx.repo, "--name", "hands-off", "--days", "1", "--json"], line => fx.lines.push(line), { databaseFile: fx.db }), fx.lines.join("\n")).toBe(0);
    fx.lines = [];
    expect(await runOperate("task", ["add", "hands-off work", "--id", "t-hands-off", "--repo", fx.repo, "--json"], line => fx.lines.push(line), { databaseFile: fx.db }), fx.lines.join("\n")).toBe(0);
    fx.lines = [];
    expect(await runOperate("task", ["scope", "t-hands-off", "--goal", "a goal", "--acceptance", "It is fixed and verified.|manual-review", "--json"], line => fx.lines.push(line), { databaseFile: fx.db }), fx.lines.join("\n")).toBe(0);
    const sealed = fx.envelope()["scope"] as Record<string, unknown>;
    expect((sealed["profile"] as Record<string, unknown>)["permissionArgv"]).toBe("bypassPermissions");
    expect(fx.envelope()["approvedUnderMode"]).toBe(true);
    // A different --as than the remembered name is not answered by the file.
    fx.lines = [];
    const other = await runOperate("runner", ["register", "w3", "--repo", fx.repo, "--as", "somebody-else", "--json"], line => fx.lines.push(line), { databaseFile: fx.db });
    expect(other).not.toBe(0);
    expect(fx.envelope()).toMatchObject({ ok: false });
  });

  test("single-process shutdown triggers bounded force-exit and never closes the shared store while a role is still live", async () => {
    const port = await freePort();
    let releaseWait: () => void = () => {};
    const stalled = new Promise<void>(resolve => { releaseWait = resolve; });
    const waitSpy = vi.spyOn(DispatchCoordinator.prototype, "waitForRepo").mockReturnValueOnce(stalled);
    let workerClosed = false;
    let storeClosed = false;
    let workerClosedBeforeStoreClose: boolean | null = null;
    let resolveDrained: () => void = () => {};
    const drained = new Promise<void>(resolve => { resolveDrained = resolve; });
    const origClose = Object.getOwnPropertyDescriptor(DispatchCoordinator.prototype, "close")!.value as (this: DispatchCoordinator) => Promise<void>;
    const closeSpy = vi.spyOn(DispatchCoordinator.prototype, "close").mockImplementation(function (this: DispatchCoordinator) {
      return origClose.call(this).finally(() => {
        workerClosed = true;
        resolveDrained();
      });
    });
    let forcedExitCode: number | null = null;
    let resolveForcedExit: () => void = () => {};
    const forcedExit = new Promise<void>(resolve => { resolveForcedExit = resolve; });
    let readyResolve: () => void = () => {};
    let runnerName = "";
    const started = new Promise<void>(resolve => { readyResolve = resolve; });
    let runningSettled = false;
    const running = runOperate("up", ["--repo", fx.repo, "--port", String(port), "--single-process", "--stop-grace", "50", "--json"], line => {
      fx.lines.push(line);
      if (line.trim().startsWith("{")) {
        try { runnerName = String((JSON.parse(line) as { runner?: unknown }).runner ?? ""); } catch { /* ignore */ }
        readyResolve();
      }
    }, {
      databaseFile: fx.db,
      openDatabase: file => {
        const opened = openStore(file);
        const origStoreClose = opened.close.bind(opened);
        opened.close = () => {
          workerClosedBeforeStoreClose = workerClosed;
          storeClosed = true;
          origStoreClose();
        };
        return opened;
      },
      upSeams: {
        terminal: false,
        env: {},
        stopDeadlineMs: 150,
        singleProcessDoneDeadlineMs: 150,
        forceExit: code => {
          forcedExitCode = code;
          resolveForcedExit();
        },
      },
    });
    void running.then(() => { runningSettled = true; }, () => { runningSettled = true; });
    try {
      await Promise.race([started, running.then(code => { throw new Error(`up stopped early (${code}): ${fx.lines.join("\n")}`); })]);
      process.emit("SIGINT");
      await Promise.race([forcedExit, running.then(code => { throw new Error(`up returned (${code}) before forceExit`); })]);
      await Promise.resolve();
      // While the stalled worker is still live, forceExit fired at the deadline, but the shared store stays open.
      expect(forcedExitCode).toBe(1);
      expect(workerClosed).toBe(false);
      expect(storeClosed).toBe(false);
      expect(runningSettled).toBe(false);
      // Releasing the worker lets its final DB cleanup finish against the still-open store before store.close() runs.
      releaseWait();
      const code = await running;
      await drained;
      expect(waitSpy).toHaveBeenCalled();
      expect(code).not.toBe(0);
      expect(workerClosed).toBe(true);
      expect(storeClosed).toBe(true);
      expect(workerClosedBeforeStoreClose).toBe(true);
      expect(fx.lines.join("\n")).not.toMatch(/database is not open/i);
      const check = openStore(fx.db);
      try {
        // After a forced exit the watch either released its lease or stopped renewing it, so it has already expired.
        const lease = watchLeaseRow(check, runnerName, fx.repo);
        if (lease !== null) expect(Date.parse(lease.expiresAt)).toBeLessThanOrEqual(Date.now());
      } finally {
        check.close();
      }
    } finally {
      releaseWait();
      closeSpy.mockRestore();
      waitSpy.mockRestore();
      await running.catch(() => 1);
    }
  });
});
