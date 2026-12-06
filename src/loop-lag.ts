/**
 * Worker event-loop lag monitor: keeps one unref'd interval and logs a single line whenever a tick arrives more
 * than `thresholdMs` (1 s by default) past its scheduled `everyMs` (250 ms) cadence, naming the block's length and
 * the labelled work running when it happened (anything active at the previous tick plus anything entered since).
 */

export type LoopLagHandle = ReturnType<typeof setInterval> | { unref?: () => void };

export type LoopLagTimers = {
  setInterval: (fn: () => void, ms: number) => LoopLagHandle;
  clearInterval: (handle: LoopLagHandle) => void;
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
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

export function startLoopLag(options: LoopLagOptions): LoopLag {
  const thresholdMs = options.thresholdMs ?? 1_000;
  const everyMs = options.everyMs ?? 250;
  const now = options.now ?? (() => Date.now());
  const timers = options.timers ?? DEFAULT_TIMERS;

  const active = new Map<string, number>();
  let activeAtLastTick = new Set<string>();
  const enteredSinceLastTick = new Set<string>();
  let lastTick = now();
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

  const handle = timers.setInterval(() => {
    if (stopped) return;
    const current = now();
    const elapsed = current - lastTick;
    const lagMs = elapsed - everyMs;
    if (lagMs > thresholdMs) {
      const labels = [...new Set([...activeAtLastTick, ...enteredSinceLastTick, ...active.keys()])];
      const during = labels.length === 0 ? "idle" : labels.join(", ");
      options.say(`event loop blocked for ${(lagMs / 1000).toFixed(1)}s (${during})`);
    }
    lastTick = current;
    activeAtLastTick = new Set(active.keys());
    enteredSinceLastTick.clear();
  }, everyMs);
  (handle as { unref?: () => void })?.unref?.();

  return {
    during<T>(label: string, fn: () => T): T {
      enter(label);
      let isAsync = false;
      try {
        const result = fn();
        if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
          isAsync = true;
          return (result as unknown as Promise<unknown>).finally(() => leave(label)) as unknown as T;
        }
        return result;
      } finally {
        if (!isAsync) leave(label);
      }
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      timers.clearInterval(handle);
    },
  };
}
