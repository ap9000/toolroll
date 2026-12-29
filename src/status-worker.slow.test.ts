/** Exercise the console with real status commands (only throwaway stand-ins). Count the actual filesystem and
 * ACL calls in each isolate, including the independent diagnosis of a refused launcher. */
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { existsSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serverRequest } from "../test/server-request.js";
import { shortTempDir } from "../test/short-temp.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { PersistentSessions, SESSION_COOKIE } from "./server/session.js";
import { openStore, type Store } from "./store.js";
import { statusWorker, type StatusAnswer } from "./status-executor.js";
import { BACKGROUND_STATUS_TIMEOUT_MS } from "./status-probe.js";
import { setOwnerMode } from "./owner-mode.js";
import { loadPtySpawn, TerminalHost } from "./live-terminal.js";

const calls = vi.hoisted(() => ({
  bin: "",
  workers: new Set<import("node:child_process").ChildProcess>(),
  /** Workers started by loadWorkers, handed to the console in place of its next forks. */
  loaded: [] as import("node:child_process").ChildProcess[],
  loading: false,
  leaked: false,
  nativeStarts: 0,
  onAdmit: () => {},
  onTimeout: () => {},
  /** The commands' groups as the console hears of them, and whether one started while another still ran. */
  groups: [] as number[],
  overlapped: false,
  local: new Int32Array(5),
  instrument(target: Record<string, unknown>, count: (index: number) => void, folder: () => string) {
    for (const [i, name] of ["accessSync", "lstatSync", "spawnSync", "statSync", "realpathSync"].entries()) {
      const original = target[name];
      if (typeof original !== "function") continue;
      target[name] = Object.assign((...args: unknown[]) => {
        const bin = folder();
        const path = name === "spawnSync" && args[0] === "/bin/ls" ? (args[1] as string[]).at(-1) : args[0];
        if (bin && (path === bin || path === bin + "/claude" || path === bin + "/codex")) count(i);
        return Reflect.apply(original, target, args);
      }, original);
    }
    return target;
  },
}));
vi.mock("node:fs", async original => calls.instrument({ ...await original<typeof import("node:fs")>() }, i => Atomics.add(calls.local, i, 1), () => calls.bin));
vi.mock("node:child_process", async original => {
  const tools = await original<typeof import("node:child_process")>();
  const fork = (file: URL, args: string[], options: import("node:child_process").ForkOptions) => {
    if (!String(file).endsWith("status-worker-child.ts")) return tools.fork(file, args, options);
    const setup = `
      import { createRequire, syncBuiltinESMExports } from "node:module";
      const require = createRequire(process.argv[1]);
      const fs = require("node:fs");
      const bin = ${JSON.stringify(calls.bin)};
      const count = i => fs.appendFileSync(bin + "/counts", String(i));
      for (const name of ["node:fs", "node:child_process"]) ({${calls.instrument.toString()}}).instrument(require(name), count, () => bin);
      const access = fs.accessSync;
      let checks = 0;
      fs.accessSync = (...args) => {
        if (args[0] === bin + "/claude" && fs.existsSync(bin + "-block") && ++checks === Number(fs.readFileSync(bin + "-block", "utf8"))) {
          fs.writeFileSync(bin + "-waiting", "");
          const flag = new Int32Array(new SharedArrayBuffer(4));
          while (fs.existsSync(bin + "-block")) Atomics.wait(flag, 0, 0, 5);
        }
        return access(...args);
      };
      // Fire the command's deadline on its first output, before the console clock expires.
      const cp = require("node:child_process"), spawn = cp.spawn;
      cp.spawn = (...args) => {
        const child = spawn(...args);
        if (fs.existsSync(bin + "/early")) {
          const schedule = globalThis.setTimeout;
          globalThis.setTimeout = (expire, ms) => {
            globalThis.setTimeout = schedule;
            const timer = schedule(expire, ms);
            child.stdout.once("data", () => { clearTimeout(timer); expire(); });
            return timer;
          };
        }
        return child;
      };
      syncBuiltinESMExports();
      if (${calls.loading}) {
        // The worker listens for its job last, once everything it imports has run.
        const on = process.on;
        process.on = function (event, ...rest) {
          const listening = on.call(this, event, ...rest);
          if (event === "message") { process.on = on; process.send({ kind: "loaded" }); }
          return listening;
        };
      }
    `;
    // Exercise the same built entry as an installed console. Vitest's ensure-build verifies it before
    // collection. Compiling the whole Store with tsx under load can consume the entire enqueue budget.
    const worker = (calls.loading ? undefined : calls.loaded.shift()) ?? tools.fork(new URL("../dist/status-worker-child.js", file), args, { ...options,
      execArgv: ["--import", "data:text/javascript;base64," + Buffer.from(setup).toString("base64")] });
    if (calls.loading) return worker;
    calls.workers.add(worker);
    worker.on("message", message => {
      if (message && typeof message === "object" && "kind" in message) {
        if (message.kind === "started") calls.nativeStarts++;
        if (message.kind === "group" && "pid" in message && Number(message.pid) > 1) {
          calls.overlapped ||= calls.groups.some(group => { try { process.kill(-group, 0); return true; } catch { return false; } });
          calls.groups.push(Number(message.pid));
        }
        if (message.kind === "admit") calls.onAdmit();
        if (message.kind === "result" && "answer" in message && (message.answer as StatusAnswer | null)?.value.timedOut) calls.onTimeout();
      }
      if (JSON.stringify(message).includes("private-status-output")) calls.leaked = true;
    });
    worker.on("close", () => calls.workers.delete(worker));
    return worker;
  };
  return calls.instrument({ ...tools, fork }, i => Atomics.add(calls.local, i, 1), () => calls.bin);
});

const csrf = "c".repeat(64);
const cookie = `${SESSION_COOKIE}=${"a".repeat(64)}`;
let dir: string, store: Store, server: ReturnType<typeof createDecisionServer>, now: number;
const post = (path: string, data = {}) => serverRequest(server, path, { cookie, origin: "http://127.0.0.1:4180",
  "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
{ method: "POST", body: new URLSearchParams({ csrf, ...data }).toString() });
async function agents() {
  const reply = await serverRequest(server, "/engine/agents", { cookie, accept: "application/json" });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body).agents as { id: string; state: string; next: string | null }[];
}
function reset() {
  calls.local.fill(0);
  writeFileSync(join(calls.bin, "counts"), "");
}
function offLoop(phase: string) {
  expect.soft([...calls.local], phase + " console access, lstat, ls, stat, realpath").toEqual([0, 0, 0, 0, 0]);
  const counts = readFileSync(join(calls.bin, "counts"), "utf8");
  expect.soft(counts, phase + " worker access").toContain("0");
  expect.soft(counts, phase + " worker lstat").toContain("1");
  if (process.platform === "darwin") expect.soft(counts, phase + " worker ls").toContain("2");
  reset();
}
function stub(name: string, script: string) {
  const file = join(calls.bin, name);
  writeFileSync(file, script);
  chmodSync(file, 0o755);
}
/** Load real workers before a test's checks begin. On a busy macOS runner, importing the worker's modules took most
 * of the 3 s a check has (its command takes under 0.1 s), and a check that ends before its command starts is never
 * asked again. These tests are about where a check runs, so the wait for a loaded worker is theirs, not the check's. */
async function loadWorkers() {
  let ready = 0;
  calls.loading = true;
  try {
    for (let i = 0; i < 2; i++) {
      const worker = statusWorker();
      worker.once("message", () => { ready++; });
      calls.loaded.push(worker);
    }
  } finally { calls.loading = false; }
  await expect.poll(() => ready, { timeout: 30_000, message: "status workers loaded" }).toBe(2);
}
beforeEach(async () => {
  // Each resolution reads the ACL of every ancestor. Keep the stand-ins out of the deeply
  // nested macOS test root so that path depth alone cannot consume the real command deadline.
  dir = shortTempDir("status-console-");
  calls.bin = join(dir, "bin");
  mkdirSync(calls.bin);
  mkdirSync(join(dir, "state"));
  stub("claude", `#!/bin/sh
echo "$*" >> '${dir}/runs'
echo '{"loggedIn":true,"authMethod":"claude.ai","unused":"private-status-output"}'
`);
  stub("codex", "#!/bin/sh -e\nexit 0\n");
  vi.stubEnv("PATH", calls.bin + ":" + process.env.PATH);
  calls.leaked = false;
  calls.groups = []; calls.overlapped = false;
  calls.nativeStarts = 0;
  calls.onAdmit = () => {};
  calls.onTimeout = () => {};
  now = Date.now();
  store = openStore(join(dir, "state", "orders.db"));
  expect(addApprover(store, "alex", new Date(now)).ok).toBe(true);
  setOwnerMode(store, "fast", "alex", new Date(now));
  store.saveWebSession({ idHash: PersistentSessions.hash("a".repeat(64)), account: "alex", csrf, role: "approver",
    generation: store.approverGeneration("alex")!, createdAt: now, lastSeen: now, project: null, projectRevision: 0,
    ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
  await loadWorkers();
  reset();
});
/** Waits in real time. `expect.poll` moves a faked clock on by its interval at every look, which ran a check's three
 *  seconds out in about half that, and an answered check was then asked again. */
const realTimeout = setTimeout;
async function sooner<T>(look: () => T | Promise<T>, wanted: T, withinMs: number): Promise<void> {
  const until = performance.now() + withinMs;
  for (let seen = await look(); ; seen = await look()) {
    if (seen === wanted || performance.now() >= until) { expect(seen).toBe(wanted); return; }
    await new Promise(done => realTimeout(done, 50));
  }
}
/** From here the console's clock stands, ahead of the workers' own: no check's three seconds can run out, however slow
 *  the computer is. Wait with `sooner` after this, never `expect.poll`, which would move it. */
const stopClock = () => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() + 60_000 }); };
afterEach(async () => {
  vi.useRealTimers();
  release();
  for (const worker of calls.loaded.splice(0)) worker.kill("SIGKILL");
  await new Promise<void>(done => server.close(() => done()));
  store.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
const options = () => ({ store, evidenceRoot: join(dir, "state"), configDir: join(dir, "state"), clock: () => new Date(now),
  allowedHosts: ["127.0.0.1:4180"], readWorkers: 1, fenceAvailable: () => true, repos: [] });

test("startup, Check now and maintenance run status, ACLs and refusal diagnosis off the console", async () => {
  let complete!: () => void;
  const pass = new Promise<void>(done => { complete = done; });
  server = createDecisionServer({ ...options(), leadByDefault: true, backgroundChecks: true, onBackgroundPass: complete });
  await expect.poll(async () => (await agents()).length, { timeout: 10_000 }).toBeGreaterThan(0);
  const check = async (phase: string, runs: number) => {
    const seen = await agents();
    expect(seen.find(one => one.id === "claude")?.state).toBe("signed-in");
    expect(seen.find(one => one.id === "codex")).toMatchObject({ state: "unknown", next: expect.stringMatching(/interpreter arguments/) });
    expect(readFileSync(join(dir, "runs"), "utf8").trim().split("\n")).toEqual(Array(runs).fill("auth status --json"));
    offLoop(phase);
  };
  await check("startup", 1);
  expect((await post("/lead/check")).status).toBe(200);
  await check("Check now", 2);
  now += 31_000;
  server.emit("listening");
  await pass;
  await check("maintenance", 3);
  expect(calls.leaked).toBe(false);
});

test("an agent pane resolves both times off the console and admits only after the last check", async () => {
  const spawn = vi.fn(() => { throw Error("stand-in reached"); });
  server = createDecisionServer({ ...options(), terminalHost: new TerminalHost({ spawn, worktreeRoot: join(dir, "live") }) });
  const answer = await post("/term/agent/sign-in", { agent: "claude", password: "" });
  expect(answer.status, answer.body).toBe(409);
  expect(spawn).toHaveBeenCalledTimes(1);
  offLoop("terminal");
});

test("the current console projects exclude a terminal binary even when absent from the store", async () => {
  const spawn = vi.fn(() => { throw Error("unexpected launch"); });
  let repos: string[] = [];
  server = createDecisionServer({ ...options(), currentRepos: () => repos, terminalHost: new TerminalHost({ spawn, worktreeRoot: join(dir, "live") }) });
  repos = [calls.bin];
  const result = await post("/term/agent/sign-in", { agent: "claude" });
  expect(result.status).toBe(409);
  expect(spawn).not.toHaveBeenCalled();
  expect(result.body).toContain("inside a project");
});

test("a held display result cannot turn on a lead after a check refuses", async () => {
  let repos: string[] = [];
  server = createDecisionServer({ ...options(), currentRepos: () => repos });
  expect((await post("/lead/check")).status).toBe(200);
  expect((await agents()).find(one => one.id === "claude")?.state).toBe("signed-in");
  expect(store.getChatConfig()).toBeNull();
  repos = [calls.bin];
  const reply = await post("/settings/lead/on", { agent: "claude" });
  expect(reply.status, reply.body).toBe(303);
  expect(store.getChatConfig()).toBeNull();
  expect(readFileSync(join(dir, "runs"), "utf8")).toBe("auth status --json\n");
});

test("maintenance cannot lift a new pause using a cached answer from before the pause", async () => {
  let complete!: () => void;
  const pass = new Promise<void>(done => { complete = done; });
  server = createDecisionServer({ ...options(), leadByDefault: true, backgroundChecks: true, onBackgroundPass: complete });
  await expect.poll(async () => (await agents()).length, { timeout: 10_000 }).toBeGreaterThan(0);
  store.handle.prepare("INSERT INTO provider_auth_pause(provider, ordinal, auth_mode, opened_at, probe_saw_out) VALUES ('claude',1,'subscription',?,1)").run(new Date(now).toISOString());
  server.emit("listening");
  await pass;
  expect(readFileSync(join(dir, "runs"), "utf8")).toBe("auth status --json\n");
  expect(store.handle.prepare("SELECT lifted_at FROM provider_auth_pause WHERE provider='claude'").get()?.["lifted_at"]).toBeNull();
});

function block(resolution = 1) {
  writeFileSync(calls.bin + "-block", String(resolution));
}
function release() {
  rmSync(calls.bin + "-block", { force: true });
}
async function blocked() {
  await expect.poll(() => existsSync(calls.bin + "-waiting"), { timeout: 5_000 }).toBe(true);
}

test("a saved session ended while the terminal resolves prevents launch", async () => {
  const spawn = vi.fn(() => { throw Error("unexpected launch"); });
  server = createDecisionServer({ ...options(), terminalHost: new TerminalHost({ spawn, worktreeRoot: join(dir, "live") }) });
  block();
  const request = post("/term/agent/sign-in", { agent: "claude" });
  await blocked();
  store.handle.exec("DELETE FROM web_session");
  release();
  const reply = await request;
  expect(reply.status).toBe(409);
  expect(reply.body).toContain("Your access changed");
  expect(spawn).not.toHaveBeenCalled();
});

test("a real agent PTY starts on the worker, carries input and output, and exits", async () => {
  stub("claude", '#!/bin/sh\nif [ "$2" = login ]; then read word; echo "answered-$word"; else exit 1; fi\n');
  const host = new TerminalHost({ spawn: loadPtySpawn()!, databaseFile: store.databaseFile()!, worktreeRoot: join(dir, "live"), processes: () => new Map() });
  server = createDecisionServer({ ...options(), terminalHost: host });
  const reply = await post("/term/agent/sign-in", { agent: "claude" });
  expect(reply.status, reply.body).toBe(200);
  const { id } = JSON.parse(reply.body);
  let output = "";
  host.attach(id, { output: bytes => { output += bytes.toString(); }, control() {} });
  host.resize(id, 80, 24);
  expect(host.input(id, "hello\n")).toBe(true);
  await expect.poll(() => output).toContain("answered-hello");
  await expect.poll(() => host.get(id)).toBeNull();
  expect(calls.nativeStarts).toBe(1);
});

test.each([1, 2])("a project registered during status resolution %i prevents execution", async resolution => {
  server = createDecisionServer(options());
  block(resolution);
  const check = post("/lead/check");
  await blocked();
  store.upsertProject(calls.bin, "now-a-project", new Date(now));
  release();
  expect(JSON.parse((await check).body).agent).toBe(false);
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

test("a changed registry during status resolution refuses before launch", async () => {
  server = createDecisionServer(options());
  block();
  const check = post("/lead/check");
  await blocked();
  writeFileSync(join(dir, "state", "repos.json"), "broken");
  release();
  expect(JSON.parse((await check).body).agent).toBe(false);
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

test("identical checks share a probe while health answers, and a later forced check resolves again", async () => {
  server = createDecisionServer(options());
  const check = () => post("/settings/connection/check", { provider: "claude" });
  block();
  const first = check();
  await blocked();
  const other = check();
  expect((await serverRequest(server, "/healthz")).status).toBe(200);
  expect(calls.workers.size).toBe(1);
  release();
  expect((await Promise.all([first, other])).map(one => one.status)).toEqual([303, 303]);
  expect(readFileSync(join(dir, "runs"), "utf8")).toBe("auth status --json\n");
  chmodSync(join(calls.bin, "claude"), 0o777);
  expect((await check()).status).toBe(303);
  expect(readFileSync(join(dir, "runs"), "utf8")).toBe("auth status --json\n");
});

test("a changed PATH while a probe resolves cannot authorize the old command", async () => {
  server = createDecisionServer(options());
  block();
  const first = post("/lead/check");
  await blocked();
  const other = join(dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, "claude"), "#!/bin/sh -e\nexit 0\n", { mode: 0o755 });
  vi.stubEnv("PATH", other);
  release();
  expect(JSON.parse((await first).body).agent).toBe(false);
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

test("startup gives a timed-out sign-in command one more worker check for the first task", async () => {
  stub("claude", `#!/bin/sh
echo "$*" >> '${dir}/runs'
if [ ! -f '${dir}/asked' ]; then
  echo started > '${dir}/asked'
  exec /bin/sleep 30
fi
echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'
`);
  calls.onTimeout = stopClock;
  server = createDecisionServer({ ...options(), leadByDefault: true });
  await sooner(async () => (await agents()).length > 0, true, 45_000);
  expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "claude" });
  expect(readFileSync(join(dir, "runs"), "utf8").trim().split("\n")).toEqual(["auth status --json", "auth status --json"]);
  offLoop("startup after timeout");
});

test("filing retries after the worker reaps both timed-out commands before the console timer", async () => {
  const repo = join(dir, "shop");
  mkdirSync(repo);
  const early = join(calls.bin, "early");
  writeFileSync(early, "");
  stub("claude", `#!/bin/sh
echo "$*" >> '${dir}/runs'
if [ -f '${early}' ]; then exec /usr/bin/tail -f '${dir}/runs'; fi
/bin/sleep 3.5
echo '{"loggedIn":true,"authMethod":"claude.ai"}'
`);
  let timeouts = 0;
  calls.onTimeout = () => {
    // First result arrives early. The second crosses the deadline between group exit and result.
    if (++timeouts === 2) vi.spyOn(Date, "now").mockReturnValueOnce(Date.now() + BACKGROUND_STATUS_TIMEOUT_MS);
  };
  server = createDecisionServer({ ...options(), repos: [repo], leadByDefault: true });
  try {
    await expect.poll(async () => (await agents()).length, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(timeouts).toBe(2);
    expect(calls.groups).toHaveLength(2);
    expect(calls.overlapped).toBe(false);
    expect(store.phaseConfig("installation", "build")).toBeNull();
    rmSync(early);
    stopClock();
    await post("/tasks/add", { repo, title: "Fix the typo in the README" });
    expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "claude" });
    expect(readFileSync(join(dir, "runs"), "utf8").trim().split("\n")).toEqual(Array(3).fill("auth status --json"));
  } finally { vi.restoreAllMocks(); }
});

test("a command that crashed is never run again because its diagnosis outlasted the deadline", async () => {
  const repo = join(dir, "shop");
  mkdirSync(repo);
  // The command itself holds the folder checks that follow it, so the deadline passes after it has exited.
  stub("claude", `#!/bin/sh
echo "$*" >> '${dir}/runs'
printf 1 > '${calls.bin}-block'
exit 126
`);
  const runs = () => readFileSync(join(dir, "runs"), "utf8").trim().split("\n");
  server = createDecisionServer({ ...options(), repos: [repo], leadByDefault: true });
  await blocked();
  // A second attempt would stop at the same held check, before it ran the command.
  rmSync(calls.bin + "-waiting");
  await expect.poll(async () => (await agents()).length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(existsSync(calls.bin + "-waiting")).toBe(false);
  release();
  await post("/tasks/add", { repo, title: "Fix the typo in the README" });
  expect(runs()).toHaveLength(1);
});

test("a sign-in that couldn't be read is asked again on the next background pass, not two minutes later", async ({ onTestFinished }) => {
  // Busy computer: the startup check, its one retry and the first pass all run out of time; the next pass (30 s on)
  // must ask again, or the welcome says "couldn't check" for two minutes. The test says when it stops being busy:
  // a check stopped before it writes its line would leave a count of lines one short.
  stub("claude", `#!/bin/sh
echo "$*" >> '${dir}/runs'
if [ ! -f '${dir}/free' ]; then exec /bin/sleep 30; fi
echo answered >> '${dir}/answers'
/bin/sleep 3.5
echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'
`);
  let passes = 0;
  server = createDecisionServer({ ...options(), leadByDefault: true, backgroundChecks: true, onBackgroundPass: () => { passes += 1; } });
  await expect.poll(() => existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").trim().split("\n").length : 0, { timeout: 15_000 }).toBe(2);
  await expect.poll(async () => (await agents()).find(one => one.id === "claude")?.state, { timeout: 15_000 }).toBe("unknown");
  // The console's deadlines, maintenance interval and age check all read this clock. It keeps real time until the
  // computer stops being busy, then moves only when the test moves it. Workers and IPC stay real.
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setTimerTickMode("interval");
  onTestFinished(() => { vi.useRealTimers(); });
  const started = Date.now();
  server.emit("listening");
  await sooner(() => passes, 1, 15_000);
  expect((await agents()).find(one => one.id === "claude")?.state).toBe("unknown");
  // The checks that ran out of time ended their workers, so the next pass needs loaded ones too (loadWorkers).
  await loadWorkers();
  writeFileSync(join(dir, "free"), "");
  // The command answers after 3.5 real seconds, longer than a check may take. The clock stops exactly at the next pass,
  // so no deadline can go by while that check runs, however slow the computer is.
  vi.setTimerTickMode("manual");
  await vi.advanceTimersByTimeAsync(started + 30_000 - Date.now());
  await sooner(() => passes, 2, 15_000);
  await sooner(async () => (await agents()).find(one => one.id === "claude")?.state, "signed-in", 45_000);
  // One answered check, asked once.
  expect(readFileSync(join(dir, "answers"), "utf8").trim().split("\n")).toEqual(["answered"]);
}, 90_000);

test("the enqueue deadline includes a blocked resolution and no late command starts", async () => {
  server = createDecisionServer(options());
  block();
  const check = post("/settings/connection/check", { provider: "claude" });
  await blocked();
  expect((await check).status).toBe(303);
  release();
  await expect.poll(() => calls.workers.size, { timeout: 5_000 }).toBe(0);
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

for (const end of ["timeout", "worker crash", "shutdown"]) {
  test(end + " leaves no status process group", async () => {
    const record = join(dir, "pids");
    stub("claude", `#!/bin/sh
trap "echo stopped > '${dir}/term'" TERM
(trap '' TERM; exec /bin/sleep 30) &
echo "$$ $! $PWD" > '${record}'
wait $!
wait $!
`);
    server = createDecisionServer(options());
    const check = post("/settings/connection/check", { provider: "claude" });
    await expect.poll(() => existsSync(record) && readFileSync(record, "utf8").includes("toolroll-status-"), { timeout: 5_000 }).toBe(true);
    const [leader, child, cwd] = readFileSync(record, "utf8").trim().split(" ");
    if (end === "worker crash") for (const worker of calls.workers) worker.kill("SIGKILL");
    if (end === "shutdown") await new Promise<void>(done => server.close(() => done()));
    expect((await check).status).toBe(303);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const pids = [Number(leader), Number(child)];
    expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 1)).toBe(true);
    await expect.poll(() => pids.filter(alive), { timeout: 3_000 }).toEqual([]);
    // Inside the guard on Linux those numbers are its own: the group as this computer knows it is gone too.
    expect(calls.groups).toHaveLength(1);
    await expect.poll(() => alive(-calls.groups[0]!), { timeout: 3_000 }).toBe(false);
    await expect.poll(() => existsSync(cwd!)).toBe(false);
    if (end === "timeout") expect(existsSync(join(dir, "term"))).toBe(true);
  });
}

test("Check now cannot turn a worker crash into a second launch and a signed-in answer", async () => {
  server = createDecisionServer(options());
  block();
  const check = post("/lead/check");
  await blocked();
  // A sibling can already have replied. Its idle slot remains reusable until close,
  // even after SIGKILL. Finish the simulated crash before requesting recovery.
  await Promise.all([...calls.workers].map(worker => new Promise<void>(resolve => {
    worker.once("close", () => resolve());
    worker.kill("SIGKILL");
  })));
  release();
  expect(JSON.parse((await check).body).agent).toBe(false);
  expect(existsSync(join(dir, "runs"))).toBe(false);
  expect((await agents()).find(agent => agent.id === "claude")?.state).toBe("unknown");
  // The crash ended every worker, so recovery needs loaded ones too (loadWorkers).
  await loadWorkers();
  expect((await post("/settings/lead/on", { agent: "claude" })).status).toBe(303);
  expect((await agents()).find(agent => agent.id === "claude")?.state).toBe("signed-in");
});

test("a refusal while the PATH folder changes is final for this check", async () => {
  server = createDecisionServer(options());
  block();
  const check = post("/lead/check");
  await blocked();
  const other = join(dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, "claude"), readFileSync(join(calls.bin, "claude")), { mode: 0o755 });
  vi.stubEnv("PATH", other);
  release();
  expect(JSON.parse((await check).body).agent).toBe(false);
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

test("a changed authentication mode invalidates a subscription answer before launch", async () => {
  server = createDecisionServer({ ...options(), connectionHome: dir });
  block();
  const check = post("/lead/check");
  await blocked();
  mkdirSync(join(dir, ".toolroll", "keys"), { recursive: true });
  writeFileSync(join(dir, ".toolroll", "keys", "claude.auth"), "api-key");
  release();
  expect(JSON.parse((await check).body).agent).toBe(false);
  expect(store.getChatConfig()).toBeNull();
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

test("a permission change while the worker waits for console inputs is caught before status launch", async () => {
  server = createDecisionServer(options());
  calls.onAdmit = () => chmodSync(join(calls.bin, "claude"), 0o777);
  expect(JSON.parse((await post("/lead/check")).body).agent).toBe(false);
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

test("a project registered during terminal resolution also prevents launch", async () => {
  const spawn = vi.fn(() => { throw Error("unexpected launch"); });
  server = createDecisionServer({ ...options(), terminalHost: new TerminalHost({ spawn, worktreeRoot: join(dir, "live") }) });
  block(2);
  const check = post("/term/agent/sign-in", { agent: "claude" });
  await blocked();
  store.upsertProject(calls.bin, "now-a-project", new Date(now));
  release();
  expect((await check).status).toBe(409);
  expect(spawn).not.toHaveBeenCalled();
});

test("an otherwise idle console waits for its status workers on close", async () => {
  server = createDecisionServer(options());
  // Run outside Vitest's open handles. An unsettled top-level await exits Node with code 13.
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const script = `
    import { StatusExecutor } from "./dist/status-executor.js";
    import { openStore } from "./dist/store.js";
    const store = openStore(":memory:");
    const status = new StatusExecutor(store, () => [], () => new Date(), process.env.HOME);
    // Only a finished check leaves an idle worker. Its deadline is read first: move it, so starting that worker on a
    // busy computer isn't counted. The limit below still catches a check or a close that never settles.
    const now = Date.now;
    Date.now = () => { Date.now = now; return now() + 60_000; };
    const answer = await status.check("claude", "claude", ["auth", "status", "--json"]);
    await status.close();
    store.close();
    console.log(answer.state);
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    env: { PATH: calls.bin, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), TMPDIR: dir }, timeout: 45_000,
  });
  expect(stdout.trim()).toBe("connected");
});

test("the second resolution still uses the PATH in effect at that resolution", async () => {
  server = createDecisionServer(options());
  const { statusProbe } = await import("./status-probe.js");
  const env = { PATH: calls.bin };
  let passes = 0;
  const probe = statusProbe({ store, env, timeoutMs: 3_000, aclFor: () => {
    if (++passes === 2) env.PATH = dir;
    return () => ({ ok: true });
  } });
  expect((await probe("claude", [])).code).toBe(126);
  expect(existsSync(join(dir, "runs"))).toBe(false);
});

test("a key-mode installation lookup uses no synchronous status filesystem calls", async () => {
  mkdirSync(join(dir, ".toolroll", "keys"), { recursive: true });
  writeFileSync(join(dir, ".toolroll", "keys", "claude.auth"), "api-key");
  server = createDecisionServer({ ...options(), connectionHome: dir });
  await post("/lead/check");
  expect((await agents()).find(one => one.id === "claude")?.state).toBe("signed-out");
  expect(existsSync(join(dir, "runs"))).toBe(false);
  offLoop("key mode");
});
