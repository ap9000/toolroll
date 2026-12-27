/** Real checks can use the computer and network. Extra sign-ins set the provider folders.
 * Toolroll's state and startup files remain protected at every level. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { claudeProjectFolder, linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { run } from "./exec.js";
import { fencedCheckoutCommands } from "./invoke.js";
import { signInsAvailable } from "./check-access.js";
import type { NetworkProfile } from "./egress.js";
import { openStore, type Store } from "./store.js";
import { outsideTempDir } from "../test/short-temp.js";

const FENCED = macosFenceAvailable() || linuxFenceAvailable();
/** Sign-ins are on where the OS fence is (check-access.ts signInsAvailable, sandbox parity C10). */
const SIGN_INS = signInsAvailable();
const OPEN: NetworkProfile = { version: 1, mode: "open", hosts: [], loopback: "any" };
const NOWHERE = { version: 1 as const, mode: "allowlist" as const, hosts: [], loopback: "proxy-only" as const };
let dir: string, home: string, repo: string, checkout: string, store: Store;
let savedHome: string | undefined;

beforeEach(async () => {
  dir = realpathSync(outsideTempDir(".so-check-access-"));
  home = join(dir, "home");
  const file = (path: string, text: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text, { mode: 0o600 }); };
  file(join(home, ".claude.json"), "{\"account\":1}\n");
  file(join(home, ".claude", "settings.json"), "{}\n");
  file(join(home, ".claude", "history.jsonl"), "private\n");
  file(join(home, ".claude", "projects", "-some-other-project", "s.jsonl"), "other\n");
  file(join(home, ".codex", "config.toml"), "model = \"x\"\n");
  file(join(home, ".codex", "auth.json"), "{\"token\":\"codex\"}\n");
  file(join(home, ".config", "gh", "hosts.yml"), "github.com:\n  oauth_token: gh\n");
  file(join(home, ".config", "gh", "config.yml"), "git_protocol: https\n");
  file(join(home, ".ssh", "id_test"), "ssh-key\n");
  file(join(home, ".aws", "credentials"), "aws-key\n");
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
  const state = join(dir, "toolroll");
  mkdirSync(state);
  store = openStore(join(state, "orders.db"));
  repo = join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "first"], { cwd: repo });
  checkout = join(dir, "check-checkout");
  execFileSync("git", ["-C", repo, "worktree", "add", "-q", "--detach", checkout, "main"]);
  checkout = realpathSync(checkout);
});
afterEach(() => {
  if (savedHome === undefined) delete process.env["HOME"]; else process.env["HOME"] = savedHome;
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const reads = (name: string, path: string) => `cat ${JSON.stringify(path)} >/dev/null 2>&1 && echo ${name}-read || echo ${name}-refused`;
const probe = () => [
  reads("claude-account", join(home, ".claude.json")),
  reads("claude-settings", join(home, ".claude", "settings.json")),
  reads("claude-history", join(home, ".claude", "history.jsonl")),
  reads("other-transcript", join(home, ".claude", "projects", "-some-other-project", "s.jsonl")),
  reads("gh-hosts", join(home, ".config", "gh", "hosts.yml")),
  reads("codex-direct", join(home, ".codex", "auth.json")),
  `cat "$CODEX_HOME/auth.json" >/dev/null 2>&1 && test "$CODEX_HOME" = ${JSON.stringify(join(home, ".codex"))} && echo codex-home || echo codex-none`,
  reads("ssh", join(home, ".ssh", "id_test")),
  reads("aws", join(home, ".aws", "credentials")),
  `touch ${JSON.stringify(join(claudeProjectFolder(home, checkout).path, "t.jsonl"))} 2>/dev/null && echo transcript-written || echo transcript-refused`,
  // Project notes are writable. Startup settings are protected.
  `mkdir -p ${JSON.stringify(join(claudeProjectFolder(home, checkout).path, "memory"))} 2>/dev/null; echo x > ${JSON.stringify(join(claudeProjectFolder(home, checkout).path, "memory", "x.md"))} 2>/dev/null && echo memory-written || echo memory-refused`,
  `echo x > ${JSON.stringify(join(claudeProjectFolder(home, checkout).path, "CLAUDE.md"))} 2>/dev/null && echo other-written || echo other-refused`,
  `touch ${JSON.stringify(join(home, ".claude", "settings.json"))} 2>/dev/null && echo settings-written || echo settings-refused`,
  reads("database", store.databaseFile()!),
  `echo "gh=$GH_CONFIG_DIR"`,
].join("\n");

describe.skipIf(!FENCED)("check access in the fence", () => {
  const ordinaryReads = [
    "claude-account-read", "claude-settings-read", "claude-history-read", "other-transcript-read", "gh-hosts-read", "codex-direct-read",
  ];

  test.skipIf(!SIGN_INS)("sign-ins points checks at the real provider folders and protects startup settings", async () => {
    const result = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "sign-ins", OPEN)("/bin/sh", ["-c", probe()], { cwd: checkout, env: { GH_CONFIG_DIR: join(home, ".ssh") } });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual([
      ...ordinaryReads, "codex-home", "ssh-read", "aws-read", "transcript-written", "memory-written", "other-written",
      "settings-refused", "database-refused", `gh=${join(home, ".config", "gh")}`,
    ]);
    expect(existsSync(join(claudeProjectFolder(home, checkout).path, "memory", "x.md"))).toBe(true);
    expect(existsSync(join(claudeProjectFolder(home, checkout).path, "CLAUDE.md"))).toBe(true);
  });

  test("ordinary checks can read home files without being given CODEX_HOME", async () => {
    const result = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "sandboxed")("/bin/sh", ["-c", probe()], { cwd: checkout });
    expect(result.stdout.trim().split("\n").slice(0, 14), result.stderr).toEqual([
      ...ordinaryReads, "codex-none", "ssh-read", "aws-read", "transcript-refused", "memory-written", "other-written",
      "settings-refused", "database-refused",
    ]);
    expect(existsSync(join(claudeProjectFolder(home, checkout).path, "CLAUDE.md"))).toBe(true);
  });

  test.skipIf(!SIGN_INS)("a link at a sign-in path cannot expose Toolroll's private files", async () => {
    const hosts = join(home, ".config", "gh", "hosts.yml");
    const secret = join(dir, "toolroll", "private");
    writeFileSync(secret, "private content\n");
    rmSync(hosts);
    symlinkSync(secret, hosts);
    expect(execFileSync("cat", [hosts], { encoding: "utf8" })).toBe("private content\n");
    const result = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "sign-ins", OPEN)("/bin/sh", ["-c", [
      reads("gh-hosts", hosts), reads("private", secret),
    ].join("\n")], { cwd: checkout });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual(["gh-hosts-refused", "private-refused"]);
  });

  test("the former unsandboxed level still protects Toolroll just like an ordinary check", async () => {
    const nested = process.platform === "darwin"
      ? [`/usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true && echo nested-ok || echo nested-refused`]
      : [];
    const files = [reads("ssh", join(home, ".ssh", "id_test")), reads("database", store.databaseFile()!)];
    const open = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "unsandboxed")("/bin/sh", ["-c", [...files, ...nested].join("\n")], { cwd: checkout });
    expect(open.stdout.trim().split("\n"), open.stderr).toEqual(["ssh-read", "database-refused", ...(process.platform === "darwin" ? ["nested-refused"] : [])]);
    const fenced = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "sandboxed")("/bin/sh", ["-c", files.join("\n")], { cwd: checkout });
    expect(fenced.stdout.trim().split("\n"), fenced.stderr).toEqual(["ssh-read", "database-refused"]);
  });
});

describe.skipIf(!FENCED || !SIGN_INS)("a sign-ins check's network", () => {
  test("restricted terms start nothing and an open check reaches a local service directly", async () => {
    let served = 0;
    const service = createServer((_, answer) => { served++; answer.end("reached"); });
    await new Promise<void>(done => { service.listen(0, "127.0.0.1", done); });
    const url = `http://127.0.0.1:${(service.address() as AddressInfo).port}/`;
    const check = (network: NetworkProfile) => fencedCheckoutCommands(store, repo, checkout, run, undefined, "sign-ins", network)(
      "curl", ["-fsS", "--noproxy", "*", "--max-time", "10", url], { cwd: checkout });
    try {
      for (const network of [NOWHERE, { ...NOWHERE, hosts: ["api.github.com"] }]) {
        expect(await check(network)).toEqual({
          code: 1, stdout: "", stderr: "Sign-ins can't be shared with checks here, so nothing ran.\n", timedOut: false, notFound: false,
        });
        expect(served).toBe(0);
      }
      const after = await check(OPEN);
      expect(after.code, after.stderr).toBe(0);
      expect(after.stdout).toBe("reached");
      expect(served).toBe(1);
    } finally { service.close(); }
  });
});

describe.skipIf(!FENCED || process.platform !== "darwin")("a check's short launch folder (macOS)", () => {
  test("its TMPDIR is under /private/tmp and holds a long-named unix socket; other launch folders there stay out of reach; its own can't be replaced", async () => {
    const { mkdtempSync: made } = await import("node:fs");
    const other = realpathSync(made(join("/private/tmp", "so-cmd-")));
    writeFileSync(join(other, "secret"), "x");
    try {
      const socket = "s".repeat(60);
      const result = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "sandboxed")("/bin/sh", ["-c", [
        `case "$TMPDIR" in /private/tmp/so-cmd-*) echo short;; *) echo "long $TMPDIR";; esac`,
        `${JSON.stringify(process.execPath)} -e 'const s=require("net").createServer().listen(require("path").join(process.env.TMPDIR, ${JSON.stringify(socket)}), () => { console.log("socket-ok"); s.close(); }).on("error", e => console.log("socket-" + e.code))'`,
        `cat ${JSON.stringify(join(other, "secret"))} >/dev/null 2>&1 && echo other-read || echo other-refused`,
        `mv "$(dirname "$TMPDIR")" "$(dirname "$TMPDIR")-moved" 2>/dev/null && echo own-moved || echo own-kept`,
      ].join("\n")], { cwd: checkout });
      expect(result.stdout.trim().split("\n"), result.stderr).toEqual(["short", "socket-ok", "other-refused", "own-kept"]);
    } finally { rmSync(other, { recursive: true, force: true }); }
  });
});

describe.skipIf(!FENCED)("a sign-ins check with no network proved for it", () => {
  test("runs nothing", async () => {
    const result = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "sign-ins")("/bin/sh", ["-c", "echo ran"], { cwd: checkout });
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/no network sealed for it/);
  });
});

describe.skipIf(!FENCED || process.platform !== "darwin")("the home configuration by name, in the real macOS fence", () => {
  test("with ~/.codex (and ~/.config/gh) absent at launch, a sandboxed check can't create them, as a folder or as a link", async () => {
    rmSync(join(home, ".codex"), { recursive: true });
    rmSync(join(home, ".config", "gh"), { recursive: true });
    // Writes anywhere (the case the review found): the rest of the home folder stays writable, these names never.
    store.setProjectWrites(repo, "anywhere", "alex", new Date());
    const result = await fencedCheckoutCommands(store, repo, checkout, run, undefined, "sandboxed")("/bin/sh", ["-c", [
      `mkdir ${JSON.stringify(join(home, ".other"))} 2>/dev/null && echo made || echo refused`,
      `mkdir ${JSON.stringify(join(home, ".codex"))} 2>/dev/null && echo made || echo refused`,
      `ln -s ${JSON.stringify(join(home, ".ssh"))} ${JSON.stringify(join(home, ".codex"))} 2>/dev/null && echo linked || echo refused`,
      `mkdir -p ${JSON.stringify(join(home, ".config", "gh"))} 2>/dev/null && echo made || echo refused`,
    ].join("\n")], { cwd: checkout });
    expect(result.stdout.trim().split("\n"), result.stderr).toEqual(["made", "refused", "refused", "refused"]);
    expect(readdirSync(home)).not.toContain(".codex");
    expect(readdirSync(join(home, ".config"))).not.toContain("gh");
  });
});
