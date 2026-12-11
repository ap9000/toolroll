/**
 * Per-checkout port range and database isolation.
 *
 * Each leased worktree receives:
 * - An exclusive contiguous local TCP port block (`PORT_RANGE_SIZE = 10` ports
 *   inside `[PORT_POOL_START, PORT_POOL_END]`, outside well-known dev ports and
 *   below macOS's ephemeral range) arbitrated across concurrent builds and
 *   processes via an OS-locked pool registry (`<poolRoot>/.checkout-resources.json`)
 *   plus a live loopback bind probe.
 * - A deterministic, SQL-identifier-safe database name derived from the task id
 *   (or branch) and checkout path (`tr_<slug>_<8hex>`, <= 63 chars).
 * - A private owner-only directory (`<tmpdir>/so-cmd-db-...`, mode 0o700) holding
 *   this checkout's isolated SQLite database file. Because the directory uses
 *   the existing `so-cmd-` run-folder prefix, every sibling fenced build is
 *   automatically OS-denied from reading or writing it, while only the owning
 *   checkout's launches grant it back via `alsoOwn` / `extraWritable`.
 *
 * All resource records live OUTSIDE the checkout (`<poolRoot>/.checkout-resources.json`
 * and `<checkout>.resources.json`), where build agents are write-denied, and are
 * verified fail-closed before any fence grant or env export.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { currentBootId, provenDeadByBootChange } from "./boot-identity.js";
import { lockCheckout } from "./git-views.js";
import { currentMachineId, isThisMachine } from "./machine-identity.js";

export const PORT_POOL_START = 31_000;
export const PORT_POOL_END = 48_999;
export const PORT_RANGE_SIZE = 10;
const PORT_SLOT_COUNT = Math.floor((PORT_POOL_END - PORT_POOL_START + 1) / PORT_RANGE_SIZE);

/** Uses the existing `so-cmd-` prefix in `RUN_FOLDER_PREFIXES` so sibling fenced builds cannot read or write it. */
export const DB_DIR_PREFIX = "so-cmd-db-";

const REGISTRY_FILE = ".checkout-resources.json";
const SIDECAR_SUFFIX = ".resources.json";
const REGISTRY_LOCK_MS = 10_000;
const MAX_JSON_BYTES = 512 * 1024;
const DB_NAME_RE = /^tr_[a-z0-9_]{1,60}$/;

export type CheckoutResources = {
  version: 1;
  worktree: string;
  poolRoot: string;
  slot: number;
  portBase: number;
  portEnd: number;
  portCount: number;
  dbName: string;
  dbDir: string;
  sqliteFile: string;
  pid: number;
  host: string;
  bootId: string | null;
  machineId: string | null;
  token: string;
  allocatedAt: string;
};

type ResourcesRegistry = {
  version: 1;
  entries: Record<string, CheckoutResources>;
};

export type AllocateResourcesOptions = {
  poolRoot: string;
  worktree: string;
  taskId?: string | null;
  branch: string;
  token?: string | null;
  now?: Date;
  isOccupied?: (worktree: string) => boolean;
  /** Test seam for deterministic busy-port probing; production probes `127.0.0.1` via TCP bind. */
  isPortFree?: (port: number) => Promise<boolean>;
};

export type AllocateResourcesResult =
  | { ok: true; resources: CheckoutResources }
  | { ok: false; message: string };

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

export function checkoutResourcesRegistryPath(poolRoot: string): string {
  return join(poolRoot, REGISTRY_FILE);
}

/** Outside the checkout: holds the lease reservation across Git creation and removal. */
export function checkoutReservationPath(path: string): string {
  return `${path}.occupancy`;
}

export function checkoutResourcesSidecarPath(worktree: string): string {
  return `${worktree}${SIDECAR_SUFFIX}`;
}

/**
 * Derive a deterministic, SQL-safe database identifier (`[a-z][a-z0-9_]*`, <= 63 chars)
 * from the task id (or branch) and canonical checkout path.
 */
export function deriveCheckoutDbName(args: { worktree: string; taskId?: string | null; branch: string }): string {
  const source = typeof args.taskId === "string" && args.taskId.trim() !== "" ? args.taskId : args.branch;
  const slug = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32)
    .replace(/_+$/g, "");
  const hash = createHash("sha256")
    .update(`${canonical(args.worktree)}\u0000${args.taskId ?? ""}\u0000${args.branch}`, "utf8")
    .digest("hex")
    .slice(0, 8);
  return slug === "" ? `tr_${hash}` : `tr_${slug}_${hash}`;
}

function readRegularJson(path: string): unknown {
  let fd: number | null = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_JSON_BYTES) return null;
    return JSON.parse(readFileSync(fd, "utf8")) as unknown;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function writeAtomicJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let wrote = false;
  try {
    writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
    wrote = true;
  } finally {
    if (!wrote) {
      try { rmSync(temp, { force: true }); } catch { /* best-effort */ }
    }
  }
}

function parseResources(raw: unknown): CheckoutResources | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    r["version"] !== 1 ||
    typeof r["worktree"] !== "string" || r["worktree"] === "" ||
    typeof r["poolRoot"] !== "string" || r["poolRoot"] === "" ||
    typeof r["slot"] !== "number" || !Number.isSafeInteger(r["slot"]) || r["slot"] < 0 || r["slot"] >= PORT_SLOT_COUNT ||
    typeof r["portBase"] !== "number" || !Number.isSafeInteger(r["portBase"]) ||
    typeof r["portEnd"] !== "number" || !Number.isSafeInteger(r["portEnd"]) ||
    typeof r["portCount"] !== "number" || !Number.isSafeInteger(r["portCount"]) || r["portCount"] !== PORT_RANGE_SIZE ||
    typeof r["dbName"] !== "string" || !DB_NAME_RE.test(r["dbName"]) ||
    typeof r["dbDir"] !== "string" || r["dbDir"] === "" ||
    typeof r["sqliteFile"] !== "string" || r["sqliteFile"] === "" ||
    typeof r["pid"] !== "number" || !Number.isSafeInteger(r["pid"]) || r["pid"] <= 0 ||
    typeof r["host"] !== "string" || r["host"] === "" ||
    (r["bootId"] !== null && typeof r["bootId"] !== "string") ||
    (r["machineId"] !== null && r["machineId"] !== undefined && typeof r["machineId"] !== "string") ||
    typeof r["token"] !== "string" || r["token"] === "" ||
    typeof r["allocatedAt"] !== "string"
  ) {
    return null;
  }
  const expectedBase = PORT_POOL_START + r["slot"] * PORT_RANGE_SIZE;
  const expectedEnd = expectedBase + PORT_RANGE_SIZE - 1;
  if (r["portBase"] !== expectedBase || r["portEnd"] !== expectedEnd || expectedEnd > PORT_POOL_END) return null;
  return {
    version: 1,
    worktree: r["worktree"],
    poolRoot: r["poolRoot"],
    slot: r["slot"],
    portBase: r["portBase"],
    portEnd: r["portEnd"],
    portCount: r["portCount"],
    dbName: r["dbName"],
    dbDir: r["dbDir"],
    sqliteFile: r["sqliteFile"],
    pid: r["pid"],
    host: r["host"],
    bootId: r["bootId"] as string | null,
    machineId: (r["machineId"] ?? null) as string | null,
    token: r["token"],
    allocatedAt: r["allocatedAt"],
  };
}

/**
 * Verify that `resources.dbDir` is a real, owner-only `so-cmd-db-*` directory sitting directly inside
 * the current process's `tmpdir()`, and that `resources.sqliteFile` lies directly inside it.
 * Fails closed (`null`) on symlinks, wrong owner, traversal, or unexpected parent paths.
 */
export function trustedCheckoutDbDir(resources: Pick<CheckoutResources, "dbDir" | "sqliteFile" | "dbName">): string | null {
  if (!DB_NAME_RE.test(resources.dbName)) return null;
  try {
    const st = lstatSync(resources.dbDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    if (process.platform !== "win32" && typeof process.getuid === "function" && st.uid !== process.getuid()) return null;
    const realDir = realpathSync(resources.dbDir);
    const expectedRoot = realpathSync(tmpdir());
    if (dirname(realDir) !== expectedRoot) return null;
    if (!basename(realDir).startsWith(DB_DIR_PREFIX)) return null;
    const expectedFile = join(realDir, `${resources.dbName}.sqlite`);
    if (resolve(resources.sqliteFile) !== expectedFile && join(realpathSync(dirname(resources.sqliteFile)), basename(resources.sqliteFile)) !== expectedFile) {
      return null;
    }
    return realDir;
  } catch {
    return null;
  }
}

function safeRemoveDbDir(resources: Pick<CheckoutResources, "dbDir" | "sqliteFile" | "dbName">): void {
  const verified = trustedCheckoutDbDir(resources);
  if (verified === null) return;
  try { rmSync(verified, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best-effort */ }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function entryAlive(entry: CheckoutResources, isOccupied?: (worktree: string) => boolean): boolean {
  if (!isThisMachine({ host: entry.host, machineId: entry.machineId })) return true;
  if (isOccupied?.(entry.worktree) === true) return true;
  if (entry.bootId !== null && provenDeadByBootChange({ host: entry.host, bootId: entry.bootId }, { host: entry.host, bootId: currentBootId() })) {
    return false;
  }
  if (!processAlive(entry.pid)) return false;
  // A concurrent lease can already own its ports while Git is still making the checkout.
  // The occupancy probe deliberately ignores our own PID, so also check its reservation.
  return existsSync(entry.worktree) || existsSync(checkoutReservationPath(entry.worktree));
}

function readRegistry(poolRoot: string): ResourcesRegistry {
  const raw = readRegularJson(checkoutResourcesRegistryPath(poolRoot));
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { version: 1, entries: {} };
  const rec = raw as Record<string, unknown>;
  if (rec["version"] !== 1 || rec["entries"] === null || typeof rec["entries"] !== "object" || Array.isArray(rec["entries"])) {
    return { version: 1, entries: {} };
  }
  const entries: Record<string, CheckoutResources> = {};
  for (const [key, value] of Object.entries(rec["entries"] as Record<string, unknown>)) {
    const parsed = parseResources(value);
    if (parsed !== null && key === parsed.worktree) entries[key] = parsed;
  }
  return { version: 1, entries };
}

function probePortOnLoopback(port: number): Promise<boolean> {
  return new Promise<boolean>(resolvePromise => {
    const srv = createServer();
    srv.unref();
    srv.once("error", (error: NodeJS.ErrnoException) => {
      // EADDRINUSE / EACCES mean the port cannot be bound; EPERM inside a tightly restricted outer sandbox
      // means bind probing itself is disallowed, so rely on registry exclusivity instead of failing allocation.
      if (error.code === "EPERM") resolvePromise(true);
      else resolvePromise(false);
    });
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolvePromise(true));
    });
  });
}

async function probeRangeFree(portBase: number, count: number, isPortFree: (port: number) => Promise<boolean>): Promise<boolean> {
  const checks = Array.from({ length: count }, (_, offset) => isPortFree(portBase + offset));
  return (await Promise.all(checks)).every(Boolean);
}

function preferredSlotFor(worktree: string): number {
  const digest = createHash("sha256").update(canonical(worktree), "utf8").digest();
  return digest.readUInt32BE(0) % PORT_SLOT_COUNT;
}

async function withRegistryLock<T>(poolRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = `checkout-resources:${canonical(poolRoot)}`;
  const unlock = await lockCheckout(realpathSync(homedir()), key, REGISTRY_LOCK_MS);
  try {
    return await fn();
  } finally {
    unlock();
  }
}

/**
 * Allocate an exclusive port range and isolated per-checkout database directory/name for `worktree`.
 * Reuses an existing live allocation for the same worktree if already active, and reclaims stale entries
 * from dead processes on this machine before assigning a new slot.
 */
export async function allocateCheckoutResources(options: AllocateResourcesOptions): Promise<AllocateResourcesResult> {
  const poolRoot = canonical(options.poolRoot);
  const worktree = canonical(options.worktree);
  const now = options.now ?? new Date();
  const token = options.token ?? randomBytes(12).toString("hex");
  const isPortFree = options.isPortFree ?? probePortOnLoopback;

  try {
    return await withRegistryLock(poolRoot, async () => {
      const registry = readRegistry(poolRoot);
      const usedSlots = new Set<number>();

      // Reclaim stale entries from dead processes before picking a slot.
      for (const [key, entry] of Object.entries(registry.entries)) {
        if (key === worktree) continue;
        if (!entryAlive(entry, options.isOccupied)) {
          safeRemoveDbDir(entry);
          const sc = readVerifiedCheckoutResources(entry.worktree);
          if (sc === null || sc.token === entry.token) {
            try { rmSync(checkoutResourcesSidecarPath(entry.worktree), { force: true }); } catch { /* best-effort */ }
          }
          delete registry.entries[key];
          continue;
        }
        usedSlots.add(entry.slot);
      }

      const dbName = deriveCheckoutDbName({ worktree, taskId: options.taskId ?? null, branch: options.branch });
      const existing = registry.entries[worktree];
      if (existing !== undefined && existing.dbName === dbName && trustedCheckoutDbDir(existing) !== null) {
        const refreshed: CheckoutResources = {
          ...existing,
          pid: process.pid,
          host: hostname(),
          bootId: currentBootId(),
          machineId: currentMachineId(),
          token,
          allocatedAt: now.toISOString(),
        };
        registry.entries[worktree] = refreshed;
        writeAtomicJson(checkoutResourcesRegistryPath(poolRoot), registry);
        writeAtomicJson(checkoutResourcesSidecarPath(worktree), refreshed);
        return { ok: true as const, resources: refreshed };
      }

      if (existing !== undefined) {
        safeRemoveDbDir(existing);
        delete registry.entries[worktree];
      }

      const startSlot = preferredSlotFor(worktree);
      let chosenSlot: number | null = null;
      for (let i = 0; i < PORT_SLOT_COUNT; i++) {
        const candidate = (startSlot + i) % PORT_SLOT_COUNT;
        if (usedSlots.has(candidate)) continue;
        const base = PORT_POOL_START + candidate * PORT_RANGE_SIZE;
        if (await probeRangeFree(base, PORT_RANGE_SIZE, isPortFree)) {
          chosenSlot = candidate;
          break;
        }
      }
      if (chosenSlot === null) {
        return { ok: false as const, message: `no free ${PORT_RANGE_SIZE}-port block available in ${PORT_POOL_START}-${PORT_POOL_END}` };
      }

      const dbDir = realpathSync(mkdtempSync(join(tmpdir(), DB_DIR_PREFIX)));
      const sqliteFile = join(dbDir, `${dbName}.sqlite`);
      const portBase = PORT_POOL_START + chosenSlot * PORT_RANGE_SIZE;
      const portEnd = portBase + PORT_RANGE_SIZE - 1;
      const resources: CheckoutResources = {
        version: 1,
        worktree,
        poolRoot,
        slot: chosenSlot,
        portBase,
        portEnd,
        portCount: PORT_RANGE_SIZE,
        dbName,
        dbDir,
        sqliteFile,
        pid: process.pid,
        host: hostname(),
        bootId: currentBootId(),
        machineId: currentMachineId(),
        token,
        allocatedAt: now.toISOString(),
      };

      try {
        registry.entries[worktree] = resources;
        writeAtomicJson(checkoutResourcesRegistryPath(poolRoot), registry);
        writeAtomicJson(checkoutResourcesSidecarPath(worktree), resources);
      } catch (error) {
        safeRemoveDbDir(resources);
        throw error;
      }

      return { ok: true as const, resources };
    });
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Release a checkout's port range and delete its isolated SQLite database directory and sidecar record,
 * ONLY when the current allocation carries `expectedToken`. Fails closed without touching a replacement
 * lease's registry entry, sidecar, or database directory if the token is missing or differs.
 */
export async function releaseCheckoutResources(
  poolRoot: string,
  worktree: string,
  expectedToken: string,
): Promise<boolean> {
  if (typeof expectedToken !== "string" || expectedToken === "") return false;
  const canonPool = canonical(poolRoot);
  const canonWt = canonical(worktree);
  try {
    return await withRegistryLock(canonPool, async () => {
      const registry = readRegistry(canonPool);
      const entry = registry.entries[canonWt];
      const sidecar = readVerifiedCheckoutResources(worktree);

      const entryMatches = entry !== undefined && entry.token === expectedToken;
      const sidecarMatches = sidecar !== null && sidecar.token === expectedToken;

      // Never delete or overwrite an allocation belonging to a different (replacement) lease token.
      if (entry !== undefined && !entryMatches) return false;
      if (sidecar !== null && !sidecarMatches) return false;

      let removed = false;
      if (entryMatches) {
        safeRemoveDbDir(entry);
        delete registry.entries[canonWt];
        writeAtomicJson(checkoutResourcesRegistryPath(canonPool), registry);
        removed = true;
      }
      if (sidecarMatches && (!entryMatches || sidecar.dbDir !== entry.dbDir)) {
        safeRemoveDbDir(sidecar);
        removed = true;
      }
      if (entryMatches || sidecarMatches) {
        try { rmSync(checkoutResourcesSidecarPath(worktree), { force: true }); } catch { /* best-effort */ }
        try { rmSync(checkoutResourcesSidecarPath(canonWt), { force: true }); } catch { /* best-effort */ }
      }
      return removed;
    });
  } catch {
    return false;
  }
}

/**
 * Reclaim stale port reservations and orphaned `so-cmd-db-*` directories left behind by crashed processes.
 * Live leases on this machine and entries owned by another machine are never touched.
 */
export async function pruneStaleCheckoutResources(
  poolRoot: string,
  options: { isOccupied?: (worktree: string) => boolean } = {},
): Promise<{ reclaimed: string[] }> {
  const canonPool = canonical(poolRoot);
  if (!existsSync(checkoutResourcesRegistryPath(canonPool))) return { reclaimed: [] };
  try {
    return await withRegistryLock(canonPool, async () => {
      const registry = readRegistry(canonPool);
      const reclaimed: string[] = [];
      for (const [key, entry] of Object.entries(registry.entries)) {
        if (entryAlive(entry, options.isOccupied)) continue;
        safeRemoveDbDir(entry);
        const sc = readVerifiedCheckoutResources(entry.worktree);
        if (sc === null || sc.token === entry.token) {
          try { rmSync(checkoutResourcesSidecarPath(entry.worktree), { force: true }); } catch { /* best-effort */ }
        }
        delete registry.entries[key];
        reclaimed.push(entry.worktree);
      }
      if (reclaimed.length > 0) {
        writeAtomicJson(checkoutResourcesRegistryPath(canonPool), registry);
      }
      return { reclaimed };
    });
  } catch {
    return { reclaimed: [] };
  }
}

/**
 * Read and verify a checkout's sidecar resource lease fail-closed.
 * Refuses symlinks, malformed records, worktree mismatches, or untrusted `dbDir` paths.
 */
export function readVerifiedCheckoutResources(worktree: string): CheckoutResources | null {
  const canonWt = canonical(worktree);
  const parsed = parseResources(readRegularJson(checkoutResourcesSidecarPath(canonWt)))
    ?? parseResources(readRegularJson(checkoutResourcesSidecarPath(worktree)));
  if (parsed === null) return null;
  if (canonical(parsed.worktree) !== canonWt) return null;
  const verifiedDir = trustedCheckoutDbDir(parsed);
  if (verifiedDir === null) return null;
  return {
    ...parsed,
    dbDir: verifiedDir,
    sqliteFile: join(verifiedDir, `${parsed.dbName}.sqlite`),
  };
}

/** Environment variables exported to every build agent, setup, and check command running in a leased checkout. */
export function checkoutResourceEnv(resources: CheckoutResources): Record<string, string> {
  return {
    PORT: String(resources.portBase),
    TOOLROLL_PORT: String(resources.portBase),
    TOOLROLL_PORT_BASE: String(resources.portBase),
    TOOLROLL_PORT_END: String(resources.portEnd),
    TOOLROLL_PORT_RANGE: `${resources.portBase}-${resources.portEnd}`,
    TOOLROLL_PORT_COUNT: String(resources.portCount),
    TOOLROLL_CHECKOUT_DB_NAME: resources.dbName,
    TOOLROLL_CHECKOUT_DB_DIR: resources.dbDir,
    TOOLROLL_CHECKOUT_SQLITE_FILE: resources.sqliteFile,
    SQLITE_DB_PATH: resources.sqliteFile,
    PGDATABASE: resources.dbName,
  };
}

/** Convenience lookup for callers that only hold a checkout path (returns `{}` when no verified lease exists). */
export function checkoutResourceEnvFor(worktree: string | null): Record<string, string> {
  if (worktree === null || worktree === "") return {};
  const res = readVerifiedCheckoutResources(worktree);
  return res === null ? {} : checkoutResourceEnv(res);
}
