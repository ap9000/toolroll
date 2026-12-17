/** In Fast mode a build can prove its work: start a Postgres of its own and a browser's service. Secure can't. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { NO_GRANTS, ownToolsInFastMode, sandboxedSpawn, serverGrantsOf, srtTermsOf, macosFenceAvailable } from "./agent-fence.js";
import { SEATBELT_CHROMIUM, SEATBELT_LOCAL_DATABASE, srtMacosCommand } from "./sandbox-runtime.js";

const folders: string[] = [];
afterEach(() => { for (const one of folders.splice(0)) rmSync(one, { recursive: true, force: true }); });
const initdb = ["/Applications/Postgres.app/Contents/Versions/latest/bin/initdb", "/opt/homebrew/bin/initdb", "/usr/local/bin/initdb"].find(existsSync);

describe("a Fast build's own tools", () => {
  test.skipIf(process.platform !== "darwin")("only a Fast launch's profile has them, and its tool servers don't", () => {
    const profile = (grants: typeof NO_GRANTS) => srtMacosCommand("/usr/bin/true", [], srtTermsOf([], grants), tmpdir());
    const fast = ownToolsInFastMode(NO_GRANTS);
    for (const rule of [SEATBELT_CHROMIUM, SEATBELT_LOCAL_DATABASE]) {
      expect(profile(fast)).toContain(rule);
      expect(profile(NO_GRANTS)).not.toContain(rule);
      expect(profile(serverGrantsOf(fast))).not.toContain(rule);
    }
  });

  test.skipIf(initdb === undefined || !macosFenceAvailable())("a Postgres of its own is made inside the sandbox, and refused without them", () => {
    const run = (grants: typeof NO_GRANTS) => {
      const folder = realpathSync(mkdtempSync(join(tmpdir(), "so-pg-")));
      folders.push(folder);
      const { file, args } = sandboxedSpawn(initdb!, ["-D", join(folder, "data"), "-U", "postgres", "-A", "trust"], [], grants, folder);
      return spawnSync(file, [...args], { cwd: folder, encoding: "utf8", timeout: 60_000 });
    };
    const made = run(ownToolsInFastMode(NO_GRANTS));
    expect(made.status, made.stderr).toBe(0);
    expect(run(NO_GRANTS).stderr).toMatch(/shared memory segment: Operation not permitted/);
  }, 120_000);
});
