import type { Statement } from './store.js';

/**
 * A bounded, per-connection cache of prepared statements (docs/plans: DB phase 1, P3).
 *
 * Compiling a statement costs more than running a small one (about 26 µs of 40 µs measured on an owner-size copy), and
 * the Store prepares on every call. The cache keeps the compiled statement for an exact SQL text, so a repeated text
 * compiles once per connection. It sits in the outermost wrapper (sqlite-telemetry.ts), so the wrappers' own per-text
 * classification runs once too.
 *
 * Rules (Codex review, item 7):
 * - Callers never need to know a statement is shared. Each prepare() returns the caller's own handle onto the shared
 *   compiled statement:
 *   - run, get and all run the shared statement (each completes and resets it before returning);
 *   - iterate runs on a fresh statement compiled for that iteration alone (its cursor stays open between calls, which
 *     would otherwise hold the shared one mid-step), so two iterations, or an iteration and a get, never collide;
 *   - a native setting (setReadBigInts, setReturnArrays, setAllowBareNamedParameters, setAllowUnknownNamedParameters)
 *     moves that handle onto a statement of its own first (copy on write) and applies the setting there, so it reaches
 *     only this caller and every later call through this handle;
 *   - replacing a property on the handle changes only that handle.
 *   prepareUncached still gives a caller a statement of its own from the start.
 * - Reentrancy: a statement already running (a scalar function's callback reaching the same text) never runs again
 *   underneath itself; the inner call gets a fresh statement of its own.
 * - Bounded by entries and by retained SQL bytes, least recently used first out. A text longer than one entry may keep
 *   is never cached.
 * - Transient SQL (TEMP objects, request-slot tables) is never cached: its texts are per request and would only evict
 *   the useful ones.
 * - Any DDL on the main schema, through exec or a prepared statement, empties the cache. SQLite re-prepares a statement
 *   after a schema change by itself; emptying keeps memory bounded to the current schema's texts.
 * - Closing the connection empties it.
 * - DDL from another connection (a migration run by another process) does not empty it: SQLite re-prepares each
 *   statement on its next run, so explicit columns stay exact, but node reads a `SELECT *` statement's column names
 *   before that re-prepare, so the first run after such a change can report the old column list. An upgrade that
 *   adds, drops or renames columns must therefore keep draining the processes that opened the older schema (as
 *   deploys do: drain, then restart) rather than rely on their cached statements; a fresh connection always compiles
 *   against the current schema.
 *
 * node:sqlite resets a statement after each run/get/all and binds every parameter afresh on each call (unbound ones
 * read NULL), so sequential callers sharing one statement see exactly what a fresh one would give them.
 */
export const STATEMENT_CACHE_ENTRIES = 512;
export const STATEMENT_CACHE_BYTES = 2 * 1024 * 1024;
/** The longest text one entry may keep (the work projection is about 47 KB). */
export const STATEMENT_CACHE_ENTRY_BYTES = 256 * 1024;

/** Native settings that change how a statement reads for whoever holds it. */
const SETTINGS = new Set(['setReadBigInts', 'setReturnArrays', 'setAllowBareNamedParameters', 'setAllowUnknownNamedParameters']);
const lead = (sql: string) => sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
/** TEMP objects and request-slot tables (work-reads.ts): per request, never worth keeping. */
export const transientSql = (sql: string): boolean =>
  /\btemp\s*\.|\bCREATE\s+TEMP(?:ORARY)?\b|\bso_work_ranked_\d+\b/i.test(sql);
/** Schema-changing statements. Transient (TEMP) DDL does not empty the cache: it can't change a main-schema text's
 * meaning that SQLite's own re-prepare doesn't already handle, and work-reads.ts runs it on every request. */
export const schemaChanging = (sql: string): boolean =>
  // Every statement of a script (split loosely: a ';' inside a literal only makes this clear more often, never less).
  sql.split(';').some(part => /^(?:CREATE|DROP|ALTER|VACUUM|REINDEX|ANALYZE)\b/i.test(lead(part)) && !transientSql(part));

type Entry = { statement: Statement; bytes: number; running: number };
export type StatementCacheStats = { hits: number; misses: number; bypassed: number; entries: number; bytes: number; cleared: number };

export class StatementCache {
  readonly #entries = new Map<string, Entry>();
  #bytes = 0;
  readonly stats: StatementCacheStats = { hits: 0, misses: 0, bypassed: 0, entries: 0, bytes: 0, cleared: 0 };
  constructor(
    private readonly compile: (sql: string) => Statement,
    private readonly limits: { entries: number; bytes: number; entryBytes: number } = { entries: STATEMENT_CACHE_ENTRIES, bytes: STATEMENT_CACHE_BYTES, entryBytes: STATEMENT_CACHE_ENTRY_BYTES },
  ) {}

  /** The cached statement for `sql`, compiling it on a miss. DDL, transient and oversize texts compile uncached. */
  prepare(sql: string): Statement {
    if (schemaChanging(sql)) { this.stats.bypassed++; return this.#clearingOnRun(this.compile(sql)); }
    const bytes = Buffer.byteLength(sql);
    if (bytes > this.limits.entryBytes || transientSql(sql)) { this.stats.bypassed++; return this.compile(sql); }
    const found = this.#entries.get(sql);
    if (found !== undefined) {
      // Running right now (a callback inside it asked for the same text): a statement of its own, never this one.
      if (found.running > 0) { this.stats.bypassed++; return this.compile(sql); }
      this.stats.hits++;
      this.#entries.delete(sql); this.#entries.set(sql, found);
      return this.#handle(sql, found);
    }
    this.stats.misses++;
    const statement = this.compile(sql);
    const entry: Entry = { statement, bytes, running: 0 };
    this.#entries.set(sql, entry); this.#bytes += bytes;
    this.#evict();
    this.#count();
    return this.#handle(sql, entry);
  }

  /** A statement of the caller's own (it may change settings or iterate). Never cached. */
  prepareUncached(sql: string): Statement {
    this.stats.bypassed++;
    return schemaChanging(sql) ? this.#clearingOnRun(this.compile(sql)) : this.compile(sql);
  }

  /** After exec(sql) ran: DDL empties the cache. */
  executed(sql: string): void { if (schemaChanging(sql)) this.clear(); }

  clear(): void {
    if (this.#entries.size > 0) this.stats.cleared++;
    this.#entries.clear(); this.#bytes = 0; this.#count();
  }

  get size(): number { return this.#entries.size; }
  get bytes(): number { return this.#bytes; }

  #count(): void { this.stats.entries = this.#entries.size; this.stats.bytes = this.#bytes; }

  #evict(): void {
    for (const [sql, entry] of this.#entries) {
      if (this.#entries.size <= this.limits.entries && this.#bytes <= this.limits.bytes) break;
      this.#entries.delete(sql); this.#bytes -= entry.bytes;
    }
  }

  /** One caller's handle onto a cached text (see the rules above). */
  #handle(sql: string, entry: Entry): Statement {
    /** This handle's own statement once a native setting moved it off the shared one. */
    let own: (Statement & Record<string, unknown>) | null = null;
    const guarded = <T>(call: (target: Statement) => T): T => {
      if (own !== null) return call(own);
      // Already running (a holder reached it again from inside its own execution): run on a fresh statement.
      if (entry.running > 0) return call(this.compile(sql));
      entry.running++;
      try { return call(entry.statement); } finally { entry.running--; }
    };
    const methods: Statement & { iterate: (...params: unknown[]) => unknown } = {
      run: (...params) => guarded(target => target.run(...params)),
      get: (...params) => guarded(target => target.get(...params)),
      all: (...params) => guarded(target => target.all(...params)),
      iterate: (...params) => ((own ?? this.compile(sql)) as Statement & { iterate: (...params: unknown[]) => unknown }).iterate(...params),
    };
    return new Proxy(methods, {
      get: (target, property) => {
        if (Object.hasOwn(target, property)) return Reflect.get(target, property);
        if (typeof property === 'string' && SETTINGS.has(property)) {
          return (...args: unknown[]) => {
            own ??= this.compile(sql) as Statement & Record<string, unknown>;
            return (own[property] as (...args: unknown[]) => unknown).apply(own, args);
          };
        }
        const statement = own ?? entry.statement;
        const value: unknown = Reflect.get(statement, property, statement);
        return typeof value === 'function' ? value.bind(statement) : value;
      },
      has: (target, property) => Reflect.has(target, property) || Reflect.has(own ?? entry.statement, property),
      getPrototypeOf: () => Object.getPrototypeOf(entry.statement),
    });
  }

  /** A prepared DDL statement empties the cache whenever it runs. */
  #clearingOnRun(statement: Statement): Statement {
    const after = <T>(body: () => T): T => { try { return body(); } finally { this.clear(); } };
    return new Proxy(statement, {
      get: (target, property) => {
        if (property === 'run' || property === 'get' || property === 'all' || property === 'iterate') {
          const method = Reflect.get(target, property, target) as (...params: unknown[]) => unknown;
          return (...params: unknown[]) => after(() => method.apply(target, params));
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}

/** A statement the caller owns from the start, on a Store handle or a raw connection. */
export function prepareUncached(db: { prepare(sql: string): Statement }, sql: string): Statement {
  const own = (db as { prepareUncached?: (sql: string) => Statement }).prepareUncached;
  return typeof own === 'function' ? own.call(db, sql) : db.prepare(sql);
}

/** The cache's counters for a Store handle (null when it has none). */
export function statementCacheStats(db: object): StatementCacheStats | null {
  const stats = (db as { statementCacheStats?: () => StatementCacheStats }).statementCacheStats;
  return typeof stats === 'function' ? stats.call(db) : null;
}
