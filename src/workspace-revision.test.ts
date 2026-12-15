import { DEFAULT_LIVENESS_MS } from "./runner.js";
import { afterEach, beforeEach, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type Store } from './store.js';
import { fakePid } from '../test/fake-pid.js';
import { addApprover } from './scope.js';
import { workspaceRevisionOf, prepareWorkspaceRevision, statementEffect, trackWorkspaceWrites, witnessLocator, WORKSPACE_PLACEMENT_KEY, type WorkspaceRevision } from './workspace-revision.js';

const NOW = new Date('2026-09-21T12:00:00.000Z');
const at = (ms: number): string => new Date(NOW.getTime() + ms).toISOString();
let store: Store, revision: Required<WorkspaceRevision>, directory: string, file: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'so-workspace-revision-')); file = join(directory, 'orders.db');
  store = openStore(file); revision = prepareWorkspaceRevision(store);
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

function task() { store.createTask({ id: 'task', title: 'Original title' }, NOW); return store.lookupRef('task')!.id; }
function runner(heartbeat = at(0)) {
  store.raw().prepare(`INSERT INTO runner(name,host,credential_hash,capacity,registered_at,heartbeat_at) VALUES ('worker','host','hash',1,?,?)`).run(at(0), heartbeat);
}

test('source writes, another process\'s writes and deletes invalidate once per commit; rolled-back writes do not', () => {
  const initial = revision.current(); task();
  expect(revision.current()).not.toBe(initial);
  const written = revision.current();
  // Another Toolroll process: its own wrapped connection. Its commit reaches this one through data_version.
  const other = openStore(file);
  try {
    expect(() => other.transact(() => { other.raw().exec("UPDATE task SET title='Rolled back'"); throw new Error('no'); })).toThrow('no');
    expect(revision.current()).toBe(written);
    // A multi-statement script that changed rows moves it even if it ends in ROLLBACK (it may have committed part of
    // itself first); a spurious move only costs a refresh.
    other.raw().exec("BEGIN; UPDATE task SET title='Also rolled back'; ROLLBACK;");
    const afterScript = revision.current();
    other.raw().exec("UPDATE task SET title='Changed by another writer'"); expect(revision.current()).toBe(`v1:${Number(afterScript.slice(3)) + 1}`);
    const changed = revision.current();
    other.transact(() => { other.raw().exec("UPDATE task SET title='One'"); other.raw().exec("UPDATE task SET title='Two'"); });
    expect(revision.current()).toBe(`v1:${Number(changed.slice(3)) + 1}`);
    const twice = revision.current();
    other.raw().exec("DELETE FROM task WHERE id='task'"); expect(revision.current()).not.toBe(twice);
    // A write that changes no row moves nothing.
    const after = revision.current();
    other.raw().exec("UPDATE task SET title='Nobody' WHERE id='absent'"); expect(revision.current()).toBe(after);
  } finally { other.close(); }
});

test('a savepoint rolled back to takes its writes with it; the outer commit moves the revision once', () => {
  const ref = task(); const before = revision.current();
  store.transact(() => {
    expect(() => store.savepoint(() => { store.raw().exec("UPDATE task SET title='Undone'"); throw new Error('undo'); })).toThrow('undo');
    store.raw().prepare('SELECT 1').get();
  });
  expect(revision.current()).toBe(before);
  store.transact(() => store.savepoint(() => store.raw().prepare('UPDATE task_ref SET repo = ? WHERE id = ?').run('/repo', ref)));
  expect(revision.current()).toBe(`v1:${Number(before.slice(3)) + 1}`);
  // A savepoint outside any transaction commits when it is released.
  const inside = revision.current();
  store.savepoint(() => store.raw().exec("UPDATE task SET title='Released'"));
  expect(revision.current()).toBe(`v1:${Number(inside.slice(3)) + 1}`);
});

test('the revision survives closing every process; preparing installs no trigger', () => {
  task(); const before = revision.current();
  const triggers = () => Number(store.raw().prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'workspace_revision_%'").get()!['n']);
  expect(triggers()).toBe(0);
  expect(prepareWorkspaceRevision(store).current()).toBe(before);
  store.close();
  const writer = openStore(file);
  writer.raw().exec("UPDATE task SET title='Changed while browser was stopped'"); writer.close();
  store = openStore(file); revision = prepareWorkspaceRevision(store);
  expect(revision.current()).not.toBe(before); expect(triggers()).toBe(0);
});

test('the statement reader names quiet columns, omitted tables and transaction boundaries', () => {
  expect(statementEffect('UPDATE runner SET heartbeat_at = ? WHERE name = ?')).toEqual({ kind: 'write', table: 'runner', quiet: true });
  expect(statementEffect('UPDATE claim SET heartbeat_at = ?, expires_at = ?\n WHERE lease_id = ?')).toEqual({ kind: 'write', table: 'claim', quiet: true });
  expect(statementEffect('UPDATE runner SET capacity = 2, heartbeat_at = ?')).toEqual({ kind: 'write', table: 'runner', quiet: false });
  expect(statementEffect('UPDATE "watch_episode" SET ticks = ticks + 1')).toEqual({ kind: 'write', table: 'watch_episode', quiet: true });
  expect(statementEffect('INSERT INTO provider_readiness (runner) VALUES (?) ON CONFLICT DO UPDATE SET observed_at = 1')).toMatchObject({ quiet: false });
  expect(statementEffect('-- note\nINSERT OR IGNORE INTO service_cursor(key) VALUES (?)')).toEqual({ kind: 'none' });
  expect(statementEffect('DELETE FROM main.task WHERE id = ?')).toEqual({ kind: 'write', table: 'task', quiet: false });
  expect(statementEffect('WITH x AS (SELECT 1) UPDATE task SET title = ?')).toEqual({ kind: 'write', table: 'task', quiet: false });
  expect(statementEffect('CREATE TEMP TRIGGER t AFTER UPDATE ON main.task BEGIN SELECT 1; END')).toEqual({ kind: 'none' });
  expect(statementEffect('SELECT * FROM task')).toEqual({ kind: 'none' });
  expect(statementEffect('BEGIN IMMEDIATE')).toEqual({ kind: 'begin' });
  expect(statementEffect('ROLLBACK TO sp_1')).toEqual({ kind: 'rollback-to', name: 'sp_1' });
  expect(statementEffect('RELEASE sp_1')).toEqual({ kind: 'release', name: 'sp_1' });
});

test('cursor, wake and ordinary heartbeats stay quiet; real runner changes and revival invalidate', () => {
  store.raw().prepare("INSERT INTO chat_runtime(provider,installation) VALUES ('telegram','bot')").run();
  // Alive until 20 s from now, then a beat that keeps it alive until 30 s (runner.ts DEFAULT_LIVENESS_MS).
  runner(at(20_000 - DEFAULT_LIVENESS_MS)); const before = revision.current();
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 20_000);
  expect(revision.expiresAt(new Date(at(20_000)))).toBe(NOW.getTime() + 20_000);
  store.setServiceCursor('other-maintenance', 4, NOW);
  store.raw().exec('UPDATE wake SET seq=seq+1');
  // A chat worker's rate-limit wait, lease renewal and poll cursor are its own bookkeeping.
  store.raw().prepare("UPDATE chat_runtime SET retry_at=? WHERE provider='telegram'").run(at(5_000));
  store.raw().prepare("UPDATE chat_runtime SET owner='worker', lease_until=?, generation=generation+1, cursor=cursor+1, heartbeat=? WHERE provider='telegram'").run(at(10_000), at(0));
  store.raw().prepare("UPDATE runner SET heartbeat_at=?").run(at(30_000 - DEFAULT_LIVENESS_MS));
  expect(revision.current()).toBe(before);
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 30_000);
  // Keep the original response's deadline: renewing a beat never extends a
  // representation already cached by the HTTP layer.
  store.raw().exec('UPDATE runner SET capacity=2');
  expect(revision.current()).not.toBe(before);
  const changed = revision.current();
  store.raw().prepare('UPDATE runner SET heartbeat_at=?').run(at(40_000));
  expect(revision.current()).not.toBe(changed);
});

test('claim renewals are quiet but release invalidates and lease/hold boundaries expire the view', () => {
  const ref = task();
  store.raw().prepare(`INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,expires_at,heartbeat_at) VALUES ('lease',?,1,'worker',?,?,?)`).run(ref, at(0), at(12_000), at(0));
  const before = revision.current();
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 12_000);
  store.raw().prepare('UPDATE claim SET heartbeat_at=?,expires_at=?').run(at(1_000), at(30_000));
  expect(revision.current()).toBe(before);
  store.hold(ref, 'Wait', new Date(at(15_000)), NOW);
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 15_000);
  const held = revision.current();
  store.raw().prepare('UPDATE claim SET released_at=?').run(at(2_000));
  expect(revision.current()).not.toBe(held);
  expect(revision.expiresAt(new Date(at(15_000)))).toBe(NOW.getTime() + 75_000);
});

test('mode and provider boundaries cap freshness and the fallback never exceeds sixty seconds', () => {
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 60_000);
  expect(addApprover(store, 'owner', NOW).ok).toBe(true);
  store.raw().prepare(`INSERT INTO operating_mode(repo,name,terms_json,digest,signed_by,signed_at,absolute_expiry) VALUES ('/repo','standard','{}','digest','owner',?,?)`).run(at(0), at(25_000));
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 25_000);
  store.raw().prepare(`INSERT INTO capability(repo,kind,name,added_by,created_at,expires_at) VALUES ('/repo','cli','codex','owner',?,?)`).run(at(0), at(9_000));
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 9_000);
  store.raw().prepare(`INSERT INTO quota(runner,provider,state,reason,observed_at,reset_at) VALUES ('worker','codex','exhausted','limit',?,?)`).run(at(0), at(5_000));
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 5_000);
});

test('provider observation renewals and watch tick/lease renewal are quiet but changed facts invalidate', () => {
  runner();
  store.recordProviderReadiness('worker', [{ provider: 'codex', state: 'ready', reason: 'ready', probe: 'identity' }], NOW);
  const before = revision.current();
  store.recordProviderReadiness('worker', [{ provider: 'codex', state: 'ready', reason: 'ready', probe: 'identity' }], new Date(at(1_000)));
  expect(revision.current()).toBe(before);
  store.recordProviderReadiness('worker', [{ provider: 'codex', state: 'unavailable', reason: 'signed out', probe: 'identity' }], new Date(at(2_000)));
  expect(revision.current()).not.toBe(before);
  store.raw().prepare(`INSERT INTO watch_lease(runner,repo,owner,generation,started_at,expires_at,heartbeat_at) VALUES ('worker','/repo','owner',1,?,?,?)`).run(at(0), at(20_000), at(0));
  store.raw().prepare(`INSERT INTO watch_episode(repo,runner,incarnation,started_at) VALUES ('/repo','worker','incarnation',?)`).run(at(0));
  const watch = revision.current();
  store.raw().exec('UPDATE watch_episode SET ticks=ticks+1');
  store.raw().prepare('UPDATE watch_lease SET heartbeat_at=?,expires_at=?').run(at(1_000), at(30_000));
  expect(revision.current()).toBe(watch);
  expect(revision.expiresAt(NOW)).toBe(NOW.getTime() + 30_000);
  store.raw().exec('UPDATE watch_episode SET built=built+1');
  expect(revision.current()).not.toBe(watch);
});


test('a running build\'s process witnesses are quiet except its custody transitions; a finished build\'s always count', () => {
  const ref = task();
  const runOf = (lease: string) => Number(store.raw().prepare("INSERT INTO run(task_ref,lease_id,runner,started_at,branch,worktree) VALUES (?,?,'worker',?,'toolroll/task','/wt')").run(ref, lease, at(0)).lastInsertRowid);
  // The first witness on this computer also records its host names once (a write of its own): done before measuring.
  store.recordRunProcess(runOf('warm'), 50, NOW);
  const live = runOf('live');
  const moved = (body: () => void): number => { const before = Number(revision.current().slice(3)); body(); return Number(revision.current().slice(3)) - before; };
  const exitOne = (id: number) => { const row = store.raw().prepare('SELECT * FROM run_process WHERE id = ?').get(id)!;
    return store.raw().prepare(`UPDATE run_process SET exited_at = ?
      WHERE id = ? AND run = ? AND exited_at IS NULL AND pid IS ? AND host = ? AND machine_id IS ? AND process_group = ?
        AND observed_at = ? AND boot_id IS ? AND containment IS ? AND container IS ? AND container_identity IS ?`)
      .run(at(1), id, live, row['pid'], row['host'], row['machine_id'], row['process_group'], row['observed_at'], row['boot_id'], row['containment'], row['container'], row['container_identity']); };
  // The first witness (and the first unsettled one) moves it once.
  expect(moved(() => store.recordRunProcess(live, fakePid(0), NOW))).toBe(1);
  // More processes while one is still unsettled, a reserved witness, its pid, its container and other exits: quiet.
  expect(moved(() => {
    const ids: number[] = [];
    for (let n = 0; n < 38; n++) ids.push(store.reserveRunProcess(live, NOW));
    const reserved = store.reserveRunProcess(live, NOW);
    store.recordRunProcess(live, fakePid(1), NOW, true, reserved);
    const boxed = store.reserveRunProcess(live, NOW);
    store.recordRunContainer(boxed, 'job-object', 'box-1');
    store.markRunContainerEmpty(boxed, NOW);
    store.raw().prepare('UPDATE run_process SET exited_at = ? WHERE id = ? AND pid IS NULL AND ((containment IS NULL AND container IS NULL) OR container_empty_at IS NOT NULL)').run(at(1), boxed);
    for (const id of ids) exitOne(id);
    store.transact(() => store.recordRunProcess(live, fakePid(2), NOW));
  })).toBe(0);
  // The last unsettled witness settling moves it once; a new one after none moves it once more.
  expect(moved(() => store.raw().prepare('UPDATE run_process SET exited_at = ? WHERE run = ? AND exited_at IS NULL').run(at(2), live))).toBe(1);
  expect(moved(() => store.recordRunProcess(live, fakePid(3), NOW))).toBe(1);
  // Any statement not among a running build's own (an escape from its shape, a named parameter, a script) counts.
  expect(moved(() => store.raw().prepare('UPDATE run_process SET observed_at = $at WHERE run = $run').run({ $at: at(3), $run: live }))).toBe(1);
  expect(moved(() => store.raw().prepare('UPDATE run_process SET observed_at = ? WHERE run = ? AND pid = ? OR(run=?)').run(at(4), live, 300, live))).toBe(1);
  expect(moved(() => store.raw().exec(`UPDATE run_process SET observed_at = '${at(5)}' WHERE run = ${live}`))).toBe(1);
  // Once the build finished, every witness write counts (closeout, orphans and stop proofs read them one by one).
  store.raw().prepare("UPDATE run SET outcome = 'built', finished_at = ? WHERE id = ?").run(at(6), live);
  expect(moved(() => store.recordRunProcess(live, fakePid(4), NOW))).toBe(1);
  const last = store.latestRunProcessWitness(live)!;
  expect(moved(() => exitOne(last))).toBe(1);
  // Escapes reproduced in review: an OR glued to its parenthesis and a tuple assignment, on a finished run's witness.
  const settled = store.reserveRunProcess(live, NOW);
  expect(moved(() => store.raw().prepare('UPDATE run_process SET exited_at=? WHERE run=? AND pid IS NULL OR(run=?)').run(at(7), live, live))).toBe(1);
  expect(moved(() => store.raw().prepare('UPDATE run_process SET (run,pid)=(?,?) WHERE id = ?').run(live, 501, settled))).toBe(1);
  // Another process's quiet witness write is quiet here too (it reads the same revision row).
  const other = openStore(file);
  try {
    const running = runOf('other');
    expect(moved(() => other.recordRunProcess(running, fakePid(5), NOW))).toBe(1);
    expect(moved(() => { other.recordRunProcess(running, fakePid(6), NOW); other.recordRunProcess(running, fakePid(7), NOW); })).toBe(0);
  } finally { other.close(); }
});

test('only the exact statements a running build makes are read for their run; everything else is meaningful', () => {
  expect(witnessLocator('INSERT INTO run_process (run,pid,host,process_group,observed_at,boot_id,machine_id) VALUES (?,?,?,?,?,?,?)')).toEqual({ kind: 'run', index: 0 });
  expect(witnessLocator('UPDATE run_process SET exited_at = ?\n   WHERE run = ? AND exited_at IS NULL')).toEqual({ kind: 'run', index: 1 });
  expect(witnessLocator('UPDATE run_process SET container_empty_at = ? WHERE id = ? AND container IS NOT NULL AND container_empty_at IS NULL')).toEqual({ kind: 'id', index: 1 });
  for (const other of ['UPDATE run_process SET run = ? WHERE id = ?', 'UPDATE run_process SET exited_at = ? WHERE run = ? OR id = ?',
    'UPDATE run_process SET exited_at=? WHERE run=? AND pid=? OR(run=?)', 'UPDATE run_process SET (run,pid)=(?,?) WHERE id = ?',
    'UPDATE run_process SET exited_at = ? WHERE run IN (SELECT id FROM run)', 'INSERT INTO run_process (run,host) SELECT id,host FROM run',
    'update run_process set exited_at = ? where run = ? and exited_at is null', 'INSERT OR REPLACE INTO run_process (run) VALUES (?)',
    'DELETE FROM run_process WHERE run = ? AND exited_at IS NOT NULL'])
    expect(witnessLocator(other), other).toBeNull();
});

test('the placement revision moves with a task\'s placement or a project, once per commit, never with other writes', () => {
  const ref = task();
  const placement = () => revision.placement!();
  const start = placement();
  store.recordAction({ at: at(0), actor: 'alex', repo: null, taskId: null, runId: null, action: 'note', outcome: 'ok', source: 'work' });
  store.hold(ref, 'Wait', new Date(at(60_000)), NOW);
  expect(placement()).toBe(start);
  store.raw().prepare('UPDATE task_ref SET repo = ? WHERE id = ?').run('/elsewhere', ref);
  const moved = placement();
  expect(moved).not.toBe(start);
  // A transaction that moves two tasks moves it once; one rolled back moves nothing.
  store.transact(() => { store.raw().prepare('UPDATE task_ref SET repo = ? WHERE id = ?').run('/a', ref); store.raw().prepare('UPDATE task_ref SET repo = ? WHERE id = ?').run('/b', ref); });
  expect(Number(placement().slice(1))).toBe(Number(moved.slice(1)) + 1);
  const once = placement();
  expect(() => store.transact(() => { store.raw().prepare('UPDATE task_ref SET repo = ? WHERE id = ?').run('/c', ref); throw new Error('no'); })).toThrow('no');
  store.transact(() => { expect(() => store.savepoint(() => { store.raw().prepare('UPDATE task_ref SET repo = ? WHERE id = ?').run('/d', ref); throw new Error('undo'); })).toThrow('undo'); store.recordAction({ at: at(1), actor: 'alex', repo: null, taskId: null, runId: null, action: 'note', outcome: 'ok', source: 'work' }); });
  expect(placement()).toBe(once);
  // Another process's move reaches this one.
  const other = openStore(file);
  try { other.raw().prepare("INSERT INTO project(path,name,added_at,last_opened_at) VALUES ('/p','p',?,?)").run(at(0), at(0)); } finally { other.close(); }
  expect(placement()).not.toBe(once);
});

test('a script of several statements moves both revisions for any row it changes, its own transaction included', () => {
  const ref = task();
  const both = () => [revision.current(), revision.placement()];
  let before = both();
  // Reviewed escapes: a placement write behind a first statement, and inside the script's own transaction.
  store.raw().exec(`UPDATE task SET title = 'Script' WHERE id = 'task'; UPDATE task_ref SET repo = '/s1' WHERE id = ${ref}`);
  expect(both().map((value, at) => value !== before[at])).toEqual([true, true]);
  before = both();
  store.raw().exec(`BEGIN; UPDATE task_ref SET repo = '/s2' WHERE id = ${ref}; COMMIT`);
  expect(both().map((value, at) => value !== before[at])).toEqual([true, true]);
  // Inside an enclosing transaction: once, at its commit; a script that changes nothing moves nothing.
  before = both();
  store.transact(() => {
    store.raw().exec(`UPDATE task_ref SET repo = '/s3' WHERE id = ${ref}; UPDATE task SET title = 'Again' WHERE id = 'task'`);
    expect(both()).toEqual(before);
  });
  expect(Number(revision.current().slice(3))).toBe(Number(before[0]!.slice(3)) + 1);
  expect(Number(revision.placement().slice(1))).toBe(Number(before[1]!.slice(1)) + 1);
  const quiet = both();
  store.raw().exec("UPDATE task SET title = 'Nobody' WHERE id = 'absent'; SELECT 1");
  expect(both()).toEqual(quiet);
  // A change committed before a later ROLLBACK in the same script must move both (the old rule skipped it).
  store.raw().exec(`UPDATE task_ref SET repo = '/s5' WHERE id = ${ref}; BEGIN; UPDATE task SET title = 'Undone' WHERE id = 'task'; ROLLBACK`);
  expect(both().map((value, at) => value !== quiet[at])).toEqual([true, true]);
  const kept = both();
  // A script that commits one transaction and rolls back another kept the first: both move.
  store.raw().exec(`BEGIN; UPDATE task_ref SET repo = '/s4' WHERE id = ${ref}; COMMIT; BEGIN; UPDATE task SET title = 'Undone' WHERE id = 'task'; ROLLBACK`);
  expect(both().map((value, at) => value !== kept[at])).toEqual([true, true]);
});

test('a placement write outside a transaction commits in one transaction with both bumps', async () => {
  const ref = task();
  // The tracker over a connection that records what it is asked to run, in order.
  const { DatabaseSync } = await import('node:sqlite');
  const ran: string[] = [];
  const raw = new DatabaseSync(file);
  const logged = new Proxy(raw, { get(target, property) {
    const value = Reflect.get(target, property, target) as unknown;
    if (property === 'exec') return (sql: string) => { ran.push(sql.replace(/\s+/g, ' ')); return target.exec(sql); };
    if (property === 'prepare') return (sql: string) => { const statement = target.prepare(sql); return new Proxy(statement, { get(inner, name) {
      const method = Reflect.get(inner, name, inner) as unknown;
      if (name === 'run' && /task_ref/.test(sql)) return (...params: unknown[]) => { ran.push(sql.replace(/\s+/g, ' ')); return (method as (...args: unknown[]) => unknown).apply(inner, params); };
      return typeof method === 'function' ? method.bind(inner) : method;
    } }); };
    return typeof value === 'function' ? value.bind(target) : value;
  } }) as unknown as Parameters<typeof trackWorkspaceWrites>[0];
  const tracked = trackWorkspaceWrites(logged);
  try {
    const placement = revision.placement(), current = revision.current();
    tracked.prepare('UPDATE task_ref SET repo = ? WHERE id = ?').run('/moved', ref);
    const begin = ran.indexOf('BEGIN IMMEDIATE'), move = ran.findIndex(one => one.startsWith('UPDATE task_ref')),
      bumps = ran.findIndex(one => one.includes(WORKSPACE_PLACEMENT_KEY)), commit = ran.lastIndexOf('COMMIT');
    expect([begin >= 0, begin < move, move < bumps, bumps < commit]).toEqual([true, true, true, true]);
    // Another connection sees the moved row and both moved revisions together.
    expect(String(store.raw().prepare('SELECT repo FROM task_ref WHERE id = ?').get(ref)!['repo'])).toBe('/moved');
    expect(revision.placement()).not.toBe(placement);
    expect(revision.current()).not.toBe(current);
    // A write that moves no task is not wrapped.
    ran.length = 0;
    tracked.prepare("UPDATE task SET title = ? WHERE id = 'task'").run('Plain');
    expect(ran.includes('BEGIN IMMEDIATE')).toBe(false);
  } finally { raw.close(); }
});

test("a fresh worker answer at either runner cutoff is reusable, the previous one has expired", () => {
  runner();
  const worker = workspaceRevisionOf(store.handle, "chrome");
  for (const cutoff of [DEFAULT_LIVENESS_MS, 180_000]) {
    const instant = new Date(at(cutoff));
    expect(worker.expiresAt(new Date(+instant - 1))).toBe(+instant);
    expect(worker.expiresAt(instant)).toBeGreaterThan(+instant);
  }
});
