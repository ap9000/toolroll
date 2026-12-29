import { MessageChannel, Worker } from "node:worker_threads";
import type { Store } from "./store.js";

export type SessionUsage = { cpuPercent: number; rssBytes: number };
export type GroupWitness = { id: number; run: number; pid: number; host: string; machineId: string | null; bootId: string | null; observed: string; runStart: string };
type Session = { runId: number; endedAt?: string | null };

// A session read may reuse the Live grid's last verified group measurements, never wake its machine-wide sampler.
type Reading = { run: number; pid: number; at: number; usage: SessionUsage };
const recent = new WeakMap<Store, Map<number, Reading>>();
const tick = () => performance.now();

export function knownGroupUsage(store: Store, run: number, id: number, pid: number, clock = tick): SessionUsage | undefined {
  const sample = recent.get(store)?.get(id);
  if (!sample || sample.run !== run || sample.pid !== pid) return;
  const age = clock() - sample.at;
  return age >= 0 && age < 2_000 ? sample.usage : undefined;
}

let reader: Worker | undefined;
let idle: NodeJS.Timeout | undefined;

// Only requests for visible runs wake the reader. Keep one thread warm across nearby
// refreshes. Its only timer is here, to release it after the last viewer leaves.
function readGroups(rows: GroupWitness[]): Promise<Map<number, SessionUsage>> {
  if (!reader) {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
    const thread = import.meta.url.endsWith(".ts")
      ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./session-usage-thread.ts", import.meta.url).href)}); });`, { eval: true, env })
      : new Worker(new URL("./session-usage-thread.js", import.meta.url), { env });
    reader = thread;
    thread.once("error", () => { if (reader === thread) reader = undefined; });
    thread.once("exit", () => { if (reader === thread) reader = undefined; });
    thread.unref();
  }
  const thread = reader;
  clearTimeout(idle);
  idle = setTimeout(() => {
    if (reader === thread) reader = undefined;
    void thread.terminate();
  }, 15_000).unref();
  const { port1, port2 } = new MessageChannel();
  return new Promise(resolve => {
    const finish = (usage = new Map<number, SessionUsage>()) => {
      clearTimeout(deadline);
      port1.close();
      resolve(usage);
    };
    const deadline = setTimeout(finish, 800);
    port1.once("message", finish);
    port1.once("close", () => finish());
    thread.postMessage({ rows, reply: port2 }, [port2]);
  });
}

/** The reader itself checks each process belongs to this computer. Only decorate the caller's own visible rows. Re-read open witnesses after
 * sampling so a finished run or retired group never inherits a cached total. */
export async function withSessionUsage<T extends Session>(store: Store, sessions: T[], read = readGroups, clock = tick): Promise<(T & Partial<SessionUsage>)[]> {
  const ids = sessions.filter(s => s.endedAt == null).map(s => s.runId);
  if (!ids.length || process.platform === "win32") return sessions;
  try {
    const statement = store.handle.prepare(`SELECT p.id, p.run, p.pid, p.host, p.machine_id AS machineId, p.boot_id AS bootId, p.observed_at AS observed, r.started_at AS runStart
      FROM json_each(?) j JOIN run r ON r.id = j.value JOIN run_process p ON p.run = r.id
      WHERE r.outcome IS NULL AND p.exited_at IS NULL AND p.process_group = 1 AND p.pid > 1`);
    const wanted = JSON.stringify(ids);
    const rows = statement.all(wanted) as GroupWitness[];
    if (!rows.length) return sessions;
    const at = clock();
    const sampled = await read(rows);
    const batch = new Map<number, Reading>();
    recent.set(store, batch);
    if (!sampled.size) return sessions;
    const totals = new Map<number, SessionUsage>();
    const counted = new Set<number>();
    for (const row of statement.all(wanted) as GroupWitness[]) {
      const usage = sampled.get(row.id);
      if (!usage) continue;
      if (batch.size < 256) batch.set(row.id, { run: row.run, pid: row.pid, at, usage });
      if (counted.has(row.pid)) continue;
      counted.add(row.pid);
      const total = totals.get(row.run) ?? { cpuPercent: 0, rssBytes: 0 };
      total.cpuPercent = Math.round((total.cpuPercent + usage.cpuPercent) * 10) / 10;
      total.rssBytes += usage.rssBytes;
      totals.set(row.run, total);
    }
    return sessions.map(s => ({ ...s, ...totals.get(s.runId) }));
  } catch {
    return sessions;
  }
}
