/**
 * Compiled read statements kept per connection (a read worker's, read-executor-worker.ts): SQLite compiles a statement
 * on every `prepare`, and a page visit's reads prepare the same few dozen texts each time. node:sqlite resets a statement
 * when `get`, `all` or `run` returns, so one compiled statement serves sequential callers.
 *
 * Only plain reads are kept (a statement that begins SELECT or WITH and names no temp table: a request's kept projection
 * copies are never cached). A caller that touches anything else on its statement (iterate, setReadBigInts, columns, …)
 * gets its own freshly compiled statement for good, so no caller's settings reach another's. Bounded by count and by
 * the total length of the texts kept, oldest dropped first. The read functions SQLite calls back (work-index.ts
 * registerValidators) never query, so no cached statement is ever run inside its own run.
 */
import type { Database, Statement } from './store.js';

/** Statements kept per connection, and the total length of their texts. */
export const STATEMENT_CACHE_MAX = 256;
export const STATEMENT_CACHE_CHARS = 4 * 1024 * 1024;

/** Whether `sql` may be kept: a plain read naming no temp table. */
export function cacheableRead(sql: string): boolean {
  const text = sql.replace(/^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
  return /^(?:SELECT|WITH)\b/i.test(text) && !/\btemp\s*\.|\bTEMP\b|so_work_ranked_/i.test(text)
    && !/\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|PRAGMA|VACUUM)\b/i.test(text);
}

/** `db` with its plain reads compiled once and kept (see above). Everything else passes through unchanged. */
export function cacheStatements(db: Database): Database {
  const kept = new Map<string, Statement>();
  let chars = 0;
  const compiled = (sql: string): Statement => {
    const hit = kept.get(sql);
    if (hit !== undefined) { kept.delete(sql); kept.set(sql, hit); return hit; }
    const statement = db.prepare(sql);
    if (sql.length <= STATEMENT_CACHE_CHARS / 4) {
      while (kept.size > 0 && (kept.size >= STATEMENT_CACHE_MAX || chars + sql.length > STATEMENT_CACHE_CHARS)) {
        const oldest = kept.keys().next().value!;
        chars -= oldest.length;
        kept.delete(oldest);
      }
      kept.set(sql, statement);
      chars += sql.length;
    }
    return statement;
  };
  const prepare = (sql: string): Statement => {
    if (!cacheableRead(sql)) return db.prepare(sql);
    const shared = compiled(sql);
    let own: Statement | null = null;
    const current = () => own ?? shared;
    const methods = {
      get: (...params: unknown[]) => current().get(...(params as Parameters<Statement['get']>)),
      all: (...params: unknown[]) => current().all(...(params as Parameters<Statement['all']>)),
      run: (...params: unknown[]) => current().run(...(params as Parameters<Statement['run']>)),
    };
    // Anything else (a setting, an iterator, its columns): this caller's own statement from now on.
    return new Proxy(methods, {
      get(target, property) {
        if (own === null && Object.hasOwn(target, property)) return Reflect.get(target, property);
        own ??= db.prepare(sql);
        if (Object.hasOwn(target, property)) return Reflect.get(target, property);
        const value = Reflect.get(own, property, own) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(own) : value;
      },
    }) as unknown as Statement;
  };
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return prepare;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
