// The deployment heals what it can wait out or prove (self-healing wave 3): the HTTPS console's true cause when this Mac
// can't resolve its own tailnet name. Run through deploy-browser's own phases (test/deploy-phases-fixture.ts) against a
// real orders database, journal and backups in a scratch folder; launchd, ps and the network are recorded fakes.
import { expect, test } from 'vitest';
import { existsSync } from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { reachConsole } from '../scripts/deploy-console-probe.mjs';
import { activeWorkRefusal } from '../scripts/deploy-phases.mjs';
import { deployment } from '../test/deploy-phases-fixture.js';

const TAILNET = 'https://console.example.ts.net';
const OWN = '100.101.102.103';
const unresolved = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); };
const interfaces = (): NodeJS.Dict<NetworkInterfaceInfo[]> => ({ utun4: [{ address: OWN, family: 'IPv4', internal: false, netmask: '255.255.255.255', mac: '00:00:00:00:00:00', cidr: `${OWN}/32` }] });

/** The fixture's deployment with the configured console on this Mac's tailnet name, which this Mac can't resolve; the
 * console answers (or not) at this Mac's own Tailscale address. Notes said along the way are kept apart. */
async function tailnetDeployment(answersAtOwnAddress: boolean) {
  const notes: string[] = [];
  const asked: string[] = [];
  const d = await deployment({ wrap: args => ({
    ...args, publicUrl: TAILNET,
    say: (message: unknown) => { if (typeof message === 'string' && message.startsWith('  ')) notes.push(message.trim()); else args.say(message); },
    reach: (url: string) => reachConsole(url, { fetch: args.fetch, lookup: unresolved, interfaces,
      via: async (target: string, address: string) => { asked.push(`${address} ${target}`); return answersAtOwnAddress ? { ok: false, status: 303 } : null; } }),
  }) });
  d.hooks.fetch = () => { if (d.log.at(-1)?.startsWith(`fetch ${TAILNET}`)) throw Error('getaddrinfo ENOTFOUND'); };
  return { d, notes, asked };
}

test('prepare goes on when the console answers at this Mac\'s own Tailscale address, and says the true cause', async () => {
  const { d, notes, asked } = await tailnetDeployment(true);
  try {
    await d.phases.prepare({ packageSha256: 'staged' });
    expect(d.journal().phase).toBe('backup-verified');
    expect(asked).toEqual([`${OWN} ${TAILNET}/t/task`]);
    expect(notes).toEqual([expect.stringContaining("this Mac's Tailscale DNS isn't resolving its own name (console.example.ts.net: ENOTFOUND)")]);
  } finally { d.close(); }
});

test('not answering there either: prepare refuses before anything is paused, naming the true cause instead of "does not answer"', async () => {
  const { d } = await tailnetDeployment(false);
  try {
    const refused = d.phases.prepare({ packageSha256: 'staged' });
    await expect(refused).rejects.toThrow(`The configured HTTPS console (${TAILNET}) can't be reached: this Mac's Tailscale DNS isn't resolving its own name`);
    await expect(refused).rejects.toThrow('so nothing was paused');
    expect(existsSync(join(d.stage, 'deployment.json'))).toBe(false);
  } finally { d.close(); }
});

// ---- a conversation still answering is waited for, never stopped (self-healing wave 3, item 3) ----------------------

const WORK = { runs: 0, claims: 0, conversations: 0, stopping: 0, coding: 0, codingDeliveries: 0, terminals: 0 };

/** The fixture's deployment where `work()` is what activeUpdateWork reads, with a clock the waits move. */
async function busyDeployment(work: () => Record<string, number>, options: { freeze?: (real: () => boolean) => boolean } = {}) {
  const notes: string[] = [];
  const paused: boolean[] = [];
  let clock = 1_000_000;
  const d = await deployment({ wrap: args => ({
    ...args,
    say: (message: unknown) => { if (typeof message === 'string' && message.startsWith('  ')) notes.push(message.trim()); else args.say(message); },
    // As deploy-browser's own quiet(): any running work refuses, in its words.
    quiet: () => { const now = work(); if (Object.values(now).some(n => n > 0)) throw Error(activeWorkRefusal(now)); },
    oldRt: { ...args.oldRt, gate: { ...args.oldRt.gate,
      activeUpdateWork: () => work(),
      ...(options.freeze === undefined ? {} : { freezeUpdateGate: (db: any, id: string) => options.freeze!(() => args.oldRt.gate.freezeUpdateGate(db, id)) }) } },
  }) });
  d.hooks.now = () => clock;
  d.hooks.sleep = ms => { const db = d.orders(); try { paused.push(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name GLOB 'so_desktop_update_*'").get() !== undefined); } finally { db.close(); } clock += ms ?? 0; };
  return { d, notes, paused, elapsed: () => clock - 1_000_000 };
}

test('prepare waits for a chat still answering, pausing and stopping nothing, then goes on', async () => {
  let answering = 1, reads = 0;
  // The conversation finishes by itself after about a minute.
  const { d, notes, paused, elapsed } = await busyDeployment(() => { reads++; return { ...WORK, conversations: elapsed() < 60_000 ? answering : (answering = 0) }; });
  try {
    await d.phases.prepare({ packageSha256: 'staged' });
    expect(d.journal().phase).toBe('backup-verified');
    expect(notes[0]).toMatch(/^waiting for 1 chat or helper conversation still answering to finish \(up to 10 min more\); nothing is stopped$/);
    // Nothing was paused while it waited: new chats could start, and the conversation was never touched.
    expect(paused.length).toBeGreaterThan(0);
    expect(paused.every(one => one === false)).toBe(true);
    expect(elapsed()).toBeGreaterThanOrEqual(60_000);
    expect(reads).toBeGreaterThan(1);
  } finally { d.close(); }
});

test('still answering at the limit: refuses having paused and stopped nothing, within the limit', async () => {
  const { d, elapsed } = await busyDeployment(() => ({ ...WORK, conversations: 2 }));
  try {
    await expect(d.phases.prepare({ packageSha256: 'staged' })).rejects.toThrow('Current work must finish first: 2 chat or helper conversations still answering. The deployment waited 10 min for it and stopped nothing');
    expect(elapsed()).toBe(10 * 60_000);
    expect(existsSync(join(d.stage, 'deployment.json'))).toBe(false);
  } finally { d.close(); }
});

// Adversarial: only work that ends by itself is waited for.
test('a build still running is refused at once, as before: nothing waits for it here', async () => {
  const { d, elapsed, notes } = await busyDeployment(() => ({ ...WORK, runs: 1, conversations: 1 }));
  try {
    await expect(d.phases.prepare({ packageSha256: 'staged' })).rejects.toThrow("Current work must finish first: 1 task run still running, 1 chat or helper conversation still answering. The deployment checks once and doesn't wait");
    expect(elapsed()).toBe(0);
    expect(notes).toEqual([]);
    expect(existsSync(join(d.stage, 'deployment.json'))).toBe(false);
  } finally { d.close(); }
});

test('work that raced the pause: what is left of it is waited out under the pause, never stopped', async () => {
  let frozenTries = 0, answering = true;
  const { d, paused } = await busyDeployment(() => ({ ...WORK, conversations: answering ? 1 : 0 }), {
    // The first freeze finds the conversation that started just before the pause; it ends after one wait.
    freeze: real => { frozenTries++; if (frozenTries === 1) return false; return real(); },
  });
  try {
    // Before the pause nothing runs (the first read), so prepare doesn't wait there.
    answering = false;
    let first = true;
    const hook = d.hooks.sleep!;
    d.hooks.sleep = ms => { hook(ms); if (first) { first = false; answering = false; } };
    const install = d.hooks.installed;
    d.hooks.installed = () => { install?.(); answering = true; };
    await d.phases.prepare({ packageSha256: 'staged' });
    expect(frozenTries).toBe(2);
    expect(paused).toEqual([true]);
    expect(d.journal().phase).toBe('backup-verified');
  } finally { d.close(); }
});

// ---- the health wait extends while the new worker is alive and checking in (item 5) ----------------------------------

/** Swapped to the new service; its project lease is stale until `freshAt` sleeps have passed (never, for Infinity), and
 * each sleep the new worker checks in while `beating()` says so. */
async function startedSlow(freshAt: number, beating: (sleeps: number) => boolean) {
  const d = await deployment();
  await d.rehearsed();
  await d.phases.swap();
  const write = (sql: string, ...args: SQLInputValue[]) => { const db = d.orders(); try { db.prepare(sql).run(...args); } finally { db.close(); } };
  const iso = (ms: number) => new Date(ms).toISOString();
  write("INSERT OR REPLACE INTO runner (name, host, credential_hash, capacity, registered_at, heartbeat_at) VALUES ('worker', 'test', 'h', 1, ?, ?)", iso(Date.now() - 3_600_000), iso(Date.now() - 3_600_000));
  // The stopped worker's lease, lapsed: the new worker takes it over at `freshAt`.
  write("INSERT OR REPLACE INTO watch_lease VALUES('worker','/repo','owner',1,?,?,?)", iso(Date.now() - 3_600_000), iso(Date.now() - 1_000), iso(Date.now() - 3_600_000));
  let sleeps = 0, beat = Date.now() - 3_600_000;
  d.hooks.sleep = () => {
    sleeps++;
    if (beating(sleeps)) { beat += 1_000; write("UPDATE runner SET heartbeat_at = ? WHERE name = 'worker'", iso(beat)); }
    if (sleeps >= freshAt) write("INSERT OR REPLACE INTO watch_lease VALUES('worker','/repo','owner',1,?,?,?)", iso(Date.now()), iso(Date.now() + 3_600_000), iso(Date.now()));
  };
  d.reset();
  return { d, sleeps: () => sleeps };
}

test('a worker that is running and checking in gets longer than the usual wait for its leases, and only fresh leases are healthy', async () => {
  // The lease comes up after 200 s: past the usual 120 s, well inside the ceiling.
  const { d, sleeps } = await startedSlow(200, () => true);
  try {
    await d.phases.finish();
    expect(d.journal()).toMatchObject({ phase: 'deployed', leases: [{ repo: '/repo' }] });
    expect(sleeps()).toBe(200);
    expect(d.log.some(line => line.includes('the new worker is running and checking in'))).toBe(true);
  } finally { d.close(); }
});

// Adversarial: no extension without a live, beating worker, and never past the ceiling.
test.each([
  ['its heartbeat stopped advancing', () => false, (_d: Awaited<ReturnType<typeof deployment>>) => {}],
  ['its service is no longer running', () => true, (d: Awaited<ReturnType<typeof deployment>>) => { d.services.running = 'failed'; }],
])('no longer than the usual wait when %s, and never healthy without fresh leases', async (_why, beating, arrange) => {
  const { d, sleeps } = await startedSlow(Infinity, beating);
  try {
    const live = d.services.running;
    let looked = false;
    // The service check at finish's start passes; later looks see what `arrange` sets.
    const prior = d.hooks.service;
    d.hooks.service = dist => { if (looked) arrange(d); prior?.(dist); looked = true; };
    await expect(d.phases.finish()).rejects.toThrow(/Project worker leases did not come up fresh|The new service is not running/);
    expect(sleeps()).toBeLessThanOrEqual(120);
    expect(d.journal().phase).not.toBe('deployed');
    d.services.running = live;
  } finally { d.close(); }
});

test('a worker that keeps checking in but never takes its leases stops at the ceiling, never healthy', async () => {
  const { d, sleeps } = await startedSlow(Infinity, () => true);
  try {
    await expect(d.phases.finish()).rejects.toThrow('Project worker leases did not come up fresh.');
    expect(sleeps()).toBe(600);
    expect(d.journal().phase).not.toBe('deployed');
  } finally { d.close(); }
});
