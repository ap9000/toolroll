/**
 * `toolroll doctor`: Toolroll's service must hold no credential a build could read. Each case plants synthetic
 * markers where a key could hide (a definition, a drop-in, an environment file, the manager's environment, the live
 * process) and holds the doctor to naming every one, never a value, with the owner's steps, and changing nothing.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditServiceEnvironment, credentialNames, doctorLines, processCredentialNames, runDoctorCommand } from "./doctor.js";
import { planDaemon, planDesktopService, type SupervisorRunner } from "./daemon.js";
import { run as runCommand } from "./exec.js";
import { fakePid } from "../test/fake-pid.js";
import { openStore } from "./store.js";
import { register } from "./runner.js";

const [PID_LAUNCHD, PID_RUNNING, PID_UNREAD, PID_PROC, PID_GONE] = [1, 2, 3, 4, 5].map(fakePid) as [number, number, number, number, number];

const marker = (what: string) => ["doctor", what, "5f".repeat(12)].join("-");
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };

let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), "so-doctor-"))); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Every file under `dir` with its bytes and mtime: what "changed nothing" is checked against. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else out[path] = `${statSync(path).mtimeMs}:${readFileSync(path, "utf8")}`;
    }
  };
  walk(dir);
  return out;
}

/** A supervisor that answers from a table and records every call; anything unexpected fails the read. */
function supervisor(answers: (file: string, args: readonly string[]) => { code: number; stdout: string } | undefined): { run: SupervisorRunner; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run: async (file, args) => {
      calls.push([file, ...args].join(" "));
      const answer = answers(file, args);
      return answer === undefined ? { ...OK, code: 1 } : { ...OK, ...answer };
    },
  };
}

/** What a read may run: launchd, systemd and ps queries, nothing that loads, starts, sets or edits. */
const READ_ONLY = /^(?:launchctl (?:getenv|print|print-disabled)|systemctl --user (?:show-environment|is-active|is-enabled|show)|\/bin\/ps)(?: |$)/;

describe("what Toolroll writes into a service", () => {
  test("daemon install and the desktop service capture no credential from the installer's environment", () => {
    const secrets = { ANTHROPIC_API_KEY: marker("install-anthropic"), NOTES_TOKEN: marker("install-notes"), OPENAI_API_KEY: marker("install-openai") };
    const saved = { ...process.env };
    Object.assign(process.env, secrets);
    try {
      const units = [
        ...(["darwin", "linux"] as const).map(platform => planDaemon({ platform, bin: process.execPath, binArgs: [], runner: "r", repo: home, configDir: join(home, ".toolroll"), watchFlags: ["--pool", "2"], home })),
        planDesktopService({ node: process.execPath, helper: join(home, "host.js"), stateDir: home, label: "com.standing-orders.desktop", home }),
      ];
      for (const unit of units) {
        if ("error" in unit) throw new Error(unit.error);
        for (const value of Object.values(secrets)) expect(unit.unitContent).not.toContain(value);
      }
    } finally {
      for (const name of Object.keys(secrets)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });

  test("names, not values: a provider key, a credential-looking name and a key-shaped value count; paths and plumbing don't", () => {
    expect(credentialNames([
      ["ANTHROPIC_API_KEY", marker("a")], ["NOTES_TOKEN", "x"], ["DB_PASSWORD", "x"], ["HARMLESS", `ghp_${"A".repeat(36)}`],
      ["PATH", "/bin"], ["GOOGLE_APPLICATION_CREDENTIALS_FILE", "/k.json"], ["SSH_AUTH_SOCK", "/tmp/s"], ["TOOLROLL_SERVICE_DIGEST", "ab"], ["EMPTY_TOKEN", ""],
    ])).toEqual(["ANTHROPIC_API_KEY", "DB_PASSWORD", "HARMLESS", "NOTES_TOKEN"]);
  });
});

describe("toolroll doctor on macOS", () => {
  const label = "com.toolroll.watch.shop";
  const plist = (env: Record<string, string>, args: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>${args.map(arg => `<string>${arg}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join("")}</dict>
  <key>StandardOutPath</key><string>/tmp/x.log</string>
</dict></plist>`;

  test("names every secret the service could hand a build, with the owner's exact steps, and changes nothing", async () => {
    const values = { unit: marker("unit-anthropic"), tool: marker("unit-notes"), inline: marker("inline-token"), inherited: marker("launchd-openai"), live: marker("live-gemini") };
    const agents = join(home, "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    const unitPath = join(agents, `${label}.plist`);
    writeFileSync(unitPath, plist({ PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: values.unit, NOTES_TOKEN: values.tool },
      ["/usr/local/bin/node", "/app/controller-service.js", "/usr/local/bin/node", "/app/cli.js", "watch", "--runner", "shop", "--token", values.inline, "--repo", "/work/shop"]));
    writeFileSync(join(agents, "com.example.other.plist"), plist({ OTHER_TOKEN: marker("not-ours") }, ["/bin/true"]));
    const before = snapshot(home);
    const { run, calls } = supervisor((file, args) => {
      if (file === "launchctl" && args[0] === "getenv") return args[1] === "OPENAI_API_KEY" ? { code: 0, stdout: `${values.inherited}\n` } : { code: 0, stdout: "\n" };
      if (file === "launchctl" && args[0] === "print") return { code: 0, stdout: `state = running\n\tpid = ${PID_LAUNCHD}\n` };
      if (file === "/bin/ps" && args[0] === "-ww") return { code: 0, stdout: "/usr/local/bin/node /app/controller-service.js watch\n" };
      if (file === "/bin/ps") return { code: 0, stdout: `/usr/local/bin/node /app/controller-service.js watch GEMINI_API_KEY=${values.live} with spaces\n` };
      return undefined;
    });
    const lines: string[] = [];
    const code = await runDoctorCommand([], line => lines.push(line), { platform: "darwin", home, uid: 501, run, env: {} });
    const json: string[] = [];
    await runDoctorCommand(["--json"], line => json.push(line), { platform: "darwin", home, uid: 501, run, env: {} });
    expect(code).toBe(1);
    const text = lines.join("\n");
    for (const output of [text, json.join("\n")]) for (const value of Object.values(values)) expect(output).not.toContain(value);
    expect(lines[0]).toBe("Toolroll's service holds secrets a build could read. Nothing was changed; follow these steps.");
    const report = JSON.parse(json[0]!) as { ok: boolean; findings: { where: string; names: string[]; steps: string[] }[] };
    expect(report.ok).toBe(false);
    expect(report.findings.map(one => [one.where, one.names])).toEqual([
      ["launchd's environment for your login, which every service started by launchd inherits", ["OPENAI_API_KEY"]],
      [`${label}'s definition (${unitPath})`, ["ANTHROPIC_API_KEY", "NOTES_TOKEN", "--token (command line)"]],
      [`${label}'s running process (pid ${PID_LAUNCHD})`, ["GEMINI_API_KEY"]],
    ]);
    const [inherited, definition, live] = report.findings;
    expect(inherited!.steps).toEqual(expect.arrayContaining(["launchctl unsetenv OPENAI_API_KEY", `launchctl kickstart -k gui/501/${label}`,
      "Keep the codex key in Toolroll instead: `toolroll keys set codex < <file holding the key>` (then delete that file)."]));
    // A watch is rewritten by its own installer, from the flags its definition carries; the inline token becomes its file.
    expect(definition!.steps[0]).toBe("Prepare this reinstall command: toolroll daemon install --runner <set-again> --token-file <set-again> --repo <set-again>");
    expect(definition!.steps).toEqual(expect.arrayContaining(["Keep the claude key in Toolroll instead: `toolroll keys set claude < <file holding the key>` (then delete that file).",
      "Set a project tool's secret on that project's Tools page; anything else the service doesn't need can simply go."]));
    expect(live!.steps.at(-1)).toBe(`launchctl kickstart -k gui/501/${label}`);
    // Read only: no other label was looked at, nothing was loaded, set or written.
    expect(text).not.toContain("com.example.other");
    expect(calls.filter(call => !READ_ONLY.test(call))).toEqual([]);
    expect(snapshot(home)).toEqual(before);
  });

  test("a clean installation reads clean, and a terminal's own key is noted, not refused: the ambient fallback keeps working", async () => {
    const planned = planDaemon({ platform: "darwin", bin: process.execPath, binArgs: [], runner: "shop", repo: home, configDir: join(home, ".toolroll"), watchFlags: [], home });
    if ("error" in planned) throw new Error(planned.error);
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(planned.unitPath, planned.unitContent);
    const { run } = supervisor((file, args) => {
      if (file === "launchctl" && args[0] === "getenv") return { code: 0, stdout: "\n" };
      if (file === "launchctl" && args[0] === "print") return { code: 0, stdout: `pid = ${PID_RUNNING}\n` };
      if (file === "/bin/ps") return { code: 0, stdout: `node watch${args[0] === "-wwE" ? " PATH=/usr/bin" : ""}\n` };
      return undefined;
    });
    const ambient = marker("ambient-anthropic");
    const report = await auditServiceEnvironment({ platform: "darwin", home, uid: 501, run, env: { ANTHROPIC_API_KEY: ambient, PATH: "/bin" } });
    expect(report).toMatchObject({ ok: true, findings: [], unreadable: [] });
    expect(report.checked).toEqual(expect.arrayContaining([expect.stringMatching(/^`toolroll daemon install` writes PATH, TOOLROLL_SERVICE_DIGEST, STANDING_ORDERS_SERVICE_DIGEST into the service/), `${planned.label}: its running process (pid ${PID_RUNNING}).`]));
    expect(report.notes).toEqual([expect.stringContaining("This terminal exports ANTHROPIC_API_KEY. A Toolroll started from here still uses it when no key is saved")]);
    const lines = doctorLines(report);
    expect(lines[0]).toBe("No secrets found in Toolroll's service. A build can't read a key from it.");
    expect(lines.join("\n")).not.toContain(ambient);
  });

  test("a manager or process that can't be read is never taken for clean", async () => {
    const planned = planDaemon({ platform: "darwin", bin: process.execPath, binArgs: [], runner: "shop", repo: home, configDir: join(home, ".toolroll"), watchFlags: [], home });
    if ("error" in planned) throw new Error(planned.error);
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(planned.unitPath, planned.unitContent);
    const { run } = supervisor((file, args) => file === "launchctl" && args[0] === "print" ? { code: 0, stdout: `pid = ${PID_UNREAD}\n` } : undefined);
    const lines: string[] = [];
    expect(await runDoctorCommand([], line => lines.push(line), { platform: "darwin", home, uid: 501, run, env: {} })).toBe(1);
    expect(lines[0]).toBe("Toolroll couldn't check everything, so it can't say the service is clean. Nothing was changed.");
    // Neither launchd's environment (getenv failed) nor the process (ps failed) is taken for clean.
    expect(lines).toContain("Not checked: launchd's environment for your login: launchctl getenv failed (exit 1).");
    expect(lines).toContain(`  1. Run \`ps -wwE -o command= -p ${PID_UNREAD}\` yourself and check it shows no API key, token or password.`);
  });

  // The real read: ps -E reads KERN_PROCARGS2. It is setuid, so inside a sandbox it can't run and this proves nothing.
  test.skipIf(process.platform !== "darwin" || spawnSync("/bin/ps", ["-p", String(process.pid)]).status !== 0)("reads a real process's environment through KERN_PROCARGS2, by name only", async () => {
    const value = marker("procargs");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { SYNTHETIC_DOCTOR_TOKEN: value }, stdio: "ignore" });
    try {
      await new Promise(resolve => setTimeout(resolve, 200));
      const read = await processCredentialNames(child.pid!, { platform: "darwin", run: runCommand });
      expect(read).toEqual({ ok: true, names: ["SYNTHETIC_DOCTOR_TOKEN"] });
    } finally { child.kill(); }
  });
});

describe("toolroll doctor reads a macOS environment with many variables", () => {
  const psRun = (command: string, env: string) => async (file: string, args: readonly string[]) => ({ code: 0, stderr: "", stdout: `${file === "/bin/ps" && args.includes("-wwE") ? `${command} ${env}` : command}\n` });

  test("a clean environment with several variables is clean, not ambiguous", async () => {
    const read = await processCredentialNames(42, { platform: "darwin", run: psRun("/usr/bin/node /app/cli.js watch", "PATH=/usr/bin:/bin HOME=/Users/o LANG=en_US.UTF-8 TMPDIR=/var/folders/x") as never });
    expect(read).toEqual({ ok: true, names: [] });
  });

  test("a credential among several variables is named, and a key-shaped value inside a spaced value is still caught, never echoed", async () => {
    const value = marker("ps-many");
    const named = await processCredentialNames(42, { platform: "darwin", run: psRun("/usr/bin/node /app/cli.js watch", `PATH=/usr/bin HOME=/Users/o SYNTHETIC_DOCTOR_TOKEN=${value} LANG=en`) as never });
    expect(named).toEqual({ ok: true, names: ["SYNTHETIC_DOCTOR_TOKEN"] });
    const keyShaped = `ghp_${"K".repeat(36)}`;
    const hidden = await processCredentialNames(42, { platform: "darwin", run: psRun("/usr/bin/node /app/cli.js watch", `PATH=/usr/bin NOTE=hello there ${keyShaped} LANG=en`) as never });
    expect(hidden).toEqual({ ok: true, names: ["NOTE"] });
    expect(JSON.stringify(hidden)).not.toContain(keyShaped);
  });

  test.skipIf(process.platform !== "darwin" || spawnSync("/bin/ps", ["-p", String(process.pid)]).status !== 0)("a real process with several variables is read by name", async () => {
    const value = marker("procargs-many");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: "/usr/bin:/bin", HOME: "/tmp", LANG: "en_US.UTF-8", SYNTHETIC_DOCTOR_TOKEN: value }, stdio: "ignore" });
    try {
      await new Promise(resolve => setTimeout(resolve, 200));
      const read = await processCredentialNames(child.pid!, { platform: "darwin", run: runCommand });
      expect(read).toEqual({ ok: true, names: ["SYNTHETIC_DOCTOR_TOKEN"] });
    } finally { child.kill(); }
  });
});

describe("toolroll doctor on Linux", () => {
  const label = "com.toolroll.watch.shop";

  test("reads the unit, its drop-ins and environment files, the user manager and /proc/<pid>/environ, and names every secret", async () => {
    const values = { unit: marker("unit-github"), dropin: marker("dropin-sentry"), file: marker("envfile-db"), manager: marker("manager-anthropic"), live: marker("live-openrouter") };
    const units = join(home, ".config", "systemd", "user");
    mkdirSync(join(units, `${label}.service.d`), { recursive: true });
    const unitPath = join(units, `${label}.service`);
    const envFile = join(home, "shop.env");
    writeFileSync(envFile, `# synthetic\nexport DB_PASSWORD="${values.file}"\nLOG_LEVEL=info\n`);
    writeFileSync(unitPath, `[Service]\nEnvironment="PATH=/usr/bin" "GITHUB_TOKEN=${values.unit}"\nEnvironmentFile=-${join(home, "missing.env")}\nEnvironmentFile=${envFile}\nExecStart=/usr/bin/node /app/cli.js watch --runner shop --token-file /h/.toolroll/runner-token --repo /work/shop\n`);
    const dropin = join(units, `${label}.service.d`, "override.conf");
    writeFileSync(dropin, `[Service]\nEnvironment=SENTRY_ACCESS_TOKEN=${values.dropin}\n`);
    const proc = join(home, "proc");
    mkdirSync(join(proc, String(PID_PROC)), { recursive: true });
    writeFileSync(join(proc, String(PID_PROC), "environ"), `HOME=/home/o\0PATH=/usr/bin\0OPENROUTER_API_KEY=${values.live}\0`);
    const before = snapshot(home);
    const { run, calls } = supervisor((file, args) => {
      if (file !== "systemctl") return undefined;
      if (args[1] === "show-environment") return { code: 0, stdout: `LANG=C\nANTHROPIC_API_KEY=${values.manager}\n` };
      if (args[1] === "is-active") return { code: 0, stdout: "active\n" };
      if (args[1] === "show") return { code: 0, stdout: `MainPID=${PID_PROC}\n` };
      return undefined;
    });
    const json: string[] = [];
    expect(await runDoctorCommand(["--json"], line => json.push(line), { platform: "linux", home, uid: 1000, run, procRoot: proc, env: {} })).toBe(1);
    const lines: string[] = [];
    await runDoctorCommand([], line => lines.push(line), { platform: "linux", home, uid: 1000, run, procRoot: proc, env: {} });
    for (const output of [json.join("\n"), lines.join("\n")]) for (const value of Object.values(values)) expect(output).not.toContain(value);
    const report = JSON.parse(json[0]!) as { findings: { where: string; names: string[]; steps: string[] }[] };
    expect(report.findings.map(one => [one.where, one.names])).toEqual([
      ["the systemd user manager's environment, which every user service inherits", ["ANTHROPIC_API_KEY"]],
      [`${label}: ${unitPath}`, ["GITHUB_TOKEN"]],
      [`${label}: ${dropin}`, ["SENTRY_ACCESS_TOKEN"]],
      [`${label}: ${envFile} (its EnvironmentFile)`, ["DB_PASSWORD"]],
      [`${label}'s running process (pid ${PID_PROC})`, ["OPENROUTER_API_KEY"]],
    ]);
    expect(report.findings[0]!.steps).toEqual(expect.arrayContaining(["systemctl --user unset-environment ANTHROPIC_API_KEY", `systemctl --user restart ${label}`]));
    expect(report.findings[1]!.steps[0]).toBe("Prepare this reinstall command: toolroll daemon install --runner <set-again> --token-file <set-again> --repo <set-again>");
    expect(report.findings[2]!.steps).toEqual([`Remove SENTRY_ACCESS_TOKEN from ${dropin}.`, "Set a project tool's secret on that project's Tools page; anything else the service doesn't need can simply go.",
      "systemctl --user daemon-reload", `systemctl --user restart ${label}`]);
    expect(report.findings[4]!.steps).toEqual(expect.arrayContaining(["Keep the openrouter key in Toolroll instead: `toolroll keys set openrouter < <file holding the key>` (then delete that file)."]));
    expect(calls.filter(call => !READ_ONLY.test(call))).toEqual([]);
    expect(snapshot(home)).toEqual(before);
  });

  test("a process whose environment can't be read fails closed, with the owner's own check", async () => {
    const planned = planDaemon({ platform: "linux", bin: process.execPath, binArgs: [], runner: "shop", repo: home, configDir: join(home, ".toolroll"), watchFlags: [], home });
    if ("error" in planned) throw new Error(planned.error);
    mkdirSync(join(home, ".config", "systemd", "user"), { recursive: true });
    writeFileSync(planned.unitPath, planned.unitContent);
    const { run } = supervisor((_file, args) => args[1] === "show-environment" ? { code: 0, stdout: "LANG=C\n" } : args[1] === "is-active" ? { code: 0, stdout: "active\n" } : args[1] === "show" ? { code: 0, stdout: `MainPID=${PID_GONE}\n` } : undefined);
    const report = await auditServiceEnvironment({ platform: "linux", home, uid: 1000, run, procRoot: join(home, "no-proc"), env: {} });
    expect(report).toMatchObject({ ok: false, findings: [], unreadable: [{ where: `${planned.label}'s running process (pid ${PID_GONE})`, problem: `its environment (/proc/${PID_GONE}/environ) couldn't be read (ENOENT)`,
      steps: [`Run \`tr '\\0' '\\n' < /proc/${PID_GONE}/environ | cut -d= -f1\` yourself and check no name is a key, token or password.`] }] });
  });

  test.runIf(process.platform === "linux")("reads a real process's /proc/<pid>/environ, by name only", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: "/usr/bin:/bin", SYNTHETIC_DOCTOR_TOKEN: marker("proc") }, stdio: "ignore" });
    try {
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(await processCredentialNames(child.pid!, { platform: "linux", run: runCommand })).toEqual({ ok: true, names: ["SYNTHETIC_DOCTOR_TOKEN"] });
    } finally { child.kill(); }
  });
});

test("a platform the doctor can't check is never reported clean", async () => {
  const { run, calls } = supervisor(() => undefined);
  const report = await auditServiceEnvironment({ platform: "win32", home, run, env: {} });
  expect(report.ok).toBe(false);
  expect(report.unreadable[0]).toMatchObject({ where: "services on win32", problem: "Toolroll can't check its services on win32" });
  expect(calls).toEqual([]);
});

describe("doctor remediation never reflects service argument values", () => {
  test.each(["darwin", "linux"] as const)("redacts separate, equals, unknown and key-shaped arguments in text and JSON on %s", async platform => {
    const values = {
      token: marker("equals-token"), api: marker("api-key"), unknown: marker("unknown"),
      key: `ghp_${"R".repeat(36)}`, runner: marker("runner"), path: marker("path"), numeric: marker("numeric"),
      flag: marker("unknown-flag"),
    };
    const args = ["/usr/bin/node", "/app/cli.js", "watch", `--token=${values.token}`, "--api-key", values.api,
      "--note", values.key, `--unknown=${values.unknown}`, `--${values.flag}`, "--runner", values.runner,
      `--repo=${values.path}`, `--pool=${values.key}`, `--max=${values.numeric}`, "--turns=12", "--tick-every", "60000",
      "--provider=claude", "--containment", "required"];
    const planned = planDaemon({ platform, bin: process.execPath, binArgs: [], runner: "shop", repo: home, configDir: join(home, ".toolroll"), watchFlags: [], home });
    if ("error" in planned) throw new Error(planned.error);
    const dir = platform === "darwin" ? join(home, "Library", "LaunchAgents") : join(home, ".config", "systemd", "user");
    mkdirSync(dir, { recursive: true });
    writeFileSync(planned.unitPath, platform === "darwin"
      ? `<plist><dict><key>ProgramArguments</key><array>${args.map(arg => `<string>${arg}</string>`).join("")}</array></dict></plist>`
      : `[Service]\nExecStart=${args.join(" ")}\n`);
    const before = snapshot(home);
    const { run, calls } = supervisor((_file, args) => args[0] === "getenv" || args[1] === "show-environment" ? { code: 0, stdout: "" } : undefined);
    for (const mode of [[], ["--json"]]) {
      const output: string[] = [];
      expect(await runDoctorCommand(mode, line => output.push(line), { platform, home, run, env: {} })).toBe(1);
      const text = output.join("\n");
      for (const value of Object.values(values)) expect(text).not.toContain(value);
      expect(text).toContain("--runner <set-again> --repo <set-again> --pool <set-again> --max <set-again> --turns 12 --tick-every 60000 --provider claude --containment required <set-again>");
      expect(text).toContain("Unknown or credential arguments were omitted");
      expect(text).toContain("Never put a key or token value in the command");
      expect(text).not.toContain("writes a definition without them");
    }
    expect(snapshot(home)).toEqual(before);
    expect(calls.filter(call => !READ_ONLY.test(call))).toEqual([]);
  });

  test("a binary launchd definition is unchecked in both modes, never clean or printed", async () => {
    const dir = join(home, "Library", "LaunchAgents");
    mkdirSync(dir, { recursive: true });
    // Valid binary plist containing EnvironmentVariables.SYNTHETIC_TOKEN (generated with plistlib).
    const secret = marker("binary-token");
    writeFileSync(join(dir, "com.toolroll.watch.shop.plist"), Buffer.from("YnBsaXN0MDDRAQJfEBRFbnZpcm9ubWVudFZhcmlhYmxlc9EDBF8QD1NZTlRIRVRJQ19UT0tFTl8QLGRvY3Rvci1iaW5hcnktdG9rZW4tNWY1ZjVmNWY1ZjVmNWY1ZjVmNWY1ZjVmCAsiJTcAAAAAAAABAQAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAZg==", "base64"));
    const before = snapshot(home);
    const { run } = supervisor((_file, args) => args[0] === "getenv" ? { code: 0, stdout: "" } : undefined);
    for (const mode of [[], ["--json"]]) {
      const output: string[] = [];
      expect(await runDoctorCommand(mode, line => output.push(line), { platform: "darwin", home, run, env: {} })).toBe(1);
      expect(output.join("\n")).toContain("binary or unreadable XML");
      expect(output.join("\n")).not.toContain(secret);
      expect(output.join("\n")).not.toContain("No secrets found");
    }
    expect(snapshot(home)).toEqual(before);
  });
});

describe("macOS process environment boundaries", () => {
  test.each([
    { plain: "node watch", full: `node watch NOTE=words before ghp_${"S".repeat(36)} after words`, expected: { ok: true, names: ["NOTE"] } },
    // A NAME= inside a value can't be told apart from a new entry; reading names-only, it is reported (never its value).
    { plain: "node watch", full: `node watch NOTE=ordinary words SYNTHETIC_TOKEN=${marker("embedded-assignment")}`, expected: { ok: true, names: ["SYNTHETIC_TOKEN"] } },
    { plain: "node watch", full: `node changed TOKEN=${marker("changed-command")}`, expected: { ok: false } },
    { plain: "", full: `TOKEN=${marker("empty-command")}`, expected: { ok: false } },
    { plain: "node watch", full: `node watcher TOKEN=${marker("partial-command")}`, expected: { ok: false } },
  ])("preserves values or refuses ambiguous output: $expected.ok ($plain)", async ({ plain, full, expected }) => {
    const { run } = supervisor((_file, args) => ({ code: 0, stdout: `${args[0] === "-ww" ? plain : full}\n` }));
    const result = await processCredentialNames(42, { platform: "darwin", run });
    expect(result).toMatchObject(expected);
    expect(JSON.stringify(result)).not.toContain("ghp_");
    expect(JSON.stringify(result)).not.toContain(marker("embedded-assignment"));
  });

  test("self-healing: a project whose builder checks in while its loop stopped is named, with the ready tasks waiting on it", async () => {
    const file = join(home, "orders.db");
    const repo = join(home, "shop");
    const store = openStore(file);
    try {
      const now = new Date();
      register(store, { name: "builder-1", host: "test", repos: [repo], now });
      store.acquireWatchLease("builder-1", repo, "inc-a", 60_000, new Date(now.getTime() - 120_000));
    } finally { store.close(); }
    const { run } = supervisor((_file, args) => args[0] === "getenv" ? { code: 0, stdout: "" } : args[0] === "print" ? { code: 113, stdout: "" } : undefined);
    const lines: string[] = [];
    await runDoctorCommand([], line => lines.push(line), { platform: "darwin", home, run, env: {}, databaseFile: file, agentProblems: async () => [], gitFloorProblem: null, processIdentityProblem: null });
    expect(lines).toContain("Builder: shop's builder stopped; Toolroll is restarting it.");
    const json: string[] = [];
    await runDoctorCommand(["--json"], line => json.push(line), { platform: "darwin", home, run, env: {}, databaseFile: file, agentProblems: async () => [], gitFloorProblem: null, processIdentityProblem: null });
    expect((JSON.parse(json[0]!) as { builders: unknown }).builders).toEqual([{ project: "shop", repo, ready: 0 }]);
    // No database here: nothing is said about builders.
    const none: string[] = [];
    await runDoctorCommand(["--json"], line => none.push(line), { platform: "darwin", home, run, env: {}, databaseFile: join(home, "missing.db"), agentProblems: async () => [], gitFloorProblem: null, processIdentityProblem: null });
    expect((JSON.parse(none[0]!) as { builders?: unknown }).builders).toBeUndefined();
  });

  test("doctor prints crisp detected-agents readiness table and emits firstRunAgents in JSON", async () => {
    const { detectFirstRunAgents } = await import("./first-run-detect.js");
    const mockDetect = () =>
      detectFirstRunAgents({
        home,
        env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: "test-key" },
        resolveBinary: binary => (binary === "claude" || binary === "codex" ? `/opt/homebrew/bin/${binary}` : null),
        filePresent: () => false,
        readDir: () => [],
        probe: async () => ({ code: 1, stdout: "Not logged in\n", stderr: "", timedOut: false, notFound: false }),
      });
    const { run } = supervisor((_file, args) => args[0] === "getenv" ? { code: 0, stdout: "" } : undefined);
    const lines: string[] = [];
    await runDoctorCommand([], line => lines.push(line), {
      platform: "darwin",
      home,
      run,
      env: {},
      databaseFile: join(home, "missing.db"),
      agentProblems: async () => [],
      gitFloorProblem: null,
      processIdentityProblem: null,
      detectFirstRun: mockDetect,
      agents: async () => [],
    });
    expect(lines).toContain("Agents: 1 agent ready (Claude Code) — pick a repo to start.");
    expect(lines).toContain("  ✓ Claude Code (ready, default)");
    expect(lines).toContain("  ○ Codex (run: codex login)");

    const jsonLines: string[] = [];
    await runDoctorCommand(["--json"], line => jsonLines.push(line), {
      platform: "darwin",
      home,
      run,
      env: {},
      databaseFile: join(home, "missing.db"),
      agentProblems: async () => [],
      gitFloorProblem: null,
      processIdentityProblem: null,
      detectFirstRun: mockDetect,
    });
    const parsed = JSON.parse(jsonLines[0]!) as { firstRunAgents?: { recommendedDefault: string | null; readinessSummary: string } };
    expect(parsed.firstRunAgents?.recommendedDefault).toBe("claude");
    expect(parsed.firstRunAgents?.readinessSummary).toBe("1 agent ready (Claude Code) — pick a repo to start.");
  });

  test("doctor warns once on unpatched Node SQLite without failing ok, lists candidates, and stays silent on patched SQLite", async () => {
    const { run } = supervisor((_file, args) => args[0] === "getenv" ? { code: 0, stdout: "" } : undefined);
    const common = {
      platform: "darwin" as const,
      home,
      run,
      env: {},
      databaseFile: join(home, "missing.db"),
      agentProblems: async () => [],
      gitFloorProblem: null,
      processIdentityProblem: null,
      detectFirstRun: async () => ({ agents: [], readyAgents: [], recommendedDefault: null, readinessSummary: "Agents: none ready.", enrichedPath: "", checkedAt: "2026-12-08T00:00:00.000Z", tookMs: 0 }),
    };

    const warnLines: string[] = [];
    const warnCode = await runDoctorCommand([], line => warnLines.push(line), {
      ...common,
      nodeSqlite: "3.50.4",
      nodeCandidates: () => ["/nodes/v24.21.0/bin/node"],
    });
    expect(warnCode).toBe(0);
    expect(warnLines.join("\n")).toContain("Warning: Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database when several Toolroll processes share it.");
    expect(warnLines.join("\n")).toContain("/nodes/v24.21.0/bin/node");

    const warnJson: string[] = [];
    expect(await runDoctorCommand(["--json"], line => warnJson.push(line), {
      ...common,
      nodeSqlite: "3.50.4",
      nodeCandidates: () => ["/nodes/v24.21.0/bin/node"],
    })).toBe(0);
    const parsedWarn = JSON.parse(warnJson[0]!) as { ok: boolean; nodeSqlite?: { sqlite: string | null; warning: string | null } };
    expect(parsedWarn.ok).toBe(true);
    expect(parsedWarn.nodeSqlite?.sqlite).toBe("3.50.4");
    expect(parsedWarn.nodeSqlite?.warning).toContain("Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database");

    const okLines: string[] = [];
    expect(await runDoctorCommand([], line => okLines.push(line), { ...common, nodeSqlite: "3.53.4", nodeCandidates: () => [] })).toBe(0);
    expect(okLines.join("\n")).not.toContain("has a known bug that can rarely corrupt");
    const okJson: string[] = [];
    expect(await runDoctorCommand(["--json"], line => okJson.push(line), { ...common, nodeSqlite: "3.53.4", nodeCandidates: () => [] })).toBe(0);
    expect((JSON.parse(okJson[0]!) as { nodeSqlite?: { warning: string | null } }).nodeSqlite?.warning).toBeNull();
  });

  test("doctor reports protected-storage state: last walk result per root, holder program, and whether builds deny whole roots", async () => {
    const dbFile = join(home, "state", "orders.db");
    mkdirSync(join(home, "state"), { recursive: true });
    const { clearProtectedStorageMemory, prepareProtectedStorage, protectedStorageHere } = await import("./protected-storage.js");
    clearProtectedStorageMemory();
    const fakeHome = join(home, "user-home");
    const discordDir = join(fakeHome, "Library", "Application Support", "discord");
    const chromeDir = join(fakeHome, "Library", "Application Support", "Google", "Chrome");
    mkdirSync(discordDir, { recursive: true });
    mkdirSync(chromeDir, { recursive: true });
    const holder = "the program that keeps Toolroll running (/opt/node)";
    try {
      await prepareProtectedStorage(
        fakeHome,
        {},
        "darwin",
        async request => {
          const roots: import("./protected-storage.js").ProtectedRootWalk[] = [];
          const here = protectedStorageHere(
            request.home,
            request.env,
            request.platform,
            () => {},
            path => {
              if (path === realpathSync(discordDir)) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
              return readdirSync(path, { withFileTypes: true });
            },
            () => {},
            { onRoot: entry => roots.push(entry) },
          );
          return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
        },
        holder,
        { sandboxEnforced: true, databaseFile: dbFile, now: () => new Date("2026-12-10T12:00:00.000Z") },
      );
    } finally {
      clearProtectedStorageMemory();
    }

    const { run } = supervisor((_file, args) => args[0] === "getenv" ? { code: 0, stdout: "" } : undefined);
    const common = {
      platform: "darwin" as const,
      home,
      run,
      env: {},
      databaseFile: dbFile,
      agentProblems: async () => [],
      gitFloorProblem: null,
      processIdentityProblem: null,
      nodeSqlite: "3.53.4",
      nodeCandidates: () => [],
      detectFirstRun: async () => ({ agents: [], readyAgents: [], recommendedDefault: null, readinessSummary: "Agents: none ready.", enrichedPath: "", checkedAt: "2026-12-08T00:00:00.000Z", tookMs: 0 }),
    };

    const before = snapshot(home);
    const lines: string[] = [];
    const code = await runDoctorCommand([], line => lines.push(line), common);
    expect(code).toBe(0);
    // Doctor stays strictly read-only.
    expect(snapshot(home)).toEqual(before);
    const text = lines.join("\n");
    expect(text).toContain("Protected storage: denying whole roots for Discord");
    expect(text).toContain(holder);
    expect(text).toContain(`Discord (${realpathSync(discordDir)}): unreadable (EPERM) — whole root denied`);
    expect(text).toContain(`Chrome (${realpathSync(chromeDir)}): walked`);
    expect(text).toContain("Full Disk Access");
    expect(text).not.toMatch(/macOS is asking/i);

    const jsonLines: string[] = [];
    expect(await runDoctorCommand(["--json"], line => jsonLines.push(line), common)).toBe(0);
    const parsed = JSON.parse(jsonLines[0]!) as {
      protectedStorage?: {
        holder: string;
        checkedAt: string | null;
        denyingWholeRoots: boolean;
        wholeRootApps: string[];
        roots: { app: string; root: string; status: string; wholeRootDenied: boolean }[];
      };
    };
    expect(parsed.protectedStorage).toMatchObject({
      holder,
      checkedAt: "2026-12-10T12:00:00.000Z",
      denyingWholeRoots: true,
      wholeRootApps: ["Discord"],
    });
    expect(parsed.protectedStorage?.roots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ app: "Discord", root: realpathSync(discordDir), status: "unreadable", wholeRootDenied: true }),
        expect.objectContaining({ app: "Chrome", root: realpathSync(chromeDir), status: "walked", wholeRootDenied: false }),
      ]),
    );

    // When no walk has been recorded yet, doctor still reports the current holder and whole-root deny: no.
    const emptyLines: string[] = [];
    await runDoctorCommand([], line => emptyLines.push(line), {
      ...common,
      databaseFile: join(home, "no-state", "orders.db"),
      env: { TERM_PROGRAM: "iTerm.app" },
    });
    expect(emptyLines.join("\n")).toContain("Protected storage: no walk recorded yet (holder: the terminal app Toolroll was started from (iTerm); whole-root deny: no).");

    // When a walk stops at a traversal limit (depth or entry cap), doctor says "bounded" (never "walked").
    const boundedLines: string[] = [];
    await runDoctorCommand([], line => boundedLines.push(line), {
      ...common,
      protectedStorage: {
        version: 1,
        checkedAt: "2026-12-10T12:05:00.000Z",
        holder,
        platform: "darwin",
        home: realpathSync(fakeHome),
        denyingWholeRoots: true,
        wholeRootApps: ["Chrome"],
        roots: [
          {
            app: "Chrome",
            name: join(realpathSync(fakeHome), "Library", "Application Support", "Google", "Chrome"),
            root: realpathSync(chromeDir),
            status: "bounded",
            wholeRootDenied: true,
            checkedAt: "2026-12-10T12:05:00.000Z",
            expiresAt: null,
            detail: "depth limit: 4",
          },
        ],
      },
    });
    const boundedText = boundedLines.join("\n");
    expect(boundedText).toContain("Protected storage: denying whole roots for Chrome");
    expect(boundedText).toContain(`Chrome (${realpathSync(chromeDir)}): bounded (depth limit: 4) — whole root denied`);
    expect(boundedText).not.toContain("all checked roots walked");
    expect(boundedText).not.toContain(`Chrome (${realpathSync(chromeDir)}): walked`);
  });

});

describe("toolroll doctor lists each agent's readiness", () => {
  type Readiness = import("./preflight.js").ProviderReadiness;
  // Distinct fixture values, so the tests tell which view printed without depending on its headings or wording.
  const readiness = [
    { provider: "claude", name: "Ready Fixture Agent", ready: true, checks: [], fixes: [] },
    { provider: "codex", name: "One Fix Fixture Agent", ready: false, checks: [{ id: "installed", ok: false, detail: "fixture" }], fixes: ["fixture-step-alpha"] },
    { provider: "gemini", name: "Two Fix Fixture Agent", ready: false, checks: [], fixes: ["fixture-step-beta", "fixture-step-gamma"] },
  ] satisfies Readiness[];
  const clean = (agents: () => Promise<Readiness[]>, extra: object = {}) => {
    const run: SupervisorRunner = async (_file, args) => ({ ...OK, stdout: "", code: args[0] === "print" ? 113 : 0 });
    return { platform: "darwin" as const, home, run, env: {}, databaseFile: join(home, "missing.db"), agentProblems: async () => [], gitFloorProblem: null, processIdentityProblem: null, agents, ...extra };
  };
  const firstRun = async () => (await import("./first-run-detect.js")).detectFirstRunAgents({ home, env: {}, allowCliProbe: false });
  const doctor = async (agents: () => Promise<Readiness[]>, extra: object = {}): Promise<{ code: number; lines: string[] }> => {
    const lines: string[] = [];
    const code = await runDoctorCommand([], line => lines.push(line), clean(agents, { detectFirstRun: firstRun, ...extra }));
    return { code, lines };
  };
  const readinessShown = (lines: readonly string[]): boolean => readiness.some(one => lines.some(line => line.includes(one.name)));

  test("not-ready agents get their fixes numbered in order, ready ones none, and the exit code stays the audit's", async () => {
    const { code, lines } = await doctor(async () => readiness);
    expect(code).toBe(0);
    const text = lines.join("\n");
    expect(text).toMatch(/One Fix Fixture Agent[^\n]*\n\s+1\. fixture-step-alpha/);
    expect(text).toMatch(/Two Fix Fixture Agent[^\n]*\n\s+1\. fixture-step-beta\n\s+2\. fixture-step-gamma/);
    expect(text).toMatch(/Ready Fixture Agent[^\n]*(\n(?!\s+\d\.)|$)/);
  });

  test("with readiness present only one agent view prints; without it the first-run view is the fallback", async () => {
    const withReadiness = await doctor(async () => readiness);
    const fallback = await doctor(async () => []);
    expect(readinessShown(withReadiness.lines)).toBe(true);
    expect(readinessShown(fallback.lines)).toBe(false);
    // The first-run view's lines appear only in the fallback.
    const firstRunOnly = fallback.lines.filter(line => line !== "" && !withReadiness.lines.includes(line));
    expect(firstRunOnly.length).toBeGreaterThan(0);
  });

  test("a failed or slow check still prints the audit and the first-run view, adds one line, and never shows the error", async () => {
    const fallback = await doctor(async () => []);
    const extras: string[] = [];
    for (const agents of [async () => { throw new Error("boom: secret detail"); }, () => new Promise<never>(() => {})]) {
      const { code, lines } = await doctor(agents, { agentsTimeoutMs: 20 });
      expect(code).toBe(0);
      for (const line of fallback.lines) expect(lines).toContain(line);
      const added = lines.filter(line => !fallback.lines.includes(line));
      expect(added).toHaveLength(1);
      extras.push(added[0]!);
      expect(lines.join("\n")).not.toContain("secret detail");
    }
    // An error and a timeout read differently.
    expect(extras[0]).not.toBe(extras[1]);
  });

  test("--json carries agentReadiness and leaves the trust-check agents field alone", async () => {
    const json: string[] = [];
    await runDoctorCommand(["--json"], line => json.push(line), clean(async () => readiness, { detectFirstRun: firstRun }));
    const parsed = JSON.parse(json[0]!) as { agents: unknown[]; agentReadiness: { agents: { name: string }[] }; firstRunAgents: unknown };
    expect(parsed.agentReadiness.agents.map(one => one.name)).toEqual(readiness.map(one => one.name));
    expect(parsed.agents).toEqual([]);
    expect(parsed.firstRunAgents).toBeDefined();
  });
});
