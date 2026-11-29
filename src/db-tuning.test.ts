/** Every kind of connection Toolroll opens to its main database gets the one settings profile (db-tuning.ts; DB
 * phase 1, P1), and durability stays FULL (owner decision). */
import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, openStoreNoMigrate, openStoreReadOnly, Store, type Database } from './store.js';
import { CONNECTION_PROFILE } from './db-tuning.js';
import { openReadWorkerStore } from './read-worker-connection.js';
import { shapeCheckedFile } from './shape-check-cache.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function databaseFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'toolroll-tuning-'));
  dirs.push(dir);
  return join(dir, 'orders.db');
}
const pragma = (db: Database, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0];
function expectProfile(db: Database): void {
  expect(pragma(db, 'cache_size')).toBe(-CONNECTION_PROFILE.cacheSizeKiB);
  expect(pragma(db, 'temp_store')).toBe(({ DEFAULT: 0, FILE: 1, MEMORY: 2 } as const)[CONNECTION_PROFILE.tempStore]);
  expect(pragma(db, 'journal_size_limit')).toBe(CONNECTION_PROFILE.journalSizeLimitBytes);
  // Left alone on purpose: FULL durability (owner decision), no memory map, no statistics.
  expect(pragma(db, 'synchronous')).toBe(2);
  expect(pragma(db, 'mmap_size') ?? 0).toBe(0); // an in-memory database reports none
}

describe('connection settings profile', () => {
  test('a new file, a current file (checked and remembered), read-only, non-migrating, read worker and a bare Store', () => {
    const file = databaseFile();
    const kinds: [string, () => { store: Store; also?: (db: Database) => void }][] = [
      ['openStore on a new file (the upgrade path)', () => ({ store: openStore(file) })],
      ['openStore on a current file (structural checks run)', () => { rmSync(shapeCheckedFile(file), { force: true }); return { store: openStore(file) }; }],
      ['openStore on a current file (structural checks remembered)', () => ({ store: openStore(file) })],
      ['openStoreReadOnly (reports)', () => ({ store: openStoreReadOnly(file)! })],
      ['openStoreNoMigrate (MCP gateway)', () => { const opened = openStoreNoMigrate(file); if (!opened.ok) throw new Error(opened.message); return { store: opened.store }; }],
      ['a read worker', () => ({ store: openReadWorkerStore(file), also: db => expect(pragma(db, 'query_only')).toBe(1) })],
      ['a bare Store on a raw connection', () => ({ store: new Store(new DatabaseSync(':memory:') as unknown as Database) })],
    ];
    for (const [kind, open] of kinds) {
      const { store, also } = open();
      try {
        try { expectProfile(store.handle); also?.(store.handle); }
        catch (error) { throw new Error(`${kind}: ${error instanceof Error ? error.message : String(error)}`); }
      } finally { store.close(); }
    }
  });
});
