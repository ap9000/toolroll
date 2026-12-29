import { once } from "node:events";
import { sendClaudeToken, watchClaudePipe } from "./exec.js";
import { spawn } from "node:child_process";
import { describe, expect, test } from "vitest";
import { drainPipesAfterExit } from "./pipes-after-exit.js";

/** Close-only waits (a spawn awaited on "close") never hang on a pipe something the child started still holds. */
describe("drainPipesAfterExit", () => {
  test("the parent closes the sign-in pipe as soon as it has written, even while the reader holds its end", async () => {
    const child = spawn(process.execPath, ["-e", `
      require("node:fs").readFileSync(3);
      process.stdin.resume();
      process.stdout.write("ready");
    `], { stdio: ["pipe", "pipe", "ignore", "pipe"] });
    watchClaudePipe(child, 3);
    const ready = once(child.stdout!, "data");
    const exited = once(child, "exit");
    try {
      sendClaudeToken(child, "fixture-pond-access");
      await Promise.race([ready, exited]);
      expect(child.exitCode).toBeNull();
      expect(child.stdio[3]?.destroyed).toBe(true);
    } finally {
      child.stdin!.end();
      await exited;
    }
  });

  test.skipIf(process.platform === "win32")("closes pipes a background job holds after the child exits, and says so", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 30 & echo pid=$!"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    let forced = false;
    drainPipesAfterExit(child, () => { forced = true; }, 300);
    const started = Date.now();
    await new Promise<void>(resolve => child.once("close", () => resolve()));
    const holder = Number(/pid=(\d+)/.exec(stdout)?.[1]);
    try {
      expect(forced).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      if (Number.isSafeInteger(holder) && holder > 1) { try { process.kill(holder, "SIGKILL"); } catch { /* gone */ } }
    }
  });

  test.skipIf(process.platform === "win32")("leaves an ordinary command alone: nothing forced, every byte read", async () => {
    const child = spawn("/bin/sh", ["-c", "printf one; printf two"], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    let forced = false;
    drainPipesAfterExit(child, () => { forced = true; }, 300);
    await new Promise<void>(resolve => child.once("close", () => resolve()));
    expect(forced).toBe(false);
    expect(stdout).toBe("onetwo");
  });
});
