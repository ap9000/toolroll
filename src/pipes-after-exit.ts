/** Held pipes never hang a caller (dependency-free, so small long-lived processes can use it too). */

/** How long an exited command's output may stay open (held by something it started) before its pipes are closed. */
export const PIPES_AFTER_EXIT_MS = 10_000;
/** What a result's stderr says when its output was closed that way: late output may be missing, and why. */
export const PIPES_HELD_NOTE = "Toolroll closed this command's output 10 s after it exited: something it started was still holding it, so later output is missing.";

/**
 * After `child` exits, its stdout/stderr/stdin get `ms` to close; if something the child started still holds them,
 * they are destroyed so "close" (and whatever waits on it) can happen. `onForced` runs only when pipes were closed this
 * way. A child that never exits isn't this function's business (its caller's timeout and kill are).
 */
export function drainPipesAfterExit(child: { once(event: "exit" | "close", listener: () => void): unknown; stdio?: readonly ({ destroy(): unknown } | null | undefined)[]; stdout?: { destroy(): unknown } | null; stderr?: { destroy(): unknown } | null; stdin?: { destroy(): unknown } | null }, onForced: () => void = () => {}, ms = PIPES_AFTER_EXIT_MS): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  child.once("close", () => { closed = true; if (timer !== undefined) clearTimeout(timer); });
  child.once("exit", () => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      if (closed) return;
      try { onForced(); } catch { /* a listener never blocks the close */ }
      for (const pipe of child.stdio ?? [child.stdout, child.stderr, child.stdin]) { try { pipe?.destroy(); } catch { /* gone */ } }
    }, ms);
    timer.unref?.();
  });
}
