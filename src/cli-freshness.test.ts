import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { classifyCliInstall, installIdentity, isAutoUpdateSafe, loadModelRequirements, maintenanceEnv, modelRequirements, updateWindowReady, type CliTool } from "./cli-freshness.js";
import { checkModels, modelOptions, modelWatchPass, runtimeStates, setWatch, updateRuntime, watchState, type CatalogSeams } from "./model-catalog.js";
import { runModelsCommand } from "./models-cli.js";
import { openStore } from "./store.js";

let home: string;
const now = new Date("2027-01-01T00:00:00Z");
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "cli-check-"))); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function executable(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return path;
}
function link(tool: CliTool, target: string, bin = ".local/bin") {
  const launcher = join(home, bin, tool);
  mkdirSync(dirname(launcher), { recursive: true });
  symlinkSync(executable(join(home, target)), launcher);
  return launcher;
}

test("native launchers require matching layout, version and self-update capability", () => {
  const launcher = link("claude", ".local/share/claude/versions/2.1.353");
  expect(classifyCliInstall("claude", launcher, "2.1.353", home)).toMatchObject({ method: "claude-native", command: ["claude", "update"] });
  expect(classifyCliInstall("claude", launcher, "2.1.354", home).method).toBe("unknown");
  const codex = link("codex", ".codex/packages/standalone/1.2.0/bin/codex");
  expect(classifyCliInstall("codex", codex, "1.2.0", home).command).toBeNull();
  expect(classifyCliInstall("codex", codex, "1.2.0", home, true).command).toEqual(["codex", "update"]);
  expect(classifyCliInstall("claude", executable(join(home, "bin/claude")), "2.1.353", home).command).toBeNull();
  chmodSync(dirname(launcher), 0o500);
  try { expect(classifyCliInstall("claude", launcher, "2.1.353", home)).toMatchObject({ writable: false, command: null }); }
  finally { chmodSync(dirname(launcher), 0o700); }
});

test.each([
  ["claude", "Caskroom/claude-code/2.1.3/claude", "cask", "brew upgrade --cask claude-code"],
  ["codex", "Cellar/codex/1.2.3/bin/codex", "formula", "brew upgrade --formula codex"],
  ["claude", "Cellar/unrelated/1/bin/claude", "unknown", null],
  ["codex", ".volta/tools/image/node/node_modules/@openai/codex/bin/codex", "volta", null],
  ["codex", ".local/share/mise/installs/codex/1/bin/codex", "mise", null],
  ["pi", ".nix-profile/bin/pi", "nix", null],
  ["codex", "Codex.app/Contents/Resources/codex", "bundled", null],
  ["opencode", "lib/node_modules/@opencode/cli/bin/opencode", "npm", "npm install -g @opencode/cli@latest"],
  ["pi", "lib/node_modules/unrelated/bin/pi", "unknown", null],
] as const)("recognizes the owning manager behind %s at %s", (tool, target, method, command) => {
  const install = classifyCliInstall(tool, link(tool, target, "bin"), "1.2.3", home);
  expect(install.method).toBe(method);
  expect(install.command?.join(" ") ?? null).toBe(command);
});

test("admission checks the whole chain again, rejects changed or writable paths, and enforces a day after failure", () => {
  const launcher = link("claude", ".local/share/claude/versions/2.1.353");
  const install = classifyCliInstall("claude", launcher, "2.1.353", home);
  const firstSeenMs = now.getTime() - 86_400_000;
  expect(updateWindowReady(now.getTime(), firstSeenMs, firstSeenMs)).toBe(true);
  expect(updateWindowReady(now.getTime(), firstSeenMs, firstSeenMs + 1)).toBe(false);
  expect(updateWindowReady(now.getTime(), firstSeenMs + 1, null)).toBe(false);
  const policy = { approved: true, policyCurrent: true, exactTarget: true, managedRoot: true, firstSeenMs, guardReady: true, pinned: false, verifiedIdentity: installIdentity(install),
    installed: "2.1.353", target: "2.1.354", nowMs: now.getTime(), lastFailureMs: now.getTime() - 86_400_000 };
  // Some runners have a writable ancestor of the test home. That must always fail closed.
  expect(isAutoUpdateSafe(install, policy)).toBe(policy.verifiedIdentity !== null);
  for (const change of [{ lastFailureMs: policy.lastFailureMs + 1 }, { pinned: true }, { approved: false },
    { guardReady: false }, { policyCurrent: false }, { exactTarget: false }, { managedRoot: false }, { target: "3.0.0" }, { target: "2.1.354-beta" }, { verifiedIdentity: "wrong" }]) {
    expect(isAutoUpdateSafe(install, { ...policy, ...change })).toBe(false);
  }
  chmodSync(dirname(launcher), 0o777);
  expect(installIdentity(install)).toBeNull();
  expect(isAutoUpdateSafe(install, policy)).toBe(false);
  chmodSync(dirname(launcher), 0o700);
  writeFileSync(install.real, "replacement");
  expect(isAutoUpdateSafe(install, policy)).toBe(false);
  expect(Object.keys(maintenanceEnv("/bin", home)).sort()).toEqual(["CI", "HOME", "LANG", "PATH", "npm_config_ignore_scripts", "npm_config_userconfig"]);
});

test("listing is advisory even on an older CLI, only an explicit execution floor blocks", () => {
  const id = "claude-opus-5-6";
  expect(modelRequirements("claude", id, "2.1.353", null, false)).toMatchObject({ blocked: false, state: "listing-advisory" });
  expect(modelRequirements("claude", id, "2.1.353", null, true).state).toBe("reported");
  expect(modelRequirements("claude", id, null, null, false).blocked).toBe(false);
  const entry = { tool: "claude", id, name: "Test", listedFrom: null, runsFrom: "2.1.354" };
  const rules = loadModelRequirements({ schema: 1, models: [entry] });
  for (const [latest, state] of [[null, "check-channel"], ["2.1.353", "channel-behind"], ["2.1.354", "update-required"]] as const) {
    expect(modelRequirements("claude", id, "2.1.353", latest, true, rules)).toMatchObject({ blocked: true, state });
  }
  expect(modelRequirements("claude", id, "2.1.354", null, true, rules).blocked).toBe(false);
  for (const models of [[entry, entry], [{ ...entry, command: "install" }], [{ ...entry, runsFrom: "latest" }]]) {
    expect(() => loadModelRequirements({ schema: 1, models })).toThrow();
  }
});

test("default watch only observes installed CLIs, uses the right feeds and retains all six across reopening", async () => {
  link("claude", ".local/share/claude/versions/2.1.353");
  link("codex", "Caskroom/codex/1.0.0/codex");
  link("gemini", "Cellar/gemini-cli/1.0.0/gemini");
  for (const tool of ["agy", "opencode", "pi"] as const) link(tool, "bin/" + tool);
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude/settings.json"), '{"autoUpdatesChannel":"stable"}');
  const file = join(home, "orders.db");
  let store = openStore(file);
  const probes: string[] = [], urls: string[] = [];
  const seams: CatalogSeams = {
    home, path: join(home, ".local/bin"),
    runner: async (cmd, args) => {
      probes.push(args.join(" "));
      return { code: 0, stdout: cmd.endsWith("/claude") ? "2.1.353 (Claude Code)" : "1.0.0", stderr: "" };
    },
    fetcher: async input => {
      const url = String(input);
      urls.push(url);
      return new Response(url.endsWith("/stable") ? "2.1.354" : JSON.stringify({ version: "1.1.0", versions: { stable: "1.2.0" }, data: [] }));
    },
  };
  try {
    expect(watchState(store).enabled).toBe(true);
    expect(await modelWatchPass(store, now, seams)).toBe(true);
    expect(probes).toEqual(Array(6).fill("--version"));
    expect(urls).toContain("https://downloads.claude.ai/claude-code-releases/stable");
    expect(urls).toContain("https://formulae.brew.sh/api/cask/codex.json");
    expect(urls).toContain("https://formulae.brew.sh/api/formula/gemini-cli.json");
    store.close();
    store = openStore(file);
    const rows = runtimeStates(store);
    expect(rows.map(one => one.tool)).toEqual(["claude", "codex", "gemini", "agy", "opencode", "pi"]);
    expect(rows.slice(0, 3).map(one => one.latest)).toEqual(["2.1.354", "1.1.0", "1.2.0"]);
    expect(modelOptions(store, "claude", now, home).find(m => m.value === "claude-opus-5-6")?.label).toContain("2.1.354");
    expect((await updateRuntime(store, "codex", "alex", now, seams)).message).toContain("brew upgrade --cask codex");
    expect((await updateRuntime(store, "claude", "alex", now, seams)).message).toContain("2.1.354");
    const output: string[] = [];
    expect(await runModelsCommand(["status"], new Map(), { store, now, json: false, actor: "alex", write: line => output.push(line) })).toBe(0);
    const agy = output.join("\n").split("\n").find(line => line.includes("Antigravity"));
    expect(agy).toContain("Latest version unknown");
    expect(agy).not.toMatch(/up to date|npm/i);
    expect(output[0]).toContain("brew upgrade --cask codex");
    expect(output[0]).toContain("claude update");
    setWatch(store, false, "alex", now);
    expect(await modelWatchPass(store, new Date(now.getTime() + 86_400_000), seams)).toBe(false);
  } finally { store.close(); }
});

test("npm updates verify the owning prefix and require the exact observed target after exit zero", async () => {
  link("codex", "lib/node_modules/@openai/codex/bin/codex.js", "bin");
  const store = openStore(":memory:");
  let installed = "1.2.0", prefix = "/other", after = "", installs = 0;
  const seams: CatalogSeams = {
    home, path: join(home, "bin"),
    fetcher: async () => new Response(JSON.stringify({ data: [], version: "1.3.0" })),
    runner: async (cmd, args, options) => {
      if (args[0] === "install") {
        expect(cmd).toBe("npm");
        expect(args).toEqual(["install", "-g", "@openai/codex@1.3.0"]);
        expect(options.env).toEqual(maintenanceEnv(join(home, "bin"), home));
        installs++;
        installed = after;
      }
      return { code: 0, stdout: args[0] === "prefix" ? prefix : installed, stderr: "" };
    },
  };
  try {
    await checkModels(store, now, seams);
    const run = () => updateRuntime(store, "codex", "alex", now, seams);
    expect((await run()).ok).toBe(false);
    expect(installs).toBe(0);
    prefix = home;
    for (after of ["1.2.0", "", "1.4.0", "1.3.0-beta"]) {
      installed = "1.2.0";
      expect((await run()).ok).toBe(false);
      expect(runtimeStates(store)[0]?.updatedBy).toBeNull();
    }
    installed = "1.2.0";
    after = "1.3.0";
    expect((await run()).ok).toBe(true);
    expect(runtimeStates(store)[0]).toMatchObject({ installed: "1.3.0", updatedBy: "alex", behind: false });
  } finally { store.close(); }
});
