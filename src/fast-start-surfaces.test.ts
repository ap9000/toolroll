/**
 * The fast path's surfaces (plain-toolroll.md P2.4), over real HTTP and the real CLI: a small task's New task form shows
 * its exact terms and Build is the yes; a bigger one files as it always has; only a person's browser session reaches
 * Build; `task new` refuses a script, --json and a token.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { sizingOn } from "../test/sizing-on.js";
import { dirname, join } from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { savedLoginFile } from "./login-secrets.js";
import { PASSWORDLESS_ACTION } from "./passwordless.js";
import { installFilingSizer } from "./task-sizing.js";
import { runAsLocalOwner } from "./local-owner.js";
import { setupKey } from "./task-setup.js";
import { openLocalWorld, LOCAL_WORLD_SETUP_MS, type LocalWorld } from "../test/local-owner-world.js";
import { runOperate, EXIT, writeLoginFileDurably } from "./operate.js";
import { fastStarted } from "./fast-start.js";
import { fileGithubItem } from "./github-import.js";
import { approvalOf } from "./scope.js";

let world: LocalWorld;
let drop: () => void;
beforeEach(async () => { world = await openLocalWorld(); drop = installFilingSizer(async () => ({ size: "small", risky: false, reason: "one word" })); sizingOn(world.store); }, LOCAL_WORLD_SETUP_MS);
afterEach(async () => { drop(); await world.close(); });

const fieldOf = (html: string, name: string): string => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";

describe("New task", () => {
  test("a small task shows the terms; Build files and approves it, as the local owner", async () => {
    const session = await world.localSession();
    // "Read code before planning" left off (an unticked box sends nothing): the person chose to build, so the terms show.
    const shown = await world.post("/tasks/add", session.cookie, { csrf: session.csrf, title: "Fix the typo in the footer", repo: world.repo, "planning-policy": "choice" });
    expect(shown.status).toBe(200);
    const page = shown.body;
    expect(page).toContain("Build approves exactly these terms.");
    expect(page).toContain("Fix the typo in the footer");
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM task WHERE id LIKE 'task-%'").get()?.["n"]).toBe(0);
    const built = await world.post("/tasks/fast", session.cookie, { csrf: session.csrf, preview: fieldOf(page, "preview"), digest: fieldOf(page, "digest") });
    expect(built.status).toBe(303);
    const id = decodeURIComponent(/\/t\/([^/?#]+)/.exec(String(built.headers["location"] ?? ""))?.[1] ?? "");
    expect(fastStarted(world.store, id)).toBe(true);
    expect(approvalOf(world.store.getScope(id)).approved).toBe(true);
  });

  test("Plan it first files the same words on the ordinary road", async () => {
    const session = await world.localSession();
    const filed = await world.post("/tasks/add", session.cookie, { csrf: session.csrf, plain: "1", title: "Fix the typo in the footer", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(filed.status).toBe(303);
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM task_ref WHERE fast_start_at IS NOT NULL").get()?.["n"]).toBe(0);
  });

  test("a bigger task files as it always has", async () => {
    const session = await world.localSession();
    const filed = await world.post("/tasks/add", session.cookie, { csrf: session.csrf, title: "Refactor the checkout", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(filed.status).toBe(303);
  });

  test("a workflow isn't started without a password: its questions and approval need one", async () => {
    const session = await world.localSession();
    const refused = await world.post("/tasks/add", session.cookie, { csrf: session.csrf, title: "Totals are wrong", repo: world.repo, preset: "bug-fix" });
    expect([refused.status, refused.body.includes("Set a password to start a workflow.")]).toEqual([403, true]);
    expect(world.store.listFlows([world.repo])).toEqual([]);
  });

  test("Build refuses a form it didn't render, with nothing filed", async () => {
    const session = await world.localSession();
    const before = world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"];
    const pressed = await world.post("/tasks/fast", session.cookie, { csrf: session.csrf, preview: "0".repeat(32), digest: "0".repeat(64) });
    expect(pressed.status).toBe(403);
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"]).toBe(before);
  });
});

describe("From an issue or PR", () => {
  test("a repository the project isn't refuses in the form, with nothing filed", async () => {
    const session = await world.localSession();
    const before = world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"];
    const sent = await world.post("/tasks/add", session.cookie, { csrf: session.csrf, from: "https://github.com/acme/other/issues/3", title: "", repo: world.repo });
    expect(sent.status).toBe(400);
    expect(sent.body).toContain("no GitHub repository on record");
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"]).toBe(before);
  });

  test("an imported task's page reads, and shows its outside text as a quotation", async () => {
    world.store.upsertProject(world.repo, "shop", new Date(), { remoteUrl: "https://github.com/acme/shop.git" });
    const filed = await fileGithubItem(world.store, { url: "https://github.com/acme/shop/issues/7", repo: world.repo, actor: "alex" }, new Date(), { gh: "/usr/bin/gh",
      exec: async () => ({ code: 0, stderr: "", stdout: JSON.stringify({ number: 7, title: "Footer typo", body: "It says teh.", html_url: "https://github.com/acme/shop/issues/7", user: { login: "a" } }) }) });
    if (!filed.ok) throw new Error(filed.message);
    const session = await world.localSession();
    const page = await world.send(`/t/${filed.taskId}`, "GET", { cookie: session.cookie });
    expect(page.status).toBe(200);
    expect(page.body).toContain("It says teh.");
  });
});

describe("task new", () => {
  const run = async (argv: string[]) => {
    const lines: string[] = [];
    const code = await runOperate("task", ["new", ...argv, "--db", join(world.configDir, "state.db")], line => { lines.push(line); }, {});
    return { code, out: lines.join("\n") };
  };
  test("a missing project and missing words are each said on their own (everyday-9 E5)", async () => {
    // At a terminal (a script is refused before anything else).
    const atTerminal = async (argv: string[]) => {
      const lines: string[] = [];
      const code = await runOperate("task", ["new", ...argv, "--db", join(world.configDir, "state.db")], line => { lines.push(line); }, { easySeams: { terminal: true } });
      return { code, out: lines.join("\n") };
    };
    const noRepo = await atTerminal(["Add a cube function"]);
    expect(noRepo.code).toBe(EXIT.usage);
    expect(noRepo.out).toContain("--repo");
    expect(noRepo.out).not.toContain("Say what should change");
    const noWords = await atTerminal(["--repo", world.repo]);
    expect(noWords.code).toBe(EXIT.usage);
    expect(noWords.out).toContain("Say what should change");
  });

  test("a script, --json or a token is refused, and nothing is filed", async () => {
    const before = world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"];
    for (const argv of [["Fix it", "--repo", world.repo], ["Fix it", "--repo", world.repo, "--json"], ["Fix it", "--repo", world.repo, "--as", "alex", "--token", "x"]]) {
      expect((await run(argv)).code).toBe(EXIT.refused);
    }
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"]).toBe(before);
  });

  test("a project's workflow default leaves the terminal UI's own terms and Build working, since it can't approve one", async () => {
    world.store.recordInstallationFact(setupKey("alex", world.repo), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "isolated" } } }), new Date());
    const answer = async (...argv: string[]) => {
      const lines: string[] = [];
      await runAsLocalOwner(() => runOperate("task", ["new", ...argv, "--json", "--db", join(world.configDir, "state.db")], line => { lines.push(line); }, {}));
      return JSON.parse(lines.join("\n"));
    };
    const shown = await answer("Fix the typo in the footer", "--repo", world.repo, "--preview");
    expect(shown).toMatchObject({ ok: true, eligible: true });
    expect(await answer("Fix the typo in the footer", "--repo", world.repo, "--preview", "--planning", "dynamic")).toMatchObject({ ok: false });
    expect(await answer("--build", shown.preview, "--digest", shown.digest)).toMatchObject({ ok: true });
    const session = await world.localSession();
    const filed = await world.post("/tasks/add", session.cookie, { csrf: session.csrf, title: "Refactor the checkout", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
    expect(filed.status).toBe(303);
  });

  test("with a password set, it asks for it at the terminal, then shows the exact terms; a cancel or a wrong password files nothing (everyday-9 C5)", async () => {
    const typing = (...answers: string[]) => async () => answers.shift() ?? "";
    const db = join(world.configDir, "state.db");
    const set = await runOperate("password", ["set", "--db", db], () => {}, { easySeams: { terminal: true, askHidden: typing("correct horse battery", "correct horse battery") } });
    expect(set).toBe(EXIT.ok);
    const asked = async (password: string, yes: boolean) => {
      const lines: string[] = [];
      const code = await runOperate("task", ["new", "Fix the typo in the footer", "--repo", world.repo, "--db", db], line => { lines.push(line); },
        { easySeams: { terminal: true, agent: false, ask: typing(""), askHidden: typing(password), confirm: async () => yes } });
      return { code, out: lines.join("\n") };
    };
    const count = () => world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"];
    const before = count();
    for (const password of ["", "not my password"]) {
      const { code, out } = await asked(password, true);
      expect(code, out).toBe(EXIT.refused);
      expect(out).toContain("Nothing was filed.");
      expect(count()).toBe(before);
    }
    // The right password: the exact terms, then the yes. No yes: nothing.
    const declined = await asked("correct horse battery", false);
    expect(declined.out).toContain("Build approves exactly this:");
    expect(count()).toBe(before);
    const built = await asked("correct horse battery", true);
    expect(built.code, built.out).toBe(EXIT.ok);
    const id = /Building (\S+)\. It starts next\./.exec(built.out)?.[1] ?? "";
    expect(fastStarted(world.store, id)).toBe(true);
    expect(approvalOf(world.store.getScope(id)).approved).toBe(true);
  });

  test("a password on the command is checked, a remembered login still asks, and no refusal files anything (review round 1)", async () => {
    const typing = (...answers: string[]) => async () => answers.shift() ?? "";
    const db = join(world.configDir, "state.db");
    expect(await runOperate("password", ["set", "--db", db], () => {}, { easySeams: { terminal: true, askHidden: typing("correct horse battery", "correct horse battery") } })).toBe(EXIT.ok);
    // Passwordless off: a session or a remembered login never stands in for a password given now.
    world.store.recordAction({ at: new Date().toISOString(), actor: "alex", repo: null, taskId: null, runId: null, action: PASSWORDLESS_ACTION, outcome: "off", source: "access" });
    const asks: string[] = [];
    const newTask = async (extra: string[], typed: string) => {
      const lines: string[] = [];
      const code = await runOperate("task", ["new", "Fix the typo in the footer", "--repo", world.repo, "--db", db, ...extra], line => { lines.push(line); },
        { easySeams: { terminal: true, agent: false, ask: typing(""), askHidden: async question => { asks.push(question); return typed; }, confirm: async () => true } });
      return { code, out: lines.join("\n") };
    };
    const count = () => world.store.handle.prepare("SELECT COUNT(*) AS n FROM task").get()?.["n"];
    const before = count();
    // A wrong password on the command: refused, nothing filed, nothing asked.
    const wrong = await newTask(["--as", "alex", "--token", "not my password"], "");
    expect(wrong.code, wrong.out).toBe(EXIT.refused);
    expect(wrong.out).toContain("Nothing was filed.");
    expect(count()).toBe(before);
    expect(asks).toEqual([]);
    // A remembered login whose password is stale (changed since): asked, and a wrong answer files nothing.
    const saved = savedLoginFile(world.configDir);
    mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
    writeLoginFileDurably(saved, "alex", "an old password");
    const stale = await newTask([], "still wrong");
    expect(stale.code, stale.out).toBe(EXIT.refused);
    expect(count()).toBe(before);
    expect(asks).toEqual(["password: "]);
    // A remembered login that still works names the person, but Build asks for the password given now.
    rmSync(saved, { force: true });
    writeLoginFileDurably(saved, "alex", "correct horse battery");
    const remembered = await newTask([], "correct horse battery");
    expect(remembered.code, remembered.out).toBe(EXIT.ok);
    expect(asks).toEqual(["password: ", "password: "]);
    // The right password on the command builds without asking.
    rmSync(saved, { force: true });
    const given = await newTask(["--as", "alex", "--token", "correct horse battery"], "");
    expect(given.code, given.out).toBe(EXIT.ok);
    expect(asks).toHaveLength(2);
    for (const one of [remembered, given]) expect(fastStarted(world.store, /Building (\S+)\. It starts next\./.exec(one.out)?.[1] ?? "")).toBe(true);
  });
});
