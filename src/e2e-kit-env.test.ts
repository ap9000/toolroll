import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStamp, checkedEnv, ownRoot, refusePort4180, spawnOwned, until } from "../scripts/e2e-kit.mjs";
import { isolatedEnvironment } from "../scripts/isolated-env.mjs";

// Every child a journey starts gets its environment checked right before it starts (scripts/e2e-kit.mjs checkedEnv):
// world.cli, world.start, spawnOwned and the kit's synchronous calls all go through it. A file of its own: registering
// a world root turns the check on for the rest of this process.

const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-kit-env-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const root = join(dir, "world");
mkdirSync(root);
const world = isolatedEnvironment({ root, outer: process.env });
ownRoot(root);

describe("checkedEnv", () => {
  it("passes a world's own environment and overrides that stay inside it", () => {
    expect(checkedEnv(world.env, { NODE_OPTIONS: "", TOOLROLL_MATE_TRACE: "1" })["HOME"]).toBe(world.env.HOME);
  });

  it("refuses a child whose HOME, PATH or XDG folder an override points outside its world", () => {
    expect(() => checkedEnv(world.env, { HOME: "/Users/someone" })).toThrow(/outside every world/);
    expect(() => checkedEnv(world.env, { PATH: `/usr/local/bin:${world.env.PATH}` })).toThrow(/PATH entry/);
    expect(() => checkedEnv(world.env, { XDG_CONFIG_HOME: join(dir, "elsewhere") })).toThrow(/XDG_CONFIG_HOME/);
  });

  it("refuses the person's environment spread over a world's (the 2026-11-14 shape)", () => {
    expect(() => checkedEnv({ ...world.env, PATH: process.env["PATH"] })).toThrow();
    expect(() => checkedEnv({ ...world.env, HOME: dir })).toThrow(/outside every world/);
  });

  it("refuses an override that restores a credential or a startup hook, and a name nothing gave on purpose", () => {
    for (const name of ["GH_TOKEN", "ANTHROPIC_API_KEY", "AWS_ACCESS_KEY_ID", "BASH_ENV", "ENV", "PYTHONSTARTUP", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"]) {
      expect(() => checkedEnv(world.env, { [name]: "x" }), name).toThrow(new RegExp(name));
    }
    for (const store of [undefined, "keychain"]) {
      expect(() => checkedEnv(world.env, { TOOLROLL_SECRET_STORE: store })).toThrow(/TOOLROLL_SECRET_STORE/);
    }
    expect(() => checkedEnv(world.env, { NODE_OPTIONS: "--require /x.js" })).toThrow(/NODE_OPTIONS/);
    expect(() => checkedEnv(world.env, { ZDOTDIR: join(dir, "elsewhere") })).toThrow(/ZDOTDIR/);
    expect(() => checkedEnv({ ...world.env, STRAY_NAME: "1" })).toThrow(/STRAY_NAME isn't a name this child may get/);
    expect(checkedEnv(world.env, { STRAY_NAME: "1" })["STRAY_NAME"]).toBe("1");
  });

  it("is what spawnOwned runs: a bad environment never starts", () => {
    expect(() => spawnOwned("bad", "/bin/sh", ["-c", "true"], { env: { ...world.env, HOME: "/" }, stdio: "ignore" })).toThrow(/outside every world/);
  });
});

describe("a wait that runs out", () => {
  it("says all it saw on one line, as a report shows only the first line of an error", async () => {
    const seen = () => "Get to your first result\n\n  Couldn't check Claude Code\n";
    await expect(until("the lead line", () => false, { timeoutMs: 20, seen })).rejects.toThrow(/^Timed out after 0 s waiting for the lead line — saw: Get to your first result \| Couldn't check Claude Code$/);
  });
});

describe("buildStamp", () => {
  it("changes when Toolroll is built again, and not when its files are only read", () => {
    const dist = mkdtempSync(join(tmpdir(), "so-dist-"));
    try {
      mkdirSync(join(dist, "browser"));
      writeFileSync(join(dist, "bin.js"), "one");
      const before = buildStamp(dist);
      readFileSync(join(dist, "bin.js"));
      expect(buildStamp(dist)).toBe(before);
      rmSync(join(dist, "browser"), { recursive: true });
      expect(buildStamp(dist)).not.toBe(before);
      mkdirSync(join(dist, "browser"));
      expect(buildStamp(dist)).not.toBe(before);
    } finally { rmSync(dist, { recursive: true, force: true }); }
  });
});

describe("port 4180", () => {
  it("is refused outright in a synthetic run's arguments, as a flag or inside a shell command", () => {
    expect(() => refusePort4180(["up", "--port", "4180"])).toThrow(/4180/);
    expect(() => refusePort4180(["-c", "cd x && exec toolroll --port 4180"])).toThrow(/4180/);
    expect(refusePort4180(["up", "--port", "4841"])).toEqual(["up", "--port", "4841"]);
  });
});
