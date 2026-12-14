/**
 * Wire budgets for the Chat v2 timeline (unified/chat-v2.md V2-A1; `npm run test:perf:wire`, docs/TESTING.md "Wire
 * budgets"): what one page of a thread costs as the engine route will send it, on the `chat-world` fixture
 * (test/chat-world.ts: 5,000 items, 12 threads), held to committed ceilings (chat-timeline-ceilings.json). The heaviest
 * thread's newest page and its second page, the shared thread as a watch-only viewer, and a direct chat: bytes of the
 * JSON window and SQL statements are gated; the projection's own time is gated at the slow-phone server bar (60 ms,
 * the better of two reads). WIRE_WRITE_CEILINGS=1 rewrites the ceilings from this run, on purpose.
 */
import { afterAll, beforeAll, expect, inject, test } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { installSqlCounter, newTally, withTally, type Tally } from "./wire-probe.js";
import { seedChatWorld, type ChatWorld } from "../chat-world.js";
import { openStore, type Store } from "../../src/store.js";
import { readTimeline, type TimelineRead } from "../../src/chat-v2/timeline.js";

const CEILINGS_FILE = join(import.meta.dirname, "chat-timeline-ceilings.json");
/** The slow-phone first-paint server bar (chat-v2.md §6). */
const SERVER_MS = 60;
const options = inject("wire");
let dir: string, store: Store, world: ChatWorld;

function read(name: string, key: string, options: { before?: string } = {}): { window: Extract<TimelineRead, { ok: true }>["window"]; bytes: number; tally: Tally; ms: number } {
  const viewer = { name, generation: store.accountOf(name)!.generation };
  const tally = newTally();
  const started = performance.now();
  const result = withTally(tally, () => readTimeline(store, viewer, key, { limit: 20, ...options }));
  const ms = performance.now() - started;
  if (!result.ok) throw new Error(`${key} as ${name}: ${result.reason}`);
  return { window: result.window, bytes: Buffer.byteLength(JSON.stringify(result.window)), tally, ms };
}

beforeAll(() => {
  installSqlCounter();
  dir = mkdtempSync(join(tmpdir(), "chat-world-"));
  store = openStore(join(dir, "orders.db"));
  world = seedChatWorld(store, dir);
}, 60_000);
afterAll(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the chat-world fixture has its shape", () => {
  expect(world.counts.items).toBe(5_000);
  expect(world.threads).toHaveLength(12);
  expect(world.threads.map(one => one.items)).toEqual([1_400, 800, 300, 300, 300, 300, 250, 250, 250, 250, 300, 300]);
  expect(world.counts).toMatchObject({ cards: 50, anchors: 25, attachments: 15, trayDrafts: 15 });
  expect(world.counts.codeBlocks).toBeGreaterThan(200);
});

test("one page of a thread stays within its wire budget", () => {
  const rows: { id: string; observed: number }[] = [];
  const slow: string[] = [];
  const newest = read("alex", world.heaviest);
  expect(newest.window.items).toHaveLength(20);
  const reads: [string, () => ReturnType<typeof read>][] = [
    ["heaviest thread, newest page", () => read("alex", world.heaviest)],
    ["heaviest thread, second page", () => read("alex", world.heaviest, { before: newest.window.older! })],
    ["shared thread as a viewer", () => read("vic", world.shared)],
    ["direct chat", () => read("alex", world.threads[10]!.key)],
  ];
  for (const [name, go] of reads) {
    const first = go(), again = go();
    expect(first.window.items.length, name).toBe(20);
    rows.push({ id: `owner · Chat · ${name} | bytes`, observed: first.bytes }, { id: `owner · Chat · ${name} | SQL statements`, observed: first.tally.statements });
    const best = Math.min(first.ms, again.ms);
    if (best > SERVER_MS) slow.push(`${name}: ${Math.round(best)} ms (bar ${SERVER_MS} ms)`);
  }
  const margin = (row: { id: string; observed: number }) => row.observed + (row.id.endsWith("bytes") ? Math.max(512, Math.ceil(row.observed * 0.05)) : Math.max(2, Math.ceil(row.observed * 0.1)));
  if (options.write) {
    writeFileSync(CEILINGS_FILE, `${JSON.stringify({ schemaVersion: 1, note: "Wire budget ceilings for one page of the Chat v2 timeline on the chat-world fixture (test/perf/chat-timeline.wire.test.ts). Raise one only on purpose.",
      ceilings: Object.fromEntries(rows.map(row => [row.id, margin(row)])) }, null, 2)}\n`);
  }
  const ceilings = existsSync(CEILINGS_FILE) ? (JSON.parse(readFileSync(CEILINGS_FILE, "utf8")) as { ceilings: Record<string, number> }).ceilings : {};
  console.log(rows.map(row => `${row.id}: ${row.observed} (ceiling ${ceilings[row.id] ?? "none"})`).join("\n"));
  expect(rows.filter(row => typeof ceilings[row.id] !== "number" || row.observed > ceilings[row.id]!).map(row => `${row.id}: ${row.observed} over ${ceilings[row.id]}`)).toEqual([]);
  expect(slow).toEqual([]);
}, 60_000);
