/** Durable invalidation for authenticated workspace reads. This is cache
 * metadata only: it never grants access or certifies task/process state.
 *
 * The revision is one service_cursor row. Every Toolroll connection is wrapped
 * (trackWorkspaceWrites, from the Store) and moves it once per committed
 * meaningful write: inside a transaction at its outer COMMIT (a rollback, or a
 * savepoint rolled back to, moves nothing), and right after an autocommit
 * statement. Quiet writes (heartbeats, cursors, receipts) move nothing; a beat
 * after a liveness or lease gap is a revival and does. Readers in another
 * process see the commit through PRAGMA data_version. No trigger is installed:
 * the schema stays the schema (v114 dropped the 801 per-table triggers). */
import type { Database, Statement } from './store.js';
import { DEFAULT_LIVENESS_MS } from './runner.js';
import type { Store } from './store.js';

/** The service_cursor row every meaningful commit moves (live-bus.ts listens for it). */
export const WORKSPACE_REVISION_KEY = 'workspace-content:v1';
const KEY = WORKSPACE_REVISION_KEY;
const MAX_AGE_MS = 60_000;
const OMIT = new Set(['schema_version', 'service_cursor', 'wake', 'notification_delivery', 'sqlite_sequence',
  'team_read', 'team_request', 'push_delivery', 'chat_message_ref',
  // Who is watching an agent right now: renewed by every open page's keep-alive, never news.
  'agent_view',
  // A run's How it ran, derived from its own records on first view (run-efficiency.ts): a cache, never news.
  'run_efficiency',
  // v137: lifecycle heartbeats, latency timelines and the continuous copy's record are bookkeeping, never news.
  'service_lifecycle', 'latency_timeline', 'live_backup']);
const QUIET: Record<string, readonly string[]> = {
  runner: ['heartbeat_at'], claim: ['heartbeat_at', 'expires_at'], watch_lease: ['heartbeat_at', 'expires_at'],
  watch_episode: ['ticks'], provider_readiness: ['observed_at'],
  // A chat worker's lease, poll cursor and rate-limit wait are its own bookkeeping; its connection and problem are news.
  chat_runtime: ['owner', 'lease_until', 'generation', 'cursor', 'heartbeat', 'retry_at'],
};
/** A quiet beat that revives what a view already rendered as gone: the rows a beat may move, read before and after.
 * A runner beat after its liveness window (or backwards) is a revival; a lease renewed at or past its expiry is one. */
const REVIVAL: Record<string, { rows: string; revived: (before: Beat, after: Beat) => boolean }> = {
  runner: { rows: 'SELECT rowid AS id, heartbeat_at AS h, NULL AS e FROM runner',
    revived: (before, after) => after.h < before.h || Date.parse(after.h) >= Date.parse(before.h) + DEFAULT_LIVENESS_MS },
  claim: { rows: 'SELECT rowid AS id, heartbeat_at AS h, expires_at AS e FROM claim WHERE released_at IS NULL', revived: (before, after) => before.e !== null && after.h >= before.e },
  watch_lease: { rows: 'SELECT rowid AS id, heartbeat_at AS h, expires_at AS e FROM watch_lease', revived: (before, after) => before.e !== null && after.h >= before.e },
};
type Beat = { h: string; e: string | null };

/**
 * Process witnesses of a build still running (run_process rows of a run with no outcome yet): a release check records
 * thousands of process groups, each insert and exit one write. No view reads them one by one while their run is open
 * (store.ts stopQuiescenceFact answers "still open" before it reads any; work-index.ts and work-summary.ts read only
 * whether a run has any witness and any unsettled one), so such a write is quiet unless it moves one of those two
 * facts for its run: its first witness, its first unsettled witness after none, or its last one settling. A witness of
 * a finished run (closeout, orphans, a stop still being proved) always counts. The write is read by its own statement:
 * the run it touches, located by a positional parameter (`run = ?`, or a row's `id = ?`, or the run column of a plain
 * INSERT … VALUES), ANDed at the top of its WHERE clause. Any other shape, a statement that sets `run`, or a run that
 * can't be read, counts as before.
 */
const WITNESS_TABLE = 'run_process';
type WitnessLocator = { kind: 'run' | 'id'; index: number };
const WITNESS_FACTS = `SELECT r.outcome IS NULL AS live,
  EXISTS(SELECT 1 FROM run_process p WHERE p.run = r.id) AS witnessed,
  EXISTS(SELECT 1 FROM run_process p WHERE p.run = r.id AND p.exited_at IS NULL AND p.container_empty_at IS NULL) AS unsettled
  FROM run r WHERE r.id = ?`;

/** Split `text` at depth-0 matches of `separator` (anchored, case-insensitive), outside quotes; null when unbalanced. */
function topLevel(text: string, separator: RegExp): string[] | null {
  const parts: string[] = [];
  let depth = 0, quote: string | null = null, start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote !== null) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth < 0) return null; }
    else if (depth === 0) {
      const match = separator.exec(text.slice(i));
      if (match !== null) { parts.push(text.slice(start, i)); i += match[0].length - 1; start = i + 1; }
    }
  }
  if (depth !== 0 || quote !== null) return null;
  parts.push(text.slice(start));
  return parts;
}

const placeholders = (text: string): number => (text.replace(/'(?:[^']|'')*'/g, '').match(/\?/g) ?? []).length;

/** Where a run_process write names the one run it touches, or null (then it counts as a meaningful write). */
export function witnessLocator(sql: string): WitnessLocator | null {
  const text = sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '').replace(/\s+/g, ' ').trim().replace(/;$/, '');
  // Positional parameters only: a named or numbered one makes positions unreadable.
  if (/[$:@]\w|\?\d/.test(text.replace(/'(?:[^']|'')*'/g, ''))) return null;
  const insert = /^INSERT INTO (?:main\.)?"?run_process"? ?\(([^)]*)\) VALUES ?\((.*)\)$/i.exec(text);
  if (insert !== null) {
    const columns = insert[1]!.split(',').map(one => one.trim().toLowerCase());
    const values = topLevel(insert[2]!, /^,/);
    const at = columns.indexOf('run');
    if (values === null || values.length !== columns.length || at < 0 || values[at]!.trim() !== '?') return null;
    return { kind: 'run', index: placeholders(values.slice(0, at).join(',')) };
  }
  const head = /^(?:UPDATE (?:main\.)?"?run_process"? SET (.*?)|DELETE FROM (?:main\.)?"?run_process"?) WHERE (.*)$/i.exec(text);
  if (head === null) return null;
  const set = head[1] ?? null, where = head[2]!;
  if (set !== null) {
    const assignments = topLevel(set, /^,/);
    if (assignments === null || assignments.some(one => /^"?run"?\s*=/i.test(one.trim()))) return null;
  }
  const terms = topLevel(where, /^ AND /i);
  if (terms === null || terms.some(term => topLevel(term, /^ OR /i)?.length !== 1)) return null;
  let offset = set === null ? 0 : placeholders(set);
  let found: WitnessLocator | null = null;
  for (const term of terms) {
    const trimmed = term.trim();
    if (/^"?run"? = \?$/i.test(trimmed)) return { kind: 'run', index: offset };
    if (found === null && /^"?id"? = \?$/i.test(trimmed)) found = { kind: 'id', index: offset };
    offset += placeholders(term);
  }
  return found;
}
const BUMP = `INSERT INTO service_cursor(key,value,updated_at) VALUES ('${KEY}',1,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  ON CONFLICT(key) DO UPDATE SET value=service_cursor.value+1,updated_at=excluded.updated_at`;

/** What one statement does to the workspace: a transaction boundary, a write to a table (quiet or not), or nothing. */
type Effect =
  | { kind: 'begin' | 'commit' | 'rollback' | 'none' }
  | { kind: 'savepoint' | 'rollback-to' | 'release'; name: string }
  | { kind: 'write'; table: string; quiet: boolean };

const NAME = String.raw`(?:"((?:[^"]|"")+)"|\[([^\]]+)\]|([A-Za-z_][\w$]*))`;
const TABLE = new RegExp(String.raw`^(?:${NAME}\s*\.\s*)?${NAME}`);
function tableAt(text: string): { schema: string | null; table: string; rest: string } | null {
  const match = TABLE.exec(text);
  if (match === null) return null;
  const schema = match[1] ?? match[2] ?? match[3] ?? null;
  const table = match[4] ?? match[5] ?? match[6]!;
  return { schema: schema?.toLowerCase() ?? null, table: table.replaceAll('""', '"').toLowerCase(), rest: text.slice(match[0].length) };
}

/** The columns an UPDATE's SET clause assigns, or null when it can't be read (then the write counts). */
function assigned(rest: string): string[] | null {
  const set = /^\s+SET\s+/i.exec(rest);
  if (set === null) return null;
  const columns: string[] = [];
  let depth = 0, quote: string | null = null, start = set[0].length;
  const take = (end: number): boolean => {
    const lhs = rest.slice(start, end).split('=')[0]!.trim();
    const names = lhs.startsWith('(') ? lhs.slice(1, -1).split(',') : [lhs];
    for (const one of names) { const name = tableAt(one.trim()); if (name === null) return false; columns.push(name.table); }
    return true;
  };
  for (let i = start; i < rest.length; i++) {
    const c = rest[i]!;
    if (quote !== null) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && c === ',') { if (!take(i)) return null; start = i + 1; }
    else if (depth === 0 && /^\s(?:WHERE|FROM|RETURNING|ORDER|LIMIT)\b/i.test(rest.slice(i, i + 11))) { return take(i) ? columns : null; }
  }
  return take(rest.length) ? columns : null;
}

export function statementEffect(sql: string): Effect {
  const text = sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  if (/^BEGIN\b/i.test(text)) return { kind: 'begin' };
  if (/^(?:COMMIT|END)\b/i.test(text)) return { kind: 'commit' };
  let match = /^ROLLBACK(?:\s+TRANSACTION)?\s+TO\s+(?:SAVEPOINT\s+)?(\S+?)\s*;?\s*$/i.exec(text);
  if (match !== null) return { kind: 'rollback-to', name: match[1]!.toLowerCase() };
  if (/^ROLLBACK\b/i.test(text)) return { kind: 'rollback' };
  match = /^SAVEPOINT\s+(\S+?)\s*;?\s*$/i.exec(text);
  if (match !== null) return { kind: 'savepoint', name: match[1]!.toLowerCase() };
  match = /^RELEASE\s+(?:SAVEPOINT\s+)?(\S+?)\s*;?\s*$/i.exec(text);
  if (match !== null) return { kind: 'release', name: match[1]!.toLowerCase() };
  // WITH … is only ever a prefix to one data statement here; its CTEs cannot write.
  const body = /^WITH\b/i.test(text) ? text.replace(/^WITH\b[\s\S]*?(?=\b(?:INSERT|REPLACE|UPDATE|DELETE)\b)/i, '') : text;
  match = /^(?:(?:INSERT|REPLACE)(?:\s+OR\s+\w+)?\s+INTO|DELETE\s+FROM)\s+/i.exec(body);
  const update = match === null ? /^UPDATE(?:\s+OR\s+\w+)?\s+/i.exec(body) : null;
  const at = match ?? update;
  if (at === null) return { kind: 'none' };
  const target = tableAt(body.slice(at[0].length));
  if (target === null) return { kind: 'write', table: '', quiet: false };
  if (target.schema === 'temp' || OMIT.has(target.table) || target.table.startsWith('memory_search')) return { kind: 'none' };
  const quietColumns = QUIET[target.table];
  if (update === null || quietColumns === undefined) return { kind: 'write', table: target.table, quiet: false };
  const columns = assigned(target.rest);
  return { kind: 'write', table: target.table, quiet: columns !== null && columns.every(column => quietColumns.includes(column)) };
}

/** How many times this connection has moved the revision; read through any wrapper around it. */
const BUMPS = Symbol('workspace revision bumps');

/** Wrap one connection so each committed meaningful write moves the workspace revision exactly once. Native
 * extensions (scalar functions, isTransaction) pass through; a test spy on prepare/exec replaces only the facade's. */
export function trackWorkspaceWrites(db: Database): Database {
  const state = { bumps: 0 };
  const effects = new Map<string, Effect>();
  const effectOf = (sql: string): Effect => {
    let effect = effects.get(sql);
    if (effect === undefined) {
      effect = statementEffect(sql);
      if (effects.size >= 2048) effects.clear();
      effects.set(sql, effect);
    }
    return effect;
  };
  let open = false, dirty = false, bySavepoint = false;
  let savepoints: { name: string; dirty: boolean }[] = [];
  const native = db as Database & { isTransaction?: unknown };
  const inTransaction = (): boolean => typeof native.isTransaction === 'boolean' ? native.isTransaction : open;
  let totals: Statement | null = null;
  const total = (): number => Number((totals ??= db.prepare('SELECT total_changes() AS n')).get()?.['n'] ?? 0);
  const bump = (): void => {
    try { db.exec(BUMP); state.bumps++; } catch { /* a file without the cursor (an old shape opened bare) has no revision to move */ }
  };
  const reset = (): void => { open = false; dirty = false; bySavepoint = false; savepoints = []; };
  /** A meaningful write changed a row: its transaction's commit moves the revision, or this autocommit does now. */
  const wrote = (): void => { if (inTransaction()) dirty = true; else bump(); };
  const control = (effect: Effect, run: () => void): void => {
    switch (effect.kind) {
      case 'begin': run(); reset(); open = true; return;
      case 'commit': if (dirty) { bump(); dirty = false; } run(); reset(); return;
      case 'rollback': try { run(); } finally { reset(); } return;
      case 'savepoint':
        if (!inTransaction()) { reset(); bySavepoint = true; }
        run(); open = true; savepoints.push({ name: effect.name, dirty }); return;
      case 'rollback-to': {
        run();
        const at = savepoints.map(one => one.name).lastIndexOf(effect.name);
        if (at >= 0) { dirty = savepoints[at]!.dirty; savepoints.length = at + 1; }
        return;
      }
      case 'release': {
        const at = savepoints.map(one => one.name).lastIndexOf(effect.name);
        // Releasing the savepoint that began the transaction commits it.
        if (at === 0 && bySavepoint && dirty) { bump(); dirty = false; }
        run();
        if (at >= 0) savepoints.length = at;
        if (!inTransaction()) reset();
        return;
      }
      default: run();
    }
  };
  /** Run one data statement and report whether it changed the workspace. */
  let witnessFacts: Statement | null = null, witnessRun: Statement | null = null;
  const locators = new Map<string, WitnessLocator | null>();
  /** Whether a run is open, has any witness and has an unsettled one ("1:1:0"), or null when it can't be read. */
  const factsOf = (run: number): string | null => {
    try {
      const row = (witnessFacts ??= db.prepare(WITNESS_FACTS)).get(run);
      return row === undefined ? null : `${Number(row['live'])}:${Number(row['witnessed'])}:${Number(row['unsettled'])}`;
    } catch { return null; }
  };
  /** A witness's run and its two custody facts, or null when they can't be read (the write then counts). */
  const witnessOf = (locator: WitnessLocator, params: unknown[]): { run: number; facts: string } | null => {
    try {
      const given = params[locator.index];
      if (typeof given !== 'number' && typeof given !== 'bigint') return null;
      const run = locator.kind === 'run' ? Number(given)
        : Number((witnessRun ??= db.prepare('SELECT run FROM run_process WHERE id = ?')).get(given)?.['run'] ?? NaN);
      if (!Number.isSafeInteger(run)) return null;
      const facts = factsOf(run);
      return facts === null ? null : { run, facts };
    } catch { return null; }
  };
  /** A write to a running build's witnesses that moved none of its custody facts (see WITNESS_TABLE): quiet. */
  const witnessWrite = <T>(sql: string, params: unknown[], body: () => T): T => {
    let locator = locators.get(sql);
    if (locator === undefined) { locator = witnessLocator(sql); if (locators.size >= 256) locators.clear(); locators.set(sql, locator); }
    const before = locator === null ? null : witnessOf(locator, params);
    if (locator === null || before === null || !before.facts.startsWith('1:')) return measured({ kind: 'write', table: WITNESS_TABLE, quiet: false }, body);
    const changes = total();
    const result = body();
    if (total() === changes) return result;
    if (factsOf(before.run) !== before.facts) wrote();
    return result;
  };
  const measured = <T>(effect: Effect, body: () => T): T => {
    if (effect.kind !== 'write') return body();
    const revival = effect.quiet ? REVIVAL[effect.table] : undefined;
    const beats = (): Map<number, Beat> => new Map(db.prepare(revival!.rows).all()
      .map(row => [Number(row['id']), { h: String(row['h']), e: row['e'] == null ? null : String(row['e']) }]));
    const before = revival === undefined ? null : beats();
    const changes = total();
    const result = body();
    if (total() === changes) return result;
    if (!effect.quiet) wrote();
    else if (before !== null) {
      for (const [id, after] of beats()) {
        const was = before.get(id);
        if (was !== undefined && was.h !== after.h && revival!.revived(was, after)) { wrote(); break; }
      }
    }
    return result;
  };
  const methods: Database = {
    exec(sql) {
      let effect = effectOf(sql);
      // A script of several statements is read by its first; past a quiet first one, any row it changes counts.
      if (effect.kind === 'none' && /;\s*\S/.test(sql)) effect = { kind: 'write', table: '', quiet: false };
      if (effect.kind === 'write' || effect.kind === 'none') measured(effect, () => db.exec(sql));
      else control(effect, () => db.exec(sql));
    },
    prepare(sql) {
      const statement = db.prepare(sql), effect = effectOf(sql);
      if (effect.kind === 'none') return statement;
      const run = <T>(body: () => T): T => effect.kind === 'write' ? measured(effect, body) : (control(effect, () => { body(); }), undefined as T);
      return passThrough(statement, {
        run: (...params) => effect.kind !== 'write' ? runControl(effect, control, () => statement.run(...params))
          : effect.table === WITNESS_TABLE && !effect.quiet ? witnessWrite(sql, params, () => statement.run(...params))
          : measured(effect, () => statement.run(...params)),
        get: (...params) => run(() => statement.get(...params)),
        all: (...params) => run(() => statement.all(...params)),
      });
    },
    close() { db.close(); },
  };
  return passThrough(db, Object.assign(methods, { [BUMPS]: () => state.bumps }));
}

function runControl(effect: Effect, control: (effect: Effect, run: () => void) => void, body: () => ReturnType<Statement['run']>): ReturnType<Statement['run']> {
  let result: ReturnType<Statement['run']> = { changes: 0 };
  control(effect, () => { result = body(); });
  return result;
}

function passThrough<T extends object>(inner: T, methods: T): T {
  return new Proxy(methods, {
    get(target, property) {
      if (Object.hasOwn(target, property)) return Reflect.get(target, property);
      const value: unknown = Reflect.get(inner, property, inner);
      return typeof value === 'function' ? value.bind(inner) : value;
    },
    has: (target, property) => Reflect.has(target, property) || Reflect.has(inner, property),
    getPrototypeOf: () => Object.getPrototypeOf(inner),
  });
}

export type WorkspaceRevision = { current(): string; expiresAt(now: Date): number };

type WorkspaceValidator = { etag: string; revision: string; expiresAt: number };

/** Per-server response metadata. Reads preserve insertion order; writes at
 * capacity discard the oldest key before storing the supplied validator. */
export class WorkspaceValidatorCache {
  private readonly entries = new Map<string, WorkspaceValidator>();

  get(key: string): WorkspaceValidator | undefined { return this.entries.get(key); }

  set(key: string, validator: WorkspaceValidator): void {
    if (this.entries.size >= 256) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, validator);
  }
}

export function prepareWorkspaceRevision(store: Store): WorkspaceRevision {
  const db = store.raw();
  db.prepare('INSERT OR IGNORE INTO service_cursor(key,value,updated_at) VALUES (?,0,?)').run(KEY, new Date().toISOString());
  // Another connection's commit moves data_version; this connection's own moves its bump count. Neither moved: the
  // revision read last is still the revision.
  const dataVersion = db.prepare('PRAGMA data_version');
  const counted = (db as { [BUMPS]?: () => number })[BUMPS];
  const read = workspaceRevisionOf(db);
  let seen: { data: unknown; bumps: number; revision: string } | null = null;
  return {
    current() {
      const data = dataVersion.get()?.['data_version'], bumps = counted?.() ?? -1;
      if (seen !== null && counted !== undefined && seen.data === data && seen.bumps === bumps) return seen.revision;
      seen = { data, bumps, revision: read.current() };
      return seen.revision;
    },
    expiresAt: now => read.expiresAt(now),
  };
}

/** The revision and its clock boundary as this connection reads them now, with no memo: a read worker's snapshot reads
 * them inside its own read transaction (work-snapshots.ts), so they name exactly the state it read. */
export function workspaceRevisionOf(db: Database): WorkspaceRevision {
  const cursor = db.prepare('SELECT CAST(value AS TEXT) AS value FROM service_cursor WHERE key = ?');
  const boundary = db.prepare(`SELECT MIN(at) AS at FROM (
    SELECT MIN(expires_at) AS at FROM claim WHERE released_at IS NULL AND expires_at > ?
    UNION ALL SELECT MIN(until) FROM hold WHERE until > ?
    UNION ALL SELECT MIN(absolute_expiry) FROM operating_mode WHERE revoked_at IS NULL AND absolute_expiry > ?
    UNION ALL SELECT MIN(strftime('%Y-%m-%dT%H:%M:%fZ',heartbeat_at,'+${DEFAULT_LIVENESS_MS / 1000} seconds')) FROM runner
      WHERE retired_at IS NULL AND strftime('%Y-%m-%dT%H:%M:%fZ',heartbeat_at,'+${DEFAULT_LIVENESS_MS / 1000} seconds') >= ?
    UNION ALL SELECT MIN(expires_at) FROM watch_lease WHERE expires_at > ?
    UNION ALL SELECT MIN(expires_at) FROM capability WHERE expires_at > ?
    UNION ALL SELECT MIN(reset_at) FROM quota WHERE reset_at > ?
  )`);
  return {
    current() {
      const value = cursor.get(KEY)?.['value'];
      if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('Workspace revision is unavailable');
      return `v1:${value}`;
    },
    expiresAt(now) {
      const iso = now.toISOString();
      const value = boundary.get(iso, iso, iso, iso, iso, iso, iso)?.['at'];
      const at = typeof value === 'string' ? Date.parse(value) : NaN;
      return Math.min(now.getTime() + MAX_AGE_MS, Number.isFinite(at) ? at : Infinity);
    },
  };
}
