import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, main, isDirectInvocation } from "./cli.js";

const options = (argv: string[]) => {
  const parsed = parseArgs(argv);
  if ("error" in parsed) throw new Error(`expected options, got: ${parsed.error}`);
  return parsed.options;
};

const error = (argv: string[]) => {
  const parsed = parseArgs(argv);
  if (!("error" in parsed)) throw new Error("expected an error");
  return parsed.error;
};

describe("parseArgs", () => {
  test("scans the working directory when given nothing", () => {
    // Scanning cwd rather than the home directory by default: a first run
    // should not read every repository a person owns without being asked.
    expect(options([]).roots).toEqual([process.cwd()]);
  });

  test("resolves positional paths against the working directory", () => {
    // Compared against resolve() rather than the literals, because an absolute
    // POSIX path is not absolute on Windows: "/tmp" resolves onto the current
    // drive. What is being asserted is that paths are resolved, not how.
    const absolute = resolve(tmpdir());

    expect(options(["src", absolute]).roots).toEqual([resolve(process.cwd(), "src"), absolute]);
  });

  test("rejects a --depth that is missing or not a number", () => {
    expect(error(["--depth"])).toContain("--depth");
    expect(error(["--depth", "deep"])).toContain("--depth");
    expect(error(["--depth", "-1"])).toContain("--depth");
  });

  // Each flag answers its own question: --hidden is where to look, --all
  // whether the connected list applies, --dirty opts into the unbounded
  // working-tree read, --local skips the network, and the connected list
  // applies only when no paths were named.
  test.each([
    [["--depth", "8", "--json", "--hidden", "--dirty"], { maxDepth: 8, json: true, includeHidden: true, dirty: true }],
    [["--all"], { all: true, includeHidden: false }],
    [["--local"], { local: true, dirty: false, all: false }],
    [[], { rootsGiven: false, dirty: false }],
    [["/tmp", "-h"], { rootsGiven: true, help: true }],
  ] as const)("parses %j", (argv, expected) => {
    expect(options([...argv])).toMatchObject(expected);
  });
});

describe("missing paths", () => {
  test("an all-missing scan's envelope says no, not yes", async () => {
    // ok:true with exit 2 was a lie in the envelope: an agent that typo'd a
    // COMMAND read a green scan and moved on (round-4 findings 6/19). The
    // scan fields stay, so existing consumers keep their shape.
    const lines: string[] = [];
    const absent = join(tmpdir(), "standing-orders-nobody", "Documentd");

    const code = await main(["--json", absent], line => lines.push(line));

    expect(code).toBe(2);
    const payload = JSON.parse(lines.join("\n"));
    expect(payload.missingRoots).toEqual([resolve(absent)]);
    expect(payload.repos).toEqual([]);
    expect(payload.ok).toBe(false);
    expect(payload.reason).toBe("no-repositories");
    expect(payload.command).toBe("scan");
    expect(typeof payload.scannedAt).toBe("string");
  });

  test("a missing bare word names both readings — command or folder", async () => {
    // After resolve() a typo'd verb and a missing relative folder are the
    // same string; the message must not guess which one it was (finding 18).
    const lines: string[] = [];

    const code = await main(["frobnicate"], line => lines.push(line));

    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("if you meant a command");
    expect(lines.join("\n")).toContain("--help");
  });

  test("a missing path-shaped root keeps the plain missing-path message", async () => {
    const lines: string[] = [];

    const code = await main(["/Users/nobody/Documentd"], line => lines.push(line));

    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("does not exist — check the path.");
    expect(lines.join("\n")).not.toContain("if you meant a command");
    expect(lines.join("\n")).not.toContain("No git repositories found");
  });

  test("`toolroll help` prints help instead of scanning a folder named help", async () => {
    const lines: string[] = [];

    const code = await main(["help"], line => lines.push(line));

    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("Toolroll: local-first workbench for coding agents.");
  });

  test("help leads with crisp description without em dash and stays short", async () => {
    const lines: string[] = [];
    expect(await main(["--help"], line => lines.push(line))).toBe(0);
    const help = lines.join("\n").split("\n");
    expect(help[0]).toBe("Toolroll: local-first workbench for coding agents.");
    expect(help[0]).not.toContain("—");
    expect(help.length).toBeLessThanOrEqual(12);
  });

  test("dedicated per-noun --help covers task, repos, flows, view, lead, card, config, models, and handoff", async () => {
    const cases: Array<[string[], string]> = [
      [["task", "--help"], "toolroll task handoff <id> --to <agent>"],
      [["task", "--help"], "toolroll task log <id>"],
      [["task", "--help"], "toolroll task send <id>"],
      [["task", "--help"], "toolroll task attach <id>"],
      [["repos", "--help"], "toolroll repos: manage connected local repositories"],
      [["flows", "--help"], "toolroll flows: inspect and manage automated workflows"],
      [["view", "--help"], "toolroll view: customize the terminal workbench look"],
      [["lead", "--help"], "toolroll lead: configure and speak as the Lead coordinator"],
      [["card", "--help"], "toolroll card: read live workspace data cards"],
      [["config", "--help"], "toolroll config: which agent and model plan, build and review"],
      [["config", "-h"], "toolroll config set build --tier light"],
      [["models", "--help"], "toolroll models: the models each agent can run, and the agent CLIs"],
      [["models", "-h"], "toolroll models update claude|codex|gemini"],
      [["handoff", "--help"], "toolroll handoff: pull/push remote worktrees or hand off tasks between agents"],
    ];
    for (const [argv, expected] of cases) {
      const lines: string[] = [];
      expect(await main(argv, line => lines.push(line)), argv.join(" ")).toBe(0);
      expect(lines.join("\n"), argv.join(" ")).toContain(expected);
    }
  });

  test("CLI live parity: task send, task handoff, task log (--lines, --sub), and task attach", async () => {
    const dir = await mkdtemp(join(tmpdir(), "toolroll-cli-parity-"));
    try {
      const dbFile = join(dir, "orders.db");
      const evidenceLiveDir = join(dir, "evidence", "live");
      await mkdir(evidenceLiveDir, { recursive: true });

      const { openStore } = await import("./store.js");
      const store = openStore(dbFile);
      const now = new Date("2026-12-02T12:00:00.000Z");
      store.createTask({ id: "t-cli-1", title: "CLI parity check" }, now);
      const ref = store.refFor("built-in", "t-cli-1");
      store.placeTask(ref.id, dir, {}, now);
      // One approver, and Claude and Codex configured as builders: the handoff's target must be one of them.
      const { addApprover } = await import("./scope.js");
      const op = addApprover(store, "operator", now);
      if (!op.ok) throw new Error("approver");
      for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "claude-opus-5-5", "test", now);
      store.setPhaseTierConfig("installation", "build", "strong", "codex", "gpt-6-astra", "test", now);
      const leaseId = "lease-cli-1";
      store.handle.prepare("INSERT INTO claim (lease_id, task_ref, lease_generation, runner, acquired_at, expires_at, heartbeat_at) VALUES (?, ?, 1, ?, ?, ?, ?)")
        .run(leaseId, ref.id, "local-cli", now.toISOString(), new Date(now.getTime() + 60_000).toISOString(), now.toISOString());
      const runInfo = store.handle.prepare("INSERT INTO run (task_ref, lease_id, runner, role, provider, model, branch, worktree, started_at, finished_at, outcome) VALUES (?, ?, ?, 'builder', 'claude', 'opus', 'toolroll/t-cli-1', ?, ?, ?, 'built')")
        .run(ref.id, leaseId, "local-cli", dir, now.toISOString(), now.toISOString());
      const runId = Number(runInfo.lastInsertRowid);
      store.close();

      const { writeFileSync } = await import("node:fs");
      const words = JSON.parse(readFileSync(new URL("../test/fixtures/live-words.json", import.meta.url), "utf8")) as { k: string; t: string[] }[];
      writeFileSync(
        join(evidenceLiveDir, `${runId}.jsonl`),
        [
          ...words.map(one => JSON.stringify(one)),
          JSON.stringify({ k: "say", at: now.toISOString(), t: ["First line", "Second line"] }),
          JSON.stringify({ k: "step", at: now.toISOString(), id: "s1", kind: "edit", target: "src/app.ts" }),
        ].join("\n") + "\n",
        "utf8",
      );
      writeFileSync(
        join(evidenceLiveDir, `${runId}.sub.jsonl`),
        JSON.stringify({ k: "child", s: 1, parent: null, desc: "Helper checked tests" }) + "\n" +
          JSON.stringify({ ...words.find(one => one.k === "reviewer"), s: 1 }) + "\n",
        "utf8",
      );

      // 1. task log --lines 2 --json
      const logLines: string[] = [];
      expect(await main(["task", "log", "t-cli-1", "--lines", "2", "--json", "--db", dbFile], l => logLines.push(l))).toBe(0);
      const logPayload = JSON.parse(logLines.join("\n"));
      expect(logPayload).toMatchObject({ ok: true, command: "task log", task: "t-cli-1", runId, sub: false });
      expect(logPayload.lines).toEqual(["Second line", "[edit] src/app.ts"]);

      const plain: string[] = [];
      expect(await main(["task", "log", "t-cli-1", "--db", dbFile], line => plain.push(line))).toBe(0);
      expect(plain.join("\n").split("\n")).toEqual([
        "Reading the tests", "Toolroll · Part 4 of 14", "Reviewer · Part 4 of 14", "Reviewer · Checking totals",
        "First line", "Second line", "[edit] src/app.ts",
      ]);

      // 2. task log --sub --json
      const subLines: string[] = [];
      expect(await main(["task", "log", "t-cli-1", "--sub", "--json", "--db", dbFile], l => subLines.push(l))).toBe(0);
      const subPayload = JSON.parse(subLines.join("\n"));
      expect(subPayload.sub).toBe(true);
      expect(subPayload.lines[0]).toContain("Helper checked tests");
      expect(subPayload.lines.slice(1)).toEqual(["[sub#1] Reviewer · Part 4 of 14", "[sub#1] Reviewer · Checking totals"]);

      // 3. task send <id> "<note>" --json
      const sendLines: string[] = [];
      // Off a laptop install a person says who they are; without it the command says how.
      const anonymous: string[] = [];
      expect(await main(["task", "send", "t-cli-1", "Please keep diff minimal", "--json", "--db", dbFile], l => anonymous.push(l))).not.toBe(0);
      expect(anonymous.join("\n")).toContain("--as <you> --token <t>");
      expect(await main(["task", "send", "t-cli-1", "Please keep diff minimal", "--as", "operator", "--token", op.token, "--json", "--db", dbFile], l => sendLines.push(l))).toBe(0);
      const sendPayload = JSON.parse(sendLines.join("\n"));
      expect(sendPayload).toMatchObject({ ok: true, command: "task send", task: "t-cli-1" });

      // 4. task handoff <id> --to codex --model gpt-6-astra --note "..." --json
      const handoffLines: string[] = [];
      expect(await main(["task", "handoff", "t-cli-1", "--to", "codex", "--model", "gpt-6-astra", "--note", "Verify edge cases", "--as", "operator", "--token", op.token, "--json", "--db", dbFile], l => handoffLines.push(l))).toBe(0);
      const handoffPayload = JSON.parse(handoffLines.join("\n"));
      expect(handoffPayload).toMatchObject({
        ok: true,
        command: "task handoff",
        taskId: "t-cli-1",
        fromAgent: "claude",
        toAgent: "codex",
        toModel: "gpt-6-astra",
        relayChain: ["claude", "codex"],
        state: "switched",
        message: "Codex (gpt-6-astra) is the builder now.",
      });

      // 5. task attach <id> --json
      const attachLines: string[] = [];
      expect(await main(["task", "attach", "t-cli-1", "--json", "--db", dbFile], l => attachLines.push(l))).toBe(0);
      const attachPayload = JSON.parse(attachLines.join("\n"));
      expect(attachPayload).toMatchObject({ ok: true, command: "task attach", task: "t-cli-1", runId, branch: "toolroll/t-cli-1", worktree: dir });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("`toolroll scan --help` prints the scan's options; top-level help leaves them out", async () => {
    const scan: string[] = [], top: string[] = [];
    expect(await main(["scan", "--help"], line => scan.push(line))).toBe(0);
    expect(await main(["--help"], line => top.push(line))).toBe(0);
    expect(scan.join("\n")).toContain("--depth <n>");
    expect(top.join("\n")).not.toContain("--depth");
  });
});

describe("isDirectInvocation", () => {
  const MODULE = pathToFileURL("/pkg/dist/cli.js").href;

  test("recognises the module when invoked through a symlink on PATH", () => {
    // The failure this guards is silent: the command runs, prints nothing,
    // and exits 0, because argv[1] is the link and the module is the target.
    const resolved = isDirectInvocation(MODULE, "/home/me/.local/bin/standing-orders", () =>
      "/pkg/dist/cli.js",
    );

    expect(resolved).toBe(true);
  });

  test("runs the same way under the toolroll name and the older standing-orders name", () => {
    const bin = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { bin: Record<string, string> }).bin;
    expect(bin).toEqual({ toolroll: "dist/bin.js", "standing-orders": "dist/bin.js" });
    for (const name of Object.keys(bin)) {
      expect(isDirectInvocation(MODULE, `/home/me/.local/bin/${name}`, () => "/pkg/dist/cli.js")).toBe(true);
    }
  });

  test("is a direct invocation only when the entry resolves to this module", () => {
    expect(isDirectInvocation(MODULE, "/pkg/dist/cli.js", path => path)).toBe(true);
    expect(isDirectInvocation(MODULE, "/usr/bin/vitest", path => path)).toBe(false);
    expect(isDirectInvocation(MODULE, undefined, path => path)).toBe(false);
    expect(isDirectInvocation(MODULE, "/gone", () => { throw new Error("ENOENT"); })).toBe(false);
  });
});

describe("link command", () => {
  const NEVER_CREATED = join(tmpdir(), "standing-orders-never-created");

  test("changes nothing without --yes", async () => {
    // The tool refuses to install things on your behalf; that has to include
    // installing itself. Showing the plan is the whole point.
    const lines: string[] = [];

    const code = await main(["link", "--to", NEVER_CREATED], line => lines.push(line), {
      binSource: process.execPath,
    });

    expect(code).toBe(0);
    const output = lines.join("\n");
    expect(output).toContain("Nothing has been written");
    expect(existsSync(NEVER_CREATED)).toBe(false);
  });

  test("rejects a --to with no directory", async () => {
    const lines: string[] = [];

    const code = await main(["link", "--to"], line => lines.push(line));

    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("--to");
  });

  test("says nothing to remove when the link is not there", async () => {
    // Deliberately no binSource: `unlink` has nothing to point at, so it must
    // not go looking for a build. Requiring one would strand anyone whose
    // dist/ has been cleaned since they linked.
    const lines: string[] = [];

    const code = await main(["unlink", "--to", NEVER_CREATED], line => lines.push(line));

    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("Nothing to remove");
  });
});

describe("main", () => {
  let base: string;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "standing-orders-cli-"));
    await mkdir(join(base, "alpha", ".git"), { recursive: true });
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  test("exits with a usage code on a bad flag", async () => {
    const lines: string[] = [];

    const code = await main(["--nope"], line => lines.push(line));

    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("--nope");
  });

  test("emits a JSON envelope agents can consume", async () => {
    const lines: string[] = [];

    const code = await main(["--json", base], line => lines.push(line));

    expect(code).toBe(0);
    const payload = JSON.parse(lines.join("\n"));
    expect(payload.roots).toEqual([base]);
    expect(payload.repos).toHaveLength(1);
    expect(payload.repos[0].name).toBe("alpha");
    expect(typeof payload.scannedAt).toBe("string");
  });

});

describe("graph command", () => {
  test("rejects an option it does not have", async () => {
    const lines: string[] = [];

    const code = await main(["graph", "--deep"], line => lines.push(line));

    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("--deep");
  });

  test("says a named path does not exist rather than reporting nothing found", async () => {
    // Same rule as the main report: a typo is not an empty search.
    const lines: string[] = [];
    const absent = join(tmpdir(), "standing-orders-no-such-repo");

    const code = await main(["graph", absent], line => lines.push(line));

    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("does not exist");
  });

  test("emits JSON when asked, for the half of the audience that is an agent", async () => {
    const lines: string[] = [];

    const code = await main(["graph", "--json", tmpdir()], line => lines.push(line));

    expect(code).toBe(0);
    expect(() => JSON.parse(lines.join("\n"))).not.toThrow();
  });
});

describe("the unified report envelope", () => {
  let base: string;

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "standing-orders-envelope-"));
    await mkdir(join(base, "alpha", ".git"), { recursive: true });
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  test("--local reads nothing from the network and says so in the envelope", async () => {
    const lines: string[] = [];

    const code = await main(["--json", "--local", base], line => lines.push(line));

    expect(code).toBe(0);
    const payload = JSON.parse(lines.join("\n"));
    expect(payload.remoteRead).toBe(false);
    for (const repo of payload.repos) {
      // Empty arrays beside `false` flags: nothing was found because nothing
      // was asked, and a consumer can tell that from a genuine zero.
      expect(repo.pulls).toEqual([]);
      expect(repo.pullsRead).toBe(false);
      expect(repo.issuesRead).toBe(false);
    }
  });

  test("carries the remote fields on every repository", async () => {
    // Per repository rather than only at the top level: an empty `pulls` means
    // three different things and a consumer should not have to join two parts
    // of the envelope to find out which.
    const lines: string[] = [];

    await main(["--json", "--local", base], line => lines.push(line));

    const [repo] = JSON.parse(lines.join("\n")).repos;
    for (const field of ["pulls", "issues", "pullsRead", "issuesRead", "remoteSkipped", "remoteProblems"]) {
      expect(repo).toHaveProperty(field);
    }
  });

  test("keeps the fields the old envelope had", async () => {
    // Additive, so a consumer reading the previous shape still works.
    const lines: string[] = [];

    await main(["--json", "--local", base], line => lines.push(line));

    const payload = JSON.parse(lines.join("\n"));
    expect(payload).toHaveProperty("scannedAt");
    expect(payload).toHaveProperty("roots");
    expect(payload).toHaveProperty("missingRoots");
    expect(payload.repos[0]).toHaveProperty("branches");
    expect(payload.repos[0]).toHaveProperty("path");
  });

});

describe("repos add-from-github — the refusals that need no network", () => {
  let lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const out = () => lines.join("\n");

  test("strict parsing: bad shapes, missing root, unknown flags, extra positionals", async () => {
    const { main } = await import("./cli.js");
    lines = [];
    expect(await main(["repos", "add-from-github"], write)).toBe(2);
    lines = [];
    expect(await main(["repos", "add-from-github", "bad name", "--root", "/tmp"], write)).toBe(2);
    expect(out()).toContain("owner/name");
    lines = [];
    expect(await main(["repos", "add-from-github", "a/b"], write)).toBe(2);
    expect(out()).toContain("--root");
    lines = [];
    expect(await main(["repos", "add-from-github", "a/b", "--root", "/definitely/not/here-xyz"], write)).toBe(2);
    lines = [];
    expect(await main(["repos", "add-from-github", "a/b", "c/d", "--root", "/tmp"], write)).toBe(2);
    expect(out()).toContain("one repository at a time");
    lines = [];
    expect(await main(["repos", "add-from-github", "a/b", "--frobnicate"], write)).toBe(2);
    expect(out()).toContain("--frobnicate");
    lines = [];
    expect(await main(["repos", "add-from-github", "a/b", "--root", "/tmp", "--json", "--frobnicate"], write)).toBe(2);
    const body = JSON.parse(out()) as { ok: boolean; reason: string };
    expect(body).toMatchObject({ ok: false, reason: "usage" });
  });
});


describe("repos add-from-github — behavior through injected gh halves", () => {
  let lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const out = () => lines.join("\n");

  const preview = (kib: number | null) => async (owner: string, name: string) => ({
    ok: true as const,
    preview: { nameWithOwner: `${owner}/${name}`, visibility: "public", diskUsageKib: kib, description: "" },
  });
  const cloneInto = async (nameWithOwner: string, root: string) => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { execFileSync } = await import("node:child_process");
    const target = join(root, nameWithOwner.split("/")[1] as string);
    mkdirSync(target, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: target });
    writeFileSync(join(target, "Makefile"), "check:\n\ttouch ran\n");
    return { ok: true as const, target };
  };

  test("preview is exit 3 with the shape, large gates on --large-ok, --yes clones and connects through the locked registry", async () => {
    const { main } = await import("./cli.js");
    const { mkdtempSync, rmSync, realpathSync, readFileSync, writeFileSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const home = mkdtempSync(join(tmpdir(), "so-afg-home-"));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "so-afg-root-")));
    const env = process.env["XDG_CONFIG_HOME"];
    const dbEnv = process.env["TOOLROLL_DB"];
    process.env["XDG_CONFIG_HOME"] = home;
    // The registry `up` watches sits beside the database.
    process.env["TOOLROLL_DB"] = join(home, "toolroll", "orders.db");
    const registry = join(home, "toolroll", "repos.json");
    try {
      const onboard = { preview: preview(512), clone: cloneInto };
      // preview: exit 3, nothing written
      lines = [];
      expect(await main(["repos", "add-from-github", "o/thing", "--root", root, "--json"], write, { onboard })).toBe(3);
      expect(JSON.parse(out())).toMatchObject({ ok: false, reason: "unconfirmed", preview: { nameWithOwner: "o/thing", large: false } });
      expect(existsSync(join(root, "thing"))).toBe(false);

      // large (unknown size) gates until --large-ok
      lines = [];
      expect(await main(["repos", "add-from-github", "o/huge", "--root", root, "--yes", "--json"], write, { onboard: { preview: preview(null), clone: cloneInto } })).toBe(3);
      expect(JSON.parse(out())).toMatchObject({ ok: false, reason: "large" });

      // --yes clones and connects
      lines = [];
      expect(await main(["repos", "add-from-github", "o/thing", "--root", root, "--yes", "--json"], write, { onboard })).toBe(0);
      expect(JSON.parse(out())).toMatchObject({ ok: true, target: join(root, "thing") });
      expect(readFileSync(registry, "utf8")).toContain("thing");
      // --yes confirmed only the clone. A suggested command has no grant, even after a second read.
      const quickSuggestions = [{ command: "make check", best: true }];
      expect(JSON.parse(out())).toMatchObject({ quickSuggestions });
      lines = [];
      expect(await main(["verify", "show", "--repo", join(root, "thing"), "--json"], write)).toBe(0);
      expect(JSON.parse(out())).toMatchObject({ quick: null, verify: null, suggestedQuick: "make check", quickSuggestions });
      expect(existsSync(join(root, "thing", "ran"))).toBe(false);

      // a live lock refuses with the updater's own reason, never "usage"
      writeFileSync(`${registry}.lock`, JSON.stringify({ pid: process.pid, token: "x", at: Date.now() }));
      lines = [];
      expect(await main(["repos", "add-from-github", "o/thing2", "--root", root, "--yes", "--json"], write, { onboard: { preview: preview(1), clone: cloneInto } })).toBe(1);
      expect(JSON.parse(out())).toMatchObject({ ok: false, reason: "locked" });
    } finally {
      if (env === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = env;
      process.env["TOOLROLL_DB"] = dbEnv;
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a clone answering with a foreign path never connects", async () => {
    const { main } = await import("./cli.js");
    const { mkdtempSync, rmSync, realpathSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const home = mkdtempSync(join(tmpdir(), "so-afg-home2-"));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "so-afg-root2-")));
    const env = process.env["XDG_CONFIG_HOME"];
    const dbEnv = process.env["TOOLROLL_DB"];
    process.env["XDG_CONFIG_HOME"] = home;
    // The registry `up` watches sits beside the database.
    process.env["TOOLROLL_DB"] = join(home, "toolroll", "orders.db");
    const registry = join(home, "toolroll", "repos.json");
    try {
      const liar = async () => ({ ok: true as const, target: "/somewhere/else" });
      lines = [];
      expect(await main(["repos", "add-from-github", "o/thing", "--root", root, "--yes", "--json"], write, { onboard: { preview: preview(1), clone: liar } })).toBe(1);
      expect(JSON.parse(out())).toMatchObject({ ok: false, reason: "malformed" });
      expect(existsSync(registry)).toBe(false);
    } finally {
      if (env === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = env;
      process.env["TOOLROLL_DB"] = dbEnv;
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("repos add with no remote", () => {
  test("says the project was added and to run toolroll, and nothing about a remote", async () => {
    const { execFileSync } = await import("node:child_process");
    const home = await mkdtemp(join(tmpdir(), "so-cli-noremote-"));
    const repo = join(home, "shop");
    await mkdir(repo);
    execFileSync("git", ["init", "-q", repo]);
    const old = process.env["TOOLROLL_DB"];
    process.env["TOOLROLL_DB"] = join(home, "orders.db");
    const lines: string[] = [];
    try {
      expect(await main(["repos", "add", repo], line => lines.push(line))).toBe(0);
      expect(lines.join("\n")).toContain("run `toolroll`");
      expect(lines.join("\n")).not.toMatch(/remote/i);
    } finally {
      if (old === undefined) delete process.env["TOOLROLL_DB"]; else process.env["TOOLROLL_DB"] = old;
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("repos recorded remote", () => {
  test("owner add records an explicit URL, plain re-add preserves it, and list reports it", async () => {
    const { execFileSync } = await import("node:child_process");
    const { openStore } = await import("./store.js");
    const home = await mkdtemp(join(tmpdir(), "so-cli-remote-"));
    const repo = join(home, "shop");
    await mkdir(repo);
    execFileSync("git", ["init", "-q", repo]);
    const old = process.env["TOOLROLL_DB"];
    process.env["TOOLROLL_DB"] = join(home, "orders.db");
    const trusted = "https://example.com/shop.git";
    const lines: string[] = [];
    const invoke = async (args: string[]) => { lines.length = 0; return main(args, line => lines.push(line)); };
    try {
      await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { typecheck: "touch ran", "test; echo unsafe": "touch ran" } }));
      expect(await invoke(["repos", "add", repo, "--remote", trusted, "--json"])).toBe(0);
      expect(JSON.parse(lines[0]!).projects[0].quickSuggestions).toEqual([{ command: "npm run typecheck", best: true }]);
      expect(JSON.parse(lines[0]!).projects[0].remoteUrl).toBe(trusted);
      execFileSync("git", ["config", "remote.origin.url", "https://evil.example/shop.git"], { cwd: repo });
      expect(await invoke(["repos", "add", repo])).toBe(0);
      expect(lines.join("\n")).toContain(`Remote: ${trusted}`);
      expect(await invoke(["repos", "--json"])).toBe(0);
      expect(JSON.parse(lines[0]!).projects[0].remoteUrl).toBe(trusted);
      expect(await invoke(["repos"])).toBe(0);
      expect(lines.join("\n")).toContain(trusted);
      for (const args of [["add", repo, repo, "--remote", trusted], ["add", repo, "--remote"], ["remove", repo, "--remote", trusted]]) {
        expect(await invoke(["repos", ...args, "--json"])).toBe(2);
        expect(JSON.parse(lines[0]!).reason).toBe("usage");
      }
      expect(await invoke(["repos", "add", repo, "--remote", "file:///tmp/evil.git", "--json"])).not.toBe(0);
      expect(await invoke(["repos", "add", repo, "--remote", "https://evil.example/shop.git", "--token", "lt_invalid", "--json"])).toBe(3);
      // A lead token starting with "--" is the token (a wrong one here, so refused as auth), never a usage error; so is --token=.
      expect(await invoke(["repos", "add", repo, "--remote", "https://evil.example/shop.git", "--token", "--lt_invalid", "--json"])).toBe(3);
      expect(await invoke(["repos", "add", repo, "--remote", "https://evil.example/shop.git", "--token=--lt_invalid", "--json"])).toBe(3);
      const store = openStore(process.env["TOOLROLL_DB"]!);
      try {
        expect(store.projectRemote(store.listProjects()[0]!.path)).toBe(trusted);
        expect(store.actionLedger({ repos: null }).filter(e => e.action === "project remote recorded")).toHaveLength(1);
      } finally { store.close(); }
    } finally {
      if (old === undefined) delete process.env["TOOLROLL_DB"]; else process.env["TOOLROLL_DB"] = old;
      await rm(home, { recursive: true, force: true });
    }
  });
});
