import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { setImmediate } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import { serverRequest } from "../../test/server-request.js";
import { createDecisionServer } from "../serve.js";
import { openStore, shortWriterWait } from "../store.js";

const start = new Date("2026-12-01T00:00:00Z");

function consoleProbe(onBackgroundPass: () => void) {
  const root = mkdtempSync(join(tmpdir(), "probe-"));
  const file = join(root, "orders.db");
  const store = openStore(file);
  const server = createDecisionServer({ store, evidenceRoot: root, readWorkers: 0, repo: "/repo/main", clock: () => start,
    backgroundChecks: true, onBackgroundPass });
  onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { file, server, store, probe: () => serverRequest(server, "/healthz") };
}

test("/healthz answers while console upkeep contends with a worker writing to SQLite", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const first = Promise.withResolvers<void>();
  const { file, store, server, probe } = consoleProbe(first.resolve);
  shortWriterWait(store, 400); // Bound a regression well below the normal 15 s wait per write.
  server.emit("listening");
  await first.promise;
  vi.advanceTimersByTime(29_999);
  await setImmediate();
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
  try {
    await once(writer, "message");
    const sent = performance.now();
    // Upkeep, the lead sweep and the background checks all fall due together.
    vi.advanceTimersByTime(1);
    expect((await setImmediate().then(probe)).status).toBe(200);
    expect(performance.now() - sent).toBeLessThan(250);
  } finally {
    Atomics.store(release, 0, 1);
    Atomics.notify(release, 0);
    await exited;
  }
});
