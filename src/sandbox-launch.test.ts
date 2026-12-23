/** The Linux launch helper (sandbox-launch.ts): the launch runs once, its exit status is the helper's, and the
 * descriptor that says it started never reaches it. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { linuxFenceAvailable, NO_GRANTS, sandboxedSpawn, toolrollInstall, type FenceGrants } from "./agent-fence.js";
import { SANDBOX_LAUNCH_SPEC, type SandboxLaunchSpec } from "./sandbox-runtime.js";
import { launchDecision } from "./sandbox-setup-retry.js";

const race = (id: number) => `bwrap: Can't create file /tmp/work/so-cmd-db-${id}: Read-only file system\n`;
const failed = (stderr: string) => ({ ran: false, stopping: false, status: 1, stderr });

function retry(stderr: string, previous?: Parameters<typeof launchDecision>[1]) {
  const next = launchDecision(failed(stderr), previous, 0);
  if ("code" in next) throw new Error(`Expected another setup attempt, got exit ${next.code}: ${next.stderr}`);
  return next;
}

test.each([
  ["a file it can't create", race],
  ["a source that went away", (id: number) => `bwrap: Can't find source path /tmp/work/so-cmd-db-${id}: No such file or directory\n`],
  ["a destination that changed", (id: number) => `bwrap: Destination is not a file /tmp/work/so-cmd-db-${id}\n`],
] as const)("a mount race can clear after more than three setup failures: %s", (_, message) => {
  let previous = retry(message(1));
  for (let i = 2; i <= 4; i++) previous = retry(message(i), previous);
  expect(launchDecision({ ...failed(""), ran: true, status: 0 }, previous, 1_000)).toEqual({ code: 0, stderr: "" });
});

test.each([
  ["the same mount path", () => race(1)],
  ["a namespace denial with varying details", (i: number) => `bwrap: setting up uid map: Permission denied (${i})\n`],
] as const)("setup stops at three and preserves the last diagnostic for %s", (_, message) => {
  const one = retry(message(1));
  const two = retry(message(2), one);
  expect([one.delayMs, two.delayMs]).toEqual([50, 100]);
  expect(launchDecision(failed(message(3)), two, 150)).toEqual({ code: 126, stderr: `toolroll sandbox: nothing was started\n${message(3)}` });
});

test("a changing mount failure cannot retry beyond the time or attempt limit", () => {
  let previous = retry(race(1));
  expect(launchDecision(failed(race(2)), previous, 9_950)).toMatchObject({ code: 126 });
  expect(launchDecision(failed(race(2)), previous, 10_000)).toMatchObject({ code: 126 });
  for (let i = 2; i < 20; i++) previous = retry(race(i), previous);
  expect(launchDecision(failed(race(20)), previous, 8_000)).toMatchObject({ code: 126 });
});

test("only the start descriptor makes an exit the command's own, even for a zero exit or a stop", () => {
  const previous = retry(race(1));
  const failure = failed(race(2));
  expect(launchDecision({ ...failure, ran: true }, previous, 50)).toEqual({ code: 1, stderr: "" });
  expect(launchDecision({ ...failure, ran: true, status: 126 }, previous, 50)).toEqual({ code: 126, stderr: "" });
  expect(launchDecision({ ...failure, stopping: true }, previous, 50)).toEqual({ code: 143, stderr: "" });
  expect(launchDecision({ ...failure, status: 0 }, previous, 10_000)).toMatchObject({ code: 126 });
});

/** A launch that writes anywhere, with Toolroll's install write-denied as every real launch's is (fenceFor): a seccomp
 * helper Toolroll's user owns (this checkout's, on CI) serves it only inside those denies (sandbox-tools.ts). */
const own = (): FenceGrants => ({ ...NO_GRANTS, readOnly: toolrollInstall(null, homedir()) });

test.skipIf(process.platform !== "linux" || !linuxFenceAvailable())("native Linux: a launch runs exactly once, keeps its exit status, and never sees the start descriptor", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-launch-")));
  try {
    const log = join(dir, "ran.log");
    const wrapped = sandboxedSpawn("/bin/sh", ["-c", `echo once >> ${JSON.stringify(log)}; test -e /proc/self/fd/3 && echo fd3-open || echo fd3-closed; exit 7`], [join(dir, "denied")], own(), dir);
    const result = spawnSync(wrapped.file, wrapped.args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...wrapped.env } });
    expect(result.status, result.stderr).toBe(7);
    expect(result.stdout.trim()).toBe("fd3-closed");
    expect(readFileSync(log, "utf8")).toBe("once\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux" || !linuxFenceAvailable())("native Linux: where bubblewrap, socat or the seccomp helper is gone, nothing runs; with them, it does (positive control), and PATH never picks them", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-launch-")));
  try {
    const marker = join(dir, "ran");
    const wrapped = sandboxedSpawn("/bin/sh", ["-c", `touch ${JSON.stringify(marker)}`], [join(dir, "denied")], own(), dir);
    // The helper checks again for itself, at the exact paths it was handed (never PATH): bubblewrap gone from its path
    // is a machine without it.
    const spec = JSON.parse(wrapped.env[SANDBOX_LAUNCH_SPEC]!) as SandboxLaunchSpec;
    const gone = { [SANDBOX_LAUNCH_SPEC]: JSON.stringify({ ...spec, tools: { ...spec.tools, bwrap: { ...spec.tools.bwrap, real: join(dir, "gone", "bwrap") } } }) };
    const bare = spawnSync(wrapped.file, wrapped.args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...wrapped.env, ...gone } });
    expect(bare.status, bare.stderr).toBe(126);
    expect(bare.stderr).toMatch(/nothing was started: bwrap .*isn't there/);
    expect(() => readFileSync(marker)).toThrow();
    // A bubblewrap planted first on the launch's PATH is never the one that runs: root's own does.
    const planted = join(dir, "planted");
    mkdirSync(planted);
    // So is a `which`, a bash or a seccomp helper planted there: the helper's own lookups never see the launch's PATH.
    for (const name of ["bwrap", "which", "bash", "apply-seccomp"]) writeFileSync(join(planted, name), `#!/bin/sh\ntouch ${JSON.stringify(join(dir, "planted-ran"))}\necho ${JSON.stringify(join(planted, "bash"))}\n`, { mode: 0o755 });
    const ok = spawnSync(wrapped.file, wrapped.args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...wrapped.env, PATH: `${planted}:${process.env["PATH"] ?? ""}` } });
    expect(ok.status, ok.stderr).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("");
    expect(existsSync(join(dir, "planted-ran"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux" || !linuxFenceAvailable())("native Linux: a stop at any point of setup never lets the launch start afterwards, and ends nonzero", async () => {
  const { spawn } = await import("node:child_process");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-launch-")));
  try {
    for (const delay of [0, 30, 80, 150, 300, 600]) {
      const marker = join(dir, `ran-${delay}`);
      const wrapped = sandboxedSpawn("/bin/sh", ["-c", `touch ${JSON.stringify(marker)}; sleep 5`], [join(dir, "denied")], own(), dir);
      const child = spawn(wrapped.file, wrapped.args, { cwd: dir, env: { ...process.env, ...wrapped.env }, stdio: "ignore" });
      setTimeout(() => child.kill("SIGTERM"), delay);
      const status = await new Promise<number | null>(done => child.on("close", (code, signal) => done(code ?? (signal === null ? null : 143))));
      // Whenever it stopped, it ended nonzero; and a launch that hadn't started never started after the stop.
      expect(status, `${delay} ms`).not.toBe(0);
      const atClose = existsSync(marker);
      await new Promise(done => setTimeout(done, 500));
      if (!atClose) expect(existsSync(marker), `${delay} ms: started after the stop`).toBe(false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
