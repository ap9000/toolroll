/** The per-connection prepared-statement cache's rules (statement-cache.ts; DB phase 1, P3, Codex review item 7). */
import { describe, expect, test } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { openStore, type Statement } from './store.js';
import { prepareUncached, StatementCache, statementCacheStats } from './statement-cache.js';

function counting(db: DatabaseSync): { compile: (sql: string) => Statement; compiled: string[] } {
  const compiled: string[] = [];
  return { compiled, compile: sql => { compiled.push(sql); return db.prepare(sql) as unknown as Statement; } };
}

describe('statement cache', () => {
  test.each([
    // [what, sql, cached]
    ['an ordinary read', 'SELECT 1 AS n', true],
    ['an ordinary write', 'INSERT INTO t (v) VALUES (?)', true],
    ['a TEMP table', 'CREATE TEMP TABLE x AS SELECT 1', false],
    ['a temp-schema read', 'SELECT * FROM temp."so_work_ranked_3"', false],
    ['a request-slot table', 'WITH ranked AS (SELECT * FROM so_work_ranked_12) SELECT 1', false],
    ['main-schema DDL', 'CREATE TABLE IF NOT EXISTS u (a)', false],
  ])('%s: cached %s', (_what, sql, cached) => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (v); CREATE TEMP TABLE so_work_ranked_3 (a); CREATE TEMP TABLE so_work_ranked_12 (a)');
    const { compile, compiled } = counting(db);
    const cache = new StatementCache(compile);
    cache.prepare(sql); cache.prepare(sql);
    // Each caller gets its own handle either way; a cached text compiles once.
    expect(compiled.length).toBe(cached ? 1 : 2);
    db.close();
  });

  test('callers never see the sharing: a setting reaches only its own handle, iterate runs on its own statement', () => {
    const store = openStore(':memory:');
    try {
      store.handle.exec('CREATE TABLE r (v INTEGER)');
      store.handle.exec('INSERT INTO r VALUES (1), (2), (3)');
      type Native = Statement & { setReadBigInts(v: boolean): void; setReturnArrays(v: boolean): void; iterate(...p: unknown[]): IterableIterator<Record<string, unknown> | unknown[]> };
      const sql = 'SELECT v FROM r ORDER BY v';
      const mine = store.handle.prepare(sql) as Native;
      mine.setReadBigInts(true);
      expect(mine.get()?.['v']).toBe(1n);
      // Another caller of the same text still reads numbers, through the shared statement.
      const other = store.handle.prepare(sql) as Native;
      expect(other.get()?.['v']).toBe(1);
      expect(mine.all().map(row => row['v'])).toEqual([1n, 2n, 3n]);
      // A setting then iterate (live-backup-change.ts): both on the caller's own statement.
      const arrays = store.handle.prepare(sql) as Native;
      arrays.setReturnArrays(true);
      expect([...arrays.iterate()]).toEqual([[1], [2], [3]]);
      // Two iterations of one text at once, with a get between steps: each its own cursor, nothing collides.
      const a = (store.handle.prepare(sql) as Native).iterate(), b = (store.handle.prepare(sql) as Native).iterate();
      const seen: unknown[] = [];
      for (const row of a) { seen.push((row as Record<string, unknown>)['v'], (b.next().value as Record<string, unknown>)['v'], other.get()?.['v']); }
      expect(seen).toEqual([1, 1, 1, 2, 2, 1, 3, 3, 1]);
      // Replacing a method changes only that handle.
      const patched = store.handle.prepare(sql);
      patched.get = () => ({ v: 'patched' });
      expect(patched.get()?.['v']).toBe('patched');
      expect(store.handle.prepare(sql).get()?.['v']).toBe(1);
      // prepareUncached is still a statement of its own from the start.
      expect(prepareUncached(store.handle, sql)).not.toBe(store.handle.prepare(sql));
    } finally { store.close(); }
  });

  test('a statement never runs underneath itself: a callback reaching the same text gets its own', () => {
    const store = openStore(':memory:');
    try {
      const db = store.handle as unknown as DatabaseSync;
      store.handle.exec('CREATE TABLE r (v INTEGER)');
      store.handle.exec('INSERT INTO r VALUES (1), (2), (3)');
      const sql = 'SELECT v, nested(v) AS w FROM r ORDER BY v';
      let depth = 0;
      db.function('nested', (v: unknown) => {
        if (depth > 0) return Number(v);
        depth++;
        try { return store.handle.prepare(sql).all().length * 10 + Number(v); } finally { depth--; }
      });
      // The outer statement keeps stepping its own rows while the callback runs the same text.
      expect(store.handle.prepare(sql).all().map(row => row['w'])).toEqual([31, 32, 33]);
      // And a holder reusing the very same statement object from inside its own run.
      db.function('again', (v: unknown) => depth > 0 ? Number(v) : (depth++, (() => { try { return held.all().length + Number(v); } finally { depth--; } })()));
      const held = store.handle.prepare('SELECT v, again(v) AS w FROM r ORDER BY v');
      expect(held.all().map(row => row['w'])).toEqual([4, 5, 6]);
    } finally { store.close(); }
  });

  test('bounded by entries and by retained SQL bytes, least recently used first; oversize texts are never kept', () => {
    const db = new DatabaseSync(':memory:');
    const { compile } = counting(db);
    const cache = new StatementCache(compile, { entries: 3, bytes: 60, entryBytes: 40 });
    for (const n of [1, 2, 3]) cache.prepare(`SELECT ${n}`);
    cache.prepare('SELECT 1'); // most recent now
    cache.prepare('SELECT 4'); // evicts SELECT 2 (least recent)
    expect(cache.size).toBe(3);
    const before = cache.stats.misses;
    cache.prepare('SELECT 1'); cache.prepare('SELECT 3'); cache.prepare('SELECT 4');
    expect(cache.stats.misses).toBe(before);
    cache.prepare('SELECT 2');
    expect(cache.stats.misses).toBe(before + 1);
    // Bytes: three 20-byte texts fit in 60; a fourth evicts the oldest even though the entry count would allow it.
    const bytes = new StatementCache(compile, { entries: 100, bytes: 60, entryBytes: 40 });
    for (const n of [1, 2, 3, 4]) bytes.prepare(`SELECT ${n} AS aaaaaaaa`);
    expect(bytes.size).toBe(3);
    expect(bytes.bytes).toBeLessThanOrEqual(60);
    const long = `SELECT ${'1 + '.repeat(20)}1`;
    expect(bytes.prepare(long)).not.toBe(bytes.prepare(long));
    expect(bytes.size).toBe(3);
    db.close();
  });

  test('main-schema DDL empties the cache, through exec or a prepared statement; TEMP DDL and close do as they should', () => {
    const store = openStore(':memory:');
    try {
      const stats = () => statementCacheStats(store.handle)!;
      store.handle.prepare('SELECT 1').get();
      store.handle.prepare('SELECT 2').get();
      expect(stats().entries).toBeGreaterThanOrEqual(2);
      // TEMP DDL (work-reads.ts runs it per request) keeps every main-schema statement.
      store.handle.exec('CREATE TEMP TABLE scratch (a)');
      store.handle.exec('DROP TABLE IF EXISTS temp."scratch"');
      expect(stats().entries).toBeGreaterThanOrEqual(2);
      store.handle.exec('CREATE TABLE grown (a)');
      expect(stats().entries).toBe(0);
      store.handle.prepare('SELECT 1').get();
      const ddl = store.handle.prepare('CREATE INDEX grown_a ON grown (a)');
      expect(stats().entries).toBe(1);
      ddl.run();
      expect(stats().entries).toBe(0);
      // A statement compiled before the change still answers for the new schema (SQLite re-prepares it).
      store.handle.prepare('INSERT INTO grown (a) VALUES (1)').run();
      const read = store.handle.prepare('SELECT * FROM grown');
      expect(Object.keys(read.all()[0]!)).toEqual(['a']);
      // After DDL on this connection the next prepare compiles against the new schema (a held statement reports its
      // old column list once more: node reads the names before SQLite re-prepares, cache or not).
      store.handle.exec('ALTER TABLE grown ADD COLUMN b');
      const fresh = store.handle.prepare('SELECT * FROM grown');
      expect(fresh).not.toBe(read);
      expect(Object.keys(fresh.all()[0]!)).toEqual(['a', 'b']);
    } finally { store.close(); }
  });

  test('a Store connection reuses one compiled statement per text', () => {
    const store = openStore(':memory:');
    try {
      const before = statementCacheStats(store.handle)!;
      for (let i = 0; i < 5; i++) store.handle.prepare('SELECT ? AS n').get(i);
      const after = statementCacheStats(store.handle)!;
      expect(after.misses - before.misses).toBe(1);
      expect(after.hits - before.hits).toBe(4);
      expect(store.handle.prepare('SELECT ? AS n').get(7)?.['n']).toBe(7);
      // Unbound parameters read NULL on every call, as a fresh statement's would.
      expect(store.handle.prepare('SELECT ?1 AS a, ?2 AS b').get(1, 2)).toEqual({ a: 1, b: 2 });
      expect(store.handle.prepare('SELECT ?1 AS a, ?2 AS b').get(3)).toEqual({ a: 3, b: null });
    } finally { store.close(); }
  });
});
