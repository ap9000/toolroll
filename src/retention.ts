/**
 * Retention (v105): how long Toolroll keeps run evidence and logs, finished checkouts'
 * records, chat messages and notifications. All planning and batched sweeping execute
 * natively in `toolroll-engine` (`retention.rs`); this module holds settings helpers,
 * period parsing/formatting, and thin bridges to Rust.
 */
import { databaseFileOf, execEngineHousekeepingAsync } from "./engine-launch.js";
import { NOTIFICATION_RETENTION_WORDS, type NotificationLifecycleSweep } from "./notification-retention.js";
import { bytesWords } from "./storage.js";
import type { Store } from "./store.js";
import { RETENTION_DAYS, retentionDaysSchema, retentionKindSchema, type RetentionKind, type RetentionPeriods } from "./contracts/retention.js";

export type { RetentionKind, RetentionPeriods } from "./contracts/retention.js";

export const RETENTION_KINDS: readonly { kind: RetentionKind; label: string; detail: string }[] = [
  { kind: "evidence", label: "Run evidence and logs", detail: "Diffs, check logs, screenshots and reports saved for each run" },
  { kind: "checkouts", label: "Finished checkout records", detail: "Records of build checkouts that were let go and are no longer on disk" },
  { kind: "chat", label: "Chat messages", detail: "Messages in lead and team chats" },
  { kind: "notifications", label: "Notifications", detail: `Resolved notifications. ${NOTIFICATION_RETENTION_WORDS}` },
];

/** The periods the page offers for each kind; the command line takes any number of days from 1 to 3650. */
const LONG_CHOICES: readonly (number | null)[] = [30, 90, 180, 365, 730, null];
const PERIOD_CHOICES: Readonly<Record<RetentionKind, readonly (number | null)[]>> = {
  evidence: [1, 7, 14, 28, null], checkouts: LONG_CHOICES, chat: LONG_CHOICES, notifications: LONG_CHOICES,
};
export const MIN_DAYS = RETENTION_DAYS.min;
const SWEEP_CURSOR = "retention:last-sweep";

/** What each kind keeps until someone chooses: evidence 28 days, everything else forever. */
export const DEFAULT_PERIODS: RetentionPeriods = { evidence: 28, checkouts: null, chat: null, notifications: null };

export function isRetentionKind(value: string): value is RetentionKind {
  return retentionKindSchema.safeParse(value).success;
}

/** "forever", or a number of days ("90", "90d"), weeks ("12w") or years ("1y"); undefined when it's none of those or out of range. */
export function parsePeriod(text: string): number | null | undefined {
  const value = text.trim().toLowerCase();
  if (value === "forever" || value === "never") return null;
  const match = /^(\d{1,4})\s*(d|days?|w|weeks?|y|years?)?$/.exec(value);
  if (match === null) return undefined;
  const unit = match[2]?.[0] ?? "d";
  const days = Number(match[1]) * (unit === "y" ? 365 : unit === "w" ? 7 : 1);
  return retentionDaysSchema.safeParse(days).success ? days : undefined;
}

export function periodWords(days: number | null): string {
  if (days === null) return "forever";
  if (days % 365 === 0) return days === 365 ? "1 year" : `${days / 365} years`;
  return days === 1 ? "1 day" : `${days} days`;
}

/** What the page offers for `kind`, with `current` among them (in order) when it was set some other way. */
export function periodChoices(kind: RetentionKind, current: number | null): readonly (number | null)[] {
  const offered = PERIOD_CHOICES[kind];
  return offered.includes(current) ? offered : [...offered, current].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
}

/** A period as the page and `retention show` say it: "28 days (default)" when nobody chose, "30 days (custom)" when it's not one the page offers. */
export function periodLabel(kind: RetentionKind, days: number | null, chosen: boolean): string {
  const words = periodWords(days);
  const label = `${words[0]!.toUpperCase()}${words.slice(1)}`;
  if (!chosen) return `${label} (default)`;
  return PERIOD_CHOICES[kind].includes(days) ? label : `${label} (custom)`;
}

export type RetentionCount = { kind: RetentionKind; days: number | null; count: number; bytes: number; more: boolean };
export type RetentionPlan = { at: string; counts: RetentionCount[]; items: RetentionItems };
type RetentionItems = {
  evidence: { run: number; bytes: number }[];
  checkouts: { path: string; releasedAt: string; bytes: number }[];
  chat: { id: number; bytes: number }[];
  notifications: { id: number; bytes: number }[];
};

export type RetentionSweep = { at: string; counts: RetentionCount[]; freed: number; ledgerId: number | null; lifecycle?: NotificationLifecycleSweep };

function requireDbPath(store: Store, op: string): string {
  const dbPath = databaseFileOf(store.handle);
  if (dbPath === null) throw new Error(`retention ${op} requires a file-backed database`);
  return dbPath;
}

/** What a sweep would delete now under `periods`, computed off the Node loop by Rust `toolroll-engine retention plan`. */
export async function retentionPlan(store: Store, evidenceRoot: string, now: Date, periods?: RetentionPeriods): Promise<RetentionPlan> {
  const dbPath = requireDbPath(store, "plan");
  return execEngineHousekeepingAsync<RetentionPlan>(
    "retention",
    "plan",
    { evidenceRoot, now: now.toISOString(), ...(periods === undefined ? {} : { periods }) },
    { dbPath },
  );
}

/** Delete what the plan names in 100-row batches via Rust `toolroll-engine retention sweep` and write one ledger entry. */
export async function sweepRetention(store: Store, evidenceRoot: string, now: Date, actor = "worker", options: { reclaim?: boolean } = {}): Promise<RetentionSweep> {
  const dbPath = requireDbPath(store, "sweep");
  return execEngineHousekeepingAsync<RetentionSweep>(
    "retention",
    "sweep",
    { evidenceRoot, now: now.toISOString(), actor, reclaim: options.reclaim !== false },
    { dbPath },
  );
}

/** The daily sweep, when it's due, via Rust `toolroll-engine retention daily`. */
export async function dailyRetention(store: Store, evidenceRoot: string, now: Date, options: { reclaim?: boolean } = {}): Promise<RetentionSweep | null> {
  const dbPath = requireDbPath(store, "daily");
  return execEngineHousekeepingAsync<RetentionSweep | null>(
    "retention",
    "daily",
    { evidenceRoot, now: now.toISOString(), reclaim: options.reclaim !== false },
    { dbPath },
  );
}

export function lastSweepAt(store: Store): string | null {
  const at = store.serviceCursor(SWEEP_CURSOR);
  return at === 0 ? null : new Date(at).toISOString();
}

const NOUNS: Record<RetentionKind, [string, string]> = {
  evidence: ["run's evidence", "runs' evidence"],
  checkouts: ["checkout record", "checkout records"],
  chat: ["chat message", "chat messages"],
  notifications: ["notification", "notifications"],
};

export function countWords(one: Pick<RetentionCount, "kind" | "count">): string {
  return `${one.count} ${NOUNS[one.kind][one.count === 1 ? 0 : 1]}`;
}

/** "3 runs' evidence, 120 chat messages; about 41 MB freed", or "nothing was due". */
export function sweepWords(counts: readonly RetentionCount[], freed: number): string {
  const parts = counts.filter(one => one.count > 0).map(countWords);
  return parts.length === 0 ? "nothing was due" : `${parts.join(", ")}; about ${bytesWords(freed)} freed`;
}
