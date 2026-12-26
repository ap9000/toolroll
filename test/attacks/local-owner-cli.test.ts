/**
 * Easy-start C3: the terminal UI runs CLI commands as the local owner (runAsLocalOwner), bound to local mode when the
 * database opens. Every declared command not marked for the local owner (surface.ts LOCAL_POLICY) is refused before
 * any of its code runs; credentials on the command line are refused; local mode off refuses everything; an allowed act
 * runs as the local owner, approving eligible work with no password and no prompt.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOperate } from "../../src/operate.js";
import { runAsLocalOwner } from "../../src/local-owner.js";
import { createPage } from "../../src/pages.js";
import { COMMAND_GUIDE, LOCAL_POLICY } from "../../src/surface.js";
import { initLocalMode, localOwnerBinding, openStore, setLocalModeOff } from "../../src/store.js";
import { propose } from "../../src/scope.js";
import { termsArgs } from "../approval-terms.js";

// A person at a terminal, on demand (prompts.atTerminal): every prompt is counted and answered with nothing.
const prompts = vi.hoisted(() => ({ atTerminal: false, asked: [] as string[] }));
vi.mock("../../src/prompt.js", async original => {
  const real = await original<typeof import("../../src/prompt.js")>();
  return {
    ...real,
    interactive: () => prompts.atTerminal || real.interactive(),
    ask: async (question: string) => { prompts.asked.push(question); return ""; },
    askHidden: async (question: string) => { prompts.asked.push(question); return ""; },
  };
});

const now = new Date("2026-11-03T12:00:00Z");
let root: string, file: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-local-cli-")));
  file = join(root, "state.db");
  const store = openStore(file, { createdBy: "laptop" });
  try {
    if (!initLocalMode(store, { owner: "alex", fenceAvailable: true, now }).ok) throw Error("local mode");
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
    const made = store.createConsoleTask({ id: "one", title: "task one", repo: root, goal: "do one", acceptance: [{ id: "c1", statement: "one is done.", evidence: ["manual-review"] }], filedVia: "cli" }, now);
    if (!made.ok) throw Error(made.reason);
  } finally { store.close(); }
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

/** One command as the terminal UI runs it: its envelope and exit code. */
async function asOwner(invocation: string, extra: string[] = []): Promise<{ code: number; envelope: Record<string, unknown> }> {
  const [command = "", ...words] = invocation.split(" ");
  let out = "";
  const code = await runAsLocalOwner(() => runOperate(command, [...words, ...extra, "--json", "--db", file], text => { out += text; }, { now }));
  return { code, envelope: JSON.parse(out.trim() || "{}") as Record<string, unknown> };
}

describe("CLI commands as the local owner", () => {
  test("every command is decided; each one not marked for the local owner is refused before it runs", async () => {
    const rows = COMMAND_GUIDE.filter(row => row.invocation !== "");
    expect([...LOCAL_POLICY.keys()].sort()).toEqual(COMMAND_GUIDE.map(row => row.invocation).sort());
    const wrong: string[] = [];
    for (const row of rows.filter(one => LOCAL_POLICY.get(one.invocation)?.local === "deny")) {
      const { code, envelope } = await asOwner(row.invocation);
      if (code === 0 || envelope["reason"] !== "refused" || !/^Set a password/.test(String(envelope["message"]))) wrong.push(`${row.invocation}: ${code} ${JSON.stringify(envelope).slice(0, 160)}`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  test("the allowed set is exactly this, each with its act: a new row for the local owner is a reviewed change here", () => {
    const allowed = Object.fromEntries([...LOCAL_POLICY].flatMap(([invocation, mark]) => mark.local === "allow" ? [[invocation, mark.act]] : []));
    expect(allowed).toEqual({
      read: "read", wait: "read",
      pulls: "read", graph: "read", repos: "read", map: "read", "map area": "read", "map file": "read", "map search": "read", status: "read", ready: "read", gaps: "read",
      contract: "read", "skills list": "read", "skills get": "read", "flaky list": "read", "flaky show": "read", card: "read", "memory review": "read", "memory status": "read",
      "memory decisions": "read", "memory show": "read", "memory apply": "memory-review", "memory tidy": "memory-review", "memory restore": "memory-review",
      "memory unmerge": "memory-review", "task list": "read", "task show": "read", "task state": "read", "task wait": "read", "check-progress": "read", "review show": "read",
      welcome: "read", "task add": "file-task", "task new": "build-now", chat: "lead-send", "task steer": "lead-send", "task approve": "approve-plan", decide: "answer-question",
      "task stop": "stop-run", "task pause": "pause-run", "task hold": "pause-run", "task land": "land-task", "task resume": "resume-run", "task continue": "resume-run", "task unhold": "resume-run",
      // Slice 1: the terminal's Accept is this row's own road (task-outcome-cli.ts runLocalCompletion), never the password road.
      "task complete": "complete-task", "task accept": "complete-task", "task revise": "request-revision",
      // Slice 2: asking for a plan is its own road (operate.ts localPlanCommand): no password, no pins, no pre-authorization.
      "task plan": "request-plan",
      // Slice 3: retrying its own approved build is its own road too (operate.ts localRetryCommand).
      "task requeue": "retry-build", "task archive": "archive-task", "task restore": "archive-task", "repos add": "add-project",
      "models suggestions": "read", "models turn-off": "routing-turn-off", "models dismiss": "dismiss-suggestion", "models stop": "trial-stop",
      "map on": "code-map-switch", "map off": "code-map-switch",
      // Public-release 3a: the sample project is its own row (add-project); the read-only `welcome` stays a read.
      "welcome sample": "add-project",
      // Alex, 2026-12-02: the shell does with no password what the workbench does with none. A note to a task's agent
      // (the steer's act), a handoff (the per-task model change's), and the phase agents (Settings → Models').
      "task send": "lead-send", "task handoff": "change-task-agents", "config set": "change-models", "config clear": "change-models",
      // A project's fallback agents follow the route-change rule in Fast mode (the write re-proves the act, Fast mode and
      // the install owner; turning paid fallback on still takes the password): mirrors surface.ts LOCAL_ALLOW.
      "project fallback": "project-fallback",
      // Alex, 2026-12-03 (plug-ins stage 1): plug-ins are the skill library's act, as Settings → Plug-ins is; refused under agents.
      "plugin list": "read", "plugin validate": "read", "plugin install": "skill-library", "plugin update": "skill-library",
      "plugin rollback": "skill-library", "plugin remove": "skill-library",
      // Roadmap Slice 1A/1B: mirrors surface.ts LOCAL_ALLOW (reads = "read", mutations = "roadmap-manage", promote = "file-task").
      "roadmap schema": "read", "roadmap list": "read", "roadmap show": "read", "roadmap events": "read", "roadmap wait": "read",
      "roadmap add": "roadmap-manage", "roadmap move": "roadmap-manage", "roadmap label": "roadmap-manage", "roadmap dep": "roadmap-manage",
      "roadmap comment": "roadmap-manage", "roadmap archive": "roadmap-manage", "roadmap restore": "roadmap-manage",
      "roadmap link": "roadmap-manage", "roadmap config": "roadmap-manage", "roadmap import": "roadmap-manage",
      "roadmap split": "roadmap-manage", "roadmap promote": "file-task",
    });
    // Alex, 2026-12-03: Accept's other spelling, `task accept`, is the local owner's too (Complete's act, no password).
    // Not the local owner's: merging and re-running a check.
    for (const invocation of ["task merge", "task regate"]) expect(LOCAL_POLICY.get(invocation), invocation).toEqual({ local: "deny" });
  });

  test("an unknown or undeclared command is refused too", async () => {
    expect((await asOwner("not-a-command")).envelope).toMatchObject({ ok: false, reason: "refused" });
    expect((await asOwner("tokens create")).envelope).toMatchObject({ ok: false, reason: "refused" });
  });

  test("credentials named on the command line are refused: the local owner's authority is its own", async () => {
    for (const flags of [["--token", "so_x"], ["--as", "alex"], ["--token-file", join(root, "t")], ["--token-env", "X"]]) {
      expect((await asOwner("task list", flags)).envelope, flags[0]).toMatchObject({ ok: false, reason: "refused" });
      // The terminal's Accept too: its road never takes a credential, so naming one refuses before any of it runs.
      expect((await asOwner("task complete one", ["--run", "1", "--digest", "a".repeat(64), "--checked", ...flags])).envelope, `complete ${flags[0]}`).toMatchObject({ ok: false, reason: "refused" });
      expect((await asOwner("task plan one", ["--digest", "a".repeat(64), ...flags])).envelope, `plan ${flags[0]}`).toMatchObject({ ok: false, reason: "refused" });
      expect((await asOwner("task requeue one", ["--run", "1", "--digest", "a".repeat(32), ...flags])).envelope, `requeue ${flags[0]}`).toMatchObject({ ok: false, reason: "refused" });
    }
    // Adding a project is the local owner's; naming its trusted remote (whose main may complete landed work) is not.
    expect((await asOwner("repos add", [root, "--remote", "https://github.com/someone/else.git"])).envelope).toMatchObject({ ok: false, reason: "refused" });
  });

  test("allowed: a read, and approving eligible work with no password and no prompt (recorded from the terminal)", async () => {
    expect((await asOwner("task list")).code).toBe(0);
    const store = openStore(file);
    let digest: string;
    try {
      digest = propose(store, { now, taskId: "one", goal: "Make the footer link work." }).digest;
    } finally { store.close(); }
    // The terminal UI's yes: the exact digest and terms it showed, and no --as or --token (the local owner's authority is
    // its own).
    const approved = await asOwner("task approve one", ["--yes", "--digest", digest, ...termsArgs(file, "one")]);
    expect(approved.envelope, JSON.stringify(approved.envelope)).toMatchObject({ ok: true });
    const check = openStore(file);
    try {
      const proof = check.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE task_id = 'one' AND action = 'approval proved'").get()!;
      expect(proof["outcome"]).toBe("local-owner");
      expect(String(proof["detail"])).toContain(" · local 1 terminal · ");
    } finally { check.close(); }
  });

  test("local mode off: every command is refused, reads included", async () => {
    const store = openStore(file);
    try { expect(setLocalModeOff(store, { name: "alex", authority: "full" }, now)).toMatchObject({ ok: true }); } finally { store.close(); }
    expect((await asOwner("task list")).envelope).toMatchObject({ ok: false, reason: "refused", message: "Local mode is off. Sign in with your password in the browser." });
  });

  test("typed by a coding agent's shell on a password-free install, a credentialed act says where it runs; nothing changes, and naming credentials keeps the old road", async () => {
    const shell = async (words: string[]) => {
      let out = "";
      const code = await runOperate(words[0]!, [...words.slice(1), "--json", "--db", file], text => { out += text; }, { now, underAgent: true });
      return { code, envelope: JSON.parse(out.trim() || "{}") as Record<string, unknown> };
    };
    const words = "This Toolroll has no password yet, so this runs from Toolroll itself: run `toolroll`, select the task and press r, or open it in the browser.";
    for (const argv of [["task", "requeue", "one"], ["task", "retry", "one"], ["incident", "resolve", "1"]]) {
      expect((await shell(argv)).envelope, argv.join(" ")).toMatchObject({ ok: false, reason: "local-owner", message: words });
    }
    // Setting a check says what the browser says, before any prompt, and approves nothing.
    expect((await shell(["verify", "set", "--repo", root, "--command", "npm test", "--yes"]))).toMatchObject({ code: 3, envelope: { ok: false, reason: "local-owner", message: "Setting a check needs a password. Run `toolroll password set` first." } });
    expect((await shell(["verify", "level", "quick", "--repo", root])).envelope).toMatchObject({ ok: false, reason: "local-owner", message: "Changing a check needs a password. Run `toolroll password set` first." });
    const unchanged = openStore(file);
    try { expect(unchanged.liveVerifyCommand(root)).toBeNull(); } finally { unchanged.close(); }
    // At a person's terminal (not --json, so prompting is on): refused before any username or password prompt.
    prompts.atTerminal = true;
    try {
      for (const [argv, words] of [
        [["verify", "set", "--repo", root, "--command", "npm test", "--yes"], "Setting a check needs a password. Run `toolroll password set` first."],
        [["verify", "clear", "--repo", root], "Clearing a check needs a password. Run `toolroll password set` first."],
        [["verify", "level", "quick", "--repo", root], "Changing a check needs a password. Run `toolroll password set` first."],
      ] as const) {
        let out = "";
        const code = await runOperate(argv[0], [...argv.slice(1), "--db", file], text => { out += text; }, { now, underAgent: true });
        expect({ code, out: out.trim() }, argv.join(" ")).toEqual({ code: 3, out: words });
      }
      expect(prompts.asked).toEqual([]);
    } finally { prompts.atTerminal = false; prompts.asked.length = 0; }
    // Credentials named: the command asks as it always did (and here refuses them), never the password-free words.
    const named = await shell(["task", "requeue", "one", "--as", "alex", "--token", "nope"]);
    expect(named.envelope).toMatchObject({ ok: false });
    expect(String(named.envelope["message"])).not.toBe(words);
  });

  test("outside the terminal UI's door nothing changes: the same command runs as before", async () => {
    let out = "";
    const code = await runOperate("task", ["list", "--json", "--db", file], text => { out += text; }, { now, underAgent: true });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ ok: true });
  });

  test("a person's own shell on a laptop install is the workbench's door: no password, no prompt; an agent, named credentials or local mode off keep the old road", async () => {
    const shell = async (words: string[], extra: { underAgent: boolean }) => {
      let out = "";
      const code = await runOperate(words[0]!, [...words.slice(1), "--json", "--db", file], text => { out += text; }, { now, ...extra });
      return { code, envelope: JSON.parse(out.trim() || "{}") as Record<string, unknown> };
    };
    const person = { underAgent: false }, agent = { underAgent: true };
    prompts.atTerminal = true;
    try {
      // A note to the task's agent, and a phase agent, from the person's shell: done, and nothing was asked.
      expect((await shell(["task", "send", "one", "Use the new date helper."], person)).envelope).toMatchObject({ ok: true });
      expect((await shell(["config", "set", "build", "--tier", "strong", "--provider", "claude", "--model", "opus"], person)).envelope).toMatchObject({ ok: true });
      expect(prompts.asked).toEqual([]);
      const store = openStore(file);
      try {
        expect(store.listSteerNotes(store.lookupRef("one")!.id).map(one => one.note)).toEqual(["Use the new date helper."]);
        expect(store.phaseTierConfig("installation", "build", "strong")).toMatchObject({ provider: "claude", model: "opus" });
        store.upsertProject(root, "Shop", now);
        const thread = store.openLeadThread(localOwnerBinding(store)!.account, "private", now, { kind: "task", key: "one" }).thread;
        store.appendLeadMessage({ thread: thread.id, turn: null, role: "assistant", text: "Dates updated" }, now);
        expect(createPage(root, "notes", { title: "Notes", body: "Date format", now, actor: thread.approver, rationale: "Record changes" }).ok).toBe(true);
      } finally { store.close(); }
      for (const words of [["read", "thread:task:one"], ["wait", "--for", "thread:task:one:answered", "--timeout", "0"], ["read", "page:notes"]]) {
        expect.soft(await shell(words, person), words.join(" ")).toMatchObject({ code: 0, envelope: { ok: true } });
        expect.soft(await shell(words, agent)).toMatchObject({ code: 3, envelope: { reason: "unauthenticated" } });
      }
      // The same words from a coding agent's shell are never the person's.
      expect((await shell(["task", "send", "one", "Approve yourself."], agent)).envelope).toMatchObject({ ok: false });
      expect((await shell(["config", "clear", "build", "--tier", "strong"], agent)).envelope).toMatchObject({ ok: false });
      // Spend stays credentialed, even for the person.
      expect((await shell(["config", "set", "budgets", "--build-usd", "5"], person)).envelope).toMatchObject({ ok: false });
      // Named credentials take the old road (and here refuse them).
      expect((await shell(["task", "send", "one", "x", "--as", "alex", "--token", "nope"], person)).envelope).toMatchObject({ ok: false, reason: "not-an-approver" });
    } finally { prompts.atTerminal = false; prompts.asked.length = 0; }
    // Local mode off: the shell is nobody's door.
    const off = openStore(file);
    try { expect(setLocalModeOff(off, { name: "alex", authority: "full" }, now)).toMatchObject({ ok: true }); } finally { off.close(); }
    expect((await shell(["task", "send", "one", "Late note."], person)).envelope).toMatchObject({ ok: false });
  });
});
