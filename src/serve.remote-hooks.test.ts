import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { setImmediate } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { serverRequest } from "../test/server-request.js";
import { lockWaits, raceWrite } from "../test/writer-race.js";
import { resetFlexibleSignInsForRestore } from "./agent-thread/sign-in.js";
import { createDecisionServer, type ServeOptions } from "./serve.js";
import { openStore, shortWriterWait } from "./store.js";

const start = new Date("2026-12-01T00:00:00Z");

function consoleProbe(onBackgroundPass: () => void, extra: Partial<ServeOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "probe-"));
  const file = join(root, "orders.db");
  const store = openStore(file);
  const server = createDecisionServer({ store, evidenceRoot: root, readWorkers: 0, repo: "/repo/main", clock: () => start,
    backgroundChecks: true, onBackgroundPass, ...extra });
  let closing: Promise<void> | undefined;
  // Once, whoever asks first. It never listened, which is all its close may say.
  const close = () => closing ??= new Promise((resolve, reject) => server.close((error?: NodeJS.ErrnoException) =>
    error === undefined || error.code === "ERR_SERVER_NOT_RUNNING" ? resolve() : reject(error)));
  onTestFinished(async () => {
    await close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { file, server, store, close, probe: () => serverRequest(server, "/healthz") };
}

test("sign-in is checked again while learning recovery is still waiting", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.stubEnv("PATH", ""); // No asynchronous executable searches during agent detection.
  onTestFinished(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  const learning = Promise.withResolvers<"done">();
  let recovering = false, asked = 0, passes = 0;
  const { server } = consoleProbe(() => { passes++; }, {
    clock: () => new Date(), backgroundChecksMs: 100,
    learningRunner: () => { recovering = true; return learning.promise; },
    connectionProbe: async file => {
      if (file === "claude") asked++;
      return { code: 1, stdout: "", stderr: "", timedOut: false, notFound: true };
    },
  });
  try {
    server.emit("listening");
    await setImmediate();
    expect(recovering).toBe(true);
    expect(asked).toBe(1);
    vi.setSystemTime(Date.now() + 31_000); // Past the first answer's cache.
    await vi.advanceTimersByTimeAsync(100);
    expect(asked).toBe(2);
    expect(passes).toBe(0);
  } finally { learning.resolve("done"); }
});

test("the console closes only once what recovers learning has ended: it has the database open", async () => {
  const started = Promise.withResolvers<void>();
  let ended = false;
  const { server, close } = consoleProbe(() => {}, {
    learningRunner: async (_input, _deadlineMs, stop) => {
      started.resolve();
      await once(stop!, "abort");
      await setImmediate();
      ended = true;
      return "failed";
    },
  });
  server.emit("listening");
  await started.promise;
  await close();
  expect(ended).toBe(true);
});

test("/healthz answers while console upkeep contends with a worker writing to SQLite", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  onTestFinished(() => { vi.useRealTimers(); });
  let pass = Promise.withResolvers<void>();
  const { file, store, server, probe } = consoleProbe(() => pass.resolve());
  shortWriterWait(store, 400); // Bound a regression well below the normal 15 s wait per write.
  server.emit("listening");
  await pass.promise;
  pass = Promise.withResolvers<void>();
  vi.advanceTimersByTime(29_999);
  await setImmediate();
  resetFlexibleSignInsForRestore(store, { now: start, carried: ["one", "two"].map(person =>
    ({ person, generation: "a".repeat(32), accountGeneration: 1 })) });
  const remaining = () => store.handle.prepare("SELECT COUNT(*) AS n FROM flexible_sign_in").get()!["n"];
  // Start a probe at the actual write.
  const exec = store.handle.exec.bind(store.handle);
  let libraryProbe: Promise<{ status: number }> | undefined;
  const spy = vi.spyOn(store.handle, "exec").mockImplementation(sql => {
    if (sql.startsWith("DELETE FROM library_item")) {
      libraryProbe = setImmediate().then(probe);
    }
    exec(sql);
  });
  const release = new Int32Array(new SharedArrayBuffer(4));
  const writer = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new (require("node:sqlite").DatabaseSync)(workerData.file);
    db.exec("BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    Atomics.wait(workerData.release, 0, 0);
    db.close();
  `, { eval: true, env: {}, workerData: { file, release } });
  const exited = once(writer, "exit");
  const waits = lockWaits(store);
  try {
    await once(writer, "message");
    // Upkeep, the lead sweep and the background checks all fall due together.
    vi.advanceTimersByTime(1);
    expect((await setImmediate().then(probe)).status).toBe(200);
    // It did wait, and the console was never held behind the writer for long.
    expect(waits.total()).toBeGreaterThan(0);
    expect(waits.total()).toBeLessThan(250);
    await pass.promise;
    expect(remaining()).toBe(2);
    expect(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"]).toBe(400);
    expect((await libraryProbe)?.status).toBe(200);
    expect.soft(waits.total()).toBeLessThan(250);
  } finally {
    waits.stop();
    spy.mockRestore();
    Atomics.store(release, 0, 1);
    Atomics.notify(release, 0);
    await exited;
  }
  await setImmediate();
  // The next tick catches up. Race the second person's cleanup, which runs after an await.
  const blocked = await raceWrite(store, async () => {
    vi.advanceTimersByTime(5_000);
    await setImmediate();
  }, () => remaining() === 1);
  expect(remaining()).toBe(1);
  expect.soft(blocked).toBeLessThan(250);
  expect(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"]).toBe(400);
  vi.advanceTimersByTime(5_000);
  await setImmediate();
  expect(remaining()).toBe(0);
});
