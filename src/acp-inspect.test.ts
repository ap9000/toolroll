import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { daemonPathOf, resolveAcpAgentForRunner, runnerPathOf } from "./acp-inspect.js";
import { launchdPlist } from "./daemon.js";
import { runOperate } from "./operate.js";
import { observeProviderReadiness } from "./runner.js";
import { openStore } from "./store.js";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeBin(root: string, folder: string, name: string): string {
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
  return realpathSync(file);
}

describe("one shared agy binary resolver between toolroll agents and runner readiness", () => {
  test("prefers the installed launchd daemon PATH over an interactive shell PATH", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "so-agy-path-")));
    dirs.push(root);
    const home = join(root, "home");
    const shellAgy = makeBin(root, "shell-bin", "agy");
    const daemonAgy = makeBin(root, "daemon-bin", "agy");
    const launchAgents = join(home, "Library", "LaunchAgents");
    mkdirSync(launchAgents, { recursive: true });
    writeFileSync(
      join(launchAgents, "com.toolroll.watch.my-repo.plist"),
      launchdPlist({ label: "com.toolroll.watch.my-repo", command: ["/usr/bin/true"], workingDirectory: root, pathEnv: join(root, "daemon-bin"), logPath: join(root, "log") }),
    );
    const shellPath = `${join(root, "shell-bin")}${delimiter}${join(root, "daemon-bin")}`;

    expect(daemonPathOf("darwin", home)).toBe(join(root, "daemon-bin"));
    expect(runnerPathOf({ env: { PATH: shellPath, HOME: home }, home, platform: "darwin" })).toBe(join(root, "daemon-bin"));

    const resolved = resolveAcpAgentForRunner("antigravity", { env: { PATH: shellPath, HOME: home }, home, platform: "darwin" });
    expect(resolved).toMatchObject({ found: true, realpath: daemonAgy });
    expect(resolved.found && resolved.realpath).not.toBe(shellAgy);

    // Inside a running daemon (TOOLROLL_SERVICE_DIGEST set or desktop-owned TOOLROLL_USE_PROCESS_PATH=1), the process's own PATH wins directly.
    expect(runnerPathOf({ env: { PATH: join(root, "shell-bin"), HOME: home, TOOLROLL_SERVICE_DIGEST: "abc" }, home, platform: "darwin" })).toBe(join(root, "shell-bin"));
    expect(runnerPathOf({ env: { PATH: join(root, "shell-bin"), HOME: home, TOOLROLL_USE_PROCESS_PATH: "1" }, home, platform: "darwin" })).toBe(join(root, "shell-bin"));
  });

  test("toolroll agents display and runner readiness resolve the exact same agy binary through one resolver", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "so-agy-shared-")));
    dirs.push(root);
    const home = join(root, "home");
    const shellDir = join(root, "shell-bin");
    const daemonDir = join(root, "daemon-bin");
    makeBin(root, "shell-bin", "agy");
    const daemonAgy = makeBin(root, "daemon-bin", "agy");
    const shellPath = `${shellDir}${delimiter}${daemonDir}`;

    if (process.platform === "darwin") {
      const launchAgents = join(home, "Library", "LaunchAgents");
      mkdirSync(launchAgents, { recursive: true });
      writeFileSync(
        join(launchAgents, "com.toolroll.watch.my-repo.plist"),
        launchdPlist({ label: "com.toolroll.watch.my-repo", command: ["/usr/bin/true"], workingDirectory: root, pathEnv: daemonDir, logPath: join(root, "log") }),
      );
    } else if (process.platform === "linux") {
      const systemdDir = join(home, ".config", "systemd", "user");
      mkdirSync(systemdDir, { recursive: true });
      writeFileSync(join(systemdDir, "com.toolroll.watch.my-repo.service"), `[Service]\nEnvironment="PATH=${daemonDir}"\n`);
    }

    vi.stubEnv("HOME", home);
    vi.stubEnv("PATH", shellPath);
    delete process.env["TOOLROLL_SERVICE_DIGEST"];
    delete process.env["STANDING_ORDERS_SERVICE_DIGEST"];

    // 1. Runner readiness (observeProviderReadiness)
    const readiness = await observeProviderReadiness(
      async () => ({ code: 127, stdout: "", stderr: "", timedOut: false, notFound: true }),
      process.env,
      ["antigravity"],
    );
    expect(readiness[0]?.reason).toContain(daemonAgy);

    // 2. CLI display (`toolroll agents --json`)
    const dbFile = join(root, "orders.db");
    openStore(dbFile).close();
    const lines: string[] = [];
    const code = await runOperate("agents", ["--json", "--db", dbFile], line => lines.push(line), {
      easySeams: { check: async () => ({ state: "not-installed" as const, mode: "subscription" as const, checkedAt: new Date().toISOString() }) },
    });
    expect(code).toBe(0);
    const body = JSON.parse(lines.join("\n")) as { agents: Array<{ provider: string; installed: string | null }> };
    const agyRow = body.agents.find(one => one.provider === "antigravity");
    expect(agyRow?.installed).toBe(daemonAgy);
  });
});
