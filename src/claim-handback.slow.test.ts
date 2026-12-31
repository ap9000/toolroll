/**
 * A claimed task whose start failed goes straight back (claim-handback.ts): a database another process held for a
 * moment used to leave the task claimed, with no attempt, until the claim's fifteen minutes ran out. Real git, the real
 * store and the real pass; only the agent is a stand-in, and only the busy write is injected.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Runner } from "./builder.js";
import { finalize } from "./claim.js";
import { handBack, settleOwedHandBacks, takeTask } from "./claim-handback.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { run as exec } from "./exec.js";
import { launchStreakOf } from "./launch-failures.js";
import { modeDigestOf, modeTermsJson, presetTerms } from "./modes.js";
import { runOperate } from "./operate.js";
import { register } from "./runner.js";
import { SCOUT_BROWSER } from "./scout.js";
import { isDatabaseBusy, openStore, shortWriterWait, type Store } from "./store.js";
import { workIndexPage } from "./work-index.js";
import { taskWorkSummaryOf } from "./work-summary.js";
import { WorktreePool } from "./worktree.js";
import { termsArgs } from "../test/approval-terms.js";
import { initRepo } from "../test/git-identity.js";
import { playsAnotherProcess } from "../test/no-programs-in-saves.js";
import { watchBegins } from "../test/sqlite-lock.js";
import { OK, T0 } from "../test/tick-kit.js";
import { allowWhereUnfenced } from "../test/unfenced-test-support.js";

const TOKEN = "tok-builder-1";
const KINDS = ["planner", "scout", "build"] as const;
type Kind = (typeof KINDS)[number];
const DONE = { planner: "planned", scout: "reported", build: "built" } as const;
type BusyWrite = "saveWorktree" | "forgetWorktree" | "startRun" | "stampRun" | "finishRun" | "artifactsFor";
/** SQLite's own SQLITE_BUSY, as node:sqlite throws it. */
class LockedError extends Error { errcode = 5; }
const busyError = () => new LockedError("database is locked");

describe("a claimed task whose start failed goes straight back", () => {
  let base: string, repo: string, db: string, pool: string, lines: string[], agentRuns: number;
  /** Which store call meets a busy database, how many more times, and what to throw. */
  let broken = null as { write: BusyWrite; times: number; error: () => Error; minutes?: number } | null;
  let whenAgentRuns: () => void;
  let browserOffered = false;
  /** Its first plan leaves out its sections, so it's asked to correct it. */
  let corrects = false;
  /** Busy until the save gives up: a minute passes at each try, longer than it goes on for, and past that it tries only
   * once more. The database is free again for the ending that says the work wasn't saved. */
  const wholeSave = { times: 2, minutes: 1 };
  let ahead = 0;

  const agent: Runner = async (_file, args, options) => {
    agentRuns++;
    browserOffered = args.some(arg => arg.includes(`mcp__${SCOUT_BROWSER}__`));
    whenAgentRuns();
    const cwd = options?.cwd ?? "", prompt = String(args[args.indexOf("-p") + 1] ?? "");
    const answer = async (kind: string, body: unknown) => {
      const name = new RegExp(`STANDING-ORDERS-${kind}-[0-9a-f]{16}\\.json`).exec(prompt)?.[0];
      if (name !== undefined && cwd !== "") await writeFile(join(cwd, name), JSON.stringify(body));
    };
    if (prompt.includes("STANDING-ORDERS-DONE-") && cwd !== "") await writeFile(join(cwd, "limiter.ts"), `export const limited = ${agentRuns};\n`);
    await answer("DONE", { version: 1, status: "completed", conclusion: "Limiter in place." });
    await answer("REPORT", { title: "Why it flakes", summary: "The read wins the race.", report: "## Findings\nIt races.\n", followUps: [] });
    await answer("PLAN", {
      goal: "Guard the payout endpoint", outOfScope: null, touches: ["src/payouts.ts"],
      acceptance: [{ id: "c1", statement: "The payout endpoint is rate limited.", evidence: ["check"] }],
      plan: corrects && agentRuns === 1 ? "no sections" : "## Approach\nWrap the handler.\n## Milestones\n1. Add the limiter.\n## Dependencies\n- None.\n## Risks\n- Shared state.\n## Proof\n- c1 — run the checks.",
    });
    return { ...OK, stdout: JSON.stringify({ result: "done", ...(corrects && { session_id: "planning" }) }) };
  };

  /** The pass's own database, with the armed write failing as SQLite does when another process holds it. */
  const open = (file: string): Store => {
    const store = openStore(file);
    const meet = (write: BusyWrite) => { if (broken?.write === write && broken.times > 0) { broken.times--; ahead += (broken.minutes ?? 0) * 60_000; throw broken.error(); } };
    const saveWorktree = store.saveWorktree.bind(store), startRun = store.startRun.bind(store), stampRun = store.stampRun.bind(store), finishRun = store.finishRun.bind(store), artifactsFor = store.artifactsFor.bind(store);
    store.saveWorktree = row => { meet("saveWorktree"); return saveWorktree(row); };
    const forgetWorktree = store.forgetWorktree.bind(store);
    store.forgetWorktree = (...given) => { meet("forgetWorktree"); forgetWorktree(...given); };
    store.startRun = given => { meet("startRun"); return startRun(given); };
    store.stampRun = (...given) => { meet("stampRun"); return stampRun(...given); };
    store.finishRun = (...given) => { meet("finishRun"); return finishRun(...given); };
    store.artifactsFor = (...given) => { meet("artifactsFor"); return artifactsFor(...given); };
    return store;
  };
  const run = (argv: string[], now: Date = T0) => {
    lines = [];
    return runOperate(argv[0]!, argv.slice(1), line => lines.push(line), { databaseFile: db, now, agentRunner: agent, openDatabase: open });
  };
  const payload = () => JSON.parse(lines.join("\n"));
  const tick = (now: Date = T0) =>
    run(["tick", "--runner", "builder-1", "--token", TOKEN, "--repo", repo, "--pool", pool, "--json"], now).catch((error: unknown) => error);
  const read = <T>(body: (store: Store, taskRef: number) => T): T => {
    const store = openStore(db);
    try { return body(store, store.refFor("built-in", "limiter").id); } finally { store.close(); }
  };
  const starts = () => read(store => Number((store.handle.prepare("SELECT COALESCE(SUM(reserved_starts), 0) AS n FROM mode_rail").get() as { n: number }).n));

  beforeEach(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), "toolroll-handback-")));
    repo = join(base, "repo"); db = join(base, "queue.db"); pool = join(base, "pool");
    browserOffered = false;
    lines = []; agentRuns = 0; broken = null; whenAgentRuns = () => undefined; corrects = false; ahead = 0;
    const real = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => real() + ahead);
    await initRepo(args => exec("git", args, { cwd: repo }), repo);
  });
  afterEach(async () => { vi.restoreAllMocks(); await rm(base, { recursive: true, force: true }); });

  /** One task of `kind`, ready to start, in a project whose mode allows `dailyRunCap` starts a day. */
  const ready = async (kind: Kind, dailyRunCap = 1): Promise<void> => {
    const store = allowWhereUnfenced(openStore(db));
    register(store, { name: "builder-1", host: "test", capacity: 9, repos: [repo], now: T0, newToken: () => TOKEN });
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
    store.close();
    await run(["approver", "add", "alex", "--json"]);
    const alex = ["--as", "alex", "--token", payload().token as string];
    await run(["task", "add", "rate limiter", "--id", "limiter", "--repo", repo, ...(kind === "scout" ? ["--report"] : []), "--json"]);
    if (kind === "planner") await run(["task", "plan", "limiter", ...alex, "--json"]);
    else {
      await run(["task", "scope", "limiter", "--goal", "Guard the payout endpoint", "--acceptance", "It is limited.|manual-review", "--json"]);
      const digest = read(one => one.getScope("limiter")!.digest);
      await run(["task", "approve", "limiter", ...alex, "--digest", digest, ...termsArgs(db, "limiter"), "--yes", "--json"]);
    }
    expect(payload().ok).toBe(true);
    read(one => {
      const terms = { ...presetTerms("hands-off", new Date(T0.getTime() + 86_400_000).toISOString()), dailyRunCap };
      one.signMode({ repo, name: "hands-off", termsJson: modeTermsJson(terms), digest: modeDigestOf(terms), signedBy: "alex", absoluteExpiry: terms.absoluteExpiry, publication: terms.publication }, T0);
    });
  };

  /** Free again, with nothing spent: no claim, no attempt left open, no start, no strike. */
  const wentBack = () => read((store, ref) => {
    expect(store.currentLiveLease(ref, T0)).toBeNull();
    expect(store.runsFor(ref).filter(one => one.outcome === null)).toEqual([]);
    expect(launchStreakOf(store, ref)).toBeNull();
    expect(store.activeHolds(ref, T0)).toEqual([]);
    expect(store.getTask("limiter")?.state).toBe("queued");
  });

  const POINTS = [
    ["its checkout is recorded", "saveWorktree"],
    ["its attempt opens", "startRun"],
    ["the attempt's first record after it opens", "stampRun"],
  ] as const;
  for (const kind of KINDS) for (const [point, write] of POINTS) {
    test(`${kind}: a database busy as ${point} hands the task back, and the next pass runs it`, async () => {
      await ready(kind);
      broken = { write, times: 1, error: busyError };
      await tick();
      expect(broken.times).toBe(0);
      expect(agentRuns).toBe(0);
      wentBack();
      expect(starts()).toBe(0);

      await tick();
      expect(payload().dispatched, lines.join("\n")).toContainEqual(expect.objectContaining({ id: "limiter", outcome: DONE[kind] }));
      expect(starts()).toBe(1);
    }, 60_000);
  }

  for (const [kind, write] of [["planner", "saveWorktree"], ["scout", "saveWorktree"], ["scout", "forgetWorktree"], ["build", "saveWorktree"], ["build", "finishRun"]] as const) test(`${kind}: a database busy as the finished work is recorded (${write}) keeps the work, and the agent runs once`, async () => {
    await ready(kind);
    whenAgentRuns = () => { broken = { write, times: 1, error: busyError }; };
    await tick();
    if (broken === null) throw new Error("the agent never ran");
    expect(broken.times).toBe(0);
    expect(payload().dispatched).toContainEqual(expect.objectContaining({ id: "limiter", outcome: DONE[kind] }));
    expect(agentRuns).toBe(1);
  }, 60_000);

  /** Eight passes far enough apart that no wait between two tries can be what holds the task back. */
  const eightPasses = async (from = 0): Promise<void> => {
    for (let pass = from; pass < from + 8; pass++) await tick(new Date(T0.getTime() + pass * 20 * 60_000));
  };
  const launchNotices = () => read(store => store.handle.prepare("SELECT body FROM notification WHERE kind = 'launch-blocked'").all() as { body: string }[]);

  // Saving a plan reads what the planner was given first; the others close their attempt.
  for (const [kind, write] of [["planner", "artifactsFor"], ["scout", "finishRun"], ["build", "finishRun"]] as const)
    for (const [why, error, lasts] of [["busy", busyError, wholeSave], ["broken", () => new Error("disk I/O error"), { times: 1 }]] as const) {
      test(`${kind}: work that can never be saved (${why}) runs its agent four times at most, then waits for a person`, async () => {
        await ready(kind, 50);
        whenAgentRuns = () => { broken = { write, ...lasts, error }; };
        await eightPasses();
        expect(agentRuns).toBe(4);
        const later = new Date(T0.getTime() + 8 * 20 * 60_000);
        read((store, ref) => {
          expect(store.currentLiveLease(ref, later)).toBeNull();
          expect(store.runsFor(ref).map(one => [one.outcome, one.reason])).toEqual(Array(4).fill(["failed", "interrupted"]));
          expect(launchStreakOf(store, ref)).toMatchObject({ persistent: 4, hold: { until: null }, sentence: expect.stringContaining("couldn't save") });
          expect(diagnoseTaskDispatch(store, "limiter", later)).toMatchObject({ code: "launch-blocked", action: "unhold" });
        });
        expect(launchNotices()).toHaveLength(1);
        // What an agent used stays spent.
        expect(starts()).toBe(4);
      }, 120_000);
    }

  // The same rule with a real lock and the worker's own waits.
  test("build: another process holds the database through the whole save, every time: four agents at most", async () => {
    await ready("build", 50);
    const other = new DatabaseSync(db), waits: number[] = [];
    let since = 0;
    try {
      for (let pass = 0; pass < 8; pass++) {
        lines = [];
        await runOperate("tick", ["--runner", "builder-1", "--token", TOKEN, "--repo", repo, "--pool", pool, "--json"], line => lines.push(line), {
          databaseFile: db, now: new Date(T0.getTime() + pass * 20 * 60_000), agentRunner: agent,
          openDatabase: file => {
            const store = openStore(file), before = agentRuns;
            shortWriterWait(store); // the worker's own
            const saveWorktree = store.saveWorktree.bind(store), transact = store.transact.bind(store), currentLiveLease = store.currentLiveLease.bind(store);
            let saving = false;
            // The save is the first thing written once the checkout is back; handing the task back starts with its claim.
            store.saveWorktree = row => { saving = agentRuns > before && row.releasedAt !== null; saveWorktree(row); };
            store.transact = body => {
              if (saving && !(store.raw() as { isTransaction?: boolean }).isTransaction) { saving = false; other.exec("BEGIN IMMEDIATE"); since = performance.now(); }
              return transact(body) as ReturnType<typeof body>;
            };
            store.currentLiveLease = (...given) => {
              if (other.isTransaction) { waits.push(performance.now() - since); other.exec("ROLLBACK"); }
              return currentLiveLease(...given);
            };
            return store;
          },
        }).catch((error: unknown) => error);
      }
      expect(waits).toHaveLength(4);
      expect(Math.min(...waits)).toBeGreaterThan(5_000);
      expect(agentRuns).toBe(4);
      const later = new Date(T0.getTime() + 8 * 20 * 60_000);
      read((store, ref) => {
        expect(store.runsFor(ref).map(one => [one.outcome, one.reason])).toEqual(Array(4).fill(["failed", "interrupted"]));
        expect(launchStreakOf(store, ref)).toMatchObject({ persistent: 4, hold: { until: null } });
        expect(diagnoseTaskDispatch(store, "limiter", later)).toMatchObject({ code: "launch-blocked", action: "unhold" });
      });
      expect(launchNotices()).toHaveLength(1);
    } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); }
  }, 120_000);

  /** What the saves right after an agent write, in order; the ones in brackets are for display and may be lost. */
  const AFTER = {
    build: ["process", "answer", "[sign-in works]", "[steering]", "[live input]", "[questions]", "lease", "handoff"],
    planner: ["process", "answer", "[sign-in works]", "lease"],
    scout: ["process", "answer", "[sign-in works]", "browser", "lease"],
  } as const;
  // Count a save once, even when it probes the lock and retries its transaction several times.
  const tickWithLocks = async (lockAt: (nth: number, ended: number) => string | null): Promise<number> => {
    const other = playsAnotherProcess(new DatabaseSync(db));
    let worker: DatabaseSync | undefined, ended = 0, nth = 0, locks = 0, refused = 0;
    let retrying = false;
    let restore: (() => void) | undefined;
    const starts = (): void => {
      if (!ended || !worker?.isOpen || worker.isTransaction) return;
      const stack = new Error().stack ?? "";
      const saving = stack.includes("busy-retry");
      // An expired save keeps the lock through its last zero-wait try, until hand-back starts.
      if (ahead > 0 && !saving && other.isTransaction) other.exec("COMMIT");
      if (other.isTransaction || stack.includes("loop-yield")) return;
      if (retrying && saving) { retrying = false; return; }
      const change = lockAt(nth++, ended);
      if (change === null) return;
      other.exec(`BEGIN IMMEDIATE; ${change}`);
      locks++;
      retrying = saving && ahead === 0;
    };
    const busy = (): void => {
      if (!other.isTransaction) return;
      refused = locks;
      if (ahead === 0) other.exec("COMMIT");
    };
    // Display-only writes may use a single statement without BEGIN.
    const statements = Object.getPrototypeOf(other.prepare("SELECT 1")) as { run: (...given: never[]) => unknown };
    const runSql = statements.run;
    const writes = vi.spyOn(statements, "run").mockImplementation(function (this: { sourceSQL: string }, ...given) {
      if (/^\s*(INSERT|UPDATE|DELETE)/i.test(this.sourceSQL)) starts();
      try { return runSql.apply(this as never, given); } catch (error) {
        if (isDatabaseBusy(error)) busy();
        throw error;
      }
    });
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 30;
    try {
      lines = [];
      await runOperate("tick", ["--runner", "builder-1", "--token", TOKEN, "--repo", repo, "--pool", pool, "--json"], line => lines.push(line), {
        databaseFile: db, now: T0, agentRunner: async (...call) => { const said = await agent(...call); ended++; return said; },
        openDatabase: file => {
          const store = openStore(file);
          shortWriterWait(store);
          worker = store.raw() as DatabaseSync;
          restore = watchBegins(worker, busy, starts);
          return store;
        },
      }).catch(() => undefined);
      expect(refused).toBe(locks);
      return nth;
    } finally {
      Error.stackTraceLimit = limit;
      restore?.();
      writes.mockRestore();
      other.close();
    }
  };

  test.each(KINDS)("%s: a database locked at every save right after the agent keeps the work, and the agent runs once", async kind => {
    await ready(kind);
    const saves = () => kind === "scout" && !browserOffered ? AFTER.scout.length - 1 : AFTER[kind].length;
    expect(await tickWithLocks(nth => nth < saves() ? "" : null)).toBeGreaterThanOrEqual(saves());
    expect(agentRuns).toBe(1);
    expect(payload().dispatched, lines.join("\n")).toContainEqual(expect.objectContaining({ id: "limiter", outcome: DONE[kind] }));
    read((store, ref) => {
      const [run] = store.runsFor(ref);
      expect(run).toMatchObject({ terminalClass: "unknown" });
      expect(store.openRunProcessCount(run!.id, T0)).toBe(0);
      expect(launchStreakOf(store, ref)).toBeNull();
    });
  }, 60_000);

  const SAVES = KINDS.flatMap(kind => AFTER[kind].flatMap((save, nth) => save.startsWith("[") ? [] : [[kind, save, nth] as const]));
  test.each(SAVES)("%s: another worker that takes the attempt over while its %s waits to be saved keeps all of it", async (kind, save, at) => {
    await ready(kind);
    // The scout omits its browser save if it couldn't open a local proxy. Never count checkout release as its lease.
    const target = () => kind === "scout" && save === "lease" && !browserOffered ? at - 1 : at;
    const writes = await tickWithLocks(nth => nth === target() ? "UPDATE claim SET incarnation = 'another worker'" : null);
    if (save === "browser") expect(browserOffered, "the scout needs its local browser proxy for this save").toBe(true);
    expect(writes).toBe(target() + 1);
    expect(agentRuns).toBe(1);
    read((store, ref) => {
      const [run, ...more] = store.runsFor(ref);
      expect([run?.outcome, more]).toEqual([null, []]);
      expect(store.currentLiveLease(ref, T0)).toBe(run?.leaseId);
      expect(store.getWorktree(run!.worktree!)?.releasedAt).toBeNull();
      expect(launchStreakOf(store, ref)).toBeNull();
    });
    expect(starts()).toBe(1);
  }, 60_000);

  // The plan's own save is the one that proves the task is still held; the others are the first after their turn.
  const GIVEN_UP = [["plan", 1, 3, 1], ["correction", 2, null, 2], ["committee member's part", 1, null, 2]] as const;
  for (const [what, turn, at, runs] of GIVEN_UP) for (const stopped of [false, true]) test(`a planner whose ${what} can't be saved ${stopped ? "after a person stopped it waits under their stop" : "goes back to the queue"}, and it isn't held against the plan`, async () => {
    await ready("planner");
    corrects = turn === 2;
    if (what.startsWith("committee")) read((store, ref) => store.setTaskPlanMode(ref, "committee", T0));
    whenAgentRuns = () => {
      if (stopped && agentRuns === turn) read((store, ref) => expect(store.requestRunStop({ runId: store.runsFor(ref).find(one => one.parentRun === null)!.id, taskRef: ref, by: "alex", via: "cli" }, T0).ok).toBe(true));
    };
    let locked = false;
    await tickWithLocks((nth, ended) => {
      if (locked || ended !== turn || (at !== null && nth !== at)) return null;
      locked = true;
      ahead += 60_000; // longer than a save goes on for
      return "";
    });
    expect([locked, agentRuns]).toEqual([true, turn]);
    read((store, ref) => {
      expect(store.runsFor(ref).map(one => [one.outcome, one.reason])).toEqual(store.runsFor(ref).map(() => ["failed", "interrupted"]));
      expect(store.runsFor(ref)).toHaveLength(runs);
      expect(store.lookupRef("limiter")).toMatchObject({ planStrikes: 0, strikes: 0 });
      expect(store.currentLiveLease(ref, T0)).toBeNull();
      expect(store.activeHolds(ref, T0).some(one => one.ownerKind === "stop")).toBe(stopped);
      expect(launchStreakOf(store, ref)?.persistent ?? 0).toBe(stopped ? 0 : 1);
    });
    expect(starts()).toBe(1);
  }, 60_000);

  for (const [kind, write] of [["planner", "artifactsFor"], ["scout", "finishRun"], ["build", "finishRun"]] as const) test(`${kind}: work saved after three failures starts the count again`, async () => {
    await ready(kind, 50);
    whenAgentRuns = () => { broken = agentRuns > 3 ? null : { write, ...wholeSave, error: busyError }; };
    for (let pass = 0; pass < 3; pass++) await tick(new Date(T0.getTime() + pass * 20 * 60_000));
    expect(read((store, ref) => launchStreakOf(store, ref))).toMatchObject({ persistent: 3 });
    await tick(new Date(T0.getTime() + 60 * 60_000));
    expect(payload().dispatched, lines.join("\n")).toContainEqual(expect.objectContaining({ id: "limiter", outcome: DONE[kind] }));
    expect(read((store, ref) => launchStreakOf(store, ref))).toBeNull();
    expect(launchNotices()).toEqual([]);
  }, 120_000);

  test("work that can't be saved after a person stopped it waits under their stop, and isn't counted", async () => {
    await ready("scout");
    whenAgentRuns = () => {
      read((store, ref) => expect(store.requestRunStop({ runId: store.runsFor(ref)[0]!.id, taskRef: ref, by: "alex", via: "cli" }, T0).ok).toBe(true));
      broken = { write: "finishRun", ...wholeSave, error: busyError };
    };
    await tick();
    expect(agentRuns).toBe(1);
    expect(broken).toMatchObject({ times: 0 });
    read((store, ref) => {
      expect(store.currentLiveLease(ref, T0)).toBeNull();
      expect(store.activeHolds(ref, T0).map(one => one.ownerKind)).toEqual(["stop"]);
      expect(launchStreakOf(store, ref)).toBeNull();
    });
  }, 60_000);

  for (const kind of KINDS) test(`${kind}: a database busy before the agent, pass after pass, is never counted`, async () => {
    await ready(kind);
    broken = { write: "startRun", times: 8, error: busyError };
    for (let pass = 0; pass < 8; pass++) { await tick(); wentBack(); }
    expect(broken.times).toBe(0);
    expect(agentRuns).toBe(0);
    expect(launchNotices()).toEqual([]);
    await tick();
    expect(payload().dispatched, lines.join("\n")).toContainEqual(expect.objectContaining({ id: "limiter", outcome: DONE[kind] }));
  }, 120_000);

  for (const kind of KINDS) test(`${kind}: a slow worker leaves the checkout alone once it's leased to somebody else`, async () => {
    await ready(kind);
    const tree = (store: Store) => store.listWorktrees().find(one => one.repo === repo)!;
    whenAgentRuns = () => read((store, ref) => {
      // Another worker recovered this attempt, and the same checkout was leased again, all while this one was away.
      const lost = store.runsFor(ref)[0]!, now = new Date(T0.getTime() + 1_000);
      finalize(store, lost.leaseId, { kind: "hand-back", runId: lost.id, taskId: "limiter", message: "", now });
      store.saveWorktree({ ...tree(store), leasedAt: now.toISOString(), releasedAt: null, leaseEpoch: "the next lease" });
    });
    await tick();
    expect(agentRuns).toBe(1);
    expect(read(tree)).toMatchObject({ leaseEpoch: "the next lease", runner: "builder-1", releasedAt: null });
  }, 60_000);

  test("a start that fails for any other reason goes back too, and backs off as a failed launch instead of looping", async () => {
    await ready("planner");
    broken = { write: "startRun", times: 1, error: () => new Error("the route is not this task's") };
    await tick();
    read((store, ref) => {
      expect(store.currentLiveLease(ref, T0)).toBeNull();
      expect(launchStreakOf(store, ref)).toMatchObject({ persistent: 1, sentence: expect.stringContaining("the route is not this task's") });
    });
    expect(starts()).toBe(0);
  }, 60_000);

  const claimHere = (store: Store, runner: string, token: string, now: Date, dispatchRole: "planner" | "scout" | "builder" = "planner") =>
    takeTask(store, { taskRef: store.refFor("built-in", "limiter").id, taskId: "limiter", repo, runner, trial: null },
      { now, token, dispatchRole, repo, provider: "claude", model: "sonnet" });

  test("a hand-back the database refuses is owed: the connection's next pass pays it first, and it's tried again without one", async () => {
    await ready("planner");
    const store = openStore(db), other = openStore(db);
    const ref = store.refFor("built-in", "limiter").id;
    shortWriterWait(store, 0);
    try {
      for (const pay of [() => settleOwedHandBacks(store), () => vi.waitFor(() => expect(store.currentLiveLease(ref, T0)).toBeNull(), { timeout: 20_000 })]) {
        const got = claimHere(store, "builder-1", TOKEN, T0);
        if (!("taken" in got)) throw new Error(JSON.stringify(got));
        other.handle.exec("BEGIN IMMEDIATE");
        await handBack(store, got.taken, busyError(), () => T0, { budgetMs: 0 });
        expect(store.currentLiveLease(ref, T0)).toBe(got.taken.lease);
        other.handle.exec("COMMIT");
        await pay();
        wentBack();
        expect(starts()).toBe(0);
      }
    } finally { store.close(); other.close(); }
  }, 60_000);

  test("two workers: only one takes a handed-back task, and a late hand-back never frees the other's claim", async () => {
    await ready("planner");
    const first = openStore(db), second = openStore(db);
    register(first, { name: "builder-2", host: "test", capacity: 9, repos: [repo], now: T0, newToken: () => "tok-builder-2" });
    const ref = first.refFor("built-in", "limiter").id;
    try {
      const mine = claimHere(first, "builder-1", TOKEN, T0);
      if (!("taken" in mine)) throw new Error(JSON.stringify(mine));
      expect(claimHere(second, "builder-2", "tok-builder-2", T0)).not.toHaveProperty("taken");
      await handBack(first, mine.taken, busyError(), () => T0);

      const again = [claimHere(second, "builder-2", "tok-builder-2", T0), claimHere(first, "builder-1", TOKEN, T0)];
      const won = again.flatMap(one => "taken" in one ? [one.taken] : []);
      expect(won).toHaveLength(1);
      // The same hand-back once more, late: the task is the other worker's now, and so is the start it reserved.
      await handBack(first, mine.taken, busyError(), () => T0);
      expect(first.currentLiveLease(ref, T0)).toBe(won[0]!.lease);
      expect(starts()).toBe(1);

      // Free once more, with a whole pass of each worker after it at the same moment: one agent.
      await handBack(second, won[0]!, busyError(), () => T0);
      await Promise.all([["builder-1", TOKEN], ["builder-2", "tok-builder-2"]].map(([runner, token]) =>
        runOperate("tick", ["--runner", runner!, "--token", token!, "--repo", repo, "--pool", pool, "--json"], () => undefined, { databaseFile: db, now: T0, agentRunner: agent })));
      expect(agentRuns).toBe(1);
    } finally { first.close(); second.close(); }
  }, 60_000);

  /** A claimed task with its own checkout and, when `hosted`, an attempt whose host has ended and is proven gone. */
  const withCheckout = async (store: Store, hosted = false) => {
    const got = claimHere(store, "builder-1", TOKEN, T0, hosted ? "planner" : "scout");
    if (!("taken" in got)) throw new Error(JSON.stringify(got));
    const { taken } = got;
    const trees = new WorktreePool(store, { root: pool });
    const leased = await trees.lease({ repo, branch: "standing-orders/limiter", runner: "builder-1", taskRef: taken.taskRef, now: T0, base: "main" });
    if (!leased.ok) throw new Error(leased.message);
    taken.checkout = { path: leased.worktree.path, epoch: leased.worktree.leaseEpoch, pool: trees };
    if (hosted) {
      taken.run = store.startRun({ taskRef: taken.taskRef, leaseId: taken.lease, runner: "builder-1", role: "planner", provider: "claude", model: "sonnet",
        branch: "standing-orders/limiter", worktree: leased.worktree.path, now: T0,
        route: { routeDigest: "legacy", phase: "plan", provider: "claude", model: "sonnet", chosen: "legacy" } });
      store.setServiceCursor(`host-reserved:${taken.run}`, 1, T0);
      store.setServiceCursor(`host-quiescent:${taken.run}`, 1, T0);
    }
    return { taken, trees, tree: () => store.getWorktree(leased.worktree.path)! };
  };

  test("a worker that takes the task over while the hand-back looks at its checkout keeps claim and checkout", async () => {
    await ready("scout");
    const store = openStore(db), other = playsAnotherProcess(new DatabaseSync(db));
    try {
      const { taken, trees, tree } = await withCheckout(store);
      const look = Reflect.get(trees, "isDirty") as (path: string) => Promise<boolean | null>;
      Reflect.set(trees, "isDirty", async (path: string) => {
        const dirty = await look.call(trees, path);
        other.prepare("UPDATE claim SET incarnation = 'next' WHERE lease_id = ?").run(taken.lease);
        return dirty;
      });
      await handBack(store, taken, busyError(), () => T0);
      expect(tree()).toMatchObject({ releasedAt: null, runner: "builder-1", leaseEpoch: taken.checkout!.epoch });
      expect(store.currentLiveLease(taken.taskRef, T0)).toBe(taken.lease);
    } finally { other.close(); store.close(); }
  }, 60_000);

  test("an attempt whose host has ended waits for a short lock like any other hand-back", async () => {
    await ready("planner");
    const store = openStore(db), other = playsAnotherProcess(new DatabaseSync(db));
    try {
      const { taken, tree } = await withCheckout(store, true);
      other.exec("BEGIN IMMEDIATE");
      let refusals = 0;
      const restore = watchBegins(store.raw(), () => { if (++refusals === 2) { restore(); other.exec("COMMIT"); } });
      await handBack(store, taken, busyError(), () => T0);
      expect(refusals).toBe(2);
      expect(store.currentLiveLease(taken.taskRef, T0)).toBeNull();
      expect(tree().releasedAt).not.toBeNull();
    } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); store.close(); }
  }, 60_000);

  test("while the worker stops, a hand-back gets past a moment's lock and gives up on one that stays, without looking at the checkout", async () => {
    await ready("scout");
    const store = openStore(db), other = playsAnotherProcess(new DatabaseSync(db));
    try {
      const { taken, tree } = await withCheckout(store);
      store.workerShutdown = { handoff: false };
      other.exec("BEGIN IMMEDIATE");
      const waits: number[] = [];
      const restore = watchBegins(store.raw(), db => { ahead += 100; waits.push(Number(db.prepare("PRAGMA busy_timeout").get()?.["timeout"])); });
      await handBack(store, taken, busyError(), () => T0);
      restore();
      expect(Math.max(...waits)).toBeLessThanOrEqual(25);
      expect(waits.length).toBeLessThanOrEqual(4);
      expect(tree().releasedAt).toBeNull();
      const once = watchBegins(store.raw(), () => { once(); other.exec("COMMIT"); });
      await handBack(store, taken, busyError(), () => T0);
      expect(other.isTransaction).toBe(false);
      expect(store.currentLiveLease(taken.taskRef, T0)).toBeNull();
      // Nobody looked at the tree, so the next lease does.
      expect(tree()).toMatchObject({ verified: false });
      expect(tree().releasedAt).not.toBeNull();
    } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); store.close(); }
  }, 60_000);

  test("the worker: another process holds the database as the attempt opens, and the task is planned seconds later", async () => {
    await ready("planner");
    const other = openStore(db);
    let held = 0;
    const said: string[] = [];
    const planned = () => read((store, ref) => store.refForId(ref)?.plan === "drafted");
    try {
      await runOperate("watch", ["--runner", "builder-1", "--token", TOKEN, "--repo", repo, "--pool", pool, "--for", "30000", "--tick-every", "500", "--reconcile-every", "5000", "--bridge-every", "3600000"], line => said.push(line), {
        databaseFile: db, agentRunner: agent, shouldStop: () => agentRuns > 0 && planned(),
        openDatabase: file => {
          const store = openStore(file), startRun = store.startRun.bind(store);
          store.startRun = args => {
            if (held++ > 0) return startRun(args);
            // Held past the worker's whole wait at the lock, and let go once the pass has met it.
            other.handle.exec("BEGIN IMMEDIATE");
            try { return startRun(args); } finally { setImmediate(() => other.handle.exec("COMMIT")); }
          };
          return store;
        },
      });
      expect(said.join("\n")).toContain("database is locked");
      expect(held).toBe(2);
      expect(agentRuns).toBe(1);
      expect(planned()).toBe(true);
      const claims = read(store => store.handle.prepare("SELECT acquired_at AS at, released_by AS how FROM claim ORDER BY lease_generation").all()) as { at: string; how: string }[];
      expect(claims).toHaveLength(2);
      expect(Date.parse(claims[1]!.at) - Date.parse(claims[0]!.at)).toBeLessThan(10_000);
    } finally { other.close(); }
  }, 60_000);

  const SAYS = "A builder has taken it and is getting it ready.";
  // The codes older apps know stay; only the words change.
  for (const [kind, code] of [["planner", "planning-ready"], ["scout", "scouting-ready"], ["build", "ready"]] as const) test(`${kind}: a task a builder has just taken says it's starting, everywhere, until its attempt opens`, async () => {
    await ready(kind);
    const store = openStore(db);
    try {
      const ref = store.refFor("built-in", "limiter").id;
      const got = claimHere(store, "builder-1", TOKEN, T0, kind === "build" ? "builder" : kind);
      if (!("taken" in got)) throw new Error(JSON.stringify(got));
      const access = { principal: "operator", repos: null, includeUnplaced: true } as const;
      const said = () => [workIndexPage(store, T0, access).items[0]!.status.detail, taskWorkSummaryOf(store, "limiter", T0, access)!.status.detail];
      expect(diagnoseTaskDispatch(store, "limiter", T0)).toMatchObject({ code, summary: "Starting", detail: SAYS });
      expect(said()).toEqual([SAYS, SAYS]);
      const route = store.routeAuthorityFor(ref, kind === "build" ? "builder" : kind);
      store.startRun({ taskRef: ref, leaseId: got.taken.lease, runner: "builder-1", role: kind === "build" ? "builder" : kind, provider: "claude", model: "sonnet", branch: "toolroll/limiter", worktree: join(pool, "x"), now: T0,
        route: route?.ok ? route.stamp : { routeDigest: "legacy", phase: "plan", provider: "claude", model: "sonnet", chosen: "legacy" } });
      expect(diagnoseTaskDispatch(store, "limiter", T0)?.code).toBe("running");
      expect(said()).not.toContain(SAYS);
    } finally { store.close(); }
  }, 60_000);
});
