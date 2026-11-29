/**
 * The seeded Mac for the app's UI journeys (scripts/companion-e2e-mac.mjs → .mts) runs only in a disposable root it
 * makes itself, inside an isolated world: pointed anywhere else it refuses before writing anything, tsx's cache included
 * (Codex e2e review #4, final #3). Its launcher (companion-e2e-macs.mjs) refuses a temp folder inside the home.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

const repo = resolve(import.meta.dirname, "../..");
const script = join(repo, "scripts/companion-e2e-mac.mjs");
const launcher = join(repo, "scripts/companion-e2e-macs.mjs");
let world: string;

function run(dir: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, "--dir", dir, "--port", "0"], {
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

  test("a temp folder outside the world is refused before tsx loads (nothing in it, no tsx cache)", () => {
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "so-e2e-tmp-")));
    try {
      const out = run(join(world, "mac"), { TMPDIR: elsewhere });
      expect(out.status).toBe(2);
      expect(readdirSync(elsewhere)).toEqual([]);
      expect(existsSync(join(world, "mac"))).toBe(false);
    } finally { rmSync(elsewhere, { recursive: true, force: true }); }
  });

  test("the fixture itself refuses to run unless the plain-JS entry checked the world first", () => {
    const out = spawnSync(process.execPath, ["--import", "tsx", join(repo, "scripts/companion-e2e-mac.mts"), "--port", "0"], {
      cwd: repo, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: { PATH: process.env["PATH"] ?? "", HOME: join(world, "home") },
    });
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/refused: start it with node scripts\/companion-e2e-mac\.mjs/);
  });

  test("the launcher refuses a TMPDIR inside the home before it writes anything", () => {
    const home = join(world, "home");
    const temp = join(home, "tmp");
    mkdirSync(temp);
    const out = spawnSync(process.execPath, [launcher, "--out", join(world, "out")], {
      cwd: repo, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: { PATH: process.env["PATH"] ?? "", HOME: home, TMPDIR: temp },
    });
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/refused: the temp folder/);
    expect(readdirSync(temp)).toEqual([]);
  });
});
