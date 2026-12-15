/**
 * One request's work reads (fast reads): the work projection and the saved facts behind its rows, read once for the
 * request instead of once per panel. A page shows the same families in several places (the list, the sidebar's rail,
 * the crew, the chat landing's three views, the Tasks count), and each used to read the whole 10,000-family projection
 * and every row's saved check again.
 *
 * Scope and safety: everything here lives for ONE request (withWorkReads) and one connection, and is gone when the
 * request ends — nothing is shared across requests, sessions or accounts. Nothing here decides who may see what: the
 * work index's own SQL still admits every family by the reader's projects, and the cached projection is keyed by every
 * input it reads (the reader's projects, unplaced work, the project, state and lead filters, the custody and release
 * sets). It is cache metadata only.
 *
 * What a read returns is what it returned before, as long as nothing changed. EVERY reuse — a saved answer through the
 * saving store or readerOf(), a derived value, a kept projection — first proves the database is where it was, and
 * anything written meanwhile drops every saved value before the read:
 * - a write by this process, on any Store connection, is seen at once: sqlite-telemetry.ts counts every statement that
 *   may write as it runs (writesSoFar), so this proof costs no statement;
 * - a commit by another process is seen through the file's data version, read once per turn of the event loop (one
 *   PRAGMA): bounded staleness, not a snapshot. Within one synchronous turn a saved answer may still be one from before
 *   that commit (reads that go to the database in the same turn see it); from the next turn on (after any await) every
 *   reuse sees it, and a kept projection built after it drops everything kept from before.
 * A kept projection is checked again after it is built: a write that lands while it fills discards it (it is rebuilt,
 * at most twice, then the read goes to the projection itself). Time is the one input a reuse can't prove unchanged, so
 * the projection is reused only for WORK_READ_REUSE_MS after it was read: one request sees one instant.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Database, Statement, Store } from "./store.js";
import { currentTurn, dataVersionThisTurn, setRequestReads, writesSoFar } from "./sqlite-telemetry.js";
import { statementEffect } from "./workspace-revision.js";

/** How long one request keeps reading the projection it read first (wall clock, between its own reads). */
export const WORK_READ_REUSE_MS = 5_000;
/** Saved query answers per request and connection; past it, reads simply go to the database again. */
const MAX_SAVED = 50_000;
/** Builds of one kept projection a write may spoil before the read goes to the projection itself. */
const FILL_TRIES = 3;

type Connection = {
  /** The database as last proved: this process's write count and the file's data version. */
  stamp: string | null;
  /** The file's data version, read once per turn of the event loop. */
  version: { turn: number; value: string } | null;
  /** Answers to pure read statements, by statement, method and parameters. */
  answers: Map<string, unknown>;
  /** Values derived from reads (custody readings, release tasks), by name. */
  values: Map<string, unknown>;
  /** The projection, materialized: by every input it reads, with the instant it was read for. */
  ranked: Map<string, { table: string; slot: number; at: number }>;
  /** Temp table slots this request holds on the connection. */
  slots: Set<number>;
  /** The store, its reads answered from `answers` (writes go through and forget everything). */
  store: Store;
};
/** Work index pages a read worker already read for this request (work-snapshots.ts), by pageKey, on `store` only; and
 * every page this request asked for, so the next visit to the same address can have them read ahead. */
type Pages = { store: Store; held: ReadonlyMap<string, unknown>; asked: Map<string, { kind?: 'states'; access: unknown; options: unknown }> };
type ResultRows = import("./server/result-page.js").ResultRows;
type Scope = { admission?: boolean; result?: ResultRows; snapshot?: Database; connections: Map<Database, Connection>; pages?: Pages; reuseUntil: number };
const scopes = new AsyncLocalStorage<Scope>();
/** Temp table slots in use on each connection, across every open request. */
const busy = new WeakMap<Database, Set<number>>();
/** Temp tables made on each connection. Each is kept for the connection's life and emptied when its request ends, never
 * dropped: making or dropping a table changes the connection's schema, and SQLite then compiles every statement the
 * connection had prepared again (the projection's own 46 KB text included) on its next run. A later request refills
 * the same table. */
const made = new WeakMap<Database, Set<number>>();
const tableOf = (slot: number) => `so_work_ranked_${slot}`;

/** Run one request's reads with their own work reads; whatever they saved is dropped when `run` (or its promise) ends. */
export function withWorkReads<T>(run: () => T, phase?: "result-admission"): T {
  if (scopes.getStore() !== undefined) return run();
  const scope: Scope = { admission: phase === "result-admission", connections: new Map(), reuseUntil: Infinity };
  let result: T;
  try {
    result = scopes.run(scope, run);
  } catch (error) {
    close(scope);
    throw error;
  }
  if (result instanceof Promise) return result.finally(() => close(scope)) as T;
  close(scope);
  return result;
}

/** An additional deadline for handing a completed display snapshot to another request. A disk or
 * process observation has no SQLite version, so its deadline is zero. Never changes request-local reads. */
export function limitWorkReuse(until = 0): void {
  const scope = scopes.getStore();
  if (scope) scope.reuseUntil = Math.min(scope.reuseUntil, until);
}

export function workReuseUntil(): number {
  return scopes.getStore()?.reuseUntil ?? 0;
}

/** One work index read, canonically: its access (every field; project lists as sets) and its options (every field set),
 * so the same reader asking for the same page always spells the same key, whatever order its projects came in. */
export function pageKey(access: object, options: object, kind: 'index' | 'states' = 'index'): string {
  const canonical = (record: Record<string, unknown>) => Object.keys(record).filter(name => record[name] !== undefined).sort()
    .map(name => { const value = record[name]; return [name, Array.isArray(value) ? [...new Set(value.map(String))].sort() : value]; });
  return JSON.stringify([kind, canonical(access as Record<string, unknown>), canonical(options as Record<string, unknown>)]);
}

/** Hand this request the pages a read worker read ahead for it (work-snapshots.ts), for reads on `store`. Outside a
 * request's work reads it does nothing. */
export function providePages(store: Store, held: ReadonlyMap<string, unknown>): void {
  const scope = scopes.getStore();
  if (scope === undefined) return;
  scope.pages = { store: savingFor.get(store) ?? store, held, asked: scope.pages?.asked ?? new Map() };
}

/** The page read ahead for this exact reader and options (a copy the caller may keep), or undefined. Either way the
 * request remembers it asked (askedPages). */
export function prefetchedPage<T>(store: Store, access: object, options: object, kind: 'index' | 'states' = 'index'): T | undefined {
  const scope = scopes.getStore();
  if (scope === undefined) return undefined;
  const pages = scope.pages ??= { store: savingFor.get(store) ?? store, held: new Map(), asked: new Map() };
  if (pages.store !== (savingFor.get(store) ?? store)) return undefined;
  const key = pageKey(access, options, kind);
  if (!pages.asked.has(key)) pages.asked.set(key, { ...(kind === 'index' ? {} : { kind }), access: structuredClone(access), options: structuredClone(options) });
  const held = pages.held.get(key);
  return held === undefined ? undefined : structuredClone(held) as T;
}

/** Every work index page (and family state read, work-index.ts workStateRows) this request asked for on its pages' store, in the order first asked. */
export function askedPages(): { kind?: 'states'; access: unknown; options: unknown }[] {
  return [...(scopes.getStore()?.pages?.asked.values() ?? [])];
}

/** Run `run` with no request's work reads: every read goes to the database, as reads outside a request do. */
export function outsideWorkReads<T>(run: () => T): T {
  return scopes.exit(run);
}

/** A synchronous page read. Never hold the server connection across an await. The
 * request owns its reads, including the work index, until the transaction ends. */
export function withPageSnapshot<T>(store: Store, load: () => T & (T extends PromiseLike<unknown> ? never : unknown)): T {
  const db = store.handle;
  const scope: Scope = { snapshot: db, connections: new Map(), reuseUntil: 0 };
  db.exec("BEGIN");
  try {
    // Preserve the worker pages supplied by the enclosing GET, never its SQL answers.
    const pages = scopes.getStore()?.pages;
    if (pages) scope.pages = pages;
    const value = scopes.run(scope, load);
    if (typeof (value as PromiseLike<unknown> | null)?.then === "function") throw new TypeError("Page reads must be synchronous");
    return value;
  } finally {
    close(scope);
    delete scope.result;
    delete scope.snapshot;
    db.exec("COMMIT");
  }
}

/** Only inside a single synchronous GET transaction, never at an act. */
export function pageReadsOf(store: Store): WorkReads | null {
  const snapshot = scopes.getStore()?.snapshot;
  if (snapshot === undefined) return null;
  const base = savingFor.get(store) ?? store;
  return snapshot === base.handle ? workReadsOf(base) : null;
}

/** Only the page's synchronous read can install or observe the admitted family. */
export function provideResultRows(store: Store, rows: ResultRows): void {
  const scope = scopes.getStore();
  if (!scope?.snapshot || pageReadsOf(store) === null || scope.result) throw Error("Expected one Result load per snapshot");
  scope.result = rows;
}

function resultRowsOf(store: Pick<Store, "handle">): ResultRows | undefined {
  const scope = scopes.getStore();
  if (scope?.result && scope.snapshot === (savingFor.get(store) ?? store).handle) return scope.result;
  return undefined;
}

/** Only Result admission and its separate post-worker proof can save guard
 * reads outside a snapshot. In particular an act always reads the live store. */
export function resultReaderOf(store: Store): Store {
  return scopes.getStore()?.admission ? readerOf(store) : pageReaderOf(store);
}

export function pageReaderOf(store: Store): Store {
  return pageReadsOf(store)?.store ?? store;
}

function close(scope: Scope): void {
  for (const [db, connection] of scope.connections) {
    for (const slot of connection.slots) release(db, slot);
    connection.answers.clear(); connection.values.clear(); connection.ranked.clear(); connection.slots.clear();
  }
  scope.connections.clear();
}

function release(db: Database, slot: number): void {
  try {
    empty(db, slot);
    busy.get(db)?.delete(slot);
  } catch { /* the slot stays taken: the next request uses another */ }
}

/** Empty a slot's table, rows only (see `made`). */
function empty(db: Database, slot: number): void {
  if (made.get(db)?.has(slot)) db.exec(`DELETE FROM temp."${tableOf(slot)}"`);
}

/** Drop a slot's table outright (a fill failed, so its shape or rows are not trusted). */
function discard(db: Database, slot: number): void {
  try { db.exec(`DROP TABLE IF EXISTS temp."${tableOf(slot)}"`); } catch { /* nothing was kept */ }
  made.get(db)?.delete(slot);
}

export type WorkReads = {
  /** The store whose pure reads are answered once per request (rows, refs, verdicts, ledger lookups by id). */
  readonly store: Store;
  /** A value derived from reads, computed once per request while nothing changes. */
  value<T>(name: string, compute: () => T): T;
  /** The temp table holding the projection read for `key` at an instant within reach of `now`, or the one `fill`
   * materializes now: fill(table, false) creates it; fill(table, true) inserts into it, made earlier on this connection
   * and empty. Null when it can't be kept (the caller reads the projection itself). */
  ranked(key: string, now: Date, fill: (table: string, made: boolean) => void): string | null;
  /** Forget the projection kept for `key` (it could not be read). */
  forget(key: string): void;
  /** Answers read together in one statement, saved as the one-row statement `sql` would have answered each entry's
   * parameters (`method`: get, a row or undefined; all, rows). The caller reads them just now, in this turn with no
   * write since; a statement with any other text simply reads the database. */
  seed(sql: string, method: "get" | "all", entries: Iterable<readonly [unknown[], Record<string, unknown> | Record<string, unknown>[] | undefined]>): void;
};

/** Each saving store handed out, to the store it saves for. */
const savingFor = new WeakMap<object, Store>();

/** The store a pure read should read through: this request's saving store, or `store` itself outside a request's
 * reads. A saving store passes through as it is: it proves the database unchanged before every answer it reuses. */
export function readerOf(store: Store): Store {
  if (savingFor.has(store)) return store;
  return workReadsOf(store)?.store ?? store;
}
setRequestReads({
  result: resultRowsOf,
  reader: store => readerOf(store as unknown as Store) as unknown as typeof store,
  base: store => (savingFor.get(store as unknown as Store) as unknown as typeof store | undefined) ?? store,
});

/** This request's work reads on `store`'s connection, proved current; null outside a request's reads. */
export function workReadsOf(given: Store): WorkReads | null {
  const scope = scopes.getStore();
  if (scope === undefined) return null;
  const store = savingFor.get(given) ?? given;
  const db = store.handle;
  let connection = scope.connections.get(db);
  if (connection === undefined) {
    const created: Connection = { stamp: null, version: null, answers: new Map(), values: new Map(), ranked: new Map(), slots: new Set(), store: store };
    created.store = Object.create(store, { db: { value: savingHandle(db, created) } }) as Store;
    savingFor.set(created.store, store);
    scope.connections.set(db, created);
    connection = created;
  }
  const current = connection;
  prove(db, current);
  return {
    store: current.store,
    value<T>(name: string, compute: () => T): T {
      prove(db, current);
      if (current.values.has(name)) return current.values.get(name) as T;
      const value = compute();
      current.values.set(name, value);
      return value;
    },
    ranked(key, now, fill) {
      prove(db, current);
      const held = current.ranked.get(key);
      if (held !== undefined && Math.abs(now.getTime() - held.at) < WORK_READ_REUSE_MS) return held.table;
      if (held !== undefined) forgetRanked(db, current, key);
      const taken = busy.get(db) ?? new Set<number>();
      busy.set(db, taken);
      let slot = 0;
      while (taken.has(slot)) slot++;
      const table = tableOf(slot);
      for (let attempt = 0; attempt < FILL_TRIES; attempt++) {
        // The database as it stands before the build (the data version read anew, not this turn's), and again after:
        // a copy is kept only when nothing was written in between, so it never stands for anything newer than it read.
        const before = stampOf(db, current, true);
        // Read anew, the database may already have moved past this turn's proof (another process committed): then
        // nothing kept from before stands — every saved answer, value and projection goes before this copy is built,
        // so the stamp it is kept under never covers anything older than it.
        if (before === null || before !== current.stamp) reset(db, current, before);
        try {
          empty(db, slot);
          const exists = made.get(db)?.has(slot) === true;
          fill(table, exists);
          if (!exists) { const tables = made.get(db) ?? new Set<number>(); made.set(db, tables); tables.add(slot); }
        } catch {
          discard(db, slot);
          return null;
        }
        const after = stampOf(db, current, true);
        if (before !== null && before === after) {
          taken.add(slot); current.slots.add(slot);
          current.ranked.set(key, { table, slot, at: now.getTime() });
          current.stamp = after;
          return table;
        }
        // Something was written while it filled: drop the copy and everything else kept, and build again.
        try { empty(db, slot); } catch { discard(db, slot); }
        prove(db, current);
      }
      return null;
    },
    forget(key) { forgetRanked(db, current, key); },
    seed(sql, method, entries) {
      if (!pureRead(sql)) return;
      prove(db, current);
      for (const [params, answer] of entries) {
        const key = keyOf(sql, method, params);
        if (key === null || current.answers.size >= MAX_SAVED) continue;
        current.answers.set(key, answer === undefined ? undefined : Array.isArray(answer) ? answer.map(copied) : copied(answer));
      }
    },
  };
}

function forgetRanked(db: Database, connection: Connection, key: string): void {
  const held = connection.ranked.get(key);
  if (held === undefined) return;
  connection.ranked.delete(key);
  connection.slots.delete(held.slot);
  release(db, held.slot);
}


/** The database as it stands: this process's write count (no statement) and the file's data version (read once per
 * turn, or anew with `exact`). Null when the version can't be read (nothing is then reused). */
function stampOf(db: Database, connection: Connection, exact = false): string | null {
  // SQLite pins the file for a synchronous page transaction. Keep checking our
  // own writes, but an external commit cannot invalidate the active snapshot.
  if (scopes.getStore()?.snapshot === db) return String(writesSoFar());
  const now = currentTurn();
  if (exact || connection.version === null || connection.version.turn !== now) {
    const value = dataVersionThisTurn(db, exact);
    if (value === null) { connection.version = null; return null; }
    connection.version = { turn: now, value };
  }
  return `${writesSoFar()}:${connection.version.value}`;
}

/** Anything written since the last proof (or a proof that can't be made) drops every saved answer, value and kept
 * projection. Runs before every reuse. */
function prove(db: Database, connection: Connection): void {
  const stamp = stampOf(db, connection);
  if (stamp !== null && stamp === connection.stamp) return;
  reset(db, connection, stamp);
}

/** Drop every saved answer, value and kept projection, and take `stamp` as the database they will be read at. */
function reset(db: Database, connection: Connection, stamp: string | null): void {
  connection.answers.clear(); connection.values.clear();
  for (const key of [...connection.ranked.keys()]) forgetRanked(db, connection, key);
  connection.stamp = stamp;
}

/** A statement that only reads: a plain SELECT (or WITH … SELECT) that writes nothing. Running one never changes what
 * another read returns, so it never drops saved answers, even when its own answer can't be saved (readOnly, not pureRead). */
function readOnly(sql: string): boolean {
  const text = sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, "");
  return /^(?:SELECT|WITH)\b/i.test(text) && statementEffect(text).kind === "none";
}

/** A read whose answer depends on nothing but the database: a read-only statement with no clock, random or change
 * counter in it. Only these are answered from memory. */
function pureRead(sql: string): boolean {
  return readOnly(sql) && !/'now'|\b(?:random|randomblob|changes|total_changes|last_insert_rowid|data_version)\b/i.test(sql);
}

function keyOf(sql: string, method: string, params: unknown[]): string | null {
  try {
    return `${method}\u0000${sql}\u0000${JSON.stringify(params, (_, value: unknown) => {
      if (typeof value === "bigint") throw Error("unsaved");
      if (value instanceof Uint8Array) return `\u0000bytes:${Buffer.from(value).toString("base64")}`;
      return value;
    })}`;
  } catch { return null; }
}

/** A copy each caller may keep or change: the row's own prototype (node:sqlite's has none), its bytes copied. */
function copied(row: Record<string, unknown>): Record<string, unknown> {
  const out = Object.create(Object.getPrototypeOf(row) as object | null) as Record<string, unknown>;
  for (const name in row) {
    if (!Object.hasOwn(row, name)) continue;
    const value = row[name];
    out[name] = value instanceof Uint8Array ? value.slice() : value;
  }
  return out;
}

/** The connection, with pure reads answered once: a statement that writes (or any exec) runs as before and forgets
 * every saved answer, before and after it runs. */
function savingHandle(db: Database, connection: Connection): Database {
  const forgetAll = () => { connection.answers.clear(); connection.values.clear(); };
  const handle: Database = {
    exec(sql: string) { forgetAll(); try { db.exec(sql); } finally { forgetAll(); } },
    prepare(sql: string): Statement {
      const statement = db.prepare(sql);
      let saving = pureRead(sql);
      const saved = (method: "get" | "all") => (...params: unknown[]): unknown => {
        const key = saving ? keyOf(sql, method, params) : null;
        if (key === null) {
          // A read that only can't be saved (a clock or change counter in it, an unkeyable parameter) changes nothing:
          // saved answers stand. Anything that may write drops them, before and after it runs.
          if (readOnly(sql)) return statement[method](...params);
          forgetAll();
          try { return statement[method](...params); } finally { forgetAll(); }
        }
        // Proved before every reuse: a write since the answer was saved drops it (and every other).
        prove(db, connection);
        if (connection.answers.has(key)) {
          const answer = connection.answers.get(key) as Record<string, unknown> | Record<string, unknown>[] | undefined;
          return answer === undefined ? undefined : Array.isArray(answer) ? answer.map(copied) : copied(answer);
        }
        const answer = statement[method](...params) as Record<string, unknown> | Record<string, unknown>[] | undefined;
        if (connection.answers.size < MAX_SAVED) connection.answers.set(key, answer === undefined ? undefined : Array.isArray(answer) ? answer.map(copied) : copied(answer));
        return answer;
      };
      return new Proxy(statement, {
        get(target, property) {
          if (property === "get" || property === "all") return saved(property);
          if (property === "run" || property === "iterate") {
            const method = Reflect.get(target, property, target) as (...params: unknown[]) => unknown;
            return (...params: unknown[]) => {
              if (property === "run" || !readOnly(sql)) forgetAll();
              try { return method.apply(target, params); } finally { if (property === "run" || !readOnly(sql)) forgetAll(); }
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          // A setter changes how rows read (bigints, arrays, parameter rules): that statement is never answered from memory.
          if (typeof property === "string" && property.startsWith("set")) saving = false;
          return (value as (...args: unknown[]) => unknown).bind(target);
        },
      });
    },
    close() { db.close(); },
  };
  return new Proxy(handle, {
    get(target, property) {
      if (Object.hasOwn(target, property)) return Reflect.get(target, property);
      const value: unknown = Reflect.get(db, property, db);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(db) : value;
    },
    has: (target, property) => Reflect.has(target, property) || Reflect.has(db, property),
    getPrototypeOf: () => Object.getPrototypeOf(db) as object | null,
  });
}
