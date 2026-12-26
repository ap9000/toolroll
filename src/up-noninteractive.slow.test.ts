import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runOperate } from "./operate.js";
import { underAgent } from "./prompt.js";
import { freePorts } from "../test/free-port.js";
import { createUpFixture, signInOpener, type UpFixture } from "../test/up-harness.js";

describe("toolroll up — handoff and capacity", () => {
  let fx: UpFixture;

  beforeEach(async () => {
    fx = await createUpFixture(100);
  });
  afterEach(() => {
    fx?.cleanup();
  });

  test("without a terminal it prints the handoff, points at onboard, and opens no browser", async ({ onTestFinished }) => {
    const [port] = await freePorts(1);
    // A credential never goes to TOOLROLL_BROWSER_COMMAND: only the platform's own opener, handed a page (eight k1).
    vi.stubEnv("TOOLROLL_BROWSER_COMMAND", join(fx.base, "logs-every-argument"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const opened: string[] = [];
    const code = await runOperate("up", ["--repo", fx.repo, "--port", String(port), "--for", "100"], line => fx.lines.push(line), {
      databaseFile: fx.db,
      upSeams: { terminal: false, signInOpener: signInOpener(opened) },
    });
    expect(code).toBe(0);
    const text = fx.lines.join("\n");
    const [, password = ""] = readFileSync(join(fx.base, ".toolroll-secrets", "up-login.txt"), "utf8").trim().split(" ");
    expect(text).not.toContain(password);
    expect(opened).toEqual([]);
    // A log (no terminal) keeps the exact containment status.
    expect(text).toContain("watch: containment: ");
  });

  test("under a coding agent, even at a terminal, it prints the handoff and never the password", async () => {
    // One port per start: the first console may still hold its port while the second starts (exit 3, port busy).
    const ports = await freePorts(2);
    for (const [index, env] of [{ CLAUDECODE: "1" }, { CODEX_SANDBOX: "seatbelt" }].entries()) {
      const p16 = ports[index]!;
      rmSync(join(fx.base, ".toolroll-secrets", "up-login.txt"), { force: true });
      for (const file of [fx.db, `${fx.db}-wal`, `${fx.db}-shm`]) rmSync(file, { force: true });
      fx.lines = [];
      const opened: string[] = [];
      expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p16), "--for", "100"], line => fx.lines.push(line), {
        databaseFile: fx.db,
        upSeams: { terminal: true, env, signInOpener: signInOpener(opened) },
      })).toBe(0);
      const text = fx.lines.join("\n");
      const [account = "", password = ""] = readFileSync(join(fx.base, ".toolroll-secrets", "up-login.txt"), "utf8").trim().split(" ");
      expect(text).toContain(`  login     ${account} — the password is in ${join(fx.base, ".toolroll-secrets", "up-login.txt")}`);
      expect(text).not.toContain(password);
      expect(text).not.toContain("Ctrl-C stops Toolroll");
      expect(opened).toEqual([]);
    }
  });
});

describe("toolroll up — handoff and capacity", () => {
  test("a coding agent is known by its variables; a person's own CODEX_HOME is not one", () => {
    for (const env of [{ CLAUDECODE: "1" }, { CLAUDE_CODE_ENTRYPOINT: "cli" }, { CODEX_SANDBOX: "seatbelt" }, { CODEX_THREAD_ID: "t-1" }]) expect(underAgent(env)).toBe(true);
    for (const env of [{}, { CODEX_HOME: "/Users/example/.codex" }, { CODEX_API_KEY: "sk-x" }, { CODEX_PROFILE: "work" }, { CODEX_MODEL: "gpt-5" }, { CLAUDECODE: "" }]) expect(underAgent(env)).toBe(false);
  });

  test("an agent that sets no variable is known by the program running the command", () => {
    for (const programs of [["zsh", "aider"], ["bash", "node", "copilot"], ["zsh", "node", "amp"], ["bash", "goose"], ["zsh", "codex"], ["sh", "python3.12", "aider"]]) {
      expect(underAgent({}, () => programs)).toBe(true);
    }
    for (const programs of [[], ["zsh", "login", "Terminal"], ["bash", "tmux"], ["zsh", "node", "vite"]]) expect(underAgent({}, () => programs)).toBe(false);
    // A person's own CODEX_ setting in a plain terminal leaves the prompts on.
    expect(underAgent({ CODEX_PROFILE: "work" }, () => ["zsh", "login"])).toBe(false);
  });
});
