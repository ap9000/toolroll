import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinHousekeeper } from "./housekeeper.js";
import { openStore } from "./store.js";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), "housekeeper-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The control loop's longest gap while `work` runs: a 10 ms timer's lateness. */
async function longestGap(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now(), longest = 0;
  const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last - 10); last = now; }, 10);
  try { await work(); } finally { clearInterval(timer); }
  return longest;
}

test("a slow housekeeping pass never holds the control loop: the loop keeps its turns while the thread works", async () => {
  // A stand-in thread whose pass blocks its own thread for 3 s (a 15 s lock wait or a .git walk does the same).
  const entry = join(root, "slow-thread.mjs");
  writeFileSync(entry, `import { parentPort } from "node:worker_threads";
parentPort.on("message", message => {
  if (message.type !== "pass") return;
  const until = Date.now() + 3000; while (Date.now() < until) { /* synchronous work on the housekeeping thread */ }
  parentPort.postMessage({ type: "gate", id: message.id, ok: true, lines: [] });
  parentPort.postMessage({ type: "after", id: message.id, ok: true });
});`);
  const housekeeper = joinHousekeeper({ databaseFile: join(root, "slow.db"), evidenceRoot: root, telegramTokenFile: join(root, "token"), service: true }, entry);
  try {
    const started = performance.now();
    const gap = await longestGap(async () => {
      const pass = housekeeper.pass({ repo: root, loop: "loop-1", flags: [], json: true });
      expect(await pass.gate).toEqual({ ok: true, lines: [] });
      expect(await pass.after).toEqual({ ok: true });
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(2_900);
    expect(gap).toBeLessThan(1_000);
  } finally { await housekeeper.release(); }
});

test("the thread hears the control loop's owned children before its first pass", async () => {
  // A stand-in thread that answers each pass with the owner registry it has heard so far.
  const entry = join(root, "echo-thread.mjs");
  writeFileSync(entry, `import { parentPort } from "node:worker_threads";
const heard = [];
parentPort.on("message", message => {
  if (message.type === "owned") { heard.push(message.entries); return; }
  if (message.type !== "pass") return;
  parentPort.postMessage({ type: "gate", id: message.id, ok: true, lines: [JSON.stringify(heard)] });
  parentPort.postMessage({ type: "after", id: message.id, ok: true });
});`);
  const housekeeper = joinHousekeeper({ databaseFile: join(root, "echo.db"), evidenceRoot: root, telegramTokenFile: join(root, "token"), service: true }, entry);
  try {
    const gate = await housekeeper.pass({ repo: root, loop: "loop-1", flags: [], json: true }).gate;
    expect(gate.ok).toBe(true);
    // The registry snapshot came first (empty here: this test process owns no build children).
    expect(JSON.parse(gate.lines[0]!)).toEqual([[]]);
  } finally { await housekeeper.release(); }
});

test("a thread that dies answers its passes: the gate fails (the loop retries) instead of waiting forever", async () => {
  const entry = join(root, "dying-thread.mjs");
  writeFileSync(entry, `import { parentPort } from "node:worker_threads";
parentPort.on("message", () => process.exit(3));`);
  const housekeeper = joinHousekeeper({ databaseFile: join(root, "dying.db"), evidenceRoot: root, telegramTokenFile: join(root, "token"), service: true }, entry);
  try {
    const pass = housekeeper.pass({ repo: root, loop: "loop-1", flags: [], json: true });
    const gate = await pass.gate;
    expect(gate.ok).toBe(false);
    expect((await pass.after).ok).toBe(false);
  } finally { await housekeeper.release(); }
});

test("the real housekeeping thread runs a project's reconcile pass on its own connection", async () => {
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
  const databaseFile = join(root, "orders.db");
  openStore(databaseFile).close();
  const housekeeper = joinHousekeeper({ databaseFile, evidenceRoot: join(root, "evidence"), telegramTokenFile: join(root, "token"), service: false });
  try {
    const pass = housekeeper.pass({ repo, loop: "loop-1", flags: [["repo", repo], ["pool", join(root, "worktrees")], ["json", true]], json: true });
    const gate = await pass.gate;
    expect(gate).toEqual({ ok: true, lines: [] });
    const after = await pass.after;
    expect(after).toEqual({ ok: true });
  } finally { await housekeeper.release(); }
}, 60_000);
