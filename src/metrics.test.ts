import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { expect, test } from 'vitest';
import { performanceMetrics } from './metrics.js';
import { DatabaseSync } from 'node:sqlite';
import { healthSnapshotSchema } from './contracts/health.js';
import { instrumentDatabase } from './sqlite-telemetry.js';
import type { Database } from './store.js';
import { ServerTelemetry, TimingHistogram, routeFamily, healthWords, ROUTE_FAMILIES } from './server-telemetry.js';

test('performance metric names, types and bounded labels contain no request paths or identities', () => {
  const telemetry = new ServerTelemetry(() => 0);
  for (const path of ['/api/cli?token=private-secret', '/t/private-person-id/complete', '/r/987654/evidence/123', '/unrecognised-private-person', '/flows/456/live', '/api/team/events?conversation=secret']) {
    telemetry.observeRequest(routeFamily(path), 12);
  }
  telemetry.writeWait.observe(15); telemetry.writeHold.observe(2); telemetry.writeStatement.observe(0.3);
  telemetry.eventLoop.observe(0.02); telemetry.budgetRefused('api', 'read-per-minute');
  const text = performanceMetrics(telemetry);
  for (const name of ['http_request_duration', 'sqlite_write_wait', 'sqlite_write_hold', 'sqlite_write_statement']) {
    expect(text).toContain(`# TYPE toolroll_${name}_seconds histogram`);
    expect(text).toContain(`toolroll_${name}_seconds_count`);
    expect(text).toContain(`toolroll_${name}_seconds_sum`);
  }
  expect(text).toContain('toolroll_http_request_duration_seconds_bucket{route="tasks",le="0.015"} 1');
  expect(text).toContain('toolroll_event_loop_delay_seconds{quantile="0.99"} 0.02');
  expect(text).toContain('toolroll_request_budget_refusals_total{route="api",reason="read-per-minute"} 1');
  expect(text).not.toMatch(/private|secret|987654|456|conversation|token=/);
  const labels = [...text.matchAll(/(?:route|reason|quantile|le)="([^"\n]*)"/g)].map(match => match[1]);
  expect(labels.every(value => !value?.includes('/'))).toBe(true);
  expect(new Set([...text.matchAll(/route="([^"]+)"/g)].map(match => match[1]))).toEqual(new Set([...ROUTE_FAMILIES, 'api']));
});

test('per-stream queue distribution keeps no stream ID and cleans up on finish and disconnect', () => {
  const telemetry = new ServerTelemetry(() => 0);
  const slow = Object.assign(new EventEmitter(), { writableLength: 8192, writableEnded: false, destroyed: false }) as unknown as ServerResponse;
  const quick = Object.assign(new EventEmitter(), { writableLength: 0, writableEnded: false, destroyed: false }) as unknown as ServerResponse;
  telemetry.openStream(slow, 'live'); telemetry.openStream(quick, 'live');
  expect(telemetry.snapshot().streams).toEqual({ open: 2, queuedBytes: 8192, maxQueuedBytes: 8192 });
  expect(performanceMetrics(telemetry)).toContain('toolroll_sse_queue_bytes_bucket{route="live",le="0"} 1');
  expect(performanceMetrics(telemetry)).toContain('toolroll_sse_queue_bytes_bucket{route="live",le="16384"} 2');
  slow.emit('close'); slow.emit('finish'); quick.emit('finish');
  expect(telemetry.snapshot().streams.open).toBe(0);
});

test('recent measurements expire without resetting cumulative histograms; idle health never invents samples', () => {
  let now = 0; const telemetry = new ServerTelemetry(() => now), histogram = new TimingHistogram(() => now);
  histogram.observe(0.012); telemetry.observeRequest('cli', 12); telemetry.budgetRefused('mcp', 'per-day');
  expect(histogram.recent()).toMatchObject({ count: 1, p50Ms: 12, p99Ms: 12 });
  now = 300_000;
  expect(histogram.recent()).toMatchObject({ count: 0, p50Ms: null, p99Ms: null });
  expect(histogram.total.count).toBe(1);
  expect(telemetry.snapshot().budgetRefusals).toBe(0);
  expect(healthWords(telemetry.snapshot())).toContain('Requests: no samples yet.');
  expect(healthWords(telemetry.snapshot())).toContain('Live streams: 0 open');
});

test('the longest save of the last five minutes is named by the function that made it, and by nothing it saved', () => {
  let now = 0;
  const telemetry = new ServerTelemetry(() => now), db = instrumentDatabase(new DatabaseSync(':memory:') as unknown as Database, telemetry);
  db.exec('CREATE TABLE note (words TEXT)');
  const save = (ms: number) => { db.exec('BEGIN IMMEDIATE'); db.prepare("INSERT INTO note VALUES ('private words')").run(); now += ms; db.exec('COMMIT'); };
  function quickSave(): void { save(20); }
  function slowSave(): void { save(400); }
  quickSave();
  expect(telemetry.snapshot().writes.longestHold).toBeNull();
  slowSave(); quickSave();
  const health = telemetry.snapshot();
  expect(health.writes.longestHold).toEqual({ ms: 400, save: 'save (metrics.test)' });
  expect(healthSnapshotSchema.parse(health).writes.longestHold).toEqual({ ms: 400, save: 'save (metrics.test)' });
  expect(healthWords(health)).toContain('  longest: 400.00 ms, save (metrics.test).');
  expect(JSON.stringify(health)).not.toMatch(/private|INSERT|note|\//);
  now += 300_000;
  expect(telemetry.snapshot().writes.longestHold).toBeNull();
  db.close();
});

test('a server from before the longest save was kept still reads as healthy', () => {
  const { longestHold: _, ...writes } = new ServerTelemetry(() => 0).snapshot().writes;
  const health = healthSnapshotSchema.parse({ ...new ServerTelemetry(() => 0).snapshot(), writes });
  expect(healthWords({ ...health, routes: {} })).not.toContain('longest');
});
