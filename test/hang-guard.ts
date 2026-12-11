/**
 * Per-file hang guard and open-handle diagnostics for Vitest runs (rm-164).
 *
 * Vitest bounds individual tests (`testTimeout`) and hooks (`hookTimeout`), but a file can still stall silently
 * during top-level import, across many timing-out tests, in a synchronous loop, or after its last test when open
 * handles block teardown. This module provides:
 * - Per-file wall-clock budgets (`3 min` default, `10 min` for `*.slow.test.ts` and `test/attacks/**`,
 *   overridable via `TOOLROLL_TEST_FILE_TIMEOUT_MS`).
 * - Zero-overhead open-handle summaries (`process._getActiveHandles`, `process._getActiveRequests`,
 *   `process.getActiveResourcesInfo`) collected only when a bound actually fires.
 * - A worker-side watchdog (`armWorkerFileHangGuard`) that prints the offending file and open handles synchronously
 *   to stderr and terminates the hung fork so Vitest exits non-zero.
 * - A main-process fallback + teardown timeout guard (`installMainHangGuard`) that catches synchronously blocked
 *   workers whose own event loop cannot fire a timer, and ensures `teardownTimeout` prints open handles and exits 1.
 */
import { writeSync } from "node:fs";
import { relative } from "node:path";
import { setTimeout as nativeSetTimeout } from "node:timers";

export const DEFAULT_FILE_TIMEOUT_MS = 3 * 60_000;
export const SLOW_FILE_TIMEOUT_MS = 10 * 60_000;

const MAX_HANDLE_LINES = 25;
const SLOW_FILE_RE = /\.slow\.test\.[cm]?[jt]sx?$/;
const ATTACKS_PATH_RE = /(?:^|\/)test\/attacks\//;

/** Resolve the wall-clock limit for one test file (ms). */
export function fileTimeoutMs(filepath: string, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["TOOLROLL_TEST_FILE_TIMEOUT_MS"];
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(`TOOLROLL_TEST_FILE_TIMEOUT_MS must be a positive number of milliseconds (got ${JSON.stringify(raw)})`);
    }
    return Math.floor(parsed);
  }
  const normalized = filepath.replaceAll("\\", "/");
  if (SLOW_FILE_RE.test(normalized) || ATTACKS_PATH_RE.test(normalized)) {
    return SLOW_FILE_TIMEOUT_MS;
  }
  return DEFAULT_FILE_TIMEOUT_MS;
}

/** Human-readable duration for timeout banners (e.g. `3m`, `10m`, `1.5s`). */
export function formatDurationMs(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms >= 1_000) {
    const secs = ms / 1_000;
    return `${Number.isInteger(secs) ? secs : Number(secs.toFixed(1))}s`;
  }
  return `${ms}ms`;
}

type HandleLike = {
  constructor?: { name?: string };
  hasRef?: () => boolean;
  _handle?: { hasRef?: () => boolean };
  fd?: number;
  listening?: boolean;
  address?: () => unknown;
  localAddress?: string;
  localPort?: number;
  remoteAddress?: string;
  remotePort?: number;
  destroyed?: boolean;
  pid?: number;
  exitCode?: number | null;
  signalCode?: string | null;
  spawnfile?: string;
  spawnargs?: string[];
  _idleTimeout?: number;
  path?: string;
};

function isUnreferenced(handle: HandleLike): boolean {
  try {
    if (typeof handle.hasRef === "function" && !handle.hasRef()) return true;
    if (typeof handle._handle?.hasRef === "function" && !handle._handle.hasRef()) return true;
  } catch { /* treat as referenced if inspection fails */ }
  return false;
}

function isStdioSocket(handle: HandleLike, name: string): boolean {
  return name === "Socket" && (handle.fd === 0 || handle.fd === 1 || handle.fd === 2);
}

function describeHandle(raw: unknown): string {
  if (raw === null || typeof raw !== "object") return String(raw);
  const h = raw as HandleLike;
  const name = h.constructor?.name ?? "Object";
  if (name === "Server") {
    let addr = "closed";
    try {
      const got = h.address?.();
      if (typeof got === "string") addr = got;
      else if (got !== null && typeof got === "object") {
        const { address, port } = got as { address?: string; port?: number };
        addr = `${address ?? ""}:${port ?? ""}`;
      }
    } catch { addr = "unknown"; }
    return `Server(listening=${Boolean(h.listening)}, address=${addr})`;
  }
  if (name === "Socket") {
    const local = h.localPort !== undefined ? `${h.localAddress ?? ""}:${h.localPort}` : "";
    const remote = h.remotePort !== undefined ? `${h.remoteAddress ?? ""}:${h.remotePort}` : "";
    const parts = [
      ...(local === "" ? [] : [`local=${local}`]),
      ...(remote === "" ? [] : [`remote=${remote}`]),
      ...(h.fd === undefined ? [] : [`fd=${h.fd}`]),
      `destroyed=${Boolean(h.destroyed)}`,
    ];
    return `Socket(${parts.join(", ")})`;
  }
  if (name === "ChildProcess") {
    const args = Array.isArray(h.spawnargs) ? h.spawnargs.slice(0, 4).join(" ") : (h.spawnfile ?? "unknown");
    const status = h.exitCode !== null && h.exitCode !== undefined
      ? `exit=${h.exitCode}`
      : h.signalCode !== null && h.signalCode !== undefined
        ? `signal=${h.signalCode}`
        : "running";
    return `ChildProcess(pid=${h.pid ?? "?"}, ${status}, cmd=${args.slice(0, 120)})`;
  }
  if (name === "Timeout" || name === "TimersList") {
    return `${name}(ms=${h._idleTimeout ?? "?"})`;
  }
  if (typeof h.path === "string" && h.path !== "") {
    return `${name}(path=${h.path})`;
  }
  if (h.fd !== undefined) {
    return `${name}(fd=${h.fd})`;
  }
  return name;
}

type ProcessInternals = NodeJS.Process & {
  _getActiveHandles?: () => unknown[];
  _getActiveRequests?: () => unknown[];
};

/** Summarize referenced open handles, active requests, and active Node resources in this process. */
export function formatOpenHandles(options: { ignore?: ReadonlySet<unknown>; maxItems?: number } = {}): string {
  const proc = process as ProcessInternals;
  const maxItems = options.maxItems ?? MAX_HANDLE_LINES;
  const lines: string[] = [];

  const rawHandles = typeof proc._getActiveHandles === "function" ? proc._getActiveHandles() : [];
  const kept: string[] = [];
  for (const raw of rawHandles) {
    if (options.ignore?.has(raw)) continue;
    if (raw !== null && typeof raw === "object") {
      const h = raw as HandleLike;
      const name = h.constructor?.name ?? "Object";
      if (isStdioSocket(h, name)) continue;
      if (isUnreferenced(h)) continue;
    }
    kept.push(describeHandle(raw));
  }
  if (kept.length === 0) {
    lines.push("  Open handles: (none beyond stdio/unreferenced)");
  } else {
    lines.push(`  Open handles (${kept.length}):`);
    for (const item of kept.slice(0, maxItems)) lines.push(`    - ${item}`);
    if (kept.length > maxItems) lines.push(`    - ... (+${kept.length - maxItems} more)`);
  }

  const rawRequests = typeof proc._getActiveRequests === "function" ? proc._getActiveRequests() : [];
  if (rawRequests.length > 0) {
    const counts = new Map<string, number>();
    for (const req of rawRequests) {
      const name = (req as HandleLike | null)?.constructor?.name ?? typeof req;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const summary = [...counts.entries()].map(([name, n]) => `${name} x${n}`).join(", ");
    lines.push(`  Active requests (${rawRequests.length}): ${summary}`);
  }

  if (typeof process.getActiveResourcesInfo === "function") {
    const resources = process.getActiveResourcesInfo();
    const counts = new Map<string, number>();
    for (const r of resources) counts.set(r, (counts.get(r) ?? 0) + 1);
    const summary = [...counts.entries()].map(([name, n]) => `${name} x${n}`).join(", ");
    lines.push(`  Active resources: ${summary || "(none)"}`);
  }

  return lines.join("\n");
}

function writeStderrSync(text: string): void {
  try { writeSync(2, text); } catch { /* stderr closed */ }
}

type VitestWorkerGlobal = {
  __vitest_worker__?: {
    filepath?: string;
    current?: { name?: string; type?: string };
  };
};

/**
 * Arm a per-file wall-clock watchdog inside a Vitest fork worker.
 *
 * The timer is `.unref()`'d so normal files exit with zero delay, and is intentionally NOT cleared in `afterAll`
 * so a file that stalls after its last test (hook, teardown, or leaked handle) still fires and names the culprit.
 */
export function armWorkerFileHangGuard(): void {
  const worker = (globalThis as VitestWorkerGlobal).__vitest_worker__;
  const filepath = worker?.filepath;
  if (typeof filepath !== "string" || filepath === "") return;

  const rel = relative(process.cwd(), filepath).replaceAll("\\", "/") || filepath;
  const limitMs = fileTimeoutMs(rel, process.env);
  const startedAt = Date.now();
  const nativeKill = process.kill.bind(process);
  const ignore = new Set<unknown>();

  const timer = nativeSetTimeout(() => {
    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    const current = (globalThis as VitestWorkerGlobal).__vitest_worker__?.current;
    const phase = typeof current?.name === "string" && current.name !== ""
      ? `${current.type ?? "task"} "${current.name}"`
      : "(loading, teardown, or after last test)";
    const report = [
      "",
      `[test-hang-guard] Test file exceeded ${formatDurationMs(limitMs)} limit (${elapsedSec}s elapsed): ${rel}`,
      `  Active phase: ${phase}`,
      `  Worker PID: ${process.pid}`,
      formatOpenHandles({ ignore }),
      "",
    ].join("\n");
    writeStderrSync(`${report}\n`);
    try {
      if (process.platform === "win32") nativeKill(process.pid);
      else nativeKill(process.pid, "SIGKILL");
    } catch { /* fall through to abort */ }
    process.abort();
  }, limitMs);
  ignore.add(timer);
  timer.unref();
}

type VitestLike = {
  reporters?: unknown[];
  cancelCurrentRun?: (reason?: string) => Promise<void> | void;
  config?: { teardownTimeout?: number };
};

const installedVitest = new WeakSet<object>();

/**
 * Install the main-process fallback file watchdog and teardown-timeout open-handle reporter onto a Vitest instance.
 *
 * Runs alongside whatever CLI reporters are configured (including CI `--reporter=json` and `test/release-reporter.ts`).
 * Catches workers whose event loop is synchronously blocked (so the worker-side timer cannot run) and ensures
 * `teardownTimeout` reports open handles and fails the run with exit code 1 instead of silently exiting 0.
 */
export function installMainHangGuard(vitest: unknown): () => void {
  if (vitest === null || typeof vitest !== "object") return () => {};
  const instance = vitest as VitestLike;
  if (!Array.isArray(instance.reporters)) return () => {};
  if (installedVitest.has(instance)) return () => {};
  installedVitest.add(instance);

  const active = new Map<string, { rel: string; limitMs: number; startedAt: number; phase: "collection" | "execution"; timer: ReturnType<typeof setTimeout> }>();
  const ignore = new Set<unknown>();

  const clearModule = (moduleId: string): void => {
    const entry = active.get(moduleId);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    ignore.delete(entry.timer);
    active.delete(moduleId);
  };

  const clearAll = (): void => {
    for (const id of [...active.keys()]) clearModule(id);
  };

  const armModule = (testModule: { moduleId?: unknown }, phase: "collection" | "execution", resetExisting: boolean): void => {
    const moduleId = typeof testModule?.moduleId === "string" ? testModule.moduleId : "";
    if (moduleId === "") return;
    const existing = active.get(moduleId);
    if (existing !== undefined && !resetExisting) {
      existing.phase = phase;
      return;
    }
    clearModule(moduleId);
    const rel = relative(process.cwd(), moduleId).replaceAll("\\", "/") || moduleId;
    const limitMs = fileTimeoutMs(rel, process.env);
    // Give the worker-side guard a short head start to report in-worker open handles first.
    const graceMs = limitMs < 5_000 ? Math.max(500, Math.min(2_000, limitMs)) : 5_000;
    const startedAt = Date.now();
    const timer = nativeSetTimeout(() => {
      const fired = active.get(moduleId);
      active.delete(moduleId);
      ignore.delete(timer);
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      const phaseNote = fired?.phase === "collection" ? "worker unresponsive during collection" : "worker unresponsive";
      const report = [
        "",
        `[test-hang-guard] Main-process watchdog: test file exceeded ${formatDurationMs(limitMs)} limit (${elapsedSec}s elapsed, ${phaseNote}): ${rel}`,
        formatOpenHandles({ ignore }),
        "",
      ].join("\n");
      writeStderrSync(`${report}\n`);
      process.exitCode = 1;
      void Promise.resolve(instance.cancelCurrentRun?.("timeout")).catch(() => {});
      // Vitest's first cancelCurrentRun waits gracefully for the worker to finish; a second call forces worker stop
      // (SIGTERM -> SIGKILL) so a synchronously blocked fork terminates immediately and global teardown still runs.
      const forceCancel = nativeSetTimeout(() => {
        void Promise.resolve(instance.cancelCurrentRun?.("timeout")).catch(() => {});
      }, 100);
      forceCancel.unref();
      const forceExit = nativeSetTimeout(() => process.exit(1), 5_000);
      forceExit.unref();
    }, limitMs + graceMs);
    timer.unref();
    ignore.add(timer);
    active.set(moduleId, { rel, limitMs, startedAt, phase, timer });
  };

  const reporter = {
    onTestModuleQueued(testModule: { moduleId?: unknown }): void {
      armModule(testModule, "collection", true);
    },

    onTestModuleStart(testModule: { moduleId?: unknown }): void {
      // Keep the deadline armed when collection started so collection + execution share one per-file budget;
      // arm here only if a caller skipped onTestModuleQueued.
      armModule(testModule, "execution", false);
    },

    onTestModuleEnd(testModule: { moduleId?: unknown }): void {
      const moduleId = typeof testModule?.moduleId === "string" ? testModule.moduleId : "";
      if (moduleId !== "") clearModule(moduleId);
    },

    onTestRunEnd(): void {
      clearAll();
    },

    onProcessTimeout(): void {
      const stillActive = [...active.values()].map(one => one.rel);
      const timeoutLabel = typeof instance.config?.teardownTimeout === "number"
        ? ` after ${formatDurationMs(instance.config.teardownTimeout)}`
        : "";
      const activeLine = stillActive.length > 0 ? `\n  Still-active test files: ${stillActive.join(", ")}` : "";
      const report = [
        "",
        `[test-hang-guard] Vitest teardown timed out${timeoutLabel}.${activeLine}`,
        formatOpenHandles({ ignore }),
        "",
      ].join("\n");
      writeStderrSync(`${report}\n`);
      process.exitCode = 1;
    },
  };

  instance.reporters.push(reporter);
  return clearAll;
}
