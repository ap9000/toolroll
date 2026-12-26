import { describe, expect, test } from "vitest";
import { buildIdentity, memoryChannel, parentMessage, RoleGenerations, ROLE_NOT_READY_REPLACEMENTS, roleMessage, startMessage, type RoleToParent } from "./up-processes.js";
import { fakePid } from "../test/fake-pid.js";

const consoleConfig = { host: "127.0.0.1", port: 4180, allowedHosts: null, publicUrl: null, localRunner: "mac", poolRoot: "/s/worktrees", repos: ["/r"], projectRoots: [], registryPath: "/s/repos.json", editor: false, startAuthority: "full" };
const workerConfig = { runner: "mac", token: "runner-token", repos: ["/r"], pinnedRepos: [], projectRoots: [], registryPath: "/s/repos.json", pool: "/s/worktrees",
  forMs: null, publicUrl: null, stopGraceMs: 30_000, verbose: false, terminal: false, leaseWaitMs: 105_000 };
const start = (role: string, config: unknown) => ({ type: "start", role, databaseFile: "/s/orders.db", containment: null, build: "1.0.0+abc", config });

describe("the messages between up and its two roles", () => {
  test("a start is exactly one role's config: a console is never handed the runner token", () => {
    expect(startMessage(start("console", consoleConfig))?.role).toBe("console");
    expect(startMessage(start("worker", workerConfig))?.role).toBe("worker");
    for (const bad of [
      start("console", { ...consoleConfig, token: "runner-token" }),
      start("console", workerConfig),
      start("worker", { ...workerConfig, token: "" }),
      start("worker", { ...workerConfig, port: 4180 }),
      start("lead", consoleConfig),
      { ...start("console", consoleConfig), databaseFile: "" },
      { ...start("console", consoleConfig), build: 7 },
      start("console", { ...consoleConfig, repos: ["/r", 3] }),
      start("console", { ...consoleConfig, port: 70_000 }),
      // Easy-start C4: a console start names how `up` was authorised, as exactly one of three words.
      start("console", { ...consoleConfig, startAuthority: undefined }),
      start("console", { ...consoleConfig, startAuthority: "local-owner" }),
      start("console", { ...consoleConfig, startAuthority: true }),
      null, "start", [],
    ]) expect(startMessage(bad), JSON.stringify(bad)).toBeNull();
  });

  test("a role speaks only its own part: the worker names no address and no sign-in link, the console no projects", () => {
    expect(roleMessage({ type: "ready", role: "worker", build: "b", pid: fakePid(9), url: null, port: null }, "worker")).not.toBeNull();
    expect(roleMessage({ type: "ready", role: "worker", build: "b", pid: fakePid(9), url: "http://x/", port: 1 }, "worker")).toBeNull();
    expect(roleMessage({ type: "ready", role: "console", build: "b", pid: fakePid(9), url: null, port: null }, "console")).toBeNull();
    expect(roleMessage({ type: "ready", role: "console", build: "b", pid: fakePid(9), url: "http://x/", port: 1 }, "worker")).toBeNull();
    expect(roleMessage({ type: "sign-in-link", id: 1, link: "/login/once/x" }, "worker")).toBeNull();
    expect(roleMessage({ type: "repos", repos: ["/r"] }, "console")).toBeNull();
    expect(roleMessage({ type: "log", line: "x".repeat(20_000) }, "worker")).toBeNull();
    // The worker's liveness word (self-healing): only from the worker, and only in its exact shape.
    const health = { repo: "/r", leaseLive: true, lastPassAt: null, stopping: false, cleanup: null };
    expect(roleMessage({ type: "alive", stopping: false, repos: [health], liveBuilds: 0 }, "worker")).toEqual({ type: "alive", stopping: false, repos: [health], liveBuilds: 0 });
    expect(roleMessage({ type: "alive", stopping: false, repos: [health], liveBuilds: 0 }, "console")).toBeNull();
    expect(roleMessage({ type: "alive", stopping: "no", repos: [], liveBuilds: 0 }, "worker")).toBeNull();
    expect(roleMessage({ type: "alive", stopping: false, repos: [], liveBuilds: -1 }, "worker")).toBeNull();
    expect(roleMessage({ type: "alive", stopping: false, repos: [{ ...health, leaseLive: "yes" }], liveBuilds: 0 }, "worker")).toBeNull();
    expect(parentMessage({ type: "repos", repos: ["/r"] })).toEqual({ type: "repos", repos: ["/r"] });
    expect(roleMessage({ type: "deferred", repos: ["/a", "/b"], unavailable: ["/b"] }, "worker")).toEqual({ type: "deferred", repos: ["/a", "/b"], unavailable: ["/b"] });
    expect(roleMessage({ type: "deferred", repos: ["/a"], unavailable: [""] }, "worker")).toBeNull();
    expect(parentMessage({ type: "deferred", repos: ["/a", "/b"], unavailable: ["/b"] })).toEqual({ type: "deferred", repos: ["/a", "/b"], unavailable: ["/b"] });
    expect(parentMessage({ type: "deferred", repos: ["/a"], unavailable: [7] })).toBeNull();
    expect(parentMessage({ type: "run-builds" })).toBeNull();
    expect(parentMessage({ type: "sign-in-link", id: -1, kind: "full", account: "a" })).toBeNull();
    // A link request is a full one naming its account, or a local one naming none: anything else asks for nothing.
    expect(parentMessage({ type: "sign-in-link", id: 1, kind: "full", account: "a" })).toEqual({ type: "sign-in-link", id: 1, kind: "full", account: "a" });
    expect(parentMessage({ type: "sign-in-link", id: 1, kind: "local" })).toEqual({ type: "sign-in-link", id: 1, kind: "local" });
    for (const bad of [{ id: 1, account: "a" }, { id: 1, kind: "full" }, { id: 1, kind: "local", account: "a" }, { id: 1, kind: "local-owner" }, { id: 1, kind: "none", account: "a" }]) {
      expect(parentMessage({ type: "sign-in-link", ...bad }), JSON.stringify(bad)).toBeNull();
    }
  });

  test("in one process the same checks apply, delivered on a later turn", async () => {
    const channel = memoryChannel("worker");
    const got: RoleToParent[] = [];
    channel.parent.onMessage(message => got.push(message));
    channel.port.send({ type: "repos", repos: ["/r"] });
    channel.port.send({ type: "ready", role: "worker", build: "b", pid: 1, url: "http://x/", port: 1 } as RoleToParent);
    expect(got).toEqual([]);
    await Promise.resolve();
    expect(got).toEqual([{ type: "repos", repos: ["/r"] }]);
  });

  test("memoryChannel latches a stop sent before the role installs its stop handler", () => {
    const soft = memoryChannel("worker");
    soft.parent.stop(false);
    const seenSoft: boolean[] = [];
    soft.port.onStop(hard => seenSoft.push(hard));
    expect(seenSoft).toEqual([false]);

    const escalated = memoryChannel("worker");
    escalated.parent.stop(false);
    escalated.parent.stop(true);
    const seenHard: boolean[] = [];
    escalated.port.onStop(hard => seenHard.push(hard));
    expect(seenHard).toEqual([true]);
  });

  test("a build identity is the version and the exact module code; an unreadable one matches nothing", () => {
    const here = new URL(import.meta.url).pathname;
    expect(buildIdentity("1.2.3", here)).toBe(buildIdentity("1.2.3", here));
    expect(buildIdentity("1.2.3", here)).not.toBe(buildIdentity("1.2.4", here));
    expect(buildIdentity("1.2.3", "/nonexistent")).not.toBe(buildIdentity("1.2.3", "/nonexistent"));
  });
});

describe("a supervised role's generations (Codex review round 1, finding 5)", () => {
  test("readiness is per generation: a replacement's refusal stops `up`; a crash after readiness restarts", () => {
    // The reproduction: ready once, then a replacement refuses (another build). It used to restart forever.
    const refused = new RoleGenerations();
    refused.spawned(); expect(refused.ready()).toBe(true); expect(refused.ended()).toBe("restart");
    refused.spawned(); refused.refused("the worker is a different build"); expect(refused.ended()).toBe("end");
    expect(refused.refusedWith()).toBe("the worker is a different build");
    // Never ready: the start fails as one, as before the split.
    const never = new RoleGenerations();
    never.spawned(); expect(never.ended()).toBe("fail-start");
    // A crash after each readiness keeps restarting.
    const crashy = new RoleGenerations();
    for (let at = 0; at < 10; at++) { crashy.spawned(); expect(crashy.ready()).toBe(at === 0); expect(crashy.ended()).toBe("restart"); }
    // Replacements that keep ending before readiness, with nothing said, keep restarting (self-healing, item 6): past
    // a bounded number they are "still restarting", never an end; one that becomes ready again clears it.
    const silent = new RoleGenerations();
    silent.spawned(); silent.ready(); silent.ended();
    const verdicts: string[] = [];
    for (let at = 0; at < ROLE_NOT_READY_REPLACEMENTS * 3; at++) { silent.spawned(); verdicts.push(silent.ended()); }
    expect(verdicts).toEqual(Array(ROLE_NOT_READY_REPLACEMENTS * 3).fill("restart"));
    expect(silent.struggling()).toBe(true);
    silent.spawned(); silent.ready(); expect(silent.ended()).toBe("restart");
    expect(silent.struggling()).toBe(false);
    // A refusal belongs to its generation: the next spawn starts clean.
    const clean = new RoleGenerations();
    clean.spawned(); clean.ready(); clean.refused("x"); clean.spawned();
    expect(clean.refusedWith()).toBeNull();
  });
});

test.each([true, false])("a waiting worker receives a start only if the console succeeds (ready = %s)", async ok => {
  const { startUpRole } = await import("./operate.js");
  const { openStore } = await import("./store.js");
  const { shortTempDir } = await import("../test/short-temp.js");
  const { join } = await import("node:path");
  const { rmSync } = await import("node:fs");
  const root = shortTempDir("up-wait-");
  const databaseFile = join(root, "orders.db");
  const store = openStore(databaseFile);
  const consoleReady = Promise.withResolvers<boolean>();
  let pid = 0, starts = 0;
  const worker = startUpRole({
    role: "worker", split: true, build: "other-build", shutdownMs: 1000, waitForConsole: consoleReady.promise,
    context: { store, databaseFile, clock: () => new Date(), now: new Date(), json: false, write: () => {},
      evidenceRoot: root, telegramTokenFile: join(root, "telegram") },
    onSpawned: id => { pid = id; return true; },
    // A mismatched build gives an observable reply to the start without ever starting an engine.
    start: () => {
      starts++;
      return { type: "start", role: "worker", databaseFile, containment: null, build: "other-build", config: workerConfig };
    },
    onMessage: () => {}, onReady: () => {}, onEnded: () => {},
  });
  try {
    expect(pid).toBeGreaterThan(0);
    expect(process.kill(pid, 0)).toBe(true);
    expect(starts).toBe(0);
    consoleReady.resolve(ok);
    await worker.done;
    expect(starts).toBe(ok ? 1 : 0);
    if (ok) expect(await worker.ready).toMatchObject({ ok: false, detail: expect.stringContaining("different build") });
    expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: "ESRCH" }));
  } finally {
    consoleReady.resolve(false);
    worker.kill();
    await worker.done;
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
