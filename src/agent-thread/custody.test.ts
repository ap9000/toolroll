/** Process custody and authority termination for `agent-thread` (`custody.ts`). */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fakePid } from "../../test/fake-pid.js";
import {
  THREAD_AUTHORITY_WORDS, assessProcessCustody, custodySettled, observeCustody, realCustodyIO, scanCustody,
  startIdentityOf, stopCustody, trustedPython, type CustodyIO, type LaunchCustody, type ProcRow,
  type ProcessWitness, type SignalResult,
} from "./custody.js";
import { flexibleTurn, onRelayCancel, setFlexibleSetting, type RelayCancel } from "./guards.js";
import { stopFlexibleThreadAgent } from "./fence.js";
import { flexibleSignInStatus, removeFlexibleSignIn, signInEpochOf } from "./sign-in.js";
import {
  FLEXIBLE_AUTHORITY_MOVED_WORDS, attachFlexibleAgent, flexibleThreadLiveOf, openFlexibleSessions,
  settleFlexibleStops, startFlexibleThreadSession, type FlexibleSessions,
} from "./session.js";
import { hashPassword } from "../scope.js";
import { openStore, resetAccountPassword, type Store } from "../store.js";
import { seedFlexibleTerms, threadWorld, tid, until, type ThreadWorld } from "../../test/flexible-thread-world.js";
import { standInSignIn } from "../../test/flexible-sign-in-kit.js";
import { admitBeginTurn, cleanTempDirs, insertFakeLaunch, mkTempDir } from "./_test-kit.js";

const BOOT = "11111111-1111-4111-8111-111111111111", P = (n: number) => fakePid(n), tempDirs: string[] = [];

function fakeOS(rows: ProcRow[], opts: { platform?: NodeJS.Platform; namespaces?: Record<number, string>; holders?: number[] | null; boot?: string | null; immortal?: number[];
  replaceBeforeSignal?: { pid: number; start: string }; noIdentitySignals?: boolean; identityBound?: boolean } = {}) {
  const table = new Map(rows.map(r => [r.pid, { ...r }])), stopped = new Set<number>(), log: string[] = [];
  const io: CustodyIO = {
    platform: opts.platform ?? "darwin", self: P(1000), identityBound: opts.identityBound ?? true,
    table: () => [...table.values()].map(r => ({ ...r })),
    namespaceOf: pid => pid === P(1000) || table.has(pid) ? opts.namespaces?.[pid] ?? "pid:[4026531836]" : null,
    holdersOf: () => opts.holders === null ? null : (opts.holders ?? []).filter(pid => table.has(pid)),
    signal: (targets: readonly ProcessWitness[], signal) => {
      const results = new Map<number, SignalResult>();
      for (const t of targets) {
        if (opts.noIdentitySignals) { results.set(t.pid, "unavailable"); continue; }
        const swap = opts.replaceBeforeSignal;
        if (swap?.pid === t.pid && table.get(t.pid)?.start !== swap.start) table.set(t.pid, { ...table.get(t.pid)!, start: swap.start, pgid: P(9999), ppid: 1 });
        const now = table.get(t.pid); if (now === undefined) { results.set(t.pid, "gone"); continue; }
        if (now.start !== t.start) { results.set(t.pid, "changed"); continue; }
        log.push(`${signal} ${t.pid}`);
        if (signal === "SIGSTOP") stopped.add(t.pid); if (signal === "SIGCONT") stopped.delete(t.pid);
        if (signal === "SIGKILL" && !opts.immortal?.includes(t.pid)) table.delete(t.pid);
        results.set(t.pid, "sent");
      }
      return results;
    },
    bootId: () => opts.boot === undefined ? BOOT : opts.boot, sleep: async () => {},
  };
  return { io, table, stopped, log };
}
const row = (pid: number, over: Partial<ProcRow> = {}): ProcRow => ({ pid, ppid: 1, pgid: pid, uid: 501, start: "s1000", zombie: false, ...over });
const custody = (over: Partial<LaunchCustody> = {}): LaunchCustody => ({ host: "here", machineId: null, bootId: BOOT, leader: { pid: P(500), start: "s1000" }, namespaces: [], witnesses: [], folder: "/state/threads/t", ...over });
const pids = (rows: readonly { pid: number }[]) => rows.map(o => o.pid);

describe("custody scan, identity-bound stopping, trustedPython, and real process trees", () => {
  afterEach(() => cleanTempDirs(tempDirs));

  test("a surviving orphaned group is unsettled even after its recorded leader exits", () => {
    const { io } = fakeOS([row(P(501), { pgid: P(500), start: "s1001" })]);
    expect(assessProcessCustody({ pid: P(500), bootId: BOOT, startIdentity: "s1000", currentBootId: BOOT, tableSnapshot: io.table(), custody: io })).toEqual({ state: "unknown", members: [] });
  });

  test("members, PID reuse, Linux namespaces, holders, scan errors, freeze-before-kill, races, boot-change & trustedPython", async () => {
    const { io } = fakeOS([
      row(P(500)), row(P(501), { ppid: P(500), pgid: P(500), start: "s1001" }), row(P(502), { ppid: 1, pgid: P(500), start: "s0999" }),
      row(P(600), { ppid: P(501), pgid: P(600), start: "s1002" }), row(P(700), { ppid: 1, pgid: P(700), start: "s1003" }),
      row(P(701), { ppid: 1, pgid: P(701), start: "s0500" }), row(P(1000), { ppid: P(501), pgid: P(500), start: "s1004" }), row(P(503), { ppid: P(500), pgid: P(500), start: "s1005", zombie: true }),
    ]);
    expect(pids(scanCustody(custody({ witnesses: [{ pid: P(700), start: "s1003" }, { pid: P(701), start: "s1003" }] }), io).members)).toEqual([P(500), P(501), P(600), P(700)]);

    const reused = fakeOS([row(P(500), { start: "s2000" }), row(P(501), { ppid: P(500), pgid: P(500), start: "s2001" })]);
    expect(await stopCustody(custody(), reused.io)).toMatchObject({ verified: false, blockers: [{ pid: P(500), why: "orphaned-group" }, { pid: P(501), why: "orphaned-group" }] });
    expect(reused.log).toEqual([]);

    const goneLead = fakeOS([row(P(501), { ppid: 1, pgid: P(500), start: "s1001" })]);
    expect(await stopCustody(custody(), goneLead.io)).toMatchObject({ verified: false, blockers: [{ pid: P(501), why: "orphaned-group" }] });
    expect(goneLead.log).toEqual([]); expect(await stopCustody(custody({ witnesses: [{ pid: P(501), start: "s1001" }] }), goneLead.io)).toMatchObject({ verified: true });

    const { io: lin } = fakeOS([row(P(500)), row(P(510), { ppid: P(500), pgid: P(500), start: "s1001" }), row(P(800), { ppid: 1, pgid: P(800), start: "s1002" }), row(P(900), { ppid: 1, pgid: P(900), start: "s1002" })],
      { platform: "linux", namespaces: { [P(1000)]: "pid:[4026531836]", [P(500)]: "pid:[4026531836]", [P(510)]: "pid:[4026532042]", [P(800)]: "pid:[4026532042]", [P(900)]: "pid:[4026532007]" } });
    expect(scanCustody(custody(), lin).namespaces).toEqual(["pid:[4026532042]@s1001"]);
    expect(pids(scanCustody(custody({ namespaces: ["pid:[4026532042]@s1001"] }), lin).members)).toEqual([P(500), P(510), P(800)]);

    const holders = fakeOS([row(P(600), { start: "s1002" }), row(P(601), { start: "s0001" })], { holders: [P(600), P(601)] });
    expect(await stopCustody(custody({ leader: null }), holders.io)).toMatchObject({ verified: false, blockers: [{ pid: P(600), why: "in-folder" }, { pid: P(601), why: "in-folder" }] });
    expect(holders.log).toEqual([]);

    const dis = fakeOS([], { holders: [P(600)] }); dis.io.holdersOf = () => [P(600)];
    expect(custodySettled(custody({ leader: null }), dis.io)).toMatchObject({ verified: false, why: `process ${P(600)} appeared while the scan ran` });
    expect(custodySettled(custody(), { ...fakeOS([]).io, table: () => null })).toMatchObject({ verified: false });
    expect(custodySettled(custody(), fakeOS([], { holders: null }).io)).toMatchObject({ verified: false });

    const os = fakeOS([row(P(500)), row(P(501), { ppid: P(500), pgid: P(500), start: "s1001" }), row(P(600), { ppid: P(501), pgid: P(600), start: "s1002" })]);
    expect(await stopCustody(custody(), os.io)).toMatchObject({ verified: true, how: "none-left" });
    const firstKill = os.log.findIndex(l => l.startsWith("SIGKILL"));
    expect(os.log.slice(0, firstKill).sort()).toEqual([`SIGSTOP ${P(500)}`, `SIGSTOP ${P(501)}`, `SIGSTOP ${P(600)}`]);
    expect(os.table.size).toBe(0);

    const raced = fakeOS([row(P(500)), row(P(600), { ppid: P(500), pgid: P(600), start: "s1002" })], { replaceBeforeSignal: { pid: P(600), start: "s5000" } });
    expect((await stopCustody(custody(), raced.io)).verified).toBe(true); expect(raced.log.some(l => l.endsWith(` ${P(600)}`))).toBe(false);

    const swapped = fakeOS([row(P(500)), row(P(600), { ppid: P(500), pgid: P(600), start: "s1002" })]), realSig = swapped.io.signal;
    swapped.io.signal = (t, s) => { const r = realSig(t, s); if (s === "SIGKILL" && r.get(P(600)) === "sent") swapped.table.set(P(600), row(P(600), { start: "s6000", pgid: P(600) })); return r; };
    expect(await stopCustody(custody(), swapped.io)).toMatchObject({ verified: false });

    const bare = fakeOS([row(P(500)), row(P(600), { ppid: P(500), pgid: P(600), start: "s1002" })], { identityBound: false });
    expect(await stopCustody(custody(), bare.io)).toMatchObject({ verified: true, how: "best-effort" });
    const lOnly = fakeOS([row(P(500))], { identityBound: false }), handled: string[] = [];
    expect(await stopCustody(custody(), lOnly.io, { leaderSignal: s => { handled.push(s); if (s === "SIGKILL") lOnly.table.delete(P(500)); return "sent"; } })).toMatchObject({ verified: true, how: "none-left" });
    expect(handled).toEqual(["SIGSTOP", "SIGKILL"]);

    expect(await stopCustody(custody(), fakeOS([row(P(500))], { noIdentitySignals: true }).io)).toMatchObject({ verified: false });
    const imm = fakeOS([row(P(500)), row(P(600), { ppid: P(500), pgid: P(600), start: "s1002" })], { immortal: [P(600)] });
    expect(await stopCustody(custody(), imm.io, { deadlineMs: 200 })).toMatchObject({ verified: false, survivors: [P(600)] }); expect(imm.stopped.has(P(600))).toBe(false);

    const host = hostname();
    expect(await stopCustody(custody({ host }), fakeOS([row(P(500))], { boot: "22222222-2222-4222-8222-222222222222" }).io)).toMatchObject({ verified: true, how: "boot-changed" });
    expect(custodySettled(custody({ host }), fakeOS([row(P(500))], { boot: null }).io)).toMatchObject({ verified: false });

    const scratch = mkTempDir(tempDirs, "so-py-"), planted = join(scratch, "bin"); mkdirSync(planted, { mode: 0o755 });
    writeFileSync(join(planted, "python3"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(planted, "python3"), 0o775); expect(trustedPython([join(planted, "python3")])).toBeNull();
    chmodSync(join(planted, "python3"), 0o755); expect(trustedPython([join(planted, "python3")])).toBe(join(planted, "python3"));
    chmodSync(planted, 0o777); expect(trustedPython([join(planted, "python3")])).toBeNull(); chmodSync(planted, 0o755);
  });

  test("Linux gives an ended sandbox's number to the next one: another job that got it is never the thread's, and is left running", async () => {
    const ended = custody({ namespaces: ["pid:[4026532042]@s1001"], witnesses: [{ pid: P(510), start: "s1001" }] });
    const other = fakeOS([row(P(900), { pgid: P(900), start: "s3000" }), row(P(901), { ppid: P(900), pgid: P(900), start: "s3001" })],
      { platform: "linux", namespaces: { [P(900)]: "pid:[4026532042]", [P(901)]: "pid:[4026532042]" } });
    expect(await stopCustody(ended, other.io)).toMatchObject({ verified: true, how: "none-left" });
    expect(other.log).toEqual([]);
    expect(pids([...other.table.values()])).toEqual([P(900), P(901)]);
    // A number saved before its start was kept proves nothing on its own.
    // It is not stopped, and the stop isn't called finished.
    expect(await stopCustody(custody({ namespaces: ["pid:[4026532042]"] }), other.io)).toMatchObject({ verified: false, why: `process ${P(900)} may be the agent's, but that can't be proven` });
    expect(other.log).toEqual([]);
  });

  test("another program that can't be read for a moment doesn't fail a stop; one that stays unreadable still does", async () => {
    const launch = custody({ namespaces: ["pid:[4026532042]@s1001"] }), uid = process.getuid!();
    // `reads` looks at the neighbour fail, then it shows a sandbox of its own, or the agent's.
    const neighbour = (reads: number, shows: string) => {
      const os = fakeOS([row(P(900), { uid, start: "s3000" })], { platform: "linux" }), plain = { ...os.io };
      let looks = 0;
      os.io.namespaceOf = pid => pid !== P(900) ? plain.namespaceOf(pid) : ++looks <= reads ? "unreadable" : os.table.has(pid) ? shows : null;
      return os;
    };
    const brief = neighbour(2, "pid:[4026532099]");
    expect(await stopCustody(launch, brief.io)).toMatchObject({ verified: true, how: "none-left" });
    expect(brief.log).toEqual([]);
    expect(brief.table.has(P(900))).toBe(true);
    const stuck = neighbour(Infinity, "");
    expect(await stopCustody(launch, stuck.io)).toMatchObject({ verified: false, why: `process ${P(900)}'s namespace couldn't be read` });
    expect(stuck.log).toEqual([]);
    // Unreadable at first, then seen in the agent's own sandbox: it is stopped, never passed over.
    const hidden = neighbour(2, "pid:[4026532042]");
    hidden.table.set(P(900), row(P(900), { uid, start: "s1001" }));
    expect(await stopCustody(launch, hidden.io)).toMatchObject({ verified: true });
    expect(hidden.log).toEqual([`SIGSTOP ${P(900)}`, `SIGKILL ${P(900)}`]);
  });

  describe.runIf(process.platform === "darwin" || process.platform === "linux")("real OS processes", () => {
    let dir: string, folder: string; const children: ChildProcess[] = [], io = realCustodyIO(() => null);
    beforeEach(() => { dir = mkTempDir(tempDirs, "so-custody-"); folder = join(dir, "threads", "t"); mkdirSync(join(folder, "repo"), { recursive: true }); });
    afterEach(() => { for (const c of children.splice(0)) { try { process.kill(-c.pid!, "SIGKILL"); } catch {} } });
    const leader = (script: string, cwd = join(folder, "repo")) => {
      const c = spawn("/bin/sh", ["-c", script], { cwd, detached: true, stdio: "ignore", env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" } }); children.push(c);
      return { pid: c.pid!, closed: new Promise<void>(d => c.once("close", () => d())) };
    };
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

    test("stale identity ignored; double-forked survivor blocks until gone; witness tree stopped; later outsider never signalled", async () => {
      const target = leader("sleep 30", dir), start = startIdentityOf(target.pid, io)!; expect(start).toMatch(/^[ts]\d+$/);
      const wrong = io.signal([{ pid: target.pid, start: start.replace(/\d+$/, d => String(Number(d) - 5)) }], "SIGKILL").get(target.pid);
      if (wrong !== "unavailable") {
        expect(wrong).toBe("changed"); expect(io.signal([{ pid: target.pid, start }], "SIGKILL").get(target.pid)).toBe("sent");
        await target.closed; expect(io.signal([{ pid: target.pid, start }], "SIGKILL").get(target.pid)).toBe("gone");
      } else { process.kill(-target.pid, "SIGKILL"); await target.closed; }

      const f1 = join(dir, "s1.pid"), l1 = leader(`perl -MPOSIX -e 'exit if fork; POSIX::setsid(); exit if fork; open(my $f, ">", "${f1}"); print $f $$; close $f; sleep 30'; sleep 0.5`);
      await until(() => existsSync(f1) && Number(readFileSync(f1, "utf8")) > 0, "s1");
      const launch1 = custody({ host: "here", bootId: null, leader: { pid: l1.pid, start: startIdentityOf(l1.pid, io)! }, folder });
      await l1.closed; const p1 = Number(readFileSync(f1, "utf8"));
      expect(await stopCustody(launch1, io)).toMatchObject({ verified: false, blockers: [{ pid: p1, why: "in-folder" }] });
      expect(alive(p1)).toBe(true); process.kill(p1, "SIGKILL"); await until(() => !alive(p1), "p1 exit");
      expect(await stopCustody(launch1, io)).toMatchObject({ verified: true, how: "none-left" });

      const f2 = join(dir, "s2.pid"), l2 = leader(`perl -MPOSIX -e 'exit if fork; sleep 1.5; POSIX::setsid(); chdir "/"; POSIX::close($_) for 0..255; open(my $f, ">", "${f2}"); print $f $$; close $f; sleep 30'; sleep 3`);
      let seen = custody({ host: "here", bootId: null, leader: { pid: l2.pid, start: startIdentityOf(l2.pid, io)! }, folder });
      const watch = setInterval(() => { seen = { ...seen, witnesses: [...seen.witnesses, ...observeCustody(seen, io).witnesses] }; }, 100);
      try { await until(() => existsSync(f2) && Number(readFileSync(f2, "utf8")) > 0, "s2"); await l2.closed; } finally { clearInterval(watch); }
      const p2 = Number(readFileSync(f2, "utf8")); expect(pids(scanCustody(seen, io).members)).toContain(p2);
      expect(await stopCustody(seen, io)).toMatchObject({ verified: true }); await until(() => !alive(p2), "p2 exit");

      const l3 = leader("sleep 0.3"), launch3 = custody({ host: "here", bootId: null, leader: { pid: l3.pid, start: startIdentityOf(l3.pid, io)! }, folder });
      await new Promise(d => setTimeout(d, 1_100)); const person = leader("sleep 30"); await l3.closed; // guard: bound a process start is told apart only to the second, so the person starts in a later one
      expect(await stopCustody(launch3, io)).toMatchObject({ verified: false, blockers: expect.arrayContaining([expect.objectContaining({ pid: person.pid, why: "in-folder" })]) });
      expect(alive(person.pid)).toBe(true); process.kill(-person.pid, "SIGKILL"); await person.closed;
      expect(custodySettled(launch3, io)).toMatchObject({ verified: true });
    }, 60_000);
  });
});

describe("authority termination across account and sign-in changes", () => {
  const AUTH_NOW = new Date("2026-11-18T10:00:00.000Z"), T1 = tid(1), T2 = tid(2), TB = tid(3), L1 = tid(0xa1), LB = tid(0xb1);
  let world: ThreadWorld, sessions: FlexibleSessions, digest: string;
  const gen = (s: Store, n: string) => s.accountOf(n)!.generation;
  const thread = (id: string, by: string) => { const f = join(world.state, "threads", id); mkdirSync(f, { recursive: true }); world.store.handle.prepare(`INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'ready')`).run(id, world.project, world.second, `refs/toolroll/threads/${id}/base`, f, by, AUTH_NOW.toISOString()); };
  const running = (id: string, by: string) => admitBeginTurn(world.store, { thread: id, starter: by, digest, holder: sessions.holder, clock: () => AUTH_NOW });
  const admitted = (id: string, by: string) => admitBeginTurn(world.store, { thread: id, starter: by, digest, holder: sessions.holder, begin: false, clock: () => AUTH_NOW });
  const launch = (id: string, threadId: string, turn: string, offset = 1) => insertFakeLaunch(world.store, { id, thread: threadId, turn, holder: sessions.holder, pid: P(offset), now: AUTH_NOW, updateThread: false });
  const stops = () => world.store.handle.prepare("SELECT launch, thread, settled_at FROM flexible_stop_request ORDER BY launch").all().map(r => ({ ...r }));
  const launchState = (id: string) => world.store.handle.prepare("SELECT state FROM flexible_thread_launch WHERE id = ?").get(id)?.["state"];
  async function tickStops(launchId: string) {
    const first = await settleFlexibleStops(world.store, sessions);
    expect(first).toMatchObject({ ok: true, stopped: 0 }); expect(first.pending).toBeGreaterThan(0); expect(launchState(launchId)).toBe("unresolved");
    expect(await stopFlexibleThreadAgent(world.store, { id: String(world.store.handle.prepare("SELECT thread FROM flexible_thread_launch WHERE id = ?").get(launchId)?.["thread"]), reason: "test", holderGone: true })).toMatchObject({ ok: true });
    await settleFlexibleStops(world.store, sessions); expect(launchState(launchId)).toBe("exited");
    expect(stops().find(o => o["launch"] === launchId)?.["settled_at"]).toEqual(expect.any(String));
  }

  beforeEach(() => {
    world = threadWorld(); world.store.saveApprover("alex", hashPassword("alex-password-1"), AUTH_NOW); world.store.saveApprover("pat", hashPassword("pat-password-22"), AUTH_NOW); world.store.saveApprover("bob", hashPassword("bob-password-333"), AUTH_NOW);
    setFlexibleSetting(world.store, true, "alex", AUTH_NOW); ({ digest } = seedFlexibleTerms(world.store, world.project, "alex", AUTH_NOW, { caps: { liveThreads: 5 } }));
    const opened = openFlexibleSessions(world.store); if (!opened.ok) throw new Error(opened.message);
    sessions = opened.sessions; thread(T1, "pat"); thread(T2, "pat"); thread(TB, "bob");
  });
  afterEach(async () => { for (const o of sessions.threads.values()) await o.relay?.close(); sessions.catalog.close(); world.store.close(); rmSync(world.dir, { recursive: true, force: true }); });

  const patWorking = () => {
    standInSignIn(world.store, world.state, "pat"); standInSignIn(world.store, world.state, "bob");
    const turn = running(T1, "pat"); launch(L1, T1, turn); const waiting = admitted(T2, "pat"), bobs = running(TB, "bob"); launch(LB, TB, bobs, 2); return { turn, waiting, bobs };
  };
  const expectEnded = (made: ReturnType<typeof patWorking>, words: string, epochBefore: number) => {
    expect(flexibleTurn(world.store, made.turn)).toMatchObject({ status: "interrupted" });
    expect(world.store.handle.prepare("SELECT end_detail FROM thread_turn WHERE id = ?").get(made.turn)?.["end_detail"]).toBe(words);
    expect(flexibleTurn(world.store, made.waiting)!.status).toBe("withdrawn"); expect(flexibleSignInStatus(world.store, "pat")).toEqual({ state: "none" });
    expect(signInEpochOf(world.store, "pat")).toBeGreaterThan(epochBefore); expect(stops()).toEqual([{ launch: L1, thread: T1, settled_at: null }]);
    expect(flexibleTurn(world.store, made.bobs)!.status).toBe("running");
  };

  test.each([
    ["password change", (s: Store) => s.saveApprover("pat", hashPassword("pat-password-new"), AUTH_NOW)],
    ["password reset", (s: Store) => expect(resetAccountPassword(s, "pat", hashPassword("pat-password-reset"), gen(s, "pat"), false, AUTH_NOW)).toMatchObject({ ok: true })],
    ["access change", (s: Store) => expect(s.setAccountProjects("pat", [world.project], "alex", AUTH_NOW)).toEqual({ ok: true })],
    ["revocation", (s: Store) => expect(s.revokeAccount("pat", "alex", AUTH_NOW)).toMatchObject({ ok: true })],
  ])("authority end interrupts turns and preserves other accounts: %s", (_n, road) => {
    const made = patWorking(), before = signInEpochOf(world.store, "pat"); road(world.store);
    expectEnded(made, THREAD_AUTHORITY_WORDS["account-changed"], before);
  });

  test("sign-in removal, fast relay bus, cross-process stop, redaction & epoch backstop", async () => {
    const heard: RelayCancel[] = [], stopBus = onRelayCancel(c => { heard.push(c); }, () => {});
    try {
      const m1 = patWorking(), b1 = signInEpochOf(world.store, "pat");
      standInSignIn(world.store, world.state, "pat"); expect(flexibleTurn(world.store, m1.turn)!.status).toBe("running"); expect(signInEpochOf(world.store, "pat")).toBe(b1);
      expect(removeFlexibleSignIn(world.store, { person: "pat", by: "pat", now: AUTH_NOW })).toMatchObject({ removed: true, ended: { interrupted: 1, withdrawn: 1, threads: [T1] } });
      expectEnded(m1, THREAD_AUTHORITY_WORDS.removed, b1); expect(heard).toEqual(expect.arrayContaining([{ person: "pat" }, { turn: m1.turn }]));
      removeFlexibleSignIn(world.store, { person: "bob", by: "alex", now: AUTH_NOW });
      expect(world.store.handle.prepare("SELECT end_detail FROM thread_turn WHERE id = ?").get(m1.bobs)?.["end_detail"]).toBe(THREAD_AUTHORITY_WORDS["removed-by-operator"]);
    } finally { stopBus(); }
  });

  test("cross-process stop, redaction & epoch backstop", async () => {
    standInSignIn(world.store, world.state, "pat");
    const t2 = running(T2, "pat"), l2 = tid(0xa2); launch(l2, T2, t2);
    expect(await startFlexibleThreadSession(world.store, sessions, { thread: T2 })).toMatchObject({ ok: true });
    const stdout = new PassThrough();
    expect(attachFlexibleAgent(world.store, sessions, { thread: T2, turn: t2, launch: l2, stdout, stdin: new PassThrough(), exited: () => {}, clock: () => AUTH_NOW })).toEqual({ ok: true });
    const other = openStore(world.databaseFile); try { removeFlexibleSignIn(other, { person: "pat", by: "pat", now: AUTH_NOW }); } finally { other.close(); }
    const txt = (s: string) => `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: s }] } })}\n`;
    stdout.write(txt("Looking at parser.")); stdout.write(txt('API Error: 403 {"type":"error","error":{"type":"permission_error"}}'));
    stdout.write(txt("Failed to authenticate. API Error: 403 · Please run /login"));
    stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "API Error: 403" })}\n`);
    await new Promise(r => setImmediate(r));
    const read = flexibleThreadLiveOf(world.store, sessions, { thread: T2, viewer: { name: "pat" }, file: "main", cursor: null });
    if (!read.ok || !read.window.ok) throw new Error("view");
    const said = read.window.records.flatMap(o => o.k === "say" ? o.t : []);
    expect(said).toContain("Looking at parser."); expect(said.join("\n")).not.toMatch(/API Error|permission_error|\/login/);
    standInSignIn(world.store, world.state, "pat"); await tickStops(l2);

    const t3 = running(T2, "pat"), l3 = tid(0xa3); launch(l3, T2, t3);
    expect(await settleFlexibleStops(world.store, sessions)).toMatchObject({ stopped: 0, pending: 0 });
    world.store.handle.prepare("INSERT INTO flexible_sign_in_epoch (person, epoch) VALUES ('pat', 1) ON CONFLICT (person) DO UPDATE SET epoch = epoch + 1").run();
    standInSignIn(world.store, world.state, "pat"); await tickStops(l3);
    expect(world.store.handle.prepare("SELECT end_detail FROM thread_turn WHERE id = ?").get(t3)?.["end_detail"]).toBe(FLEXIBLE_AUTHORITY_MOVED_WORDS);
  });

  test.each([
    ["unreachable", "upstream-error", null, "messages", false, true], ["service error", "upstream-error", 503, "messages", false, true],
    ["limit", "upstream-error", 429, "messages", false, true], ["partial answer", "incomplete", null, "messages", false, true],
    ["agent claim", null, null, "messages", false, false], ["token count", "upstream-error", null, "count-tokens", false, false],
    ["recovered", "upstream-error", null, "messages", true, false],
  ] as const)("connection explanation uses trusted call evidence: %s", async (_n, st, code, route, rec, exp) => {
    standInSignIn(world.store, world.state, "pat");
    const turn = running(T1, "pat"); launch(L1, T1, turn);
    expect(await startFlexibleThreadSession(world.store, sessions, { thread: T1 })).toMatchObject({ ok: true });
    const stdout = new PassThrough();
    expect(attachFlexibleAgent(world.store, sessions, { thread: T1, turn, launch: L1, stdout, stdin: new PassThrough(), exited: () => {}, clock: () => AUTH_NOW })).toEqual({ ok: true });
    const ins = (s: string, c: number | null) => world.store.handle.prepare(`INSERT INTO thread_relay_call (thread, turn, launch, upstream, at, ended_at, route, streamed, status, http_status, cost_basis, detail) VALUES (?, ?, ?, 'claude', ?, ?, ?, 0, ?, ?, 'unknown', 'retained diagnostic')`).run(T1, turn, L1, AUTH_NOW.toISOString(), AUTH_NOW.toISOString(), route, s, c);
    if (st !== null) ins(st, code); if (rec) ins("completed", 200);
    const raw = 'API Error: 502 {"type":"error","error":{"message":"untrusted agent claim"}}';
    stdout.write(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: raw }] } })}\n`);
    stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: true, result: raw })}\n`);
    await new Promise(r => setImmediate(r));
    const read = flexibleThreadLiveOf(world.store, sessions, { thread: T1, viewer: { name: "pat" }, file: "main", cursor: null });
    if (!read.ok || !read.window.ok) throw new Error("view");
    expect(read.window.records.flatMap(o => o.k === "say" ? o.t : []).includes(raw)).toBe(!exp);
    expect(read.facts.turn?.endWords?.includes("reply")).toBe(exp);
  });
});
