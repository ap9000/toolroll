/**
 * Easy start (plan A, D): bare `toolroll` at a person's terminal, decided step by step against scripted seams — which
 * Toolroll it starts (the background service, else `up --laptop` as its own child), what it opens (the terminal UI as
 * the local owner, the browser through the console's link verb, or, with local mode off, today's browser flow), the
 * ask-once about the background, and what quitting does to the `up` it owns. And the gate in cli.ts: without a
 * terminal, with --json or under a coding agent, nothing here runs and bare `toolroll` behaves exactly as before.
 */
import { installLine as linuxSandboxInstallLine } from "./linux-packages.js";
import { describe, expect, test, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.js";
import { defaultEasyStartSeams, easyStartApplies, easyStartArgs, runEasyStart, spawnOwnedUp, START_OVER_POINTER, type EasyStartSeams, type OwnedUp } from "./easy-start.js";
import type { AttachProof } from "./console-instance.js";
import type { TuiExit, TuiSession } from "./tui-contract.js";
import { fakePid } from "../test/fake-pid.js";

const LIVE: AttachProof = { ok: true, url: "http://127.0.0.1:4999", port: 4999, pid: fakePid(1), build: "x" };
const NONE: AttachProof = { ok: false, state: "none", message: "no console is running" };

/** A child `up` this process "owns": running until stopped (or until `dies()` says it ended on its own). */
function fakeChild(pid = fakePid(2)) {
  let running = true, resolveExit: (code: number | null) => void = () => {};
  const exited = new Promise<number | null>(resolve => { resolveExit = resolve; });
  const child: OwnedUp & { stopped: number; dies: (lines?: string[], code?: number | null) => void } = {
    pid, exited, stopped: 0, running: () => running, tail: () => tailLines,
    stop: () => { child.stopped += 1; running = false; resolveExit(0); },
    dies: (lines, code = 1) => { tailLines = lines ?? []; running = false; resolveExit(code); },
  };
  let tailLines: string[] = [];
  return child;
}

type Script = {
  proofs?: AttachProof[];
  local?: ("on" | "off" | "absent" | "candidate")[];
  /** What the initialisation at the terminal answers (eight W2); default: it turns local mode on. */
  init?: boolean;
  service?: boolean;
  tui?: (session: TuiSession) => Promise<TuiExit>;
  asked?: boolean;
  backgroundOk?: boolean;
  /** The failed hand-over stopped this terminal's `up` and started it again (what a real failed service start does). */
  backgroundRestarts?: boolean;
  repo?: string | null;
  enrolled?: boolean;
  /** l1: the Linux sandbox programs this computer lacks, and why it can't sandbox (default: none, it can). */
  missing?: string[];
  problem?: string | null;
  /** l1: the database was made by a laptop start and never had local mode. */
  byLaptop?: boolean;
  savedLogin?: string | null;
  /** The database's folder is too deep for the console's socket: why, with the fix. */
  deep?: string | null;
};
function scripted(script: Script = {}) {
  const calls: string[] = [];
  const lines: string[] = [];
  /** Each initialisation asked for at the terminal (eight W2). */
  const inits: string[] = [];
  const children: ReturnType<typeof fakeChild>[] = [];
  const proofs = [...(script.proofs ?? [LIVE])];
  const local = [...(script.local ?? ["on"])];
  let asked = script.asked ?? false;
  const seams: EasyStartSeams = {
    databaseFile: "/tmp/none.db", cwd: "/work/shop", write: line => lines.push(line),
    prove: async () => (proofs.length > 1 ? proofs.shift()! : proofs[0]!),
    socketProblem: () => script.deep ?? null,
    localMode: () => (local.length > 1 ? local.shift()! : local[0]!),
    initLocal: async () => { inits.push("init"); return script.init ?? true; },
    sandbox: async () => ({ missing: script.missing ?? [], problem: script.problem ?? null }),
    passwordByLaptopStart: () => script.byLaptop ?? false,
    savedLogin: () => script.savedLogin ?? null,
    serviceInstalled: () => script.service ?? false,
    startService: async () => { calls.push("service"); return LIVE; },
    spawnUp: args => { calls.push(`spawn ${args.join(" ")}`); const child = fakeChild(fakePid(2 + children.length)); children.push(child); return child; },
    runUpForeground: async args => { calls.push(`foreground ${args.join(" ")}`.trim()); return 0; },
    openBrowser: url => { calls.push(`browser ${url}`); },
    openSignedIn: async () => { calls.push("signed-in browser"); return { ok: true, wait: async () => { calls.push("wait for the browser"); } }; },
    openTui: async session => { calls.push("tui"); return script.tui === undefined ? "stop" : script.tui(session); },
    backgroundOn: async foreground => {
      calls.push(`background ${foreground?.controllerPid ?? "-"}`);
      if (script.backgroundRestarts === true && foreground !== null) { children.at(-1)!.dies([], 0); await foreground.restart(); }
      return script.backgroundOk === false ? { ok: false, message: "no" } : { ok: true, message: "Toolroll now runs in the background." };
    },
    backgroundAsked: () => asked,
    recordBackgroundAnswer: yes => { asked = true; calls.push(`answer ${yes ? "yes" : "no"}`); },
    findRepo: async () => script.repo ?? null,
    enrolled: async () => script.enrolled ?? true,
    admit: async repo => { calls.push(`admit ${repo}`); return 0; },
    sleep: async () => {},
    startTimeoutMs: 5_000,
  };
  return { seams, calls, lines, children, inits };
}
const bare = { web: false, projectRoot: null };

describe("which invocations are an easy start", () => {
  test("only bare, --web and --project-root <dir>, at a person's terminal, never under an agent", () => {
    expect(easyStartArgs([])).toEqual({ web: false, projectRoot: null, port: null });
    expect(easyStartArgs(["--web", "--project-root", "/p"])).toEqual({ web: true, projectRoot: "/p", port: null });
    // Eight W2: --port <n> too (checked where it is used, so a bad one is told as such).
    expect(easyStartArgs(["--port", "4351", "--project-root", "/p"])).toEqual({ web: false, projectRoot: "/p", port: "4351" });
    // --verbose: `up`'s own, and its last output printed here if it stops on its own.
    expect(easyStartArgs(["--verbose"])).toEqual({ web: false, projectRoot: null, port: null, verbose: true });
    expect(easyStartArgs(["--verbose", "--verbose"])).toBeNull();
    for (const argv of [["--json"], ["--web", "--json"], ["--project-root"], ["--project-root", "--web"], ["scan"], ["/some/path"], ["--web", "--web"], ["--local"], ["--port"], ["--port", "--web"], ["--port", "1", "--port", "2"]]) expect(easyStartArgs(argv), argv.join(" ")).toBeNull();
    const person = { stdin: true, stdout: true, agent: false };
    expect(easyStartApplies([], person)).toBe(true);
    expect(easyStartApplies([], { ...person, stdin: false })).toBe(false);
    expect(easyStartApplies([], { ...person, stdout: false })).toBe(false);
    expect(easyStartApplies([], { ...person, agent: true })).toBe(false);
    expect(easyStartApplies(["--json"], person)).toBe(false);
  });

  test("cli.ts: without a terminal or under an agent, bare `toolroll` in a repository says what it would do, exactly as before", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-easy-gate-")));
    const quickStart = { findRepo: async () => "/work/shop", enrolled: async () => false, underAgent: true };
    const opened = vi.fn(async () => "leave" as const);
    for (const easyStart of [{ terminal: false, seams: { openTui: opened } }, { terminal: true, underAgent: true, seams: { openTui: opened } }]) {
      const out: string[] = [];
      const code = await main([], line => out.push(line), { operate: { databaseFile: join(dir, "none.db") }, quickStart, easyStart });
      expect(code).toBe(0);
      expect(out).toEqual(["Would start Toolroll for /work/shop (toolroll up)."]);
    }
    const json: string[] = [];
    await main(["--json"], line => json.push(line), { operate: { databaseFile: join(dir, "none.db") }, quickStart, easyStart: { terminal: true, underAgent: false, seams: { openTui: opened } } });
    expect(JSON.parse(json.join("\n"))).toMatchObject({ command: "toolroll", would: "start", dryRun: true });
    expect(opened).not.toHaveBeenCalled();
  });

  test("an explicit workbench launch explains why it needs a personal terminal", async () => {
    const openTui = vi.fn(async () => "leave" as const);
    const argv = ["--tui-binary", "/path/to/toolroll-tui"];
    for (const [terminal, expected] of [[false, "interactive input and output"], [true, "coding-agent session"]] as const) {
      const lines: string[] = [];
      expect(await main(argv, line => lines.push(line), { easyStart: { terminal, underAgent: true, seams: { openTui } } })).toBe(2);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(expected);
    }
    expect(openTui).not.toHaveBeenCalled();
    const { seams, calls } = scripted({ proofs: [LIVE], tui: async () => "leave" });
    expect(await main(argv, () => {}, { easyStart: { terminal: true, underAgent: false, seams } })).toBe(0);
    expect(calls).toEqual(["tui"]);
  });

  test("Lead provider recovery opens the existing settings form on the proven console", async () => {
    const { seams, calls } = scripted({ proofs: [LIVE], tui: async session => {
      expect(await session.openBrowser("lead-providers")).toBe("Opened Lead settings in your browser.");
      await session.openBrowser("standing-directions");
      expect(await session.openBrowser("projects")).toBe("Opened Projects in your browser.");
      expect(await session.openBrowser("/t/fix-button")).toBe("Opened in your browser.");
      await session.openBuilderPassword!("homepage-nameplate", false);
      await session.openBuilderPassword!("homepage-nameplate", true);
      return "leave";
    } });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(calls).toEqual(["tui", `browser ${new URL("/settings/lead#lead-config", LIVE.url).href}`, `browser ${new URL("/settings/agents#standing-directions", LIVE.url).href}`, `browser ${new URL("/projects", LIVE.url).href}`, "signed-in browser", `browser ${new URL("/t/homepage-nameplate#agents", LIVE.url).href}`, `browser ${new URL("/password/set?next=%2Ft%2Fhomepage-nameplate", LIVE.url).href}`]);
  });

  test("cli.ts: at a person's terminal, bare `toolroll` is the easy start", async () => {
    const { seams, calls } = scripted({ proofs: [LIVE], tui: async () => "leave" });
    const code = await main([], () => {}, { easyStart: { terminal: true, underAgent: false, seams } });
    expect(code).toBe(0);
    expect(calls).toEqual(["tui"]);
  });
});

describe("bare toolroll at a terminal", () => {
  test("a database too deep for the console's socket: refused at once with the fix, before anything is made or started (eight stranger 1)", async () => {
    const deep = "the database's folder is too deep for Toolroll's socket (177 of at most 103 bytes)";
    for (const local of ["absent", "candidate", "on"] as const) {
      const { seams, calls, lines, inits } = scripted({ proofs: [NONE], local: [local], deep });
      seams.sandbox = async () => { throw Error("must not probe the sandbox"); };
      expect(await runEasyStart("start", bare, seams)).toBe(3);
      expect(lines).toEqual([`Toolroll can't start: ${deep}.`]);
      // Nothing started, nothing waited for, nothing initialised.
      expect(calls).toEqual([]);
      expect(inits).toEqual([]);
    }
    // The browser roads that need no socket go on: a password install, and --web's own foreground `up`.
    const off = scripted({ proofs: [NONE], local: ["off"], deep });
    expect(await runEasyStart("start", bare, off.seams)).toBe(0);
    expect(off.calls).toEqual(["foreground"]);
    const web = scripted({ proofs: [NONE], local: ["on"], deep });
    expect(await runEasyStart("start", { web: true, projectRoot: null }, web.seams)).toBe(0);
    expect(web.calls).toEqual(["foreground --laptop"]);
  });

  test("the real seams on a too-deep database: the exact remedy at once, and no `up` is ever spawned", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "so-easy-deep-")));
    const folder = join(root, "d".repeat(60), "e".repeat(60));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const lines: string[] = [];
    const seams = defaultEasyStartSeams({ databaseFile: join(folder, "orders.db"), write: line => lines.push(line), build: "x", cwd: root, admit: async () => 0 });
    const spawned: string[] = [];
    const code = await runEasyStart("start", bare, { ...seams, spawnUp: args => { spawned.push(args.join(" ")); throw Error("must not start"); },
      // Nothing runs before the refusal: not even the sandbox probe.
      sandbox: async () => { throw Error("must not probe the sandbox"); }, initLocal: async () => { throw Error("must not initialise"); }, serviceInstalled: () => false });
    expect(code).toBe(3);
    expect(spawned).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^Toolroll can't start: the database's folder is too deep for Toolroll's socket \(\d+ of at most \d+ bytes\)\. Put it in a short folder only you can write \(at most \d+ bytes long\), for example: `[^`]+`, then run `TOOLROLL_DB=\S+\/orders\.db toolroll`\.$/);
    expect(existsSync(join(folder, "orders.db"))).toBe(false);
  });

  test("nothing running, no service: `up --laptop` starts as its own child, the terminal UI opens, and quitting with Stop drains it", async () => {
    const { seams, calls, children } = scripted({ proofs: [NONE, NONE, LIVE], local: ["absent", "on"] });
    expect(await runEasyStart("start", { web: false, projectRoot: "/p" }, seams)).toBe(0);
    expect(calls).toEqual(["spawn --laptop --no-open --project-root /p", "tui"]);
    expect(children[0]!.stopped).toBe(1);
  });

  test("the background service installed but stopped: started through its supervisor, never a second `up`; quitting leaves it running", async () => {
    let owned: boolean | null = null;
    const { seams, calls } = scripted({ proofs: [NONE], service: true, tui: async session => { owned = session.owned(); return "leave"; } });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(calls).toEqual(["service", "tui"]);
    expect(owned).toBe(false);
  });

  test("already running: attaches (adding this folder's repository the ordinary way) and opens the terminal UI", async () => {
    const { seams, calls } = scripted({ proofs: [LIVE], repo: "/tmp", enrolled: false, tui: async () => "leave" });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(calls).toEqual([`admit ${realpathSync("/tmp")}`, "tui"]);
  });

  test("a console that can't prove itself is refused; a child that dies while starting says why", async () => {
    const refused = scripted({ proofs: [{ ok: false, state: "refused", message: "the console's socket can't be trusted" }] });
    expect(await runEasyStart("start", bare, refused.seams)).toBe(3);
    expect(refused.lines).toEqual(["Toolroll can't open: the console's socket can't be trusted."]);
    const dying = scripted({ proofs: [NONE], local: ["absent"] });
    const spawn = dying.seams.spawnUp;
    dying.seams.spawnUp = args => { const child = spawn(args); (child as ReturnType<typeof fakeChild>).dies(["port 4180 is taken"]); return child; };
    expect(await runEasyStart("start", bare, dying.seams)).toBe(1);
    expect(dying.lines.at(-1)).toBe("Toolroll didn't start: port 4180 is taken.");
    expect(dying.calls).not.toContain("tui");
  });

  test("local mode off (an install with passwords): today's browser flow, nothing in the terminal writes", async () => {
    const live = scripted({ proofs: [LIVE], local: ["off"] });
    expect(await runEasyStart("start", bare, live.seams)).toBe(0);
    expect(live.calls).toEqual(["browser http://127.0.0.1:4999"]);
    const stopped = scripted({ proofs: [NONE], local: ["off"] });
    expect(await runEasyStart("start", { web: false, projectRoot: "/p" }, stopped.seams)).toBe(0);
    expect(stopped.calls).toEqual(["foreground --project-root /p"]);
  });

  test("--web: nothing running runs `up --laptop` in the foreground (it opens the browser); running, the link verb signs the browser in", async () => {
    const cold = scripted({ proofs: [NONE], local: ["absent"] });
    expect(await runEasyStart("start", { web: true, projectRoot: null }, cold.seams)).toBe(0);
    expect(cold.calls).toEqual(["foreground --laptop"]);
    const warm = scripted({ proofs: [LIVE] });
    expect(await runEasyStart("open", { web: true, projectRoot: null }, warm.seams)).toBe(0);
    // The link never comes back here: openSignedIn hands it to the browser itself (openLocalSignIn), never openBrowser.
    // Nothing else keeps this process (the console was already running): it waits for the browser to use the link, so
    // the page isn't deleted on exit before the browser reads it (eight k1).
    expect(warm.calls).toEqual(["signed-in browser", "wait for the browser"]);
    expect(warm.lines).toEqual(["Toolroll is on http://127.0.0.1:4999", "Opening Toolroll in your browser…"]);
    expect(warm.lines.join("\n")).not.toContain("/login/once/");
    // The browser opener failed: the way on is said (this terminal, or a password), never a link to paste.
    const failed = scripted({ proofs: [LIVE] });
    failed.seams.openSignedIn = async () => ({ ok: false, message: "the browser opener didn't start or failed" });
    expect(await runEasyStart("open", { web: true, projectRoot: null }, failed.seams)).toBe(3);
    expect(failed.lines).toEqual([
      "Toolroll is on http://127.0.0.1:4999, but it couldn't sign you in: the browser opener didn't start or failed.",
      "Run `toolroll` to use it in this terminal. To use a browser, run `toolroll password set` and sign in with that password.",
    ]);
  });

  test("unavailable terminal workbench fallback while owning `up`: prints `--web` guidance and stops `up` cleanly without opening a browser session", async () => {
    const { seams, calls, lines, children } = scripted({ proofs: [NONE, NONE, LIVE], local: ["absent", "on"] });
    const real = defaultEasyStartSeams({
      databaseFile: seams.databaseFile,
      write: line => lines.push(line),
      build: "x",
      cwd: seams.cwd,
      admit: async () => 0,
      screenReader: true,
    });
    expect(await runEasyStart("start", bare, { ...seams, openTui: real.openTui })).toBe(0);
    expect(children[0]!.stopped).toBe(1);
    expect(calls).toEqual(["spawn --laptop --no-open"]);
    expect(calls).not.toContain("signed-in browser");
    expect(calls.some(call => call.startsWith("browser "))).toBe(false);
    expect(lines).toContain("Terminal workbench unavailable: it works with screen readers.");
    expect(lines).toContain("Run `toolroll --web` to open Toolroll in your browser.");
    expect(lines).toContain("Toolroll stopped.");
    expect(lines.at(-1)).toBe("Reopen with: toolroll");
  });
});

describe("the terminal UI's w (eight k1)", () => {
  test("opens the browser only through the signed-in road (a page and the platform's opener), never openBrowser with a link", async () => {
    let said = "";
    const { seams, calls } = scripted({ proofs: [LIVE], tui: async session => { said = await session.openBrowser(); return "leave"; } });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(calls).toEqual(["tui", "signed-in browser"]);
    expect(said).toBe("Opened in your browser.");
    const refused = scripted({ proofs: [LIVE], tui: async session => { said = await session.openBrowser(); return "leave"; } });
    refused.seams.openSignedIn = async () => ({ ok: false, message: "this computer has no browser opener Toolroll can use" });
    expect(await runEasyStart("start", bare, refused.seams)).toBe(0);
    expect(said).toBe("The browser couldn't be opened: this computer has no browser opener Toolroll can use.");
    expect(refused.calls).toEqual(["tui"]);
  });
});

describe("a database made before the first start (eight W2: welcome, status or repos add ran first)", () => {
  test("no account and no local mode, nothing running: made password-free at this terminal, then the laptop road", async () => {
    const { seams, calls, inits } = scripted({ proofs: [NONE, LIVE], local: ["candidate", "on"] });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(inits).toEqual(["init"]);
    expect(calls).toEqual(["spawn --laptop --no-open", "tui"]);
  });

  test("when it couldn't be made password-free (no fence, an account appeared meanwhile): today's password road, never --laptop", async () => {
    const { seams, calls, inits } = scripted({ proofs: [NONE], local: ["candidate"], init: false });
    expect(await runEasyStart("start", { web: false, projectRoot: "/p" }, seams)).toBe(0);
    expect(inits).toEqual(["init"]);
    expect(calls).toEqual(["foreground --project-root /p"]);
  });

  test("a console of this database already running: nothing is initialised under it; today's browser flow", async () => {
    const { seams, calls, inits } = scripted({ proofs: [LIVE], local: ["candidate"] });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(inits).toEqual([]);
    expect(calls).toEqual(["browser http://127.0.0.1:4999"]);
  });

  test("an install with passwords, or one already password-free, is never initialised", async () => {
    for (const local of ["off", "on"] as const) {
      const { seams, inits } = scripted({ proofs: [NONE, LIVE], local: [local] });
      await runEasyStart("start", bare, seams);
      expect(inits, local).toEqual([]);
    }
  });

  test("cli.ts: without a terminal, under an agent or with --json, the initialisation is never reached", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-easy-init-")));
    const initLocal = vi.fn(async () => true);
    const quickStart = { findRepo: async () => "/work/shop", enrolled: async () => false, underAgent: true };
    for (const easyStart of [{ terminal: false }, { terminal: true, underAgent: true }]) {
      await main([], () => {}, { operate: { databaseFile: join(dir, "none.db") }, quickStart, easyStart: { ...easyStart, seams: { initLocal } } });
    }
    await main(["--json"], () => {}, { operate: { databaseFile: join(dir, "none.db") }, quickStart, easyStart: { terminal: true, underAgent: false, seams: { initLocal } } });
    expect(initLocal).not.toHaveBeenCalled();
  });
});

describe("--port (eight W2): carried to every start, never past a console it can't prove", () => {
  const port = { web: false, projectRoot: null, port: "4351" };
  test("the laptop road, the password road and --web each start `up` on exactly that port", async () => {
    const laptop = scripted({ proofs: [NONE, NONE, { ...LIVE, url: "http://127.0.0.1:4351", port: 4351 }], local: ["absent", "on"] });
    expect(await runEasyStart("start", port, laptop.seams)).toBe(0);
    expect(laptop.calls).toEqual(["spawn --laptop --no-open --port 4351", "tui"]);
    expect(laptop.lines.join("\n")).not.toContain("already set up");
    const password = scripted({ proofs: [NONE], local: ["off"] });
    expect(await runEasyStart("start", port, password.seams)).toBe(0);
    expect(password.calls).toEqual(["foreground --port 4351"]);
    const web = scripted({ proofs: [NONE], local: ["absent"] });
    expect(await runEasyStart("start", { ...port, web: true, projectRoot: "/p" }, web.seams)).toBe(0);
    expect(web.calls).toEqual(["foreground --laptop --project-root /p --port 4351"]);
  });

  test("this database's console already running elsewhere: proved, attached, and the port it keeps is said; nothing else starts", async () => {
    const on = scripted({ proofs: [LIVE], local: ["on"], tui: async () => "leave" });
    expect(await runEasyStart("start", port, on.seams)).toBe(0);
    expect(on.calls).toEqual(["tui"]);
    expect(on.lines).toContain("Toolroll is already set up on port 4999, so it opens there.");
    const off = scripted({ proofs: [LIVE], local: ["off"] });
    expect(await runEasyStart("start", port, off.seams)).toBe(0);
    expect(off.calls).toEqual(["browser http://127.0.0.1:4999"]);
    // A console that can't prove itself is refused, port or not: never attached to.
    const refused = scripted({ proofs: [{ ok: false, state: "refused", message: "the console's socket can't be trusted" }] });
    expect(await runEasyStart("start", port, refused.seams)).toBe(3);
    expect(refused.calls).toEqual([]);
  });

  test("a port that isn't a whole number from 1 to 65535 is refused before anything runs", async () => {
    for (const bad of ["0", "65536", "abc", "12.5", "1e3"]) {
      const { seams, calls, lines } = scripted({ proofs: [NONE], local: ["absent"] });
      expect(await runEasyStart("start", { ...port, port: bad }, seams), bad).toBe(2);
      expect(calls).toEqual([]);
      expect(lines).toEqual(["--port is a whole number from 1 to 65535."]);
    }
  });
});

describe("ask once, and quitting", () => {
  test("asked only while this terminal owns the `up` and it was never asked; yes hands over from that `up` to the service", async () => {
    let before: boolean | null = null, after: boolean | null = null, said = "";
    const { seams, calls, children } = scripted({
      proofs: [NONE, LIVE], local: ["absent", "on"],
      tui: async session => { before = session.shouldAskBackground(); said = await session.answerBackground(true); after = session.shouldAskBackground(); return session.owned() ? "stop" : "leave"; },
    });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(before).toBe(true);
    expect(after).toBe(false);
    expect(said).toBe("Toolroll now runs in the background.");
    expect(calls).toEqual(["spawn --laptop --no-open", "tui", "answer yes", `background ${fakePid(2)}`]);
    // The service took over: quitting doesn't stop anything.
    expect(children[0]!.stopped).toBe(0);
  });

  test("no: recorded, never asked again; already asked, or a service runs it: never asked", async () => {
    const asks: boolean[] = [];
    const no = scripted({ proofs: [NONE, LIVE], local: ["absent", "on"], tui: async session => { await session.answerBackground(false); asks.push(session.shouldAskBackground()); return "stop"; } });
    await runEasyStart("start", bare, no.seams);
    expect(no.calls).toEqual(["spawn --laptop --no-open", "tui", "answer no"]);
    expect(asks).toEqual([false]);
    const before = scripted({ proofs: [NONE, LIVE], local: ["absent", "on"], asked: true, tui: async session => { asks.push(session.shouldAskBackground()); return "stop"; } });
    await runEasyStart("start", bare, before.seams);
    const service = scripted({ proofs: [NONE], service: true, tui: async session => { asks.push(session.shouldAskBackground()); return "leave"; } });
    await runEasyStart("start", bare, service.seams);
    expect(asks).toEqual([false, false, false]);
  });

  test("q → Keep running in the background: handed over; when the handover fails, the `up` it owns is stopped", async () => {
    const kept = scripted({ proofs: [NONE, LIVE], local: ["absent", "on"], tui: async () => "keep" });
    await runEasyStart("start", bare, kept.seams);
    expect(kept.calls).toEqual(["spawn --laptop --no-open", "tui", `background ${fakePid(2)}`]);
    expect(kept.children[0]!.stopped).toBe(0);
    expect(kept.lines.at(-1)).toBe("Reopen with: toolroll");
    const failed = scripted({ proofs: [NONE, LIVE], local: ["absent", "on"], backgroundOk: false, tui: async () => "keep" });
    await runEasyStart("start", bare, failed.seams);
    expect(failed.children[0]!.stopped).toBe(1);
    expect(failed.lines).toContain("Toolroll stopped.");
    // The hand-over stopped this terminal's `up` and started a new one before failing: the new one is what stops, and
    // "stopped" is said only once it has (everyday-8 #9: the old one was stopped again while the new one ran on).
    const restarted = scripted({ proofs: [NONE, LIVE, LIVE], local: ["absent", "on"], backgroundOk: false, backgroundRestarts: true, tui: async () => "keep" });
    await runEasyStart("start", bare, restarted.seams);
    expect(restarted.children).toHaveLength(2);
    expect(restarted.children[1]!.stopped).toBe(1);
    expect(restarted.children[1]!.running()).toBe(false);
    expect(restarted.lines).toContain("Toolroll stopped.");
  });
});

describe("the `up` it owns", () => {
  test("an ordinary child with an IPC channel (so `up` drains when this process goes), its output kept off the screen; Stop ends it", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-easy-child-")));
    const entry = join(dir, "fake-up.mjs");
    // Stands in for the CLI: says how it was started and whether it has a parent channel, then waits for SIGTERM.
    writeFileSync(entry, `console.log(JSON.stringify({ args: process.argv.slice(2), channel: typeof process.send === "function" }));
process.on("SIGTERM", () => { console.log("draining"); process.exit(0); });
setInterval(() => {}, 1000);
`);
    const child = spawnOwnedUp(["--laptop", "--no-open"], { cwd: dir, databaseFile: join(dir, "state.db"), entry });
    await vi.waitFor(() => expect(child.tail().length).toBeGreaterThan(0));
    expect(JSON.parse(child.tail()[0]!)).toEqual({ args: ["up", "--laptop", "--no-open", "--db", join(dir, "state.db")], channel: true });
    expect(child.running()).toBe(true);
    child.stop();
    expect(await child.exited).toBe(0);
    expect(child.running()).toBe(false);
    expect(child.tail()).toContain("draining");
  });
});

describe("l1: a Linux computer missing the sandbox's programs (stranger test, Ubuntu 24.04)", () => {
  test("a new install, nothing running: names exactly the missing ones with the install line; nothing initialised, nothing started", async () => {
    for (const local of ["absent", "candidate"] as const) {
      for (const args of [bare, { web: true, projectRoot: "/p" }]) {
        const { seams, calls, lines, inits } = scripted({ proofs: [NONE], local: [local], missing: ["socat", "ripgrep"] });
        expect(await runEasyStart("start", args, seams), local).toBe(3);
        expect(lines).toEqual([
          "Toolroll needs socat and ripgrep to keep its own files private on this computer.",
          `Install them, then run toolroll again: ${linuxSandboxInstallLine(["socat", "ripgrep"])}`,
        ]);
        expect(inits).toEqual([]);
        expect(calls).toEqual([]);
        expect(lines.join("\n")).not.toContain("password");
      }
    }
  });

  test("once they are installed, the same start goes password-free (the laptop road)", async () => {
    const { seams, calls, inits } = scripted({ proofs: [NONE, LIVE], local: ["candidate", "on"], missing: [] });
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(inits).toEqual(["init"]);
    expect(calls).toEqual(["spawn --laptop --no-open", "tui"]);
  });

  test("an install with passwords, or a console already running, is never stopped for them", async () => {
    const off = scripted({ proofs: [NONE], local: ["off"], missing: ["socat"] });
    expect(await runEasyStart("start", bare, off.seams)).toBe(0);
    expect(off.calls).toEqual(["foreground"]);
    const running = scripted({ proofs: [LIVE], local: ["candidate"], missing: ["socat"] });
    expect(await runEasyStart("start", bare, running.seams)).toBe(0);
    expect(running.calls).toEqual(["browser http://127.0.0.1:4999"]);
  });

  test("a password install a laptop start made: one line pointing at the guide's steps to start over, then today's road", async () => {
    const cold = scripted({ proofs: [NONE], local: ["off"], byLaptop: true });
    expect(await runEasyStart("start", bare, cold.seams)).toBe(0);
    expect(cold.lines).toEqual([START_OVER_POINTER]);
    expect(cold.calls).toEqual(["foreground"]);
    const running = scripted({ proofs: [LIVE], local: ["off"], byLaptop: true });
    expect(await runEasyStart("start", bare, running.seams)).toBe(0);
    expect(running.lines[0]).toBe(START_OVER_POINTER);
    // A password install made any other way (a plain `up`): nothing about starting over.
    const plain = scripted({ proofs: [NONE], local: ["off"], byLaptop: false });
    await runEasyStart("start", bare, plain.seams);
    expect(plain.lines).toEqual([]);
  });

  test("the real check reads only the database's two facts: laptop-made with no local mode, never a saved login", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdirSync } = await import("node:fs");
    const { openStore } = await import("./store.js");
    const { hashToken } = await import("./scope.js");
    const { defaultEasyStartSeams } = await import("./easy-start.js");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-easy-l1-pointer-")));
    const make = (name: string, laptop: boolean, local = false): string => {
      mkdirSync(join(dir, name, ".toolroll-secrets"), { recursive: true, mode: 0o700 });
      const file = join(dir, name, "orders.db");
      const store = openStore(file, laptop ? { createdBy: "laptop" } : {});
      store.bootstrapApproverIfNone("dev", hashToken("minted"), new Date());
      if (local) store.handle.prepare("INSERT INTO local_mode (id, owner, generation, enabled, initialized_at, changed_at) VALUES (1, 'dev', 2, 0, ?, ?)").run("2026-11-13T00:00:00.000Z", "2026-11-13T00:00:00.000Z");
      store.close();
      // The saved login is a FIFO: any read of it would block this test for good.
      execFileSync("mkfifo", [join(dir, name, ".toolroll-secrets", "up-login.txt")]);
      return file;
    };
    const check = (file: string) => defaultEasyStartSeams({ databaseFile: file, write: () => {}, build: "x", admit: async () => 0 }).passwordByLaptopStart();
    expect(check(make("laptop", true))).toBe(true);
    expect(check(make("plain-up", false))).toBe(false);
    expect(check(make("was-local", true, true))).toBe(false);
    expect(check(join(dir, "none", "orders.db"))).toBe(false);
  });

  test("preflight: a sandbox that can't start stops the first start before anything is made, with its repair and an explicit password road", async () => {
    const problem = "bubblewrap can't start a sandbox here (unprivileged user namespaces may be off)";
    const { seams, lines, inits, calls } = scripted({ proofs: [NONE], local: ["absent"], problem });
    seams.sandbox = async () => ({ missing: [], problem, repair: ["Fix it with:", "  chmod go-w '/home/someone/.npm-global'"] });
    expect(await runEasyStart("start", bare, seams)).toBe(3);
    expect(lines).toEqual([`Agents can't run in a sandbox here: ${problem}.`, "Fix it with:", "  chmod go-w '/home/someone/.npm-global'", "Then run toolroll again.",
      "To start now with a password instead, run `toolroll up`. Agents then run only once the sandbox works."]);
    expect(inits).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("preflight: everything that would stop it is listed together, each with its fix; a missing browser is advice, never a stop", async () => {
    const { seams, lines, inits, calls } = scripted({ proofs: [NONE], local: ["candidate"], missing: ["bubblewrap"] });
    seams.prerequisites = async () => ({ blockers: [["Toolroll needs git 2.41 or newer, and this machine's git is 2.39.5. Install a newer git."], ["Toolroll can't read when a process started here: install procps."]],
      advisories: ["No browser opens here (there is no display here): the terminal workbench doesn't need one, and Toolroll prints its address."] });
    expect(await runEasyStart("start", bare, seams)).toBe(3);
    expect(lines[0]).toBe("Toolroll can't start on this computer yet. Fix these, then run toolroll again:");
    expect(lines.filter(line => /^\d\. /.test(line)).map(line => line.slice(0, 18))).toEqual(["1. Toolroll needs ", "2. Toolroll needs ", "3. Toolroll can't "]);
    expect(lines.join("\n")).not.toContain("password");
    expect(inits).toEqual([]);
    expect(calls).toEqual([]);
    // Only advice: the start goes on.
    const fine = scripted({ proofs: [NONE, LIVE], local: ["candidate", "on"] });
    fine.seams.prerequisites = async () => ({ blockers: [], advisories: ["No browser opens here (this is an SSH session): the terminal workbench doesn't need one, and Toolroll prints its address."] });
    expect(await runEasyStart("start", bare, fine.seams)).toBe(0);
    expect(fine.calls).toEqual(["spawn --laptop --no-open", "tui"]);
  });

  test("a new install that still can't go password-free (no sandbox for another reason): why, and where its password is", async () => {
    // The preflight passed (the sandbox worked then); making local mode still failed.
    const { seams, lines } = scripted({ proofs: [NONE, LIVE], local: ["absent", "off"], init: false, problem: null, savedLogin: "/tmp/t-home/.config/toolroll/.toolroll-secrets/up-login.txt" });
    const answers = [{ missing: [], problem: null }, { missing: [], problem: "bubblewrap can't start a sandbox here (unprivileged user namespaces may be off)" }];
    seams.sandbox = async () => answers.length > 1 ? answers.shift()! : answers[0]!;
    // The `up` it started runs until stopped (Ctrl-C): stopped here once the words are out.
    const spawn = seams.spawnUp;
    seams.spawnUp = args => { const child = spawn(args); setTimeout(() => child.stop(), 20); return child; };
    expect(await runEasyStart("start", bare, seams)).toBe(0);
    expect(lines).toContain("Toolroll can't start without a password here: bubblewrap can't start a sandbox here (unprivileged user namespaces may be off).");
    expect(lines).toContain("Toolroll is on http://127.0.0.1:4999. Your password: run `cat -- '/tmp/t-home/.config/toolroll/.toolroll-secrets/up-login.txt'`");
    expect(lines.join("\n")).not.toContain("Sign in with your password");
  });

  test("cli.ts, the real seams (but no real `up`): a missing program stops the first start before the database is even made", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "so-easy-l1-")));
    const file = join(dir, "toolroll", "orders.db");
    const out: string[] = [];
    const code = await main([], line => out.push(line), { operate: { databaseFile: file }, easyStart: { terminal: true, underAgent: false, seams: {
      sandbox: async () => ({ missing: ["socat"], problem: null }),
      // This folder's own depth isn't what this test is about (a temp folder can be deep): its socket fits.
      socketProblem: () => null,
      // Never a real `up` from a test, even if the stop regressed: those starts fail here instead.
      spawnUp: () => { throw Error("started an up"); }, runUpForeground: async () => { throw Error("started an up"); },
    } } });
    expect(code).toBe(3);
    expect(out.join("\n")).toContain(linuxSandboxInstallLine(["socat"]));
    expect(existsSync(file)).toBe(false);
  });
});

describe("the `up` it started stops on its own (stranger test, Linux stall 1)", () => {
  const STOPPED = "Toolroll's background worker stopped. Run `toolroll --verbose` to see why.";
  const OUTPUT = ["[worker] Error: VIEWs and/or subqueries nested too deep", "[worker]     at prepare (work-index.js:503:9)", "up: VIEWs and/or subqueries nested too deep"];
  const tick = () => new Promise(resolve => setImmediate(resolve));

  test("a non-zero exit: the screen hears it at once, quitting says it again, the exit is 1, and its output stays off the terminal", async () => {
    const heard: (string | null)[] = [];
    const { seams, lines, children } = scripted({ proofs: [NONE, NONE, LIVE], local: ["absent", "on"], tui: async session => {
      heard.push(session.stopped?.() ?? null);
      children[0]!.dies(OUTPUT);
      await tick();
      heard.push(session.stopped?.() ?? null);
      return "leave";
    } });
    expect(await runEasyStart("start", bare, seams)).toBe(1);
    expect(heard).toEqual([null, STOPPED]);
    expect(lines.at(-1)).toBe(STOPPED);
    expect(lines.join("\n")).not.toContain("VIEWs");
    expect(lines).not.toContain("Toolroll stopped.");
  });

  test("--verbose goes to `up`, and only then is its last output printed here, before the line", async () => {
    const { seams, lines, calls, children } = scripted({ proofs: [NONE, NONE, LIVE], local: ["absent", "on"], tui: async () => {
      children[0]!.dies(OUTPUT);
      await tick();
      return "leave";
    } });
    expect(await runEasyStart("start", { ...bare, verbose: true }, seams)).toBe(1);
    expect(calls[0]).toBe("spawn --laptop --no-open --verbose");
    expect(lines.slice(-4)).toEqual([...OUTPUT, STOPPED]);
  });

  test("a stop the person or Toolroll asked for (Stop on quit, a signal), or a clean exit, is never said; the exit is 0", async () => {
    const quit = scripted({ proofs: [NONE, NONE, LIVE], local: ["absent", "on"], tui: async () => "stop" });
    expect(await runEasyStart("start", bare, quit.seams)).toBe(0);
    expect(quit.lines).toContain("Toolroll stopped.");
    expect(quit.lines.at(-1)).toBe("Reopen with: toolroll");
    expect(quit.lines).not.toContain(STOPPED);
    for (const code of [0, null]) {
      const heard: (string | null)[] = [];
      const ended = scripted({ proofs: [NONE, NONE, LIVE], local: ["absent", "on"], tui: async session => {
        ended.children[0]!.dies(["draining"], code);
        await tick();
        heard.push(session.stopped?.() ?? null);
        return "leave";
      } });
      expect(await runEasyStart("start", bare, ended.seams), String(code)).toBe(0);
      expect(heard).toEqual([null]);
      expect(ended.lines).not.toContain(STOPPED);
    }
  });
});
