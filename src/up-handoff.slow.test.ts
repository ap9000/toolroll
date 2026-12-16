/**
 * `toolroll up` — terminal/non-terminal handoff, browser opener discipline, coding-agent
 * detection, and `--capacity` persistence/validation proofs.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, rmSync, existsSync, statSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { runOperate } from "./operate.js";
import { openStore } from "./store.js";
import { underAgent } from "./prompt.js";
import type { SignInOpener } from "./sign-in-page.js";
import { freePorts } from "../test/free-port.js";
import { createUpFixture, type UpFixture } from "../test/up-harness.js";

let fx: UpFixture;

beforeEach(async () => {
  fx = await createUpFixture();
});
afterEach(() => {
  fx.cleanup();
});

/**
 * The opener `up` hands its sign-in page to (eight k1), standing in for the platform's own: what it was started with is
 * kept, checked to carry nothing but the page's path, and the link that page carries is read from it, as a browser would.
 */
function signInOpener(opened: string[], onLink: (link: string) => void = () => {}): SignInOpener {
  return (command, args) => {
    expect(command).toBe(process.platform === "darwin" ? "open" : "xdg-open");
    expect(args).toHaveLength(1);
    expect(args[0]).toMatch(/\/\.toolroll-run\/sign-in-[A-Za-z0-9]{6}\/open\.html$/);
    expect(args.join(" ")).not.toMatch(/login|once|[A-Za-z0-9_-]{43}/);
    expect(statSync(args[0]!).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(args[0]!)).mode & 0o777).toBe(0o700);
    const link = /location\.replace\("([^"]+)"\)/.exec(readFileSync(args[0]!, "utf8"))![1]!;
    opened.push(link);
    onLink(link);
    // A real program that exits at once, successfully: the opener's channel waits on its exit.
    return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  };
}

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

  test("without a terminal it prints the handoff, points at onboard, and opens no browser", async ({ onTestFinished }) => {
    const [port] = await freePorts(1);
    // A credential never goes to TOOLROLL_BROWSER_COMMAND: only the platform's own opener, handed a page (eight k1).
    vi.stubEnv("TOOLROLL_BROWSER_COMMAND", join(fx.base, "logs-every-argument"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const opened: string[] = [];
    const code = await runOperate("up", ["--repo", fx.repo, "--port", String(port), "--for", "1200"], line => fx.lines.push(line), {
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

  // One test per kind of start: four in one took 47 of its 90 seconds on an idle machine and ran out on a loaded runner.
  test("at a terminal it opens a one-time sign-in and says where the password is; --no-open opens nothing", async () => {
    const [p15, p18] = await freePorts(2);
    const opened: string[] = [];
    expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p15), "--for", "1200"], line => fx.lines.push(line), {
      databaseFile: fx.db,
      upSeams: { terminal: true, env: {}, signInOpener: signInOpener(opened) },
    })).toBe(0);
    // Three lines (onboarding): where it is, that it opens signed in, and what to do if it doesn't. The browser gets a
    // one-time sign-in link that is never printed; neither is the password.
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${p15}/login/once/[A-Za-z0-9_-]{43}$`));
    const greeting = fx.lines.join("\n");
    const [, secret = ""] = readFileSync(join(fx.base, ".toolroll-secrets", "up-login.txt"), "utf8").trim().split(" ");
    expect(greeting).not.toContain(secret);
    expect(greeting).not.toContain("/login/once/");
    // Every start says where the password is saved and the exact command that shows it, whether or not the browser
    // opened, and never the password itself.
    const showsPassword = (said: string, file = join(fx.base, ".toolroll-secrets", "up-login.txt")): void => {
      expect(said).toContain(`Your password: run \`cat -- '${file}'\``);
    };
    showsPassword(greeting);
    // A person at a terminal reads at most one plain sentence about containment; --verbose adds the exact status.
    expect(fx.lines.join("\n")).not.toContain("watch: containment: ");
    expect(fx.lines.filter(line => line.startsWith("Agents run without Linux process containment")).length).toBeLessThanOrEqual(1);
    // onboard names the console where up last served it.
    expect(JSON.parse(readFileSync(join(fx.base, "up-console.json"), "utf8"))).toMatchObject({ url: `http://127.0.0.1:${p15}/` });
    fx.lines = [];
    expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p18), "--for", "1200", "--no-open"], line => fx.lines.push(line), {
      databaseFile: fx.db,
      upSeams: { terminal: true, env: {}, signInOpener: signInOpener(opened) },
    })).toBe(0);
    expect(opened).toHaveLength(1);
    showsPassword(fx.lines.join("\n"));
    expect(fx.lines.join("\n")).not.toContain(secret);
    // l1: the containment sentence is said once per installation, not on every start (where it applies: Linux).
    expect(fx.lines.filter(line => line.startsWith("Agents run without Linux process containment"))).toEqual([]);
  });

  test("at a terminal --verbose adds the exact containment status", async () => {
    const [p17] = await freePorts(1);
    expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p17), "--for", "1200", "--verbose"], line => fx.lines.push(line), {
      databaseFile: fx.db,
      upSeams: { terminal: true, env: {}, signInOpener: signInOpener([]) },
    })).toBe(0);
    expect(fx.lines.join("\n")).toContain("watch: containment: ");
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
        expect(await runOperate("up", [`--db=${relative}`, "--repo", fx.repo, "--port", String([p19, p20][index]!), "--for", "1200", "--no-open"], line => fx.lines.push(line), {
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

  test("a coding agent is known by its variables; a person's own CODEX_HOME is not one", () => {
    for (const env of [{ CLAUDECODE: "1" }, { CLAUDE_CODE_ENTRYPOINT: "cli" }, { CODEX_SANDBOX: "seatbelt" }, { CODEX_THREAD_ID: "t-1" }]) expect(underAgent(env)).toBe(true);
    for (const env of [{}, { CODEX_HOME: "/Users/alex/.codex" }, { CODEX_API_KEY: "sk-x" }, { CODEX_PROFILE: "work" }, { CODEX_MODEL: "gpt-5" }, { CLAUDECODE: "" }]) expect(underAgent(env)).toBe(false);
  });

  test("an agent that sets no variable is known by the program running the command", () => {
    for (const programs of [["zsh", "aider"], ["bash", "node", "copilot"], ["zsh", "node", "amp"], ["bash", "goose"], ["zsh", "codex"], ["sh", "python3.12", "aider"]]) {
      expect(underAgent({}, () => programs)).toBe(true);
    }
    for (const programs of [[], ["zsh", "login", "Terminal"], ["bash", "tmux"], ["zsh", "node", "vite"]]) expect(underAgent({}, () => programs)).toBe(false);
    // A person's own CODEX_ setting in a plain terminal leaves the prompts on.
    expect(underAgent({ CODEX_PROFILE: "work" }, () => ["zsh", "login"])).toBe(false);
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
      expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p16), "--for", "1200"], line => fx.lines.push(line), {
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
