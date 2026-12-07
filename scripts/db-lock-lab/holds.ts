/**
 * Experiment (db-lock lab, not product code): measures how long code paths hold SQLite's write lock.
 * Patches Store.prototype.transact so every outer transaction records its hold (BEGIN IMMEDIATE acquired → COMMIT or
 * ROLLBACK) under the label of the step that opened it.
 */
import { Store } from "../../src/store.js";

export type Hold = { label: string; ms: number; at: number };
export const holds: Hold[] = [];
let label = "unlabelled";

const original = (Store.prototype as unknown as { transact: <T>(this: Store, body: () => T) => T }).transact;
let depth = 0;
(Store.prototype as unknown as { transact: <T>(body: () => T) => T }).transact = function <T>(this: Store, body: () => T): T {
  if (depth > 0) return original.call(this, body) as T;
  let began = 0;
  depth++;
  try {
    return original.call(this, () => { began = performance.now(); return body(); }) as T;
  } finally {
    depth--;
    if (began > 0) holds.push({ label, ms: performance.now() - began, at: began });
  }
};

/** Runs `work` with every transaction it opens charged to `name`. */
export async function labelled<T>(name: string, work: () => T | Promise<T>): Promise<T> {
  const before = label;
  label = name;
  try { return await work(); } finally { label = before; }
}

export function summary(filter?: (hold: Hold) => boolean): Record<string, { count: number; totalMs: number; maxMs: number; p99Ms: number }> {
  const out: Record<string, { count: number; totalMs: number; maxMs: number; p99Ms: number }> = {};
  const by = new Map<string, number[]>();
  for (const hold of holds) if (filter === undefined || filter(hold)) by.set(hold.label, [...(by.get(hold.label) ?? []), hold.ms]);
  for (const [name, list] of by) {
    list.sort((a, b) => a - b);
    out[name] = { count: list.length, totalMs: Math.round(list.reduce((a, b) => a + b, 0)), maxMs: Math.round(list.at(-1)!), p99Ms: Math.round(list[Math.min(list.length - 1, Math.floor(list.length * 0.99))]!) };
  }
  return out;
}
