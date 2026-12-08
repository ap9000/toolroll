import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { joinHousekeeper } from "./housekeeper.js";
import { ownedCountsBuffer, readOwnedCounts, run } from "./exec.js";
import { openStore } from "./store.js";
import { MessageChannel } from "node:worker_threads";
import { hostHousekeeping } from "./operate.js";
import { acquireWatchLeaseAuthed, register } from "./runner.js";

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

test("the thread reads the control loop's owned children from shared counts that move with the spawn itself", async () => {
  const counts = readOwnedCounts(ownedCountsBuffer());
  expect(counts("lab-run-tag")).toBe(0);
  // Counted before its pid is visible anywhere: onSpawn (which records the witness a close-out reads) already sees it.
  let atSpawn = -1;
  const running = run(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { owner: "lab-run-tag", processGroup: true, timeoutMs: 10_000, onSpawn: () => { atSpawn = counts("lab-run-tag"); } });
  await running;
  expect(atSpawn).toBe(1);
  expect(counts("lab-run-tag")).toBe(0);
});

test("a spawn its transport rejects stays counted while it is reaped, and only then reads zero", async () => {
  const counts = readOwnedCounts(ownedCountsBuffer());
  let pid = 0;
  const running = run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { owner: "lab-rejected-tag", processGroup: true, timeoutMs: 10_000,
    onSpawn: spawned => { pid = spawned; throw new Error("custody refused"); } });
  expect(pid).toBeGreaterThan(0);
  expect(counts("lab-rejected-tag")).toBe(1);
  await running;
  expect(counts("lab-rejected-tag")).toBe(0);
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

test("the housekeeping thread's tick never runs an ACP check (it claims and starts an agent): those stay on the control loop", async () => {
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first"]);
  const databaseFile = join(root, "orders.db");
  const store = openStore(databaseFile);
  const now = new Date();
  register(store, { name: "builder-1", host: "h", capacity: 1, repos: [realpathSync(repo)], now, newToken: () => "tok-1" });
  // The watch's lease: what lets a pass claim a check (store.claimAcpCheck).
  expect(acquireWatchLeaseAuthed(store, { runner: "builder-1", token: "tok-1", repo: realpathSync(repo), owner: "watch-1", ttlMs: 60_000 }, now).ok).toBe(true);
  const check = store.requestAcpCheck({ provider: "opencode", runner: "builder-1", model: "fake/model", by: "alex" }, now);
  const channel = new MessageChannel();
  hostHousekeeping(channel.port1, { databaseFile, evidenceRoot: join(root, "evidence"), telegramTokenFile: join(root, "token"), service: false, owned: ownedCountsBuffer() });
  try {
    const answer = new Promise<{ code: number }>(done => channel.port2.on("message", (message: { type: string; code: number }) => { if (message.type === "tick") done(message); }));
    // Even a message that asks for them (an incarnation, no --no-acp-checks) runs none here.
    channel.port2.postMessage({ type: "tick", id: "t1", flags: [["runner", "builder-1"], ["token", "tok-1"], ["repo", realpathSync(repo)], ["incarnation", "watch-1"], ["housekeeping-only", "1"], ["json", true], ["pool", join(root, "worktrees")]] });
    await answer;
    expect(store.acpCheck(check)?.state).toBe("pending");
  } finally { channel.port1.close(); channel.port2.close(); store.close(); }
}, 60_000);
