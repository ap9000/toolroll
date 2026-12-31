import { vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Store } from "../src/store.js";
import { MARKER } from "../src/worktree.js";
import { fakePid } from "./fake-pid.js";

export function endedCheckout(store: Store, run: number, dir: string, offset = 0): string {
  const path = join(dir, "checkout-" + run);
  mkdirSync(path, { recursive: true });
  store.handle.prepare("UPDATE run SET worktree = ? WHERE id = ?").run(path, run);
  writeFileSync(join(path, MARKER), `${fakePid(offset)} worker process unknown ${hostname()} unknown\n`);
  return path;
}

export function changeCheckoutOnWrite(store: Store, run: number, dir: string): () => void {
  const db = store.handle, exec = db.exec.bind(db);
  let changes = 0;
  const spy = vi.spyOn(db, "exec").mockImplementation(sql => {
    if (sql.startsWith("BEGIN IMMEDIATE")) endedCheckout(store, run, dir, ++changes);
    exec(sql);
  });
  return () => spy.mockRestore();
}
