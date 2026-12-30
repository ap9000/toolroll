import { DatabaseSync, StatementSync } from "node:sqlite";
import { onTestFinished, vi } from "vitest";
import type { Store } from "../src/store.js";

/**
 * How long writes in this process were ready to wait at a held lock, in ms, from now on. Counted from what each refused try was
 * allowed (busy_timeout) and each sleep asked for, never measured: a busy computer stretches the wait, not the count.
 * The store charges its waits by performance.now(), so that clock runs on the same count. `db`: whose statements run on
 * their own, outside a transaction, count too.
 */
export function lockWaits(db?: ReturnType<Store["raw"]>): { asked: () => number } {
  let asked = 0;
  const allowed = (on: ReturnType<Store["raw"]> | undefined) => Number(on?.prepare("PRAGMA busy_timeout").get()?.["timeout"] ?? 0);
  const counted = <This, Args extends unknown[], Result>(run: (this: This, ...args: Args) => Result) => function (this: This, ...args: Args): Result {
    try { return run.apply(this, args); } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) asked += allowed(this instanceof DatabaseSync ? this : db);
      throw error;
    }
  };
  const exec = Reflect.get(DatabaseSync.prototype, "exec") as (sql: string) => void, run = Reflect.get(StatementSync.prototype, "run") as (...args: unknown[]) => ReturnType<StatementSync["run"]>;
  const sleep = Atomics.wait;
  const spies = [
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(counted(exec)),
    vi.spyOn(StatementSync.prototype, "run").mockImplementation(counted(run)),
    vi.spyOn(Atomics, "wait").mockImplementation(((...args: Parameters<typeof Atomics.wait>) => { asked += args[3] ?? 0; return sleep(...args); }) as typeof Atomics.wait),
    vi.spyOn(performance, "now").mockImplementation(() => asked),
  ];
  onTestFinished(() => { for (const spy of spies) spy.mockRestore(); });
  return { asked: () => asked };
}
