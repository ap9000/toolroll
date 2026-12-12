/** Repeatable, isolated scale probe. No provider, integration or production DB.
 * Run: node --import tsx scripts/benchmark-workspace.ts
 * Optional SO_SCALE_SAMPLES controls repetitions (default 12).
 * Synthetic history intentionally has no artifact files: list/catch-up must
 * use recorded metadata and must not walk or hash those paths. */
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { seedWorkspaceHistory } from '../test/workspace-history.js';
import { serverRequest } from '../test/server-request.js';
import { readExecutorOf } from '../src/read-executor.js';
import { withWorkReads } from '../src/work-reads.js';
import { openStore } from '../src/store.js';
import { workIndexPage, workCountsByProject } from '../src/work-index.js';
import { assignmentCatchUp } from '../src/assignment-brief.js';
import { browserCrewOf } from '../src/browser-workspace.js';
import { addApprover } from '../src/scope.js';
import { createDecisionServer } from '../src/serve.js';

// Sandboxed runs without sockets exercise the same HTTP handlers and report the transport separately.
const handler = process.env.SO_SCALE_TRANSPORT === 'handler';
const directory = realpathSync(mkdtempSync(join(tmpdir(), 'so-scale-')));
const file = join(directory, 'orders.db');
const store = openStore(file);
let server: Server | undefined;
const now = new Date('2026-09-21T00:00:00.000Z');
const access = { principal: 'operator' as const, repos: null, includeUnplaced: true };
const samples = Number(process.env.SO_SCALE_SAMPLES ?? 12);
if (!Number.isSafeInteger(samples) || samples < 1 || samples > 100) throw Error('Samples must be 1–100');
// Read workers are unreferenced. Stand in for the listening socket while a handler awaits a reply.
const lifetime = handler ? setInterval(() => {}, 60_000) : undefined;
try {
  console.error('Seeding isolated 10,000-task history');
  const repos = seedWorkspaceHistory(store, directory, now);
  const reads = {
    all: () => workIndexPage(store, now, access),
    requestAll: () => withWorkReads(() => workIndexPage(store, now, access)),
    needsYou: () => workIndexPage(store, now, access, { view: 'needs-you' }),
    project: () => workIndexPage(store, now, access, { project: repos[1]! }),
    projectCounts: () => workCountsByProject(store, now, access),
    crew: () => browserCrewOf(store, now, access),
    catchUp: () => assignmentCatchUp(store, now, access, { limit: 6 }),
  };
  const timings: Record<string, unknown> = {};
  for (const [name, read] of Object.entries(reads)) {
    console.error(`Reading ${name} (${samples} samples)`);
    const values: number[] = [];
    let bytes=0;
    for (let i=0; i<samples; i++) {
      const start=performance.now(), result=read();
      values.push(performance.now()-start); bytes=Buffer.byteLength(JSON.stringify(result));
      console.error(`  ${name} ${i + 1}: ${Math.round(values.at(-1)!)} ms, ${bytes} bytes`);
    }
    const sorted=[...values].sort((a,b)=>a-b);
    timings[name]={coldMs:Math.round(values[0]!),p50Ms:Math.round(sorted[Math.floor(sorted.length*.5)]!),p95Ms:Math.round(sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*.95)-1)]!),bytes,samples};
  }
  const first=workIndexPage(store, now, access);
  const next=workIndexPage(store, now, access, {cursor:first.nextCursor});
  if(first.items.length!==40 || next.items.length!==40 || first.totals.all!==10_000 || first.items.some(one=>next.items.some(two=>one.rootId===two.rootId))) throw Error('Pagination check failed');
  const restricted=workIndexPage(store,now,{principal:'coordinator',repos:[repos[1]!]});
  if(restricted.totals.all!==100 || restricted.items.some(one=>one.repo!==repos[1])) throw Error('Permission check failed');

  const operator = addApprover(store, 'benchmark', now);
  if (!operator.ok) throw Error('Benchmark account failed');
  let providerCalls = 0;
  const refuseProvider = async (): Promise<never> => { providerCalls++; throw Error('Benchmark must not use a provider'); };
  server = createDecisionServer({ store, evidenceRoot: join(directory, 'absent-evidence'), clock: () => now, repos,
    readWorkers: 2, configDir: directory, ...(handler ? { allowedHosts: ['127.0.0.1:4180'] } : {}),
    chatEnv: {}, chatFetcher: refuseProvider as typeof fetch, subscriptionChatRunner: refuseProvider });
  if (!handler) await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', resolve);
  });
  const pool = readExecutorOf(store);
  if (!pool) throw Error('Expected a read worker pool');
  const snapshot = pool.snapshot.bind(pool);
  const workerMs: number[] = [];
  pool.snapshot = async job => {
    const start = performance.now();
    try { return await snapshot(job); }
    finally { workerMs.push(Math.round(performance.now() - start)); }
  };
  const address = server.address();
  const send = async (path: string, headers: Record<string, string>, body?: URLSearchParams) => {
    const method = body === undefined ? 'GET' : 'POST';
    if (handler) {
      const result = await serverRequest(server!, path, headers, { method, body: body?.toString() ?? '' });
      return new Response(result.status === 304 ? null : result.body, { status: result.status, headers: result.headers });
    }
    if (address === null || typeof address === 'string') throw Error('Benchmark server failed');
    return fetch(`http://127.0.0.1:${address.port}${path}`, { method, headers, redirect: 'manual', body: body ?? null });
  };
  const login = await send('/login', { 'content-type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({ name: 'benchmark', token: operator.token }));
  if (login.status !== 303) throw Error(`Benchmark login failed: ${login.status}`);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const request = (path: string, etag?: string) => send(path, { cookie, ...(etag ? { 'if-none-match': etag } : {}) });
  for (const path of ['/work', '/work?format=workspace']) {
    const retired = await request(path);
    if (retired.status !== 301 || retired.headers.get('location') !== '/') throw Error(`Unexpected redirect for ${path}`);
    await retired.text();
  }
  const signature = (rows: { id: string }[], next: string | null) => JSON.stringify([rows.map(row => row.id), next]);
  let listed = '';
  let chatTag: string | null = null;
  const http: Record<string, unknown> = {};
  for (const [name, path, conditional] of [
    ['chatFresh', '/chat?format=workspace', false],
    ['chatUnchanged', '/chat?format=workspace', true],
    ['workWorkspace', '/?format=workspace', false],
    ['workHtml', '/', false],
    ['rowsAll', '/work/rows?view=all', false],
    ['rowsNeeds', '/work/rows?view=needs-you', false],
    ['rowsReady', '/work/rows?view=ready', false],
    ['rowsRunning', '/work/rows?view=running', false],
  ] as const) {
    console.error(`HTTP ${name} ${path} (${samples} samples)`);
    workerMs.length = 0;
    const values: number[] = [], consoleCpuMs: number[] = [];
    let bytes = 0;
    for (let index = 0; index < samples; index++) {
      if (conditional && chatTag === null) throw Error('Fresh chat response has no validator');
      const start = performance.now();
      const cpu = process.threadCpuUsage();
      const response = await request(path, conditional ? chatTag! : undefined);
      const body = await response.text(); values.push(performance.now() - start);
      const used = process.threadCpuUsage(cpu);
      consoleCpuMs.push(Math.round((used.user + used.system) / 1000));
      if (response.status !== (conditional ? 304 : 200)) throw Error(`Unexpected ${name} status ${response.status}`);
      bytes = Buffer.byteLength(body);
      console.error(`  ${name} ${index + 1}: ${response.status}, ${Math.round(values.at(-1)!)} ms, ${bytes} bytes`);
      if (conditional && bytes !== 0) throw Error('Unchanged response has a body');
      if (name === 'chatFresh') chatTag = response.headers.get('etag');
      if (name === 'workHtml' && (!body.includes('<a ') || !body.includes(first.items[0]!.title))) throw Error('No rendered Work list');
      if (path.startsWith('/work/rows')) {
        const data = JSON.parse(body);
        if (!Array.isArray(data.rows) || (name === 'rowsAll' && signature(data.rows, data.next) !== listed)) throw Error(`Unexpected rows for ${name}`);
      }
      if (!conditional && path.includes('format=workspace')) {
        const workspace = JSON.parse(body);
        if (name === 'workWorkspace') {
          const { view } = workspace;
          if (view?.kind !== 'work' || view.list.rows.length !== 40 || !view.list.pages.next) throw Error('No paged Work list');
          listed = signature(view.list.rows, view.list.pages.next);
        }
        if (workspace.crew.length !== 40 || !workspace.crewTruncated) throw Error(`${name} did not admit the seeded crew`);
      }
    }
    const sorted = [...values].sort((a, b) => a - b);
    http[name] = { consoleCpuMs, snapshotRoundTripsMs: [...workerMs], status: conditional ? 304 : 200, coldMs: Math.round(values[0]!),
      p50Ms: Math.round(sorted[Math.floor(sorted.length * .5)]!),
      p95Ms: Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)]!), bytes, samples };
  }
  if (providerCalls !== 0) throw Error('Benchmark attempted a provider call');
  console.log(JSON.stringify({synthetic:true,transport:handler?'handler':'loopback',redirect:301,projects:100,tasks:10_000,runs:30_000,artifacts:90_000,databaseBytes:statSync(file).size,pagination:'passed',permissions:'passed',providerCalls,timings,http},null,2));
} finally {
  clearInterval(lifetime);
  if (server !== undefined) await new Promise<void>((resolve, reject) => server!.close(error => error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve()));
  store.close(); rmSync(directory,{recursive:true,force:true});
}
