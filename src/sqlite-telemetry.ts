import { requireAnswers } from "./asked-first.js";
import type { Database, Statement } from './store.js';
import type { ServerTelemetry } from './server-telemetry.js';
import { StatementCache } from './statement-cache.js';

type State = { telemetry: ServerTelemetry; measuringWait: boolean };

/** Statements that may have changed what a read returns, on every Store connection of this process, counted as they
 * run (fast reads: work-reads.ts proves nothing changed before it reuses a read, without a statement of its own).
 * Counted: every write, every run(), every exec, every statement that fails (an error may roll a transaction back on
 * its own), and every end of a transaction or savepoint — COMMIT, END, ROLLBACK, ROLLBACK TO, RELEASE — because a
 * rollback takes back writes already counted, so an answer read between them must not stand. Not counted: work-reads.ts's
 * own temp tables (its kept copies of the projection: made, filled, emptied, dropped), BEGIN, SAVEPOINT and the busy timeout (they change no row), and an
 * end of a transaction in which nothing at all was counted since it opened (it has nothing to take back). */
let writes = 0;
export const writesSoFar = (): number => writes;
/** Main database write commits seen by this thread's WAL trackers, including an outermost RELEASE. Only databases with a
 * WAL are tracked (never `:memory:`). A script run by one exec() counts once, and a rolled-back savepoint or a RETURNING
 * write that matched no row still counts. */
let commits = 0;
export const commitsSoFar = (): number => commits;
export function recordWalCommit(): void { commits++; }
/** The request's saved reads (work-reads.ts registers them here when it loads): a Store method asked many times per
 * request reads through them, and a saving store is unwrapped to its own connection, without store.ts or owner-mode.ts
 * importing work-reads.ts (that would close an import cycle through workspace-revision.ts and runner.ts). */
type ResultReader = (store: Pick<import("./store.js").Store, "handle">) => import("./server/result-page.js").ResultRows | undefined;
export const resultRowsOf: ResultReader = store => requestReads?.result(store);
type RequestReads = { result: ResultReader; reader: <T extends object>(store: T) => T; base: <T extends object>(store: T) => T };
let requestReads: RequestReads | null = null;
export const setRequestReads = (reads: RequestReads): void => { requestReads = reads; };
/** `store` read through this request's saved reads (itself outside a request, or before work-reads.ts loaded). */
export const throughRequestReads = <T extends object>(store: T): T => requestReads === null ? store : requestReads.reader(store);
/** The Store a request's saving store reads through (itself when it is one already). */
export const baseStoreOf = <T extends object>(store: T): T => requestReads === null ? store : requestReads.base(store);

/** The event loop's turn: it moves once the synchronous code that asked has run (a microtask), so the code after any
 * await is a new turn. */
let turn = 0, turning = false;
export function currentTurn(): number {
  if (!turning) { turning = true; queueMicrotask(() => { turning = false; turn++; }); }
  return turn;
}

const turnVersions = new WeakMap<Database, { turn: number; value: string }>();
/** The file's data version as this turn of the event loop sees it: one PRAGMA per connection per turn, shared by every
 * reader of it (the bounded staleness work-reads.ts accepts for every saved answer: a commit by another connection is
 * seen from the next turn on). `exact` reads it anew, and that reading stands for the rest of the turn. */
export function dataVersionThisTurn(db: Database, exact = false): string | null {
  const now = currentTurn(), held = turnVersions.get(db);
  if (!exact && held !== undefined && held.turn === now) return held.value;
  try {
    const value = String(db.prepare("PRAGMA data_version").get()?.["data_version"]);
    turnVersions.set(db, { turn: now, value });
    return value;
  } catch { turnVersions.delete(db); return null; }
}

/** Whether `db` is a connection this module counts (every Store connection is): only then does writesSoFar see its writes. */
export const countsWritesOf = (db: object): boolean => states.has(db as Database);
const ownTemp = (op: string) => /^(?:CREATE\s+TEMP\s+TABLE\s+"so_work_ranked_\d+"|(?:DROP\s+TABLE\s+IF\s+EXISTS|DELETE\s+FROM)\s+temp\."so_work_ranked_\d+"$|INSERT\s+INTO\s+temp\."so_work_ranked_\d+"\s)/i.test(op);
const opening = (op: string) => /^(?:BEGIN(?:\s+(?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?:\s+TRANSACTION)?|SAVEPOINT\s+\w+)\s*;?$/i.test(op);
const settingOnly = (op: string) => /^PRAGMA\s+busy_timeout\s*=\s*\d+\s*;?$/i.test(op);
const ending = (op: string) => /^(?:COMMIT|END|ROLLBACK|RELEASE)\b[^;]*;?\s*$/i.test(op);
const states = new WeakMap<Database, State>();

/** Files and functions every save goes through: its name is the first caller past them. */
const PASSED = /^(?:sqlite-telemetry|server-telemetry|statement-cache|busy-retry|workspace-revision|asked-first|prepared-reads):|:(?:\S*\.)?(?:transact|settling|askedBefore|endingLeases|overWorkspace|taking|savepoint|exec|run|inTransaction)$/;

/** The save ending right now, as "function (file)", read from the stack: Toolroll's own names, never SQL, a value or a folder. */
function savingNow(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 30;
  const frames = (new Error().stack ?? '').split('\n').slice(2);
  Error.stackTraceLimit = limit;
  for (const frame of frames) {
    const [, name, file, line] = /^\s*at (?:(?:async |new )*([\w$.<>#]+)[^(]*\()?(?:[^()]*[/\\])?([\w.-]+?)\.[cm]?[jt]s:(\d+):\d+\)?$/.exec(frame) ?? [];
    if (file === undefined || PASSED.test(`${file}:${name ?? ''}`)) continue;
    return `${name === undefined || name.endsWith('<anonymous>') ? `line ${line}` : name} (${file})`.slice(0, 200);
  }
  return 'unknown';
}

/** One observation for the entire bounded BEGIN retry, including a failed acquisition. */
export function measureWriteWait<T>(db: Database, body: () => T): T {
  const state = states.get(db);
  if (!state || state.measuringWait) return body();
  const started = state.telemetry.clock(); state.measuringWait = true;
  try { return body(); }
  finally { state.measuringWait = false; state.telemetry.writeWait.observe((state.telemetry.clock() - started) / 1000); }
}

/** Preserve SQLite calls, timeouts and transaction semantics. No SQL or parameters leave this wrapper.
 * Native SQLite does not expose busy-handler time for autocommit writes: report their whole duration separately.
 * Runtime explicit IMMEDIATE/EXCLUSIVE transactions report acquisition and hold; startup migrations are excluded.
 */
export function instrumentDatabase(db: Database, telemetry: ServerTelemetry, options: { cacheStatements?: boolean; standaloneWrite?: <T>(body: () => T) => T } = {}): Database {
  const state: State = { telemetry, measuringWait: false };
  let heldAt: number | null = null;
  const elapsed = (at: number) => (telemetry.clock() - at) / 1000;
  const operation = (sql: string) => sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '').trim();
  const writing = (sql: string) => /^(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql) || /^WITH\b[\s\S]*\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);
  const standalone = <T>(write: boolean, body: () => T): T => {
    if (!write || heldAt !== null) return body();
    const at = telemetry.clock();
    try { return options.standaloneWrite ? options.standaloneWrite(body) : body(); } finally { telemetry.writeStatement.observe(elapsed(at)); }
  };
  const finish = () => { if (heldAt !== null) { telemetry.observeHold(elapsed(heldAt), savingNow); heldAt = null; } };
  /** The write count when this connection's open transaction began (null with none open). */
  let openedAt: number | null = null;
  const native = db as Database & { isTransaction?: unknown };
  /** Count a statement before it runs as `counts` says, and any statement that fails. */
  const counted = <T>(counts: boolean, body: () => T): T => {
    if (counts) writes++;
    try { return body(); } catch (error) { writes++; throw error; }
  };
  const execNow = (sql: string, op: string): void => {
    if (/^BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b/i.test(op)) {
      const at = telemetry.clock();
      try { db.exec(sql); heldAt = telemetry.clock(); }
      finally { if (!state.measuringWait) telemetry.writeWait.observe(elapsed(at)); }
    } else if (/^(?:COMMIT|END|ROLLBACK(?!\s+TO))\b/i.test(op)) {
      db.exec(sql); finish();
    } else standalone(writing(op), () => db.exec(sql));
  };
  /** Whether running `op` this way counts, by the statement's own text, on every path (exec, run, get, all, iterate):
   * a transaction's opening marks where it began; its end counts unless nothing was counted since; anything else that
   * may write counts (exec and run always). */
  const counts = (op: string, path: 'exec' | 'run' | 'read', write: boolean): boolean => {
    if (ownTemp(op) || settingOnly(op)) return false;
    if (opening(op)) { if (openedAt === null && native.isTransaction !== true) openedAt = writes; return false; }
    if (ending(op)) return openedAt === null || writes !== openedAt;
    return path !== 'read' || write;
  };
  /** After a statement: a transaction no longer open forgets where it began. */
  const settled = (op: string): void => {
    if (native.isTransaction === false || (native.isTransaction === undefined && /^(?:COMMIT|END|ROLLBACK(?!\s+TO))\b/i.test(op))) openedAt = null;
  };
  const tracked = <T>(op: string, path: 'exec' | 'run' | 'read', write: boolean, body: () => T): T => {
    requireAnswers(op);
    try { return counted(counts(op, path, write), body); } finally { settled(op); }
  };
  const methods: Database = {
    exec(sql) {
      const op = operation(sql);
      try { tracked(op, 'exec', true, () => execNow(sql, op)); } finally { cache?.executed(sql); }
    },
    prepare(sql): Statement {
      return cache === null ? compile(sql) : cache.prepare(sql);
    },
    close() { cache?.clear(); try { db.close(); } finally { finish(); } },
  };
  /** One wrapped statement (statement-cache.ts keeps it per text when the connection caches statements). */
  function compile(sql: string): Statement {
    const op = operation(sql), statement = db.prepare(sql), write = writing(op);
    const methods: Statement = {
      run: (...params) => tracked(op, 'run', write, () => standalone(write, () => statement.run(...params))),
      get: (...params) => tracked(op, 'read', write, () => standalone(write, () => statement.get(...params))),
      all: (...params) => tracked(op, 'read', write, () => standalone(write, () => statement.all(...params))),
    };
    // Row by row too (a write's RETURNING, a transaction control read through iterate): the same rule.
    const rows = statement as Statement & { iterate?: (...params: unknown[]) => unknown };
    if (typeof rows.iterate === 'function') Object.assign(methods, { iterate: (...params: unknown[]) => tracked(op, 'read', write, () => rows.iterate!(...params)) });
    return preservingNative(statement, methods);
  }
  const cache = options.cacheStatements === true ? new StatementCache(compile) : null;
  if (cache !== null) Object.assign(methods, { prepareUncached: (sql: string) => cache.prepareUncached(sql), statementCacheStats: () => ({ ...cache.stats }) });
  // Store.handle also exposes native extensions (for example scalar functions used by work summaries).
  // Preserve their receivers and getters instead of narrowing the live connection to the minimal test interface.
  const wrapped = preservingNative(db, methods);
  states.set(wrapped, state);
  return wrapped;
}

function preservingNative<T extends object>(native: T, methods: T): T {
  // Overrides belong to the facade, so a test spy or caller replacing prepare/run never mutates the
  // native method that the timed implementation calls (and cannot recurse back into itself).
  return new Proxy(methods, {
    get(target, property) {
      if (Object.hasOwn(target, property)) return Reflect.get(target, property);
      const value: unknown = Reflect.get(native, property, native);
      return typeof value === 'function' ? value.bind(native) : value;
    },
    has: (target, property) => Reflect.has(target, property) || Reflect.has(native, property),
    getPrototypeOf: () => Object.getPrototypeOf(native),
  });
}
