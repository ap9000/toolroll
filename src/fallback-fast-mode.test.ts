/**
 * `toolroll project fallback` from the laptop owner's own shell follows the route-change rule (`config set`): in Fast
 * mode it needs no password; Secure mode still asks; turning paid fallback on still asks in Fast mode (the owner's
 * paid-keeps-password decision); a coding agent's shell is never the person's.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fallbackSettingOf } from "./fallback.js";
import { runOperate } from "./operate.js";
import { ownerMode, setOwnerMode } from "./owner-mode.js";
import { initLocalMode, openStore } from "./store.js";

// A person at a terminal, on demand: every prompt is counted and answered with nothing.
const prompts = vi.hoisted(() => ({ atTerminal: false, asked: [] as string[] }));
vi.mock("./prompt.js", async original => {
  const real = await original<typeof import("./prompt.js")>();
  return {
    ...real,
    interactive: () => prompts.atTerminal || real.interactive(),
    ask: async (question: string) => { prompts.asked.push(question); return ""; },
    askHidden: async (question: string) => { prompts.asked.push(question); return ""; },
  };
});

const now = new Date("2026-12-07T12:00:00Z");
const PLAN = "claude:opus:plan";
let root: string, file: string, repo: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "so-fallback-fast-")));
  file = join(root, "state.db");
  repo = join(root, "shop");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# shop\n");
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const store = openStore(file, { createdBy: "laptop" });
  try {
    if (!initLocalMode(store, { owner: "alex", fenceAvailable: true, now }).ok) throw Error("local mode");
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
    store.upsertProject(repo, "shop", now);
  } finally { store.close(); }
  prompts.atTerminal = true;
});
afterEach(() => {
  prompts.atTerminal = false;
  prompts.asked.length = 0;
  rmSync(root, { recursive: true, force: true });
});

async function shell(words: string[], underAgent: boolean): Promise<Record<string, unknown>> {
  let out = "";
  await runOperate("project", ["fallback", "--repo", repo, ...words, "--json", "--db", file], text => { out += text; }, { now, underAgent });
  return JSON.parse(out.trim() || "{}") as Record<string, unknown>;
}
function setting() {
  const store = openStore(file);
  try { return fallbackSettingOf(store, repo); } finally { store.close(); }
}
function mode(to: "fast" | "secure"): void {
  const store = openStore(file);
  try { setOwnerMode(store, to, "alex", now); expect(ownerMode(store, now)).toBe(to); } finally { store.close(); }
}

describe("project fallback from the person's own shell", () => {
  test("Fast mode: changes the agents with no password and no prompt; turning paid fallback on still takes the password", async () => {
    mode("fast");
    const saved = await shell(["--agents", PLAN], false);
    expect(saved, JSON.stringify(saved)).toMatchObject({ ok: true });
    expect(prompts.asked).toEqual([]);
    expect(setting()).toMatchObject({ entries: [{ provider: "claude", model: "opus", authMode: "subscription" }], paidGrant: null, updatedBy: "alex" });
    // Paid fallback on: refused without credentials, and the grant stays off.
    expect(await shell(["--agents", PLAN, "--allow-paid"], false)).toMatchObject({ ok: false, message: "Turning on paid fallback takes your password: pass --as and --token." });
    expect(await shell(["--allow-paid"], false)).toMatchObject({ ok: false });
    expect(setting()?.paidGrant).toBeNull();
    // Paid off and clearing follow the Fast rule.
    expect(await shell(["--no-paid"], false)).toMatchObject({ ok: true });
    expect(await shell(["--clear"], false)).toMatchObject({ ok: true });
    expect(setting()).toBeNull();
    expect(prompts.asked).toEqual([]);
  });

  test("Secure mode still asks for the password, and nothing changes", async () => {
    mode("secure");
    expect(await shell(["--agents", PLAN], false)).toMatchObject({ ok: false, message: "An approver for this project changes its fallback agents, with their password: pass --as and --token." });
    expect(setting()).toBeNull();
  });

  test("a coding agent's shell is never the person's, in Fast mode too", async () => {
    mode("fast");
    expect(await shell(["--agents", PLAN], true)).toMatchObject({ ok: false });
    expect(setting()).toBeNull();
  });
});
