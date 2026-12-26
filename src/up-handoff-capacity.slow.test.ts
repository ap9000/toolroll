// Keep the real console and worker on darwin. The --for window starts after
// readiness and the handoff, so no assertion needs an extra second of uptime.
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { runOperate } from "./operate.js";
import { openStore } from "./store.js";
import { freePorts } from "../test/free-port.js";
import { createUpFixture, type UpFixture } from "../test/up-harness.js";

let fx: UpFixture;

beforeEach(async () => {
  fx = await createUpFixture(100);
});
afterEach(() => {
  fx?.cleanup();
});

describe("toolroll up — handoff and capacity", () => {
  test.each([0, 3])("--capacity is recorded and a built-in worker restart keeps saved capacity %s", async savedCapacity => {
    const [p11, p12] = await freePorts(2);
    expect(await fx.up(["--capacity", "3"], p11, line => {
      if (savedCapacity !== 0) return;
      // Drain while the worker is alive; shutdown retires it before up() returns.
      const started = JSON.parse(line);
      const store = openStore(fx.db);
      try {
        expect(store.setRunnerCapacity(String(started.runner), 0, String(started.approver), new Date())).toMatchObject({ ok: true, before: 3, after: 0 });
      } finally { store.close(); }
    })).toBe(0);
    const answer = fx.envelope();
    const runner = String(answer["runner"]);
    let store = openStore(fx.db);
    try {
      expect(store.getRunner(runner)?.runner.capacity).toBe(savedCapacity);
      const entry = store.handle.prepare("SELECT actor, action, detail FROM action_ledger WHERE action = ?").get(`worker capacity: ${runner}`);
      expect(entry).toMatchObject({ actor: String(answer["approver"]), detail: "1 → 3" });
    } finally {
      store.close();
    }
    fx.lines = [];
    expect(await fx.up([], p12)).toBe(0);
    store = openStore(fx.db);
    try {
      expect(store.getRunner(runner)?.runner.capacity).toBe(savedCapacity);
    } finally {
      store.close();
    }
  });

  test("--capacity must be a whole number from 1 to 64, refused before anything starts", async () => {
    const [p13] = await freePorts(1);
    for (const bad of ["0", "65", "1.5", "two"]) {
      fx.lines = [];
      expect(await fx.up(["--capacity", bad], p13)).toBe(2);
      expect(fx.envelope()).toMatchObject({ ok: false, reason: "usage" });
    }
    expect(existsSync(join(fx.base, ".toolroll-secrets", "up-login.txt"))).toBe(false);
  });

  // Its own test: two fresh databases (every migration runs) kept the handoff test near its limit on loaded runners.
  test("a relative --db that starts with a dash or a tilde prints one absolute, quoted path", async () => {
    const [p19, p20] = await freePorts(2);
    const showsPassword = (said: string, file: string): void => {
      expect(said).toContain(`Your password: run \`cat -- '${file}'\``);
    };
    // A relative --db that starts with a dash or a tilde still prints one absolute, quoted path, never an option or
    // another user's home.
    const cwd = process.cwd();
    try {
      process.chdir(fx.base);
      for (const [index, relative] of (["-state/orders.db", "~root/state/orders.db"] as const).entries()) {
        mkdirSync(join(fx.base, dirname(relative)), { recursive: true });
        fx.lines = [];
        expect(await runOperate("up", [`--db=${relative}`, "--repo", fx.repo, "--port", String([p19, p20][index]!), "--for", "100", "--no-open"], line => fx.lines.push(line), {
          upSeams: { terminal: true, env: {} },
        })).toBe(0);
        const file = join(realpathSync(fx.base), dirname(relative), ".toolroll-secrets", "up-login.txt");
        const [, own = ""] = readFileSync(file, "utf8").trim().split(" ");
        showsPassword(fx.lines.join("\n"), file);
        expect(own).not.toBe("");
        expect(fx.lines.join("\n")).not.toContain(own);
      }
    } finally { process.chdir(cwd); }
  });

});
