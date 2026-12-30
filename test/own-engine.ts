/** A running engine that answers this file's git guard checks, as it does in the app (operate.ts startEngineDispatch).
 * Without one, every git command starts four one-shot check processes: hundreds a landing, seconds on a busy computer.
 * The checks are the same ones. Its database is its own, so it takes no part in what the tests do. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { OwnEngine } from "../src/engine-launch.js";
import { openStore } from "../src/store.js";
import { setActiveGitEngineClient } from "../src/teardown-git.js";

export function useOwnEngine(): void {
  let engine: OwnEngine | undefined, dir = "";
  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "so-own-engine-")));
    const dbPath = join(dir, "engine.db");
    openStore(dbPath).close();
    engine = await OwnEngine.start({ dbPath, stateDir: dir, disableCheckpointer: true });
    setActiveGitEngineClient(engine);
  });
  afterAll(async () => {
    setActiveGitEngineClient(null);
    await engine?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
}
