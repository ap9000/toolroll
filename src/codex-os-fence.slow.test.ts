// A Codex build inside the macOS sandbox (docs/plans/codex-os-fence.md), against the real sandbox-exec: its own run
// home (a copy of the sign-in and its task's sessions) is reached, nothing of the operator's Codex folder is written,
// other launches' folders stay out of reach, and loopback stays available regardless of saved project settings.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { fenceFor, macosFenceAvailable, sandboxedSpawn, serverGrantsOf, type FenceGrants } from "./agent-fence.js";
import { openStore, type Store } from "./store.js";
import { isolatedCodexHome } from "./provider-home.js";

const LISTEN = 'require("net").createServer().listen(0,"::1",function(){console.log("LISTEN OK");this.close()}).on("error",e=>{console.log("LISTEN "+e.code);process.exit(3)})';

describe.runIf(macosFenceAvailable())("a Codex build inside the macOS sandbox", () => {
  let dir: string;
  let home: string;
  let codex: string;
  let runs: string;
  let other: string;
  let run: { dir: string; cleanup: () => void };
  let store: Store;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-os-fence-")));
    home = join(dir, "home");
    codex = join(home, ".codex");
    runs = join(dir, "runs");
    mkdirSync(join(codex, "sessions"), { recursive: true });
    mkdirSync(runs);
    writeFileSync(join(codex, "auth.json"), '{"synthetic":"sign-in"}');
    writeFileSync(join(codex, "config.toml"), "# synthetic operator config\n");
    other = join(runs, "so-codex-other");
    mkdirSync(other);
    writeFileSync(join(other, "secret.txt"), "synthetic-other-run");
    run = isolatedCodexHome(codex, runs);
    store = openStore(join(dir, "state", "orders.db"));
  });
  afterAll(() => { store.close(); run.cleanup(); rmSync(dir, { recursive: true, force: true }); });

  const grants = (loopback: "any" | "proxy-only", own = true): FenceGrants => {
    store.setProjectNetwork(dir, { mode: "allowlist", hosts: [], loopback }, "test", new Date());
    const network = store.projectNetwork(dir);
    expect(network).toEqual({ mode: "open", hosts: [], loopback: "any" });
    if (network.mode !== "open") throw new Error("Unexpected project network");
    return fenceFor("build", {
      databaseFile: store.databaseFile(), provider: "codex", home, worktree: null, boundary: null, binding: null,
      runFolders: { root: runs, own: null, ...(own ? { alsoOwn: [realpathSync(run.dir)] } : {}) },
      poolRoots: [], network: { mode: network.mode },
    }).fenceGrants;
  };
  const inside = (script: string, given: FenceGrants, file = "/bin/sh", args = ["-c", script]) => {
    const launch = sandboxedSpawn(file, args, [], given, dir);
    return spawnSync(launch.file, launch.args, { cwd: dir, env: { ...process.env, ...launch.env }, encoding: "utf8", timeout: 30_000 });
  };

  test("its own run home, sign-in copy and sessions are read and written", () => {
    const given = grants("proxy-only");
    expect(inside(`cat "${run.dir}/auth.json"`, given).stdout).toContain("synthetic");
    expect(inside(`printf ' ' >> "${run.dir}/auth.json"`, given).status).toBe(0);
    expect(inside(`touch "${run.dir}/sessions/rollout.jsonl" "${run.dir}/models_cache.json"`, given).status).toBe(0);
  });

  test("nothing of the operator's Codex folder is written, its sign-in and sessions included, nor another launch's folder read", () => {
    const given = grants("proxy-only");
    // Positive control first: the same shell writes its own sessions.
    expect(inside(`touch "${run.dir}/sessions/control.jsonl"`, given).status).toBe(0);
    for (const name of ["config.toml", "hooks", "AGENTS.md", "rules", "auth.json", "sessions/other.jsonl"]) expect(inside(`touch "${codex}/${name}"`, given).status).not.toBe(0);
    expect(inside(`printf ' ' >> "${codex}/auth.json"`, given).status).not.toBe(0);
    expect(inside(`cat "${codex}/config.toml"`, given).status).not.toBe(0);
    expect(inside(`cat "${other}/secret.txt"`, given).status).not.toBe(0);
  });

  test("without its own grants the run home stays denied like any other launch's", () => {
    expect(inside(`cat "${run.dir}/auth.json"`, grants("proxy-only", false)).status).not.toBe(0);
  });

  test("a tool server started for the build keeps none of its Codex home", () => {
    const server = serverGrantsOf(grants("proxy-only"));
    expect(server.runFolders).toEqual({ root: runs, own: null });
    // Positive control: the agent's own terms reach the run home; the server's don't.
    expect(inside(`cat "${run.dir}/auth.json"`, grants("proxy-only")).status).toBe(0);
    for (const path of [join(codex, "auth.json"), join(run.dir, "auth.json")]) expect(inside(`cat "${path}"`, server).status).not.toBe(0);
    for (const path of [join(codex, "sessions", "server.jsonl"), join(codex, "hooks.json"), join(run.dir, "sessions", "server.jsonl")]) expect(inside(`touch "${path}"`, server).status).not.toBe(0);
  });

  test("Codex can listen on loopback with either saved local-services setting", () => {
    expect(inside("", grants("any"), process.execPath, ["-e", LISTEN]).stdout).toContain("LISTEN OK");
    const allowed = inside("", grants("proxy-only"), process.execPath, ["-e", LISTEN]);
    expect(allowed.stdout).toBe("LISTEN OK\n");
    expect(allowed.status).toBe(0);
  });
});
