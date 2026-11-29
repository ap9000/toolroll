/**
 * The seeded Mac for the app's UI journeys (scripts/companion-e2e-mac.mts) runs only in a disposable root it makes
 * itself, inside an isolated world: pointed anywhere else it refuses before writing anything (Codex e2e review #4).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const repo = resolve(import.meta.dirname, "../..");
const script = join(repo, "scripts/companion-e2e-mac.mts");
let world: string;

function run(dir: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ["--import", "tsx", script, "--dir", dir, "--port", "0"], {
    cwd: repo, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
    env: { PATH: process.env["PATH"] ?? "", HOME: join(world, "home"), XDG_CONFIG_HOME: join(world, "home", ".config"), TOOLROLL_RELAY_URL: "off", ...env },
  });
}

beforeEach(() => {
  world = realpathSync(mkdtempSync(join(tmpdir(), "so-e2e-fixture-")));
  mkdirSync(join(world, "home", ".config"), { recursive: true });
});
afterEach(() => rmSync(world, { recursive: true, force: true }));

describe("the UI journeys' seeded Mac refuses any destination but a fresh one in its own world", () => {
  test("an existing folder (even an empty one) is refused, and nothing is written", () => {
    const existing = join(world, "mac");
    mkdirSync(existing);
    const out = run(existing);
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/refused/);
    expect(readdirSync(existing)).toEqual([]);
  });

  test("a symlink is refused, and nothing is written where it points", () => {
    const target = join(world, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, join(world, "mac"));
    const out = run(join(world, "mac"));
    expect(out.status).toBe(2);
    expect(readdirSync(target)).toEqual([]);
  });

  test("a folder outside the world its HOME is in is refused and never made", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "so-e2e-outside-")));
    try {
      const out = run(join(outside, "mac"));
      expect(out.status).toBe(2);
      expect(existsSync(join(outside, "mac"))).toBe(false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  test("a world whose PATH reaches outside it is refused (only an isolated world may run it)", () => {
    const out = run(join(world, "mac"), { PATH: "/usr/bin:/bin" });
    expect(out.status).toBe(2);
    expect(existsSync(join(world, "mac"))).toBe(false);
  });
});
