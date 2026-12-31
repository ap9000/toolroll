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
