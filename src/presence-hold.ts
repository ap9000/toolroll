/**
 * Mac Presence Hold for APNs alerts.
 *
 * Keeps Toolroll from buzzing your iPhone while you are actively working at your Mac:
 * - On macOS, inspects HID idle time (`ioreg -c IOHIDSystem`, `HIDIdleTime`) and
 *   screen-lock state (`ioreg -n Root -d1` `CGSSessionScreenIsLocked` / `IOConsoleUsers`,
 *   with optional `CGSessionCopyCurrentDictionary` check), plus recent Mac/Web UI activity
 *   heartbeats (`markLocalActivity()`).
 * - Rule: hold phone alert pushes while the Mac is unlocked AND idle < `idleThresholdMs`
 *   (default 300s / 5 minutes). If the screen is locked OR idle >= threshold OR there is
 *   no active Mac presence/heartbeat, deliver APNs immediately.
 * - Held alerts flush immediately when the Mac locks, when idle crosses the threshold,
 *   or once the hold window elapses while still unanswered. If answered before flushing,
 *   `cancel(id)` drops the held alert with zero phone buzz.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Default away threshold and hold window: 5 minutes (300 seconds). */
export const DEFAULT_IDLE_THRESHOLD_MS = 300_000;
const PROBE_TIMEOUT_MS = 2_000;

export interface PresenceSnapshot {
  /** `true` = screen locked, `false` = unlocked, `null` = unknown / non-macOS. */
  screenLocked: boolean | null;
  /** HID idle time in milliseconds, or `null` when unavailable. */
  idleMs: number | null;
}

export type PresenceProbe = () => Promise<PresenceSnapshot> | PresenceSnapshot;

export type PresenceReason =
  | "at_mac"
  | "local_heartbeat"
  | "screen_locked"
  | "idle"
  | "no_mac_heartbeat"
  | "screen_state_unknown";

export interface PresenceDecision {
  shouldHold: boolean;
  reason: PresenceReason;
  snapshot: PresenceSnapshot;
  localActivityAgeMs: number | null;
}

// ---- Process-wide local Mac/Web UI activity heartbeat -----------------------

let globalLastLocalActivityMs: number | null = null;

/** Record recent interactive activity on the Mac app or local Web UI. */
export function markLocalActivity(nowMs: number = Date.now()): void {
  globalLastLocalActivityMs = nowMs;
}

/** Read the timestamp (ms) of the last recorded Mac/Web UI activity, or `null`. */
export function getLastLocalActivityMs(): number | null {
  return globalLastLocalActivityMs;
}

/** Test seam: reset the process-wide local activity timestamp. */
export function resetLocalActivityForTest(): void {
  globalLastLocalActivityMs = null;
}

// ---- macOS ioreg parsers & default probe ------------------------------------

/** Parse `HIDIdleTime` (nanoseconds) from `ioreg -c IOHIDSystem` output into milliseconds. */
export function parseHidIdleTimeMs(stdout: string): number | null {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
  if (match === null) return null;
  const ns = Number(match[1]);
  if (!Number.isFinite(ns) || ns < 0) return null;
  return Math.floor(ns / 1_000_000);
}

/**
 * Parse macOS screen-lock state from `ioreg -n Root -d1` (`IOConsoleUsers` /
 * `CGSSessionScreenIsLocked`) or `CGSessionCopyCurrentDictionary` output.
 */
export function parseScreenLocked(stdout: string): boolean | null {
  const explicit = /"?CGSSessionScreenIsLocked"?\s*=\s*(Yes|No|true|false|1|0)/i.exec(stdout);
  if (explicit !== null) {
    const val = explicit[1]!.toLowerCase();
    return val === "yes" || val === "true" || val === "1";
  }
  // When unlocked on macOS, IOConsoleUsers contains kCGSSessionOnConsoleKey=Yes without CGSSessionScreenIsLocked.
  if (/"IOConsoleUsers"\s*=\s*\(/.test(stdout)) {
    if (/"kCGSSessionOnConsoleKey"\s*=\s*(Yes|true|1)/i.test(stdout)) {
      return false;
    }
    // Empty IOConsoleUsers list or no active console user means nobody is unlocked at the console.
    return true;
  }
  return null;
}

/** Default macOS presence probe using zero-dependency `ioreg` calls. */
export async function probeMacPresence(platform: NodeJS.Platform = process.platform): Promise<PresenceSnapshot> {
  if (platform !== "darwin") {
    return { screenLocked: null, idleMs: null };
  }

  const [hidResult, rootResult] = await Promise.allSettled([
    execFileAsync("/usr/sbin/ioreg", ["-c", "IOHIDSystem"], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    }),
    execFileAsync("/usr/sbin/ioreg", ["-n", "Root", "-d1"], {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    }),
  ]);

  const idleMs = hidResult.status === "fulfilled" ? parseHidIdleTimeMs(hidResult.value.stdout) : null;
  const screenLocked = rootResult.status === "fulfilled" ? parseScreenLocked(rootResult.value.stdout) : null;
  return { screenLocked, idleMs };
}

// ---- PresenceHold queue & policy --------------------------------------------

export interface HeldEntry<T> {
  readonly id: string;
  readonly item: T;
  readonly enqueuedAtMs: number;
  readonly flushAtMs: number;
}

export interface PresenceHoldOptions<T> {
  /** Idle threshold in ms below which an unlocked Mac holds phone alerts (default 300_000 = 5 min). */
  idleThresholdMs?: number;
  /** Maximum hold window in ms before an unanswered held alert flushes to the phone (defaults to `idleThresholdMs`). */
  holdWindowMs?: number;
  /** When true, require a fresh `markLocalActivity()` heartbeat in addition to macOS unlocked+active probe. */
  requireLocalHeartbeat?: boolean;
  /** When true (default), read from the process-wide `markLocalActivity()` if no instance-local heartbeat was recorded. */
  useGlobalHeartbeat?: boolean;
  /** Presence probe (defaults to `probeMacPresence`). */
  probe?: PresenceProbe;
  /** Clock seam in ms (defaults to `Date.now`). */
  clock?: () => number;
  /** Called when an alert should be delivered immediately or flushed from hold. */
  deliver: (item: T) => Promise<void> | void;
  /** Optional fence checked right before flushing a held alert; return `false` if already answered. */
  isStillPending?: (item: T) => Promise<boolean> | boolean;
}

export class PresenceHold<T = unknown> {
  readonly idleThresholdMs: number;
  readonly holdWindowMs: number;
  private readonly requireLocalHeartbeat: boolean;
  private readonly useGlobalHeartbeat: boolean;
  private readonly probe: PresenceProbe;
  private readonly clock: () => number;
  private readonly deliver: (item: T) => Promise<void> | void;
  private readonly isStillPending: ((item: T) => Promise<boolean> | boolean) | undefined;
  private readonly held = new Map<string, HeldEntry<T>>();
  private localActivityMs: number | null = null;

  constructor(opts: PresenceHoldOptions<T>) {
    this.idleThresholdMs = Math.max(0, opts.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS);
    this.holdWindowMs = Math.max(0, opts.holdWindowMs ?? this.idleThresholdMs);
    this.requireLocalHeartbeat = opts.requireLocalHeartbeat ?? false;
    this.useGlobalHeartbeat = opts.useGlobalHeartbeat ?? true;
    this.probe = opts.probe ?? (() => probeMacPresence());
    this.clock = opts.clock ?? (() => Date.now());
    this.deliver = opts.deliver;
    this.isStillPending = opts.isStillPending;
  }

  /** Record active local Mac/Web UI interaction on this hold instance. */
  markLocalActivity(nowMs: number = this.clock()): void {
    this.localActivityMs = nowMs;
  }

  private effectiveLocalActivityMs(): number | null {
    if (!this.useGlobalHeartbeat) return this.localActivityMs;
    if (this.localActivityMs === null) return globalLastLocalActivityMs;
    if (globalLastLocalActivityMs === null) return this.localActivityMs;
    return Math.max(this.localActivityMs, globalLastLocalActivityMs);
  }

  /** Evaluate whether the user is currently at the Mac and phone alerts should be held. */
  async evaluatePresence(): Promise<PresenceDecision> {
    const now = this.clock();
    const snapshot = await this.probe();
    const lastHeartbeat = this.effectiveLocalActivityMs();
    const localActivityAgeMs = lastHeartbeat === null ? null : Math.max(0, now - lastHeartbeat);
    const heartbeatFresh = localActivityAgeMs !== null && localActivityAgeMs < this.idleThresholdMs;

    // 1. Screen explicitly locked -> user is away, deliver immediately.
    if (snapshot.screenLocked === true) {
      return { shouldHold: false, reason: "screen_locked", snapshot, localActivityAgeMs };
    }

    // 2. HID idle time explicitly >= threshold -> user is away, deliver immediately.
    if (snapshot.idleMs !== null && snapshot.idleMs >= this.idleThresholdMs) {
      return { shouldHold: false, reason: "idle", snapshot, localActivityAgeMs };
    }

    // 3. Mac is provably unlocked AND HID idle < threshold.
    if (snapshot.screenLocked === false && snapshot.idleMs !== null && snapshot.idleMs < this.idleThresholdMs) {
      if (this.requireLocalHeartbeat && !heartbeatFresh) {
        return { shouldHold: false, reason: "no_mac_heartbeat", snapshot, localActivityAgeMs };
      }
      return { shouldHold: true, reason: "at_mac", snapshot, localActivityAgeMs };
    }

    // 4. Probe unavailable (e.g. non-macOS or partial probe): rely on fresh local Mac/Web UI heartbeat.
    if (heartbeatFresh) {
      return { shouldHold: true, reason: "local_heartbeat", snapshot, localActivityAgeMs };
    }

    return {
      shouldHold: false,
      reason: snapshot.screenLocked === null && snapshot.idleMs !== null ? "screen_state_unknown" : "no_mac_heartbeat",
      snapshot,
      localActivityAgeMs,
    };
  }

  /**
   * Process a new alert notification:
   * - Delivers immediately when the user is away from the Mac.
   * - Holds in memory when the user is actively at the Mac.
   */
  async enqueue(id: string, item: T): Promise<"sent" | "held" | "already_held"> {
    if (this.held.has(id)) return "already_held";
    const decision = await this.evaluatePresence();
    if (!decision.shouldHold) {
      await this.deliver(item);
      return "sent";
    }
    const now = this.clock();
    this.held.set(id, {
      id,
      item,
      enqueuedAtMs: now,
      flushAtMs: now + this.holdWindowMs,
    });
    return "held";
  }

  /**
   * Cancel a held alert (e.g. answered on Mac/Web before flushing).
   * Returns `true` if a held alert was cancelled (zero phone buzz!).
   */
  cancel(id: string): boolean {
    return this.held.delete(id);
  }

  /** Whether `id` is currently waiting in the hold queue. */
  isHeld(id: string): boolean {
    return this.held.has(id);
  }

  /** Number of alerts currently held. */
  get heldCount(): number {
    return this.held.size;
  }

  /** Snapshot of held alert IDs (in enqueue order). */
  heldIds(): string[] {
    return [...this.held.keys()];
  }

  /**
   * Re-evaluate presence and flush any held alerts whose hold window expired or
   * immediately flush all held alerts when the Mac locks or goes idle.
   */
  async tick(): Promise<{ flushed: string[]; cancelled: string[] }> {
    if (this.held.size === 0) return { flushed: [], cancelled: [] };

    const now = this.clock();
    const decision = await this.evaluatePresence();
    const flushed: string[] = [];
    const cancelled: string[] = [];

    for (const entry of [...this.held.values()]) {
      const due = !decision.shouldHold || now >= entry.flushAtMs;
      if (!due) continue;

      this.held.delete(entry.id);
      if (this.isStillPending !== undefined) {
        const pending = await this.isStillPending(entry.item);
        if (!pending) {
          cancelled.push(entry.id);
          continue;
        }
      }

      try {
        await this.deliver(entry.item);
        flushed.push(entry.id);
      } catch {
        // Restore to hold queue so a transient delivery error can retry on the next tick.
        if (!this.held.has(entry.id)) this.held.set(entry.id, entry);
      }
    }

    return { flushed, cancelled };
  }

  /** Clear all held alerts without delivering. */
  clear(): void {
    this.held.clear();
  }
}
