/**
 * The deploy check's rehearsal (scripts/deploy-check.mjs, docs/plans/release-from-main.md part C): its rules, and on a
 * Mac the real thing — the Seatbelt fence refusing the network and writes outside the throwaway folder, and the built
 * candidate upgrading and serving a copy of a database where a backup is due, webhooks, a Telegram bot and a phone
 * notification wait, then every process stopped and the copy gone.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { buildInFence, fenced, fenceProfile, freePort, migrationProblem, rehearse, SECRET_FOLDERS, stopGroup } from "../scripts/deploy-check.mjs";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { PassThrough } from "node:stream";
import { INSIDE_FENCE } from "../test/inside-fence.js";
import { openStore } from "./store.js";

const REAL_MAC = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && !INSIDE_FENCE;
const table = (name: string, count: number, hash: string) => ({ name, columns: ["id"], count, hash });

/** Stand-in Rust inputs outside the throwaway world, shared by the profile and real Seatbelt cases. */
function buildFixture() {
  const box = realpathSync(mkdtempSync(join(tmpdir(), "so-build-fence-")));
  const checkout = join(box, "checkout"), home = join(box, "home"), root = join(box, "copy");
  const copy = join(root, "orders.db"), pin = join(checkout, "tui/rust-toolchain.toml");
  const name = `1.90.0-${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`;
  const outer = { RUSTUP_HOME: join(home, "rustup"), CARGO_HOME: join(home, "cargo") };
  const toolchain = join(outer.RUSTUP_HOME, "toolchains", name), registry = join(outer.CARGO_HOME, "registry");
  const developer = join(box, "CommandLineTools"), engine = `dist/engine/darwin-${process.arch}/toolroll-engine`;
  for (const dir of [root, join(checkout, "tui"), join(toolchain, "bin"), registry, join(developer, "usr/bin"), join(developer, "SDKs/MacOSX.sdk"), join(home, ".ssh")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(copy, "");
  writeFileSync(pin, '[toolchain]\nchannel = "1.90.0"\n');
  for (const tool of ["cargo", "rustc"]) writeFileSync(join(toolchain, "bin", tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(registry, "crate"), "cached");
  writeFileSync(join(outer.CARGO_HOME, "credentials.toml"), "private");
  writeFileSync(join(home, ".ssh/key"), "private");
  const io = { platform: "darwin" as const, home, outer, clt: developer };
  return { box, checkout, home, root, copy, pin, engine, name, io, rust: { toolchain, registry, developer } };
}

describe("offline deploy build", () => {
  test("only the build reads the pinned toolchain, registry and Command Line Tools, with no more writes or network", () => {
    const f = buildFixture();
    const { root, checkout, home, rust } = f;
    const { toolchain, registry, developer } = rust;
    const base = { root, checkout, home };
    for (const options of [base, { ...base, port: 41234 }]) {
      expect(fenceProfile({ ...options, rust })).toBe(fenceProfile(options));
      for (const dir of Object.values(rust)) expect(fenceProfile(options)).not.toContain(dir);
    }
    const wide = fenceProfile({ ...base, root: home, build: true, rust });
    expect(wide).toContain(`(deny file-read-data (require-all (subpath "${f.io.outer.CARGO_HOME}") (require-not (subpath "${registry}"))))`);
    const world = join(root, "build-world");
    const spawnSync = (_command: string, _args: string[], { env }: { env: Record<string, string> }) => {
      const profile = readFileSync(join(root, "build-fence.sb"), "utf8");
      const extra = [toolchain, registry, developer].map(dir => ` (subpath "${dir}")`).join("");
      const ordinary = fenceProfile({ ...base, build: true });
      expect(profile).toBe(ordinary.replace(' (literal "/")', extra + ' (literal "/")'));
      expect(profile).not.toContain(`(subpath "${f.io.outer.CARGO_HOME}")`);
      expect(profile.indexOf(extra)).toBeLessThan(profile.indexOf("(deny file-read*"));
      expect(env["PATH"]!.split(":")).toEqual([join(toolchain, "bin"), join(developer, "usr/bin"), join(world, "bin"), join(world, "tools")]);
      expect(env).toMatchObject({ TOOLROLL_DEPLOY_TOOLCHAIN: toolchain, CARGO_HOME: join(world, "cargo"),
        CARGO_TARGET_DIR: join(world, "target"), CARGO_NET_OFFLINE: "true", DEVELOPER_DIR: developer, SDKROOT: join(developer, "SDKs/MacOSX.sdk") });
      expect(realpathSync(join(env["CARGO_HOME"]!, "registry"))).toBe(registry);
      expect(readdirSync(env["CARGO_HOME"]!)).toEqual(["registry"]);
      mkdirSync(env["CARGO_TARGET_DIR"]!);
      mkdirSync(join(checkout, f.engine, ".."), { recursive: true });
      writeFileSync(join(checkout, f.engine), "built");
      return { status: 0 };
    };
    expect(buildInFence(f, { ...f.io, spawnSync })).toEqual({ ok: true });
    expect(existsSync(world)).toBe(false);
    expect(readFileSync(join(registry, "crate"), "utf8")).toBe("cached");
  });

  test("the channel must be an exact numeric version before it can name a folder", () => {
    const f = buildFixture();
    for (const channel of ["../.ssh", "stable", "1.90", "1.90.0/../../secret", "1.90.0-beta"]) {
      writeFileSync(f.pin, `[toolchain]\nchannel = "${channel}"\n`);
      expect(buildInFence(f, { ...f.io, spawnSync: () => ({ status: 0 }) })).toMatchObject({ ok: false, why: expect.stringMatching(/channel.*exact version/) });
    }
  });

  test("missing offline inputs say how to install them", () => {
    const f = buildFixture();
    const io = { ...f.io, spawnSync: () => ({ status: 101, stderr: "error: failed to download a crate\nattempting to make an HTTP request, but --offline was specified" }) };
    expect(buildInFence(f, io)).toEqual({ ok: false, why: "Run `cd tui && cargo fetch --locked` to download the crates missing from the offline registry." });
    for (const [dir, why] of [
      [f.rust.developer, "Run `xcode-select --install` to install the missing Command Line Tools."],
      [f.rust.registry, "Run `cd tui && cargo fetch --locked` to populate the missing Cargo registry."],
      [f.rust.toolchain, `Run \`rustup toolchain install ${f.name}\` to install the missing Rust toolchain.`],
    ] as const) {
      rmSync(dir, { recursive: true });
      expect(buildInFence(f, io)).toEqual({ ok: false, why });
    }
  });

  test("a registry link cannot grant access to the cargo home", () => {
    const f = buildFixture();
    rmSync(f.rust.registry, { recursive: true });
    symlinkSync(f.io.outer.CARGO_HOME, f.rust.registry);
    expect(buildInFence(f, { ...f.io, spawnSync: () => ({ status: 0 }) })).toMatchObject({ ok: false, why: expect.stringMatching(/registry/) });
  });

  test.each(["missing", "symlink"])("exit zero with a %s host engine still fails", kind => {
    const f = buildFixture();
    if (kind === "symlink") {
      mkdirSync(join(f.checkout, f.engine, ".."), { recursive: true });
      symlinkSync(f.pin, join(f.checkout, f.engine));
    }
    expect(buildInFence(f, { ...f.io, spawnSync: () => ({ status: 0 }) })).toMatchObject({
      ok: false, why: expect.stringContaining(`the build left no engine at ${f.engine}`),
    });
  });
});

describe("deploy check rules", () => {
  test("the upgraded copy keeps history: same schema keeps every row, a new one changes history only by the update rules", () => {
    const ok = { from: 184, to: 185, wanted: 185, changed: [], integrity: "ok", foreign: 0 };
    expect(migrationProblem(ok, { before: [table("task", 2, "a")], after: [table("task", 2, "b")] })).toBeNull();
    for (const [result, why] of [
      [null, /didn't report/],
      [{ ...ok, to: 184 }, /schema 184, not the candidate's 185/],
      [{ ...ok, integrity: "corrupt" }, /integrity/],
      [{ ...ok, foreign: 1 }, /foreign-key/],
      [{ ...ok, changed: ["task"] }, /history changed: task/],
    ] as const) expect(migrationProblem(result, { before: [], after: [] })).toMatch(why);
    const same = { ...ok, from: 185 };
    expect(migrationProblem(same, { before: [table("task", 2, "a")], after: [table("task", 2, "a")] })).toBeNull();
    expect(migrationProblem(same, { before: [table("task", 2, "a")], after: [table("task", 1, "c")] })).toMatch(/changed rows of task/);
  });

  test("the fence: reads denied by default, writes only in the throwaway folder, the rehearsal's own port alone; macOS only", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "so-fence-")));
    const profile = fenceProfile({ root, home: "/Users/sam", port: 41234 });
    expect(profile).toContain("(deny file-read-data)");
    expect(profile).toContain(`(allow file-read-data (subpath "${root}")`);
    expect(profile).not.toMatch(/subpath "\/Users\/sam"\)/);
    expect(profile).toContain("(deny network*)");
    expect(profile).toContain(`(allow network-outbound (remote ip "localhost:41234"))`);
    expect(profile).not.toContain(`localhost:*`);
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain(`(allow file-write* (subpath "${root}")`);
    for (const folder of [".toolroll", ".ssh", "Library/Keychains"]) expect(SECRET_FOLDERS).toContain(folder);
    expect(profile).toContain(`(subpath "/Users/sam/.toolroll")`);
    // No port: no network at all; a build may write into its checkout's dist alone.
    const quiet = fenceProfile({ root, home: "/Users/sam", checkout: root, build: true });
    expect(quiet).not.toContain("localhost");
    expect(quiet).toContain(`(allow file-write* (subpath "${root}") (subpath "${join(root, "dist")}")`);
    expect(fenced("darwin", "/f.sb", ["node", "x"])).toEqual(["/usr/bin/sandbox-exec", "-f", "/f.sb", "node", "x"]);
    expect(fenced("linux", "/f.sb", ["node"])).toBeNull();
  });

  test("stopping a process group: TERM, then KILL, proven gone; a group that won't go is said", async () => {
    const signals: (string | number)[] = [];
    let alive = true;
    const kill = (_pid: number, signal: string | number) => { signals.push(signal); if (signal === "SIGKILL") alive = false; if (signal === 0 && !alive) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return true; };
    expect(await stopGroup(42, { kill, waitMs: 300, sleep: async () => {} })).toBeNull();
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
    const stubborn = (_pid: number, _signal: string | number) => true;
    expect(await stopGroup(42, { kill: stubborn, waitMs: 100, sleep: async () => {} })).toMatch(/still running after SIGKILL/);
  });
});

describe("the rehearsal fails closed", () => {
  /** A copy and stand-ins for every candidate process (the platform says macOS, so the fence is written, never run). */
  function standIns(options: { stuck?: boolean; health?: number } = {}) {
    const copyDir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-deploy-check-unit-")));
    const copy = join(copyDir, "orders.db");
    openStore(copy).close();
    const signals: (string | number)[] = [];
    let port = 0;
    const io = {
      platform: "darwin" as const, home: copyDir, say: () => {},
      spawnSync: (_cmd: string, args: readonly string[]) => args.includes("task")
        ? { status: 0, stdout: JSON.stringify({ ok: true, tasks: [] }), stderr: "" }
        : { status: 0, stdout: `${JSON.stringify({ from: 184, to: 184, wanted: 184, changed: [], integrity: "ok", foreign: 0 })}\n`, stderr: "" },
      spawn: (_cmd: string, args: readonly string[]) => {
        port = Number(args[args.indexOf("--port") + 1]);
        const child = Object.assign(new EventEmitter(), { pid: 999_999_9, stdout: new PassThrough(), stderr: new PassThrough() });
        queueMicrotask(() => child.stdout.write(`${JSON.stringify({ ok: true, command: "serve", port }, null, 2)}\n`));
        return child;
      },
      fetch: async (_url: string, init: { redirect?: string }) => { expect(init.redirect).toBe("manual"); return { status: options.health ?? 200 }; },
      kill: (_pid: number, signal: string | number) => { signals.push(signal); if (!options.stuck && signal !== 0) throw Object.assign(new Error("gone"), { code: "ESRCH" }); if (!options.stuck && signals.includes("SIGTERM")) throw Object.assign(new Error("gone"), { code: "ESRCH" }); return true; },
      sleep: async () => {},
    };
    return { copy, copyDir, io, signals };
  }

  test("a rehearsal whose console won't stop fails, saying so, even when everything else passed", async () => {
    const { copy, io } = standIns({ stuck: true });
    const outcome = await rehearse({ checkout: resolve(import.meta.dirname, ".."), copy }, io as never);
    expect(outcome).toMatchObject({ ok: false, step: "cleanup", why: expect.stringMatching(/still running after SIGKILL/) });
    expect(existsSync(copy)).toBe(false);
  });

  test("a redirect is no answer; a clean run leaves nothing behind", async () => {
    const redirected = standIns({ health: 302 });
    expect(await rehearse({ checkout: resolve(import.meta.dirname, ".."), copy: redirected.copy }, redirected.io as never)).toMatchObject({ ok: false, step: "health" });
    const clean = standIns();
    expect(await rehearse({ checkout: resolve(import.meta.dirname, ".."), copy: clean.copy }, clean.io as never)).toMatchObject({ ok: true });
    expect(readdirSync(clean.copyDir).filter(name => /^(world|.*\.sb|orders\.db.*)$/.test(name))).toEqual([]);
  });
});

describe.skipIf(!REAL_MAC)("deploy check on this Mac (sandbox-exec)", () => {
  test("a checkout inside a secret folder (the plane's release worktrees live under ~/.config) is still readable, its siblings are not", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "so-fence-home-")));
    const checkout = join(home, ".config", "standing-orders", "worktrees", "candidate");
    mkdirSync(join(checkout, "dist"), { recursive: true });
    writeFileSync(join(checkout, "dist", "store.js"), "export const ok = 1;\n");
    writeFileSync(join(home, ".config", "standing-orders", "orders.db"), "secret");
    // Its packages are links into the plane's shared dependency cache, also under ~/.config.
    const cached = join(home, ".config", "standing-orders", "deps", "h1", "node_modules", "pkg");
    mkdirSync(cached, { recursive: true });
    writeFileSync(join(cached, "index.js"), "module.exports = 1;\n");
    mkdirSync(join(checkout, "node_modules"));
    symlinkSync(cached, join(checkout, "node_modules", "pkg"));
    const box = join(home, "box");
    mkdirSync(box);
    const profile = join(box, "fence.sb");
    writeFileSync(profile, fenceProfile({ root: box, home, checkout }));
    // Node resolves a module by its metadata first (stat, realpath), then reads it: both must pass, as for any import.
    const read = (file: string) => spawnSync("/usr/bin/sandbox-exec", ["-f", profile, process.execPath, "-e", `require("node:fs").realpathSync(${JSON.stringify(file)}); require("node:fs").readFileSync(${JSON.stringify(file)})`], { encoding: "utf8" });
    expect(read(join(checkout, "dist", "store.js")).status).toBe(0);
    expect(read(join(checkout, "node_modules", "pkg", "index.js")).status).toBe(0);
    expect(read(join(home, ".config", "standing-orders", "orders.db")).status).not.toBe(0);

    // Simulate an outer Cargo home inside a location the profile already reads.
    const f = buildFixture();
    writeFileSync(profile, fenceProfile({ root: f.home, home: f.home, build: true, rust: f.rust }));
    expect(read(join(f.rust.registry, "crate")).status).toBe(0);
    expect(read(join(f.io.outer.CARGO_HOME, "credentials.toml")).status).not.toBe(0);
    expect(read(join(f.home, ".ssh/key")).status).not.toBe(0);
  });

  test("the fence refuses the network, other loopback ports, reads and writes outside; its own port and folder work", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "so-fence-real-")));
    const inside = join(root, "box");
    mkdirSync(inside);
    writeFileSync(join(root, "secret.txt"), "not yours");
    // A live console of the computer's own, on another loopback port.
    const other = createServer(socket => socket.end("live")).listen(0, "127.0.0.1");
    await new Promise<void>(done => other.once("listening", () => done()));
    const otherPort = (other.address() as { port: number }).port;
    const port = await freePort();
    writeFileSync(join(inside, "fence.sb"), fenceProfile({ root: inside, port }));
    const probe = `
      const fs = require("node:fs"), net = require("node:net");
      const out = {};
      try { fs.writeFileSync(${JSON.stringify(join(root, "outside.txt"))}, "x"); out.outside = "written"; } catch (e) { out.outside = e.code; }
      try { fs.readFileSync(${JSON.stringify(join(root, "secret.txt"))}); out.read = "read"; } catch (e) { out.read = e.code; }
      try { fs.writeFileSync(${JSON.stringify(join(inside, "inside.txt"))}, "x"); out.inside = "written"; } catch (e) { out.inside = e.code; }
      const tryConnect = (p, host) => new Promise(done => { const s = net.connect(p, host); s.on("connect", () => { s.destroy(); done("connected"); }); s.on("error", e => done(e.code)); });
      const server = net.createServer(s => { s.on("error", () => {}); s.end("hi"); }).listen(${port}, "127.0.0.1", async () => {
        out.own = await tryConnect(${port}, "127.0.0.1");
        out.otherPort = await tryConnect(${otherPort}, "127.0.0.1");
        out.network = await tryConnect(443, "1.1.1.1");
        server.close(); console.log(JSON.stringify(out));
      });
      server.on("error", e => { out.own = e.code; console.log(JSON.stringify(out)); });`;
    try {
      const ran = execFileSync("/usr/bin/sandbox-exec", ["-f", join(inside, "fence.sb"), process.execPath, "-e", probe], { encoding: "utf8", timeout: 30_000 });
      const out = JSON.parse(ran.trim().split("\n").at(-1)!);
      expect(out).toMatchObject({ outside: "EPERM", read: "EPERM", inside: "written", own: "connected" });
      expect(out.otherPort).not.toBe("connected");
      expect(out.network).not.toBe("connected");
    } finally { other.close(); }
  });

  test("the build runs inside the fence: it writes its output, and a build that writes outside its checkout fails", () => {
    const make = (script: string) => {
      const f = buildFixture();
      writeFileSync(join(f.checkout, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", scripts: { build: script } }));
      return f;
    };
    /** A build that must be stopped by the fence and by nothing else. What it prints is kept here: in a log, a refusal
     * that was asked for reads like a fault. */
    const refused = (f: ReturnType<typeof make>) => {
      let printed = "";
      const quiet = (command: string, args: string[], options: object) => {
        const ran = spawnSync(command, args, { ...options, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        printed = ran.stderr;
        return { ...ran, stderr: "" };
      };
      expect(buildInFence(f, { ...f.io, spawnSync: quiet })).toMatchObject({ ok: false, why: expect.stringContaining("the build exited") });
      expect(printed).toContain("EPERM");
    };
    const good = make("node build.cjs");
    writeFileSync(join(good.checkout, "build.cjs"), `
      const fs = require("node:fs"), path = require("node:path");
      for (const file of [process.env.TOOLROLL_DEPLOY_TOOLCHAIN + "/bin/cargo", process.env.CARGO_HOME + "/registry/crate"]) fs.readFileSync(file);
      for (const file of ${JSON.stringify([join(good.io.outer.CARGO_HOME, "credentials.toml"), join(good.home, ".ssh/key")])}) {
        try { fs.readFileSync(file); throw Error("read a secret"); } catch (e) { if (e.code !== "EPERM") throw e; }
      }
      try { fs.writeFileSync(process.env.CARGO_HOME + "/registry/crate", "x"); throw Error("wrote the registry"); } catch (e) { if (e.code !== "EPERM") throw e; }
      fs.mkdirSync(path.dirname("${good.engine}"), { recursive: true });
      fs.writeFileSync("${good.engine}", "engine");
      fs.writeFileSync("dist/out.txt", "built");
    `);
    expect(buildInFence(good, good.io)).toEqual({ ok: true });
    expect(existsSync(join(good.checkout, "dist", "out.txt"))).toBe(true);
    const bad = make(`node -e "require('fs').writeFileSync('../escaped.txt','x')"`);
    refused(bad);
    expect(existsSync(join(bad.box, "escaped.txt"))).toBe(false);
    // The check's own scripts run outside this fence after the build: it can neither change, add nor move them.
    for (const act of ["writeFileSync('scripts/deploy-check.mjs','x')", "writeFileSync('scripts/new.mjs','x')", "renameSync('scripts','moved')", "writeFileSync('src/lsof.ts','x')", "renameSync(process.cwd(),process.env.CARGO_TARGET_DIR)"]) {
      const changed = make(`node -e "require('fs').${act}"`);
      for (const folder of ["scripts", "src"]) mkdirSync(join(changed.checkout, folder), { recursive: true });
      writeFileSync(join(changed.checkout, "scripts", "deploy-check.mjs"), "approved");
      refused(changed);
      expect(readFileSync(join(changed.checkout, "scripts", "deploy-check.mjs"), "utf8")).toBe("approved");
      expect(existsSync(join(changed.checkout, "scripts", "new.mjs"))).toBe(false);
      expect(existsSync(join(changed.checkout, "src", "lsof.ts"))).toBe(false);
    }
  });

  test("the built candidate upgrades and serves a copy with everything due or waiting, then nothing of it is left", async () => {
    const checkout = resolve(import.meta.dirname, "..");
    expect(existsSync(join(checkout, "dist", "bin.js"))).toBe(true);
    const copyDir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-deploy-check-test-")));
    const copy = join(copyDir, "orders.db");
    const store = openStore(copy);
    const now = new Date("2026-11-25T09:00:00.000Z");
    store.setBackupSettings({ enabled: true, everyHours: 1, keep: 3, folder: null }, "alex", now);
    store.enqueueNotification({ dedupeKey: "release:0.9.119", kind: "attempts-exhausted", pushClass: "attention", subject: "A release waits for you", body: "Release 0.9.119" }, now);
    store.close();
    writeFileSync(join(copyDir, "slack-webhook"), "https://hooks.slack.com/services/T000/B000/xxxx\n", { mode: 0o600 });
    writeFileSync(join(copyDir, "telegram-token"), "123456:ABCDEF\n", { mode: 0o600 });
    const said: string[] = [];
    const outcome = await rehearse({ checkout, copy }, { say: (line: string) => said.push(line) });
    expect(outcome, [JSON.stringify(outcome), ...said].join("\n")).toMatchObject({ ok: true });
    expect(said.some(line => /still running/.test(line))).toBe(false);
    // The copy and the throwaway computer are gone; no console of it is left running.
    expect(existsSync(copy)).toBe(false);
    expect(readdirSync(copyDir)).not.toContain("world");
    const left = spawnSync("/bin/ps", ["-axww", "-o", "command="], { encoding: "utf8" }).stdout.split("\n").filter(line => line.includes(copyDir));
    expect(left).toEqual([]);
  }, 120_000);
});
