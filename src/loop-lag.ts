/**
 * Worker event-loop lag monitor: keeps one unref'd self-rearming timer (50 ms cadence by default) and logs a single
 * line whenever a tick arrives more than `thresholdMs` (1 s by default) past its expected fire time, naming the
 * block's length and the labels open during the interval. Labels span awaits, so they don't identify the blocker.
 * Only the call up to its return (first await for async work) is timed as synchronous.
 */

export type LoopLagHandle = ReturnType<typeof setTimeout> | { unref?: () => void };

export type LoopLagTimers = {
  setTimeout: (fn: () => void, ms: number) => LoopLagHandle;
  clearTimeout: (handle: LoopLagHandle) => void;
};

export type LoopLagOptions = {
  say: (line: string) => void;
  thresholdMs?: number;
  everyMs?: number;
  now?: () => number;
  timers?: LoopLagTimers;
};

export type LoopLag = {
  during: <T>(label: string, fn: () => T) => T;
  stop: () => void;
};

const DEFAULT_TIMERS: LoopLagTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function startLoopLag(options: LoopLagOptions): LoopLag {
  const thresholdMs = options.thresholdMs ?? 1_000;
  const everyMs = options.everyMs ?? 50;
  const now = options.now ?? (() => Date.now());
  const timers = options.timers ?? DEFAULT_TIMERS;

  const active = new Map<string, number>();
  let activeAtLastTick = new Set<string>();
  const enteredSinceLastTick = new Set<string>();
  let longest: { label: string; ms: number } | null = null;
  let expected = 0;
  let handle: LoopLagHandle | null = null;
  let stopped = false;

  const enter = (label: string): void => {
    active.set(label, (active.get(label) ?? 0) + 1);
    enteredSinceLastTick.add(label);
  };
  const leave = (label: string): void => {
    const count = active.get(label) ?? 0;
    if (count <= 1) active.delete(label);
    else active.set(label, count - 1);
  };

  const onTick = (): void => {
    handle = null;
    if (stopped) return;
    const current = now();
    const lagMs = current - expected;
    if (lagMs > thresholdMs) {
      const labels = [...new Set([...activeAtLastTick, ...enteredSinceLastTick, ...active.keys()])];
      const during = labels.length === 0 ? "idle" : labels.join(", ");
      const detail = longest === null || longest.ms < lagMs / 10 ? "" : ` — longest measured sync: ${longest.label} ${longest.ms}ms`;
      options.say(`event loop blocked for ${(lagMs / 1000).toFixed(1)}s (${during})${detail}`);
    }
    longest = null;
    activeAtLastTick = new Set(active.keys());
    enteredSinceLastTick.clear();
    arm(current);
  };

  const arm = (armedAt: number): void => {
    if (stopped) return;
    expected = armedAt + everyMs;
    handle = timers.setTimeout(onTick, everyMs);
    (handle as { unref?: () => void })?.unref?.();
  };

  arm(now());

  return {
    during<T>(label: string, fn: () => T): T {
      enter(label);
      const start = now();
      let isAsync = false;
      try {
        const result = fn();
        if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
          isAsync = true;
          return (result as unknown as Promise<unknown>).finally(() => leave(label)) as unknown as T;
        }
        return result;
      } finally {
        const ms = now() - start;
        if (ms > (longest?.ms ?? 0)) longest = { label, ms };
        if (!isAsync) leave(label);
      }
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (handle !== null) {
        timers.clearTimeout(handle);
        handle = null;
      }
    },
  };
}

/** The process's one monitor while any project loop holds it (joinLoopLag): every project shares one event loop, so
 * one block is said once, with the labelled work of every project, instead of once per project. */
let shared: { lag: LoopLag; members: { say: (line: string) => void }[] } | null = null;

/** Name work shared by all projects, even when it runs outside a project's maintenance pass. */
export function duringWorker<T>(label: string, fn: () => T): T {
  return shared === null ? fn() : shared.lag.during(label, fn);
}

/**
 * Join the process's shared monitor (started by the first member, stopped when the last leaves). `name` qualifies this
 * member's labels ("<name>: tick") so a line names whose work was running; the line is said through the earliest
 * member still joined.
 */
export function joinLoopLag(name: string, say: (line: string) => void, options: Omit<LoopLagOptions, "say"> = {}): LoopLag {
  const member = { say };
  if (shared === null) {
    const members: { say: (line: string) => void }[] = [];
    shared = { members, lag: startLoopLag({ ...options, say: line => members[0]?.say(line) }) };
  }
  const joined = shared;
  joined.members.push(member);
  let left = false;
  return {
    during: (label, fn) => joined.lag.during(`${name}: ${label}`, fn),
    stop: () => {
      if (left) return;
      left = true;
      joined.members.splice(joined.members.indexOf(member), 1);
      if (joined.members.length === 0) { joined.lag.stop(); if (shared === joined) shared = null; }
    },
  };
}
