import { expect, test } from 'vitest';
import { openStore } from './store.js';
import { prepareUncached } from './statement-cache.js';
import type { DatabaseSync } from 'node:sqlite';

test('instrumentation preserves native scalar functions and statement configuration used by real queries', () => {
  const store = openStore(':memory:');
  try {
    const db = store.handle as unknown as DatabaseSync;
    db.function('telemetry_fixture', { deterministic: true }, () => 42n);
    // A statement whose native settings change is the caller's own (statement-cache.ts), never a shared one.
    const statement = prepareUncached(store.handle, 'SELECT telemetry_fixture() AS n') as unknown as ReturnType<DatabaseSync['prepare']>;
    statement.setReadBigInts(true);
    expect(statement.get()?.n).toBe(42n);
  } finally { store.close(); }
});
