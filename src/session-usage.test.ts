import { hostname } from "node:os";
import { expect, test } from "vitest";
import { fakePid } from "../test/fake-pid.js";
import { liveBuild } from "../test/live-steer-fixture.js";
import { snapshotLiveRuns } from "./peek-cli.js";
import { groupSampler } from "./session-usage-thread.js";
import { knownGroupUsage, withSessionUsage } from "./session-usage.js";
import { openStore } from "./store.js";

const now = new Date("2026-12-01T12:00:00Z");
const [A, B, C, D, E, F] = [0, 1, 2, 3, 4, 5].map(fakePid) as [number, number, number, number, number, number];
const started = "Tue Dec  1 12:00:00 2026";

test("peek reports one total per open group and drops an exit during the read", async () => {
  const store = openStore(":memory:");
  try {
    const { runId } = liveBuild(store, now);
    const panes = snapshotLiveRuns(store, ".", now);
    const record = store.handle.prepare("INSERT INTO run_process (run, pid, host, process_group, observed_at) VALUES (?, ?, ?, 1, ?)");
    for (const pid of [A, A, D, E]) record.run(runId, pid, hostname(), now.toISOString());
    record.run(runId, F, "other.invalid", now.toISOString());
    let reads = 0;
    const sample = groupSampler(() => {
      reads++;
      return [
        `${B} ${A}   1.2 4096 S+ ${started}`,
        `${A} ${A} 120.3 1024 S  ${started}`,
        `${C} ${A}  90.0 2048 Z  ${started}`,
        `${D} ${D}   0.0 1024 Ss ${started}`,
        `${E} ${E}  10.0 1024 R  ${started}`,
        `${F} ${F}  10.0 1024 R  ${started}`,
      ].join("\n");
    }, () => 0);
    const result = await withSessionUsage(store, panes, async rows => {
      const sampled = sample(rows);
      store.handle.prepare("UPDATE run_process SET exited_at = ? WHERE pid = ?").run(now.toISOString(), E);
      return sampled;
    }, () => 0);
    const witness = Number(store.handle.prepare("SELECT id FROM run_process WHERE pid = ? ORDER BY id LIMIT 1").get(A)?.["id"]);
    expect(knownGroupUsage(store, runId, witness, A, () => 10)).toEqual({ cpuPercent: 121.5, rssBytes: 5120 * 1024 });
    expect(knownGroupUsage(store, runId, witness, A, () => 2_001)).toBeUndefined();
    expect(knownGroupUsage(store, runId + 1, witness, A, () => 10)).toBeUndefined();
    expect(result[0]).toMatchObject({ runId, cpuPercent: 121.5, rssBytes: 6144 * 1024 });
    const again = await withSessionUsage(store, panes, async rows => sample(rows));
    expect(again).toEqual(result);
    expect(reads).toBe(1);
    store.handle.prepare("UPDATE run_process SET exited_at = ?").run(now.toISOString());
    expect(await withSessionUsage(store, panes)).toEqual(panes);
  } finally { store.close(); }
});

test("narrow, empty and out-of-order samples preserve fresh readings until they expire", async () => {
  const store = openStore(":memory:");
  try {
    const { runId } = liveBuild(store, now);
    const insert = store.handle.prepare("INSERT INTO run_process (run, pid, host, process_group, observed_at) VALUES (?, ?, ?, 1, ?)");
    const record = (pid: number) => Number(insert.run(runId, pid, hostname(), now.toISOString()).lastInsertRowid);
    const a = record(A), b = record(B);
    let time = 0;
    const clock = () => time;
    const usage = { cpuPercent: 42, rssBytes: 2048 };
    const sample = (ids: number[]) => withSessionUsage(store, [{ runId }], async () => new Map(ids.map(id => [id, usage])), clock);
    const read = (id: number, pid: number) => knownGroupUsage(store, runId, id, pid, clock);
    await sample([a]);
    await sample([]);
    expect.soft(read(a, A)).toEqual(usage);
    await sample([a]);
    await sample([b]);
    expect.soft(read(a, A)).toEqual(usage);
    await withSessionUsage(store, [{ runId }], async () => {
      time = 100;
      await sample([a]);
      return new Map([[a, { cpuPercent: 1, rssBytes: 10 }]]);
    }, clock);
    expect.soft(read(a, A)).toEqual(usage);
    time = 2_000;
    expect(read(b, B)).toBeUndefined();
    expect.soft(read(a, A)).toEqual(usage);
    const ids = Array.from({ length: 256 }, (_, i) => record(fakePid(i + 2)));
    await sample(ids);
    expect(read(a, A)).toBeUndefined();
    expect(read(ids[255]!, fakePid(257))).toEqual(usage);
  } finally { store.close(); }
});

test("an idle group is measured, a missing or recycled leader has no reading", () => {
  const row = { id: 1, run: 8, pid: A, host: hostname(), machineId: null, bootId: null, observed: now.toISOString(), runStart: now.toISOString() };
  let tick = 0;
  let table = `${A} ${A} 0.0 900 S ${started}`;
  const sample = groupSampler(() => table, () => tick);
  expect(sample([row]).get(1)).toEqual({ cpuPercent: 0, rssBytes: 921600 });
  for (table of ["", "unreadable", `${A} ${A} 1.0 10 S Tue Dec  1 11:59:00 2026`, `${B} ${A} 1.0 10 S ${started}`, `${A} ${A} 1.0 10 S Tue Dec  1 12:30:00 2026`]) {
    tick += 3_000;
    expect(sample([row]).size).toBe(0);
  }
});
