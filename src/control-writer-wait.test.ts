/** The worker's control loop never waits long at SQLite's write lock (store.ts shortWriterWait), and a checkout's
 * reservation never takes that lock (worktree.ts reserveCheckout): a stalled writer elsewhere holds neither. */
import { afterEach, beforeEach, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { briefly, isDatabaseBusy, openStore, shortWriterWait, type Store } from "./store.js";
import { startReviewSlots } from "./build-review.js";
import { ChatState } from "./chat-delivery-state.js";
import { chatHash } from "./chat-core.js";
import { followSlack } from "./slack.js";
import { saveSlackCredentials } from "./slack-api.js";
import { followDiscord } from "./discord.js";
import { saveDiscordCredentials } from "./discord-api.js";
import { followTeams } from "./teams.js";
import { saveTeamsCredentials, teamsIdentity } from "./teams-api.js";
import { moveCardsOnBeat } from "./flow-cadence.js";
import { addCardToFlow, advanceFlows } from "./flow-engine.js";
import { flowFromSteps } from "./flows.js";
import { addApprover } from "./scope.js";
import { WorktreePool, worktreePath } from "./worktree.js";

let root: string, file: string, store: Store, other: Store;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "control-wait-")));
  file = join(root, "orders.db");
  store = openStore(file);
  other = openStore(file);
});
afterEach(() => { try { other.handle.exec("ROLLBACK"); } catch { /* none open */ } other.close(); store.close(); rmSync(root, { recursive: true, force: true }); });

/** The longest the event loop went without a turn while `work` ran. */
async function longestGap(work: (heartbeat: () => Promise<void>) => Promise<void>): Promise<number> {
  let last = performance.now(), longest = 0, ticks = 0;
  let resume: (() => void) | undefined;
  const timer = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last - 10);
    last = now;
    ticks++;
    resume?.();
  }, 10);
  try { await work(() => new Promise<void>(done => { resume = done; })); } finally { clearInterval(timer); }
  expect(ticks).toBeGreaterThanOrEqual(3);
  return longest;
}

test("with another connection holding the write lock, the control loop's writes fail busy within its short wait", async () => {
  shortWriterWait(store);
  store.recordAction({ at: new Date().toISOString(), actor: "t", repo: null, taskId: null, runId: null, action: "pending", outcome: "x", source: "work" });
  const outcomes: string[] = [];
  // Start in an I/O callback, where setImmediate can run before a due timer.
  await stat(file);
  const gap = await longestGap(async heartbeat => {
    for (const write of [() => store.sealLedger(), () => store.transact(() => store.bumpWake()), () => briefly(store, () => store.sealLedger())]) {
      other.handle.exec("BEGIN IMMEDIATE");
      const started = performance.now();
      try { write(); outcomes.push("written"); } catch (error) { outcomes.push(isDatabaseBusy(error) ? "busy" : String(error)); }
      expect(performance.now() - started).toBeLessThan(1_000);
      other.handle.exec("ROLLBACK");
      await heartbeat();
    }
  });
  expect(outcomes).toEqual(["busy", "busy", "busy"]);
  expect(gap).toBeLessThan(1_000);
  // The lock free again: the same writes go through, and the short wait stays the connection's own.
  expect(store.sealLedger()).toBeGreaterThan(0);
  expect(Number(store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"])).toBe(250);
});

test("an empty review beat needs no write lock even if another writer arrived after the probe", () => {
  shortWriterWait(store);
  const slots = startReviewSlots(store);
  other.handle.exec("BEGIN IMMEDIATE");
  expect(slots.start({ runner: "builder", token: "local", repos: [root], root, clock: () => new Date() })).toBe(0);
});

test("chat followers on the project loops never queue behind a competing writer or assume custody", () => {
  shortWriterWait(store);
  const chat = new ChatState(store, "slack");
  const now = new Date();
  other.handle.exec("BEGIN IMMEDIATE");
  const start = performance.now();
  for (let i = 0; i < 9; i++) {
    expect(() => chat.lease("local", String(i), now)).toThrow(expect.objectContaining({ errcode: 5 }));
  }
  expect(performance.now() - start).toBeLessThan(1_000);
  other.handle.exec("ROLLBACK");
  expect(chat.lease("local", "holder", now)).toBe(true);
  expect(chat.lease("local", "other", now)).toBe(false);
});

test("a chat follower that starts while the database is busy waits its turn instead of failing", async () => {
  shortWriterWait(store);
  const app = "1".repeat(18), bot = "2".repeat(18), id = "00000000-0000-4000-8000-000000000001";
  const token = ["never", "sent", "fixture", "x".repeat(30)].join("-");
  saveSlackCredentials(root, { installation: "slack-test", team: "T1", app: "A1", bot: "U1", workspace: "Test", appToken: `xapp-${token}`, botToken: `xoxb-${token}` } as Parameters<typeof saveSlackCredentials>[1]);
  saveDiscordCredentials(root, { installation: chatHash(`discord:${app}:${bot}`), app, bot, workspace: "Test", botToken: token } as Parameters<typeof saveDiscordCredentials>[1]);
  const teams = teamsIdentity(id, id);
  saveTeamsCredentials(root, { ...teams, tenant: teams.team!, secret: token } as Parameters<typeof saveTeamsCredentials>[1]);
  other.handle.exec("BEGIN IMMEDIATE");
  const stop = new AbortController();
  const options = { store, dir: root, signal: stop.signal, notifications: () => false, evidenceRoot: root };
  const following = Promise.all([
    followSlack(options as unknown as Parameters<typeof followSlack>[0]),
    followDiscord(options as unknown as Parameters<typeof followDiscord>[0]),
    followTeams(options as unknown as Parameters<typeof followTeams>[0]),
  ]);
  stop.abort();
  await expect(following).resolves.toEqual([undefined, undefined, undefined]);
});

test("a card move that finds the database busy lets the round go without failing the pass that asked", async () => {
  shortWriterWait(store);
  other.handle.exec("BEGIN IMMEDIATE");
  expect(await moveCardsOnBeat(store, root, () => new Date(), undefined, 0)).toEqual({ moved: 0, filed: [], problems: [] });
});

test("a finished card and its notice are saved together: when the notice can't be written, the next pass does both", () => {
  const now = new Date();
  if (!addApprover(store, "alex", now).ok) throw new Error("bootstrap");
  const drawing = flowFromSteps([{ title: "Build it", kind: "task", instructions: "Fix it" }], null);
  const flow = store.createFlow({ repo: root, name: "Fixes", by: "alex", definitionJson: JSON.stringify(drawing) }, now);
  const added = addCardToFlow(store, store.getFlow(flow)!, { title: "Rounding", description: null, stage: drawing.stages.find(one => one.kind === "done")!.id }, "alex", now);
  if (!added.ok) throw new Error(added.message);
  const card = store.activeFlowCards(root)[0]!;
  const notices = () => store.handle.prepare("SELECT subject FROM notification WHERE dedupe_key LIKE 'flow-card:%:done:%'").all().length;
  // The database refuses the second write, as a writer taking the lock between the two would.
  store.handle.exec("CREATE TEMP TRIGGER busy BEFORE INSERT ON notification BEGIN SELECT RAISE(ABORT, 'busy'); END");
  expect(advanceFlows(store, root, now).problems).toHaveLength(1);
  store.handle.exec("DROP TRIGGER busy");
  expect([store.getFlowCard(card.id)?.state, notices()]).toEqual(["active", 0]);
  advanceFlows(store, root, now);
  expect([store.getFlowCard(card.id)?.state, notices()]).toEqual(["done", 1]);
});

test("a checkout's reservation takes no SQLite write lock: a stalled writer elsewhere doesn't hold it", async () => {
  const repo = join(root, "repo"), pool = join(root, "worktrees");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  mkdirSync(pool);
  const target = worktreePath(pool, repo, "toolroll/held");
  mkdirSync(join(target, ".."), { recursive: true });
  // Reserved by this live process already: the lease is refused at the reservation, before any database write.
  writeFileSync(`${target}.occupancy`, JSON.stringify({ pid: process.pid, host: hostname(), bootId: null, token: "someone-else" }));
  other.handle.exec("BEGIN IMMEDIATE");
  const started = performance.now();
  const leased = await new WorktreePool(store, { root: pool }).lease({ repo, branch: "toolroll/held", base: "main", runner: "builder-1", now: new Date() });
  expect(leased).toMatchObject({ ok: false, reason: "in-use" });
  expect(performance.now() - started).toBeLessThan(2_000);
});
