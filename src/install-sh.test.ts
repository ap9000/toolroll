/**
 * install.sh's start (easy-start plan G): piped into sh, the script's input is the download, so it opens Toolroll on the
 * terminal itself (/dev/tty) and, with no terminal at all, prints a start command whose folder is quoted for a shell.
 * Every program it calls (node, npm, toolroll) is a stub on PATH; HOME is a temp folder; nothing is installed.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { newerGitHow } from "./git-floor.js";

const INSTALL = fileURLToPath(new URL("../install.sh", import.meta.url));

let base: string;
let stubs: string;
let record: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "so-install-"));
  stubs = join(base, "bin");
  record = join(base, "started.txt");
  mkdirSync(stubs);
  const stub = (name: string, body: string) => { writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`); chmodSync(join(stubs, name), 0o755); };
  // node: its version (NODE_STUB_VERSION, the store's floor by default) and its SQLite (NODE_STUB_SQLITE, a patched one
  // by default: the engine's floor, src/engine-sqlite-floor.ts).
  stub("node", `[ "$2" = process.versions.sqlite ] && { echo "\${NODE_STUB_SQLITE-3.53.4}"; exit 0; }\necho "\${NODE_STUB_VERSION:-22.20.0}"`);
  // The Linux sandbox tools, there by default (a test that wants one missing removes it), so a Linux host's own
  // programs never decide what these tests see.
  for (const name of ["bwrap", "socat", "rg", "bash", "which"]) stub(name, "exit 0");
  stub("npm", `[ "$1" = ls ] && exit 1\n[ "$1" = install ] && : > "${base}/npm-installed"\nexit 0`);
  // git: its version (GIT_STUB_VERSION), and the repository a folder is in (a folder with a .git directory).
  stub("git", `[ "$1" = --version ] && { echo "git version \${GIT_STUB_VERSION:-2.43.0}"; exit 0; }\ncase " $* " in *" --absolute-git-dir "*) [ -d .git ] && { echo "$(pwd -P)/.git"; exit 0; }; exit 128 ;; *" rev-parse "*) [ -d .git ] && { pwd -P; exit 0; }; exit 128 ;; *" config "*) exit 1 ;; esac\nexit 0`);
  // The installed command: --version answers; a start records its arguments, one per line, and whether stdin is a
  // terminal, and the folder it started in.
  stub("toolroll", `[ "$1" = --version ] && { echo "toolroll 9.9.9"; exit 0; }\n{ for a in "$@"; do printf '%s\\n' "$a"; done; if [ -t 0 ]; then echo TTY; else echo NO-TTY; fi; } > "${record}"\npwd -P > "${record}.cwd"`);
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

/** Run a command in a NEW session (no controlling terminal, as under a pipe from curl with no terminal at all). */
function run(command: string, args: string[], env: Record<string, string>, stdin: "pipe" | "ignore" = "pipe", cwd = base): Promise<{ code: number | null; out: string }> {
  return new Promise(resolve => {
    // detached: setsid(2), so /dev/tty can't be opened unless something (script) gives the session a terminal.
    const child = spawn(command, args, {
      detached: true, cwd,
      // stdin piped, as from curl; script(1) on macOS refuses a socket for its input, so it gets /dev/null.
      stdio: [stdin, "pipe", "pipe"],
      env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: join(base, "home"), XDG_CONFIG_HOME: join(base, "xdg"), LC_ALL: "C", ...env },
    });
    let out = "";
    child.stdout!.on("data", chunk => { out += String(chunk); });
    child.stderr!.on("data", chunk => { out += String(chunk); });
    // A script that exits first closes its stdin: that write's EPIPE is not this test's answer, the exit code is.
    child.stdin?.on("error", () => {});
    child.stdin?.end("");
    child.on("exit", code => resolve({ code, out }));
  });
}
const started = (): string[] => readFileSync(record, "utf8").trimEnd().split("\n");

describe("install.sh starts Toolroll on the terminal, or says how", () => {
  test("eight stranger 5: the older standing-orders package is removed first, by name, and nothing else; never --force", async () => {
    const calls = join(base, "npm-calls");
    const npm = (installed: boolean) => { writeFileSync(join(stubs, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${calls}"\n[ "$1" = ls ] && exit ${installed ? 0 : 1}\nexit 0\n`); chmodSync(join(stubs, "npm"), 0o755); };
    npm(true);
    const old = await run("sh", [INSTALL], { SO_NO_START: "1" });
    expect(old.code, old.out).toBe(0);
    expect(old.out).toContain("Removing the older standing-orders package first (npm uninstall -g standing-orders)");
    expect(readFileSync(calls, "utf8").trimEnd().split("\n")).toEqual([
      "ls -g standing-orders --depth=0", "uninstall -g standing-orders --no-fund --no-audit --loglevel=error", "install -g toolroll@latest --no-fund --no-audit --loglevel=error"]);
    rmSync(calls);
    npm(false);
    const fresh = await run("sh", [INSTALL], { SO_NO_START: "1" });
    expect(fresh.code, fresh.out).toBe(0);
    expect(fresh.out).not.toContain("Removing");
    expect(readFileSync(calls, "utf8").trimEnd().split("\n")).toEqual(["ls -g standing-orders --depth=0", "install -g toolroll@latest --no-fund --no-audit --loglevel=error"]);
  });

  test("an old service set up from the standing-orders package is named, with the command that sets it up again; others aren't", async () => {
    writeFileSync(join(stubs, "npm"), `#!/bin/sh\n[ "$1" = ls ] && exit 0\nexit 0\n`); chmodSync(join(stubs, "npm"), 0o755);
    const agents = join(base, "home", "Library", "LaunchAgents");
    mkdirSync(agents, { recursive: true });
    writeFileSync(join(agents, "com.standing-orders.watch.shop.plist"), "<string>/home/me/.npm-global/lib/node_modules/standing-orders/dist/bin.js</string>\n");
    writeFileSync(join(agents, "com.example.other.plist"), "<string>/usr/local/bin/other</string>\n");
    const units = join(base, "xdg", "systemd", "user");
    mkdirSync(units, { recursive: true });
    writeFileSync(join(units, "standing-orders-watch.service"), "ExecStart=/usr/bin/node /home/me/.npm-global/lib/node_modules/standing-orders/dist/bin.js watch\n");
    const result = await run("sh", [INSTALL], { SO_NO_START: "1" });
    expect(result.code, result.out).toBe(0);
    const said = result.out.split("\n").filter(line => line.startsWith("Your Toolroll service"));
    expect(said).toEqual([
      `Your Toolroll service ran from the old package (${join(agents, "com.standing-orders.watch.shop.plist")}). Set it up again with toolroll daemon install (or toolroll background on to keep the whole app running) once this finishes.`,
      `Your Toolroll service ran from the old package (${join(units, "standing-orders-watch.service")}). Set it up again with toolroll daemon install (or toolroll background on to keep the whole app running) once this finishes.`,
    ]);
    // Said before the package goes; the service files themselves are left as they were.
    expect(result.out.indexOf("Your Toolroll service")).toBeLessThan(result.out.indexOf("Removing the older standing-orders package"));
    expect(existsSync(join(agents, "com.standing-orders.watch.shop.plist"))).toBe(true);
  });

  test("SO_NO_START=1 installs only and prints the quoted start command", async () => {
    const projects = join(base, "projects");
    const result = await run("sh", [INSTALL], { SO_NO_START: "1", SO_PROJECTS: projects });
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain(`Start it with: toolroll --project-root '${projects}'`);
    expect(existsSync(record)).toBe(false);
  });

  test("with no terminal at all (piped, a new session), it prints the quoted command and exits 0", async () => {
    const projects = join(base, "projects");
    const result = await run("sh", [INSTALL], { SO_PROJECTS: projects });
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain(`Start it with: toolroll --project-root '${projects}'`);
    expect(existsSync(record)).toBe(false);
  });

  test("a folder with a quote and a space is quoted so the printed command starts exactly that folder", async () => {
    const projects = join(base, "it's my projects");
    const result = await run("sh", [INSTALL], { SO_PROJECTS: projects });
    expect(result.code, result.out).toBe(0);
    const line = result.out.split("\n").find(one => one.startsWith("Start it with: "))!;
    expect(line).toBe(`Start it with: toolroll --project-root '${projects.replace(/'/g, "'\\''")}'`);
    // Pasting it into a shell runs toolroll with the folder as one argument.
    const pasted = await run("sh", ["-c", line.slice("Start it with: ".length)], {});
    expect(pasted.code, pasted.out).toBe(0);
    expect(started()).toEqual(["--project-root", projects, "NO-TTY"]);
  });

  test("with a terminal (under script's pseudo-terminal), it execs toolroll --project-root on that terminal", async () => {
    const projects = join(base, "projects");
    const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", INSTALL] : ["-qec", `sh '${INSTALL}'`, "/dev/null"];
    const result = await run("script", args, { SO_PROJECTS: projects }, "ignore");
    expect(result.code, result.out).toBe(0);
    expect(started()).toEqual(["--project-root", projects, "TTY"]);
    expect(result.out).not.toContain("Start it with:");
  });

  // Eight W2: run inside a repository, it starts there; outside one, it says how to start in one.
  test("run inside a git repository with a terminal, it starts Toolroll on that repository, in it", async () => {
    const repo = join(base, "shop");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", INSTALL] : ["-qec", `sh '${INSTALL}'`, "/dev/null"];
    const result = await run("script", args, {}, "ignore", repo);
    expect(result.code, result.out).toBe(0);
    expect(started()).toEqual(["TTY"]);
    expect(readFileSync(`${record}.cwd`, "utf8").trim()).toBe(realpathSync(repo));
    expect(result.out).toContain(`Starting Toolroll in ${realpathSync(repo)}`);
    expect(existsSync(join(base, "home", "Projects"))).toBe(false);
  });

  test("inside a repository with no terminal or SO_NO_START, it says to start it there; SO_PROJECTS still wins", async () => {
    const repo = join(base, "shop");
    mkdirSync(join(repo, ".git"), { recursive: true });
    for (const env of [{}, { SO_NO_START: "1" }]) {
      const result = await run("sh", [INSTALL], env, "pipe", repo);
      expect(result.code, result.out).toBe(0);
      expect(result.out).toContain(`Start it in ${realpathSync(repo)} with: toolroll`);
      expect(existsSync(record)).toBe(false);
    }
    const projects = join(base, "projects");
    const chosen = await run("sh", [INSTALL], { SO_NO_START: "1", SO_PROJECTS: projects }, "pipe", repo);
    expect(chosen.out).toContain(`Start it with: toolroll --project-root '${projects}'`);
  });

  test("git older than 2.41 stops before anything is installed, and says which it found; 2.41 and newer go on", async () => {
    const old = await run("sh", [INSTALL], { SO_NO_START: "1", GIT_STUB_VERSION: "2.39.5 (Apple Git-154)" });
    expect(old.code).toBe(1);
    expect(old.out).toContain("Toolroll needs this first:\n  - git 2.41 or newer (this computer has 2.39)\n");
    expect(existsSync(join(base, "npm-installed"))).toBe(false);
    for (const version of ["2.41.0", "2.47.1", "3.0.0"]) {
      const ok = await run("sh", [INSTALL], { SO_NO_START: "1", GIT_STUB_VERSION: version });
      expect(ok.code, `${version}: ${ok.out}`).toBe(0);
    }
  });

  test("Node older than 22.20 stops before anything is installed (the store doesn't work on 22.13–22.19), and says how to update; 22.20 and newer go on", async () => {
    for (const version of ["22.13.0", "22.15.1", "22.19.0", "20.18.0"]) {
      const old = await run("sh", [INSTALL], { SO_NO_START: "1", NODE_STUB_VERSION: version });
      expect(old.code, version).toBe(1);
      expect(old.out).toContain(`  - Node.js 22.20 or newer (this computer has ${version})`);
      expect(old.out).toContain("  Node.js: install it from https://nodejs.org/en/download");
      expect(existsSync(join(base, "npm-installed"))).toBe(false);
    }
    for (const version of ["22.20.0", "22.23.5", "24.22.3", "26.13.1"]) {
      const ok = await run("sh", [INSTALL], { SO_NO_START: "1", NODE_STUB_VERSION: version });
      expect(ok.code, `${version}: ${ok.out}`).toBe(0);
    }
  });

  test("a Node whose SQLite lacks the WAL-reset fix warns once (listing candidate Nodes without executing them) and still installs", async () => {
    const homeDir = join(base, "home");
    const ran = join(homeDir, "candidate-ran");
    const candidate = join(homeDir, ".nvm", "versions", "node", "v24.21.0", "bin", "node");
    mkdirSync(join(candidate, ".."), { recursive: true });
    writeFileSync(candidate, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\n`);
    chmodSync(candidate, 0o755);

    // Node 22.22's bundled SQLite, and a distribution's nodejs that links the system SQLite (Alpine 3.22: 3.49.2).
    for (const [version, sqlite] of [["22.22.0", "3.50.4"], ["22.21.1", "3.49.2"], ["24.11.0", "3.50.1"], ["22.22.0", ""]] as const) {
      rmSync(join(base, "npm-installed"), { force: true });
      const warned = await run("sh", [INSTALL], { SO_NO_START: "1", NODE_STUB_VERSION: version, NODE_STUB_SQLITE: sqlite });
      expect(warned.code, `${version} ${sqlite}: ${warned.out}`).toBe(0);
      expect(existsSync(join(base, "npm-installed"))).toBe(true);
      expect(warned.out).toContain(
        `Warning: Your Node's SQLite ${sqlite || "of an unknown version"} has a known bug that can rarely corrupt the database when several Toolroll processes share it. Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes.`,
      );
      expect(warned.out).toContain(candidate);
      expect(existsSync(ran)).toBe(false);
    }
    for (const sqlite of ["3.51.3", "3.53.4", "3.54.1", "3.50.7", "3.44.6", "4.0.0"]) {
      const ok = await run("sh", [INSTALL], { SO_NO_START: "1", NODE_STUB_VERSION: "24.21.0", NODE_STUB_SQLITE: sqlite });
      expect(ok.code, `${sqlite}: ${ok.out}`).toBe(0);
      expect(ok.out).not.toContain("has a known bug that can rarely corrupt");
    }
  });

  test("l1: outside a repository with no SO_PROJECTS, even at a terminal, it says how to start in a project and starts nothing", async () => {
    const plain = join(base, "plain");
    mkdirSync(plain);
    const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", INSTALL] : ["-qec", `sh '${INSTALL}'`, "/dev/null"];
    for (const [command, argv, stdin] of [["script", args, "ignore"], ["sh", [INSTALL], "pipe"]] as const) {
      const result = await run(command, [...argv], {}, stdin, plain);
      expect(result.code, result.out).toBe(0);
      expect(result.out).toContain("Start it in a project: cd into a git repository and run toolroll");
      expect(existsSync(record)).toBe(false);
      expect(existsSync(join(base, "home", "Projects"))).toBe(false);
    }
  });

  test("no coding agent found: it says one is needed to build tasks, never that it works without one", async () => {
    const result = await run("sh", [INSTALL], { SO_NO_START: "1" });
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain("Toolroll needs one to build your tasks");
    expect(result.out).not.toContain("works without one");
  });
});

/**
 * Codex review of #377, finding 3: which repository install.sh starts in is git's answer with every override cleared,
 * kept only when it is a folder with a .git entry that contains the folder the script ran in. Real git here (only its
 * version is answered by the stub), against hostile environments and repository config.
 */
describe("install.sh's repository, with real git", () => {
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const makeRepo = (dir: string): string => {
    mkdirSync(dir, { recursive: true });
    execFileSync(realGit, ["init", "-q", dir], { env: gitEnv });
    return realpathSync(dir);
  };
  beforeEach(() => {
    // Version from the stub (the floor check), everything else from the real git.
    writeFileSync(join(stubs, "git"), `#!/bin/sh\n[ "$1" = --version ] && { echo "git version 2.43.0"; exit 0; }\nexec "${realGit}" "$@"\n`);
    chmodSync(join(stubs, "git"), 0o755);
  });
  const startLine = (out: string) => out.split("\n").find(one => one.startsWith("Start it"));
  const projectsLine = () => "Start it in a project: cd into a git repository and run toolroll";

  test("a linked checkout explains why it does not autostart, including SO_NO_START", async () => {
    const linked = join(base, "linked");
    mkdirSync(linked);
    // Message-only fixture: git reports this top, but .git is a worktree pointer.
    writeFileSync(join(linked, ".git"), "gitdir: /placeholder/main/.git/worktrees/linked\n");
    writeFileSync(join(stubs, "git"), `#!/bin/sh\n[ "$1" = --version ] && { echo "git version 2.43.0"; exit 0; }\nprintf '%s\n' '${linked}'\n`);
    chmodSync(join(stubs, "git"), 0o755);
    for (const env of [{}, { SO_NO_START: "1" }]) {
      const result = await run("sh", [INSTALL], env, "pipe", linked);
      expect(result.code, result.out).toBe(0);
      expect(result.out).toContain("Linked git worktree detected; autostart is disabled here. Run toolroll from the main checkout.");
      expect(existsSync(record)).toBe(false);
    }
  });

  test("run from a folder inside a repository: that repository's top", async () => {
    const repo = makeRepo(join(base, "shop"));
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    const result = await run("sh", [INSTALL], { SO_NO_START: "1" }, "pipe", join(repo, "src", "deep"));
    expect(result.code, result.out).toBe(0);
    expect(startLine(result.out)).toBe(`Start it in ${repo} with: toolroll`);
  });

  test("GIT_DIR and GIT_WORK_TREE pointing at another repository, run outside any: no repository, never that one", async () => {
    const other = makeRepo(join(base, "other"));
    const outside = join(base, "plain");
    mkdirSync(outside);
    const result = await run("sh", [INSTALL], { SO_NO_START: "1", GIT_DIR: join(other, ".git"), GIT_WORK_TREE: other }, "pipe", outside);
    expect(result.code, result.out).toBe(0);
    expect(startLine(result.out)).toBe(projectsLine());
  });

  test("injected config (GIT_CONFIG_COUNT core.worktree) can't move the repository it starts in", async () => {
    const repo = makeRepo(join(base, "shop"));
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    const result = await run("sh", [INSTALL], { SO_NO_START: "1", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.worktree", GIT_CONFIG_VALUE_0: elsewhere }, "pipe", repo);
    expect(result.code, result.out).toBe(0);
    expect(startLine(result.out)).toBe(`Start it in ${repo} with: toolroll`);
  });

  test("a repository whose own config sets core.worktree to a folder outside it: no repository, never that folder", async () => {
    const repo = makeRepo(join(base, "shop"));
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    execFileSync(realGit, ["-C", repo, "config", "core.worktree", elsewhere], { env: gitEnv });
    const result = await run("sh", [INSTALL], { SO_NO_START: "1" }, "pipe", repo);
    expect(result.code, result.out).toBe(0);
    expect(startLine(result.out)).toBe(projectsLine());
  });

  test("round 2 (finding C): a nested repository whose core.worktree points at the repository around it: no repository", async () => {
    const outer = makeRepo(join(base, "outer"));
    const inner = makeRepo(join(outer, "vendor", "inner"));
    execFileSync(realGit, ["-C", inner, "config", "core.worktree", outer], { env: gitEnv });
    const result = await run("sh", [INSTALL], { SO_NO_START: "1" }, "pipe", inner);
    expect(result.code, result.out).toBe(0);
    expect(startLine(result.out)).toBe(projectsLine());
  });

  test("i1: every apt line it suggests refreshes the package lists first (a fresh image's are empty)", () => {
    const script = readFileSync(INSTALL, "utf8");
    const suggested = script.split("\n").filter(line => /apt install/.test(line) && !line.includes("apt install nodejs"));
    // The git hint, and the one line every apt suggestion is made from (sudo, or nothing as root).
    expect(suggested.length).toBeGreaterThanOrEqual(2);
    for (const line of suggested) expect(line).toMatch(/(?:sudo |%s)apt update && (?:sudo |%s)apt install/);
  });

  test("the script stays plain POSIX sh (dash parses it)", () => {
    for (const shell of ["/bin/sh", "/bin/dash", "/usr/bin/dash"]) {
      if (!existsSync(shell)) continue;
      expect(() => execFileSync(shell, ["-n", INSTALL]), shell).not.toThrow();
    }
  });
});

/** l1 (stranger test, Linux): the sandbox's programs, and how Node is installed there. `uname` answers Linux; PATH is
 * the stubs and a folder holding only the system programs the script and script(1) use, so what is missing is exact. */
describe("install.sh on Linux", () => {
  let sys: string;
  beforeEach(() => {
    writeFileSync(join(stubs, "uname"), "#!/bin/sh\necho Linux\n");
    chmodSync(join(stubs, "uname"), 0o755);
    // An apt computer (Debian, Ubuntu), as a person: its install lines are apt's, with sudo.
    writeFileSync(join(stubs, "apt-get"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(stubs, "apt-get"), 0o755);
    sys = join(base, "sys");
    mkdirSync(sys);
    for (const name of ["sh", "sed", "mkdir", "cat", "script", "env"]) {
      const found = execFileSync("/bin/sh", ["-c", `command -v ${name} || true`], { encoding: "utf8" }).trim();
      if (found !== "") symlinkSync(found, join(sys, name));
    }
  });
  const linux = (env: Record<string, string>, stdin: "pipe" | "ignore" = "pipe", cwd = base) => {
    const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", INSTALL] : ["-qec", `sh '${INSTALL}'`, "/dev/null"];
    return stdin === "ignore" ? run("script", args, { PATH: `${stubs}:${sys}`, ...env }, "ignore", cwd) : run("sh", [INSTALL], { PATH: `${stubs}:${sys}`, ...env }, "pipe", cwd);
  };

  test("missing sandbox programs: it names exactly those with the line that installs them, before installing anything, and doesn't start", async () => {
    for (const name of ["socat", "rg"]) rmSync(join(stubs, name));
    const repo = join(base, "shop");
    mkdirSync(join(repo, ".git"), { recursive: true });
    // At a terminal (script's pseudo-terminal writes \r\n).
    const result = await linux({}, "ignore", repo);
    expect(result.code, result.out).toBe(1);
    expect(result.out.replace(/\r\n/g, "\n")).toContain("Toolroll needs this first:\n  - the sandbox tools agents run in: socat ripgrep\n\nInstall it:\n  sudo apt update && sudo apt install socat ripgrep\n\nThen run this again.");
    expect(existsSync(join(base, "npm-installed"))).toBe(false);
    expect(existsSync(record)).toBe(false);
  });

  test("installed only (SO_NO_START=1), missing sandbox programs don't stop the install: it names them, with apt update first", async () => {
    rmSync(join(stubs, "rg"));
    const repo = join(base, "shop");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const result = await linux({ SO_NO_START: "1" }, "pipe", repo);
    expect(result.code, result.out).toBe(0);
    expect(existsSync(join(base, "npm-installed"))).toBe(true);
    expect(result.out).toContain("Before you start it, install the sandbox tools agents run in:\nsudo apt update && sudo apt install ripgrep\n");
    expect(result.out).toContain(`Start it in ${realpathSync(repo)} with: toolroll`);
    expect(existsSync(record)).toBe(false);
  });

  test("i1: everything missing at once (old Node, no git, no sandbox tools) is one list and one install block, said once, and nothing is installed", async () => {
    writeFileSync(join(stubs, "node"), "#!/bin/sh\necho 18.19.1\n");
    for (const name of ["git", "bwrap", "socat", "rg", "which"]) rmSync(join(stubs, name));
    const result = await linux({});
    expect(result.code, result.out).toBe(1);
    expect(result.out).toContain([
      "Toolroll needs these first:",
      "  - Node.js 22.20 or newer (this computer has 18.19.1)",
      "  - git 2.41 or newer (none was found)",
      "  - the sandbox tools agents run in: bubblewrap socat ripgrep which",
      "",
      "Install them:",
      "  Node.js: install it from https://nodejs.org/en/download (choose nvm: `nvm install 22`), or from NodeSource (https://github.com/nodesource/distributions); `apt install nodejs` is usually too old",
      "  sudo apt update && sudo apt install git bubblewrap socat ripgrep debianutils",
      "",
      "Then run this again.",
    ].join("\n"));
    expect(result.out.match(/Then run this again/g)).toHaveLength(1);
    expect(result.out.match(/needs (this|these) first/g)).toHaveLength(1);
    expect(existsSync(join(base, "npm-installed"))).toBe(false);
    expect(existsSync(record)).toBe(false);
  });

  test("E7: the install line is this computer's own package manager's, sudo only when not root, every manager's when none is found", async () => {
    rmSync(join(stubs, "socat"));
    rmSync(join(stubs, "apt-get"));
    const lines = async (extra: Record<string, string>) => {
      for (const [name, body] of Object.entries(extra)) { writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`); chmodSync(join(stubs, name), 0o755); }
      const result = await linux({});
      for (const name of Object.keys(extra)) rmSync(join(stubs, name));
      expect(result.code, result.out).toBe(1);
      return result.out.split("Install it:\n")[1]!.split("\n\nThen run this again.")[0]!;
    };
    expect(await lines({ dnf: "exit 0" })).toBe("  sudo dnf install socat");
    expect(await lines({ pacman: "exit 0" })).toBe("  sudo pacman -S --needed socat");
    expect(await lines({ apk: "exit 0", id: "echo 0" })).toBe("  apk add socat");
    expect(await lines({ "apt-get": "exit 0", id: "echo 0" })).toBe("  apt update && apt install socat");
    expect((await lines({})).split("\n")).toEqual(["  sudo apt update && sudo apt install socat (Debian, Ubuntu)", "  sudo dnf install socat (Fedora)",
      "  sudo zypper install socat (openSUSE)", "  sudo pacman -S --needed socat (Arch)", "  sudo apk add socat (Alpine)"]);
  });

  test("E10: a 32-bit Linux is told up front, before anything is installed", async () => {
    writeFileSync(join(stubs, "uname"), "#!/bin/sh\n[ \"$1\" = -m ] && { echo armv7l; exit 0; }\necho Linux\n");
    const result = await linux({});
    expect(result.code).toBe(1);
    expect(result.out).toContain("this computer is 32-bit (armv7l)");
    expect(existsSync(join(base, "npm-installed"))).toBe(false);
  });

  test("i1: git missing or too old says how to get it, for this computer, with the 2.41 floor", async () => {
    rmSync(join(stubs, "git"));
    const none = await linux({});
    expect(none.code).toBe(1);
    expect(none.out).toContain("  - git 2.41 or newer (none was found)\n\nInstall it:\n  sudo apt update && sudo apt install git\n");
    writeFileSync(join(stubs, "git"), "#!/bin/sh\necho git version 2.34.1\n");
    chmodSync(join(stubs, "git"), 0o755);
    const old = await linux({});
    expect(old.code).toBe(1);
    expect(old.out).toContain(`  - git 2.41 or newer (this computer has 2.34)\n\nInstall it:\n  git: ${newerGitHow("linux")}\n`);
    writeFileSync(join(stubs, "uname"), "#!/bin/sh\necho Darwin\n");
    const macOld = await linux({});
    expect(macOld.out).toContain(`  git: ${newerGitHow("darwin")}\n`);
    rmSync(join(stubs, "git"));
    const macNone = await linux({});
    expect(macNone.out).toContain("  git: `xcode-select --install` (or `brew install git`)\n");
    for (const out of [macOld.out, macNone.out]) expect(out).not.toContain("apt");
    expect(existsSync(join(base, "npm-installed"))).toBe(false);
  });

  test("Node missing or too old: both say how to get one (nodejs.org's nvm, or NodeSource), never brew on Linux", async () => {
    rmSync(join(stubs, "node"));
    const none = await linux({});
    expect(none.code).toBe(1);
    expect(none.out).toContain("  - Node.js 22.20 or newer (none was found)\n\nInstall it:\n  Node.js: install it from https://nodejs.org/en/download (choose nvm: `nvm install 22`), or from NodeSource");
    writeFileSync(join(stubs, "node"), "#!/bin/sh\necho 18.19.1\n");
    chmodSync(join(stubs, "node"), 0o755);
    const old = await linux({});
    expect(old.code).toBe(1);
    expect(old.out).toContain("  - Node.js 22.20 or newer (this computer has 18.19.1)\n\nInstall it:\n  Node.js: install it from https://nodejs.org/en/download (choose nvm: `nvm install 22`), or from NodeSource");
    for (const out of [none.out, old.out]) expect(out).not.toContain("brew");
    // On a Mac, brew is one of the ways.
    writeFileSync(join(stubs, "uname"), "#!/bin/sh\necho Darwin\n");
    const mac = await linux({});
    expect(mac.out).toContain("  Node.js: install it from https://nodejs.org/en/download, or with `brew install node`\n");
    expect(existsSync(join(base, "npm-installed"))).toBe(false);
  });

  test("with all of them there, no word about them, and it starts", async () => {
    for (const name of ["bwrap", "socat", "rg"]) { writeFileSync(join(stubs, name), "#!/bin/sh\nexit 0\n"); chmodSync(join(stubs, name), 0o755); }
    const repo = join(base, "shop");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const result = await linux({}, "ignore", repo);
    expect(result.code, result.out).toBe(0);
    expect(result.out).not.toContain("sandbox");
    expect(started()).toEqual(["TTY"]);
  });
});
