/**
 * Checkout cleanup (Settings → Storage, `toolroll storage clean`): task standing,
 * idle eligibility, checkout plan, clean removal, slimming (with persisted cursor across
 * restarts), and discard execute natively in `toolroll-engine` (`checkout_cleanup.rs`).
 *
 * This module retains thin bridges to Rust, UI wording helpers, and the one-time
 * finished-checkouts inventory wrapper (`cleanFinishedOnce`).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { isDeployed } from "./deploy-phase.js";
import { databaseFileOf, execEngineHousekeepingAsync, execEngineHousekeepingSync } from "./engine-launch.js";
import { bytesWords, type CheckoutCleanup, type CheckoutIdle } from "./storage.js";
import type { Store, WorktreeRow } from "./store.js";
import type { WorktreePool } from "./worktree.js";

/** The worker's pass removes at most this many; a clean-up by hand has no cap. */
const AUTO_MAX = 20;

export type KeepWhy =
  | "in use" | "task not finished" | "waiting for review" | "release candidate"
  | "has changes" | "has commits" | "not on its branch" | "unreadable" | "git refused" | "not due yet" | "cleanup is off" | "no task"
  /** A clean-up by hand leaves it; the next sweep takes it. */
  | "idle";

export type CheckoutItem = {
  path: string; repo: string; branch: string; taskId: string | null; bytes: number; releasedAt: string | null;
  /** null: it goes. */
  why: KeepWhy | null;
  /** With "not due yet" or "release candidate": when it may go. */
  dueAt?: string;
  /** Past the idle limit: when its task last saw any activity. */
  idleSince?: string;
  /** It goes because its result merged: the run whose pull request merged. */
  mergedRun?: number;
};

export type CheckoutPlan = {
  at: string; cleanup: CheckoutCleanup; idle: CheckoutIdle; manual: boolean;
  go: CheckoutItem[]; stay: CheckoutItem[];
  /** Every checkout on disk. */
  count: number; totalBytes: number; freeBytes: number;
  waitingReview: number; withChanges: number;
  /** What the next sweep's idle cleanup takes. */
  idleCount: number; idleBytes: number;
};

/** `mergedRun`: finished by its current result's merge, that run. */
type Status = { keep: KeepWhy | null; taskId: string; finishedAt: string | null; dueAt?: string; atOnce?: boolean; mergedRun?: number };

/** The release a deploy installed last (staged-upgrades/<stage>/deployment.json at phase "deployed"). */
export type Deployed = { head: string | null; run: number | null; at?: string | null };

export function deployedRelease(stateDir: string | null): Deployed | null {
  if (stateDir === null) return null;
  const root = join(stateDir, "staged-upgrades");
  let newest: { at: string; head: string | null; run: number | null } | null = null;
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return null; }
  for (const name of names) {
    let journal: Record<string, unknown>;
    try { journal = JSON.parse(readFileSync(join(root, name, "deployment.json"), "utf8")) as Record<string, unknown>; } catch { continue; }
    if (!isDeployed(journal["phase"])) continue;
    const at = typeof journal["deployedAt"] === "string" ? journal["deployedAt"] : typeof journal["updatedAt"] === "string" ? journal["updatedAt"] : "";
    if (newest !== null && newest.at >= at) continue;
    newest = { at, head: typeof journal["candidate"] === "string" ? journal["candidate"] : null, run: Number.isSafeInteger(journal["builder"]) ? Number(journal["builder"]) : null };
  }
  return newest === null ? null : { head: newest.head, run: newest.run, at: newest.at === "" ? null : newest.at };
}

/** Which release a gate belongs to: strips a single retry letter (`b`..`z`) when the base gate exists. */
export function releaseOf(id: string, gates: ReadonlySet<string>): string {
  return /[b-z]$/.test(id) && gates.has(id.slice(0, -1)) ? id.slice(0, -1) : id;
}

function requireDbPath(store: Store, op: string): string {
  const dbPath = databaseFileOf(store.handle);
  if (dbPath === null) throw new Error(`checkout ${op} requires a file-backed database`);
  return dbPath;
}

/** Where every task stands for cleanup, computed by Rust `toolroll-engine checkout statuses`. */
export function taskStatuses(store: Store, now: Date, deployed?: Deployed | null): { byRef: Map<number, Status>; byBranch: Map<string, Status> } {
  const dbPath = requireDbPath(store, "statuses");
  const payload: Record<string, unknown> = { now: now.toISOString() };
  if (deployed !== undefined) payload["deployed"] = deployed;
  const raw = execEngineHousekeepingSync<{ byRef: Record<string, Status>; byBranch: Record<string, Status> }>(
    "checkout",
    "statuses",
    payload,
    { dbPath },
  );
  const byRef = new Map<number, Status>();
  for (const [k, v] of Object.entries(raw.byRef)) byRef.set(Number(k), v);
  const byBranch = new Map<string, Status>(Object.entries(raw.byBranch));
  return { byRef, byBranch };
}

/** The let-go checkouts whose task is complete or cancelled, computed by Rust `toolroll-engine checkout finished`. */
export function finishedCheckouts(store: Store, now: Date, repo?: string): { row: WorktreeRow; taskId: string | null; finishedAt: string }[] {
  const dbPath = requireDbPath(store, "finished");
  return execEngineHousekeepingSync<{ row: WorktreeRow; taskId: string | null; finishedAt: string }[]>(
    "checkout",
    "finished",
    { now: now.toISOString(), ...(repo === undefined ? {} : { repo }) },
    { dbPath },
  );
}

/** Compute the checkout plan directly against `databaseFile` off the Node event loop (Console & worker). */
export async function checkoutPlanForDatabase(
  databaseFile: string,
  poolRoot: string,
  now: Date,
  options: { manual: boolean; repo?: string },
): Promise<CheckoutPlan> {
  return execEngineHousekeepingAsync<CheckoutPlan>(
    "checkout",
    "plan",
    {
      poolRoot,
      now: now.toISOString(),
      manual: options.manual,
      ...(options.repo === undefined ? {} : { repo: options.repo }),
    },
    { dbPath: databaseFile, route: "/v1/checkout-plan" },
  );
}

/** What a clean-up would remove now, computed off the Node loop by Rust `toolroll-engine checkout plan`. */
export async function checkoutPlan(store: Store, pool: WorktreePool, now: Date, options: { manual: boolean; repo?: string }): Promise<CheckoutPlan> {
  const dbPath = requireDbPath(store, "plan");
  return checkoutPlanForDatabase(dbPath, pool.root, now, options);
}

/** Names exactly what a preview would remove, so a confirmation removes that and nothing else. */
export function previewDigest(plan: Pick<CheckoutPlan, "go">): string {
  return createHash("sha256").update(plan.go.map(one => one.path).sort().join("\u0000"), "utf8").digest("hex").slice(0, 32);
}

export type CleanResult = {
  removed: CheckoutItem[];
  kept: { path: string; why: KeepWhy }[];
  freed: number;
  /** The worker's pass stopped at AUTO_MAX: more may be due, and the sweep comes back an hour later. */
  more?: boolean;
};

/** Remove what may go via Rust `toolroll-engine checkout clean`. */
export async function cleanCheckouts(
  store: Store,
  pool: WorktreePool,
  now: () => Date,
  options: {
    manual: boolean;
    actor: string;
    repo?: string;
    only?: ReadonlySet<string>;
    spare?: (path: string) => boolean;
    uncapped?: boolean;
    idle?: { occupied: (path: string) => boolean };
  },
): Promise<CleanResult> {
  const dbPath = requireDbPath(store, "clean");
  const cleanup = store.checkoutCleanup();
  if (!options.manual && cleanup === "never") return { removed: [], kept: [], freed: 0 };

  // Fast path (all production, CLI, reconcile & simple calls): single Rust pass.
  if (options.spare === undefined && options.idle?.occupied === undefined) {
    return execEngineHousekeepingAsync<CleanResult>(
      "checkout",
      "clean",
      {
        poolRoot: pool.root,
        now: now().toISOString(),
        manual: options.manual,
        actor: options.actor,
        uncapped: options.uncapped === true,
        includeIdle: options.idle !== undefined,
        ...(options.repo === undefined ? {} : { repo: options.repo }),
        ...(options.only === undefined ? {} : { only: [...options.only] }),
      },
      { dbPath },
    );
  }

  // Test/sweep seam with JS `spare` / `idle.occupied` predicates: evaluate callbacks
  // before and right at removal (matching the two-look guard), and delegate each checkout to Rust.
  const includeIdle = options.idle !== undefined;
  const idlePaths = new Set<string>();
  if (includeIdle && options.idle?.occupied !== undefined) {
    const plan = await checkoutPlan(store, pool, now(), { manual: options.manual, ...(options.repo === undefined ? {} : { repo: options.repo }) });
    for (const item of [...plan.go, ...plan.stay]) {
      if (item.idleSince !== undefined || item.why === "idle") idlePaths.add(item.path);
    }
  }
  const max = options.manual || options.uncapped === true ? Infinity : AUTO_MAX;
  const candidates = store.listWorktrees()
    .filter(row => existsSync(row.path) && (options.repo === undefined || row.repo === options.repo) && (options.only === undefined || options.only.has(row.path)))
    .map(row => row.path);

  const removed: CheckoutItem[] = [];
  const kept: { path: string; why: KeepWhy }[] = [];
  let more = false;

  for (const path of candidates) {
    if (removed.length >= max) { more = true; break; }
    // Look 1: pre-filter
    if (options.spare?.(path) === true) continue;
    // Look 2: fresh re-check immediately before Rust removal
    if (options.spare?.(path) === true) continue;
    // Only idle checkouts consult `idle.occupied`; finished checkouts go regardless of stale process snapshots.
    if (includeIdle && idlePaths.has(path) && options.idle?.occupied(path) === true) {
      kept.push({ path, why: "in use" });
      continue;
    }
    const single = await execEngineHousekeepingAsync<CleanResult>(
      "checkout",
      "clean",
      {
        poolRoot: pool.root,
        now: now().toISOString(),
        manual: options.manual,
        actor: options.actor,
        uncapped: true,
        includeIdle,
        ...(options.repo === undefined ? {} : { repo: options.repo }),
        only: [path],
      },
      { dbPath },
    );
    removed.push(...single.removed);
    kept.push(...single.kept);
  }
  return {
    removed,
    kept,
    freed: removed.reduce((sum, one) => sum + one.bytes, 0),
    ...(more || removed.length >= max ? { more: true } : {}),
  };
}

/** The once-marker: the ledger entry the one-time pass writes when it is done. */
export const ONCE_ACTION = "finished checkouts cleaned once";
/** Its inventory sits beside the database, named after it (`orders.db.checkout-cleanup-once.json`). */
const ONCE_SUFFIX = ".checkout-cleanup-once.json";
/** Passes in which git refused (or couldn't read) a previewed checkout; the last one finishes and keeps it, with why. */
export const ONCE_ATTEMPTS = 3;

export type OnceItem = { path: string; taskId: string | null; bytes: number; why?: KeepWhy; words?: string; mergedRun?: number };
/** The one-time pass's saved preview (`go`, `stay`), and once done, what it removed and kept and why. */
export type OnceInventory = {
  version: 1; previewAt: string; cleanup: CheckoutCleanup; go: OnceItem[]; stay: OnceItem[];
  database?: string;
  skipped?: string;
  attempts?: number;
  doneAt?: string; removed?: OnceItem[]; kept?: OnceItem[];
};
export type OnceResult = {
  ran: boolean; skipped?: string;
  busy?: boolean;
  partial?: boolean;
  removed: OnceItem[]; kept: OnceItem[]; freed: number; failed: number; file: string | null;
};

/** A database file's resolved path (symlinks followed), whichever way it was named. */
export function onceDatabase(databaseFile: string): string {
  const full = resolve(databaseFile);
  try { return realpathSync(full); } catch { /* not created yet */ }
  try { return join(realpathSync(dirname(full)), basename(full)); } catch { return full; }
}

/** The one-time pass's inventory for this database: beside it and named after it. */
export function onceFileFor(databaseFile: string): string {
  const database = onceDatabase(databaseFile);
  return join(dirname(database), `${basename(database)}${ONCE_SUFFIX}`);
}

/** The saved inventory at `file` for this database, or null when there is none, it can't be read, or it is another database's. */
export function readOnceInventory(file: string, databaseFile: string): OnceInventory | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as OnceInventory;
    return parsed?.version === 1 && Array.isArray(parsed.go) && Array.isArray(parsed.stay) && parsed.database === onceDatabase(databaseFile) ? parsed : null;
  } catch { return null; }
}

function writeOnceInventory(file: string, inventory: OnceInventory): void {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(inventory, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

function onceLock(file: string): { release(): void } | null {
  try { return acquireDeploymentLock(file, 0); } catch (error) {
    const code = ((error as { cause?: { errcode?: unknown } }).cause)?.errcode;
    if (typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6)) return null;
    throw new Error(`The one-time clean-up couldn't take its lock beside ${file}.`, { cause: error });
  }
}

/** Whether the one-time pass is done (its ledger entry). */
export function finishedOnceDone(store: Store): boolean {
  return store.handle.prepare("SELECT 1 AS hit FROM action_ledger WHERE action = ? LIMIT 1").get(ONCE_ACTION) !== undefined;
}

function onceFileOf(store: Store): string | null {
  const database = databaseFileOf(store.handle);
  return database === null ? null : onceFileFor(database);
}

export function finishedOnceOwed(store: Store, file: string | null = onceFileOf(store)): boolean {
  const database = databaseFileOf(store.handle);
  if (file === null || database === null || finishedOnceDone(store) || store.checkoutCleanup() === "never") return false;
  const saved = readOnceInventory(file, database);
  return saved === null || (saved.skipped !== undefined && saved.doneAt === undefined);
}

const onceItem = (one: CheckoutItem): OnceItem => ({
  path: one.path, taskId: one.taskId, bytes: one.bytes,
  ...(one.why === null ? {} : { why: one.why, words: whyWords(one) }),
  ...(one.mergedRun === undefined ? {} : { mergedRun: one.mergedRun }),
});

async function savePreview(store: Store, pool: WorktreePool, now: Date, file: string, database: string): Promise<OnceInventory> {
  const plan = await checkoutPlan(store, pool, now, { manual: false });
  const preview: OnceInventory = {
    version: 1, previewAt: plan.at, cleanup: store.checkoutCleanup(), database: onceDatabase(database),
    go: plan.go.filter(one => one.idleSince === undefined).map(onceItem),
    stay: plan.stay.filter(one => one.why !== "idle").map(onceItem),
  };
  writeOnceInventory(file, preview);
  return preview;
}

export type OncePreview =
  | { state: "done"; inventory: OnceInventory | null }
  | { state: "skipped"; skipped: string }
  | { state: "busy" }
  | { state: "preview"; inventory: OnceInventory; resumed: boolean };

export async function previewFinishedOnce(store: Store, pool: WorktreePool, now: Date, file: string): Promise<OncePreview> {
  const database = databaseFileOf(store.handle);
  if (database === null) return { state: "skipped", skipped: "the database is in memory" };
  const known = (): OncePreview | null => {
    const saved = readOnceInventory(file, database);
    if (finishedOnceDone(store) || saved?.doneAt !== undefined) return { state: "done", inventory: saved?.doneAt === undefined ? null : saved };
    if (store.checkoutCleanup() === "never") return { state: "skipped", skipped: whyWords({ why: "cleanup is off" }) };
    if (saved !== null && saved.skipped === undefined) return { state: "preview", inventory: { ...saved, go: saved.go.filter(one => existsSync(one.path)) }, resumed: true };
    return null;
  };
  const saved = known();
  if (saved !== null) return saved;
  const lock = onceLock(file);
  if (lock === null) return { state: "busy" };
  try { return known() ?? { state: "preview", inventory: await savePreview(store, pool, now, file, database), resumed: false }; } finally { lock.release(); }
}

export async function cleanFinishedOnce(store: Store, pool: WorktreePool, now: () => Date, options: { actor: string; file?: string; spare?: (path: string) => boolean }): Promise<OnceResult> {
  const database = databaseFileOf(store.handle);
  const file = options.file ?? (database === null ? null : onceFileFor(database));
  const nothing = (skipped?: string): OnceResult => ({ ran: false, ...(skipped === undefined ? {} : { skipped }), removed: [], kept: [], freed: 0, failed: 0, file });
  if (file === null || database === null) return nothing("the database is in memory");
  const lock = onceLock(file);
  if (lock === null) return { ...nothing(), busy: true };
  try {
    if (finishedOnceDone(store)) return nothing();
    const saved = readOnceInventory(file, database);
    const cleanup = store.checkoutCleanup();
    const record = (inventory: OnceInventory) => {
      const removed = inventory.removed ?? [], kept = inventory.kept ?? [];
      const bytes = removed.reduce((sum, one) => sum + one.bytes, 0);
      const changes = kept.filter(one => one.why === "has changes").length;
      store.recordAction({
        at: inventory.doneAt ?? now().toISOString(), actor: options.actor, repo: null, taskId: null, runId: null, action: ONCE_ACTION,
        outcome: removed.length > 0 ? "removed" : "nothing due", source: "policy",
        detail: `Removed ${removed.length} finished task folder${removed.length === 1 ? "" : "s"}${bytes > 0 ? ` (about ${bytesWords(bytes)})` : ""}; kept ${kept.length}${changes > 0 ? ` (${changes} with changes)` : ""}; branches kept. The full list, with why each stayed: ${file}`,
      });
    };
    if (saved?.doneAt !== undefined) { record(saved); return nothing(); }
    const resumed = saved !== null && saved.skipped === undefined ? saved : null;
    if (cleanup === "never") {
      if (resumed === null) writeOnceInventory(file, { version: 1, previewAt: now().toISOString(), cleanup, database: onceDatabase(database), go: [], stay: [], skipped: whyWords({ why: "cleanup is off" }) });
      return nothing(whyWords({ why: "cleanup is off" }));
    }
    const preview = resumed ?? await savePreview(store, pool, now(), file, database);
    const previewed = new Map(preview.go.map(one => [one.path, one]));
    const done = await cleanCheckouts(store, pool, now, { manual: false, actor: options.actor, only: new Set(previewed.keys()), uncapped: true, ...(options.spare === undefined ? {} : { spare: options.spare }) });
    const removed: OnceItem[] = [...(preview.removed ?? [])];
    for (const one of done.removed) {
      const merged = previewed.get(one.path)?.mergedRun;
      removed.push({ path: one.path, taskId: one.taskId, bytes: one.bytes, ...(merged === undefined ? {} : { mergedRun: merged }) });
    }
    const kept: OnceItem[] = done.kept.map(one => ({ path: one.path, taskId: previewed.get(one.path)?.taskId ?? null, bytes: previewed.get(one.path)?.bytes ?? 0, why: one.why, words: whyWords({ why: one.why }) }));
    const settled = new Set([...removed, ...kept].map(one => one.path));
    const unsettled = preview.go.filter(one => !settled.has(one.path));
    let afterStay: Map<string, CheckoutItem> | null = null;
    if (unsettled.some(one => existsSync(one.path))) {
      const afterPlan = await checkoutPlan(store, pool, now(), { manual: false });
      afterStay = new Map(afterPlan.stay.map(item => [item.path, item]));
    }
    for (const one of unsettled) {
      if (!existsSync(one.path)) {
        removed.push({ path: one.path, taskId: one.taskId, bytes: one.bytes, ...(one.mergedRun === undefined ? {} : { mergedRun: one.mergedRun }) });
        continue;
      }
      const stayed = afterStay?.get(one.path);
      const why: KeepWhy = stayed?.why ?? "in use";
      kept.push({ ...one, why, words: whyWords({ why, ...(stayed?.dueAt === undefined ? {} : { dueAt: stayed.dueAt }) }) });
    }
    const freed = removed.reduce((sum, one) => sum + one.bytes, 0);
    const retry = kept.filter(one => one.why === "git refused" || one.why === "unreadable").length;
    const attempts = (preview.attempts ?? 0) + (retry > 0 ? 1 : 0);
    const { doneAt: _doneAt, removed: _removed, kept: _kept, ...base } = preview;
    if (retry > 0 && attempts < ONCE_ATTEMPTS) {
      const progress: OnceInventory = { ...base, database: onceDatabase(database), attempts, removed, kept: [...kept, ...preview.stay] };
      writeOnceInventory(file, progress);
      return { ran: true, partial: true, removed, kept: progress.kept!, freed, failed: retry, file };
    }
    const inventory: OnceInventory = { ...base, database: onceDatabase(database), ...(attempts > 0 ? { attempts } : {}), doneAt: now().toISOString(), removed, kept: [...kept, ...preview.stay] };
    writeOnceInventory(file, inventory);
    record(inventory);
    return { ran: true, removed, kept: inventory.kept!, freed, failed: done.kept.filter(one => one.why === "git refused").length, file };
  } finally { lock.release(); }
}

export type SlimResult = { slimmed: { path: string; taskId: string | null; dropped: string[]; bytes: number }[] };

/**
 * Slim kept checkouts via Rust `toolroll-engine checkout slim` (persisting scanned
 * `(path, releasedAt)` in `housekeeping_cursor('slim-looked:<repo>')` across restarts).
 */
export async function slimKeptCheckouts(
  store: Store,
  pool: WorktreePool,
  now: () => Date,
  options: { actor: string; repo?: string; budgetMs?: number },
): Promise<SlimResult> {
  const dbPath = requireDbPath(store, "slim");
  return execEngineHousekeepingAsync<SlimResult>(
    "checkout",
    "slim",
    {
      poolRoot: pool.root,
      now: now().toISOString(),
      actor: options.actor,
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
    },
    { dbPath },
  );
}

/** Throw away a checkout kept for its changes via Rust `toolroll-engine checkout discard`; its branch stays. */
export async function discardCheckout(
  store: Store,
  pool: WorktreePool,
  path: string,
  now: Date,
  actor: string,
): Promise<{ ok: true; bytes: number } | { ok: false; message: string }> {
  const dbPath = requireDbPath(store, "discard");
  return execEngineHousekeepingAsync<{ ok: true; bytes: number } | { ok: false; message: string }>(
    "checkout",
    "discard",
    { poolRoot: pool.root, path, now: now.toISOString(), actor },
    { dbPath },
  );
}

/** "Waiting for review", "Has changes" … as a sentence fragment for a person. */
export function whyWords(item: Pick<CheckoutItem, "why" | "dueAt" | "idleSince">): string {
  switch (item.why) {
    case null: return "goes";
    case "in use": return "in use";
    case "task not finished": return "its task isn't finished";
    case "waiting for review": return "its result is waiting for review";
    case "release candidate": return item.dueAt === undefined ? "the deployed release candidate" : `newest release candidate, kept for its deploy until ${item.dueAt.slice(0, 10)}`;
    case "has changes": return "has changes";
    case "has commits": return "has commits on no branch";
    case "not on its branch": return "isn't on its task's branch";
    case "idle": return `idle since ${item.idleSince?.slice(0, 10) ?? "a while"}; the next sweep removes it`;
    case "unreadable": return "git couldn't read it";
    case "git refused": return "git wouldn't remove it";
    case "not due yet": return `due ${item.dueAt?.slice(0, 10) ?? "later"}`;
    case "cleanup is off": return "automatic cleanup is off";
    case "no task": return "no task names it; only a clean-up by hand removes it";
  }
}
