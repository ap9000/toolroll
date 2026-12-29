import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject, test, vi } from "vitest";

declare module "vitest" { interface ProvidedContext { custodySeed: string } }
import { briefly, openStore, rebindAdoptedRunClaim, handBackRunForSwitch, shortWriterWait } from "./store.js";
import { endedLaunches, hostedLeaseHeld, hostIdentityKey, reserveHostedLaunch } from "./host-custody.js";
import { AbortedHostLaunch, legacyRunHostCustodyCallbacks, launchWitnessedRunHost, runHostCustodyCallbacks } from "./process-custody.js";
import { register } from "./runner.js";
import { acquire, reap, release } from "./claim.js";
import * as checkouts from "./worktree.js";
import { fakePid } from "../test/fake-pid.js";

test("expired hosted claims and ordered receipts survive interleaved recovery writers", () => {
  const dir = mkdtempSync(join(tmpdir(), "custody-"));
  const file = join(dir, "orders.db");
  const store = openStore(file);
  const peer = openStore(file);
  const now = new Date("2026-12-01");
  const at = now.toISOString();
  try {
    const task = store.refFor("built-in", "custody").id;
    store.placeTask(task, "/repo/custody");
    register(store, {name: "successor", host: "here", repos: ["/repo/custody"], now, newToken: () => "runner-token"});
    store.handle.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,heartbeat_at,expires_at) VALUES('l',?,1,'w',?,?,?)").run(task, at, at, at);
    const id = Number(store.handle.prepare("INSERT INTO run(task_ref,role,lease_id,runner,provider,started_at) VALUES(?,'reviewer','l','w','codex',?)").run(task, at).lastInsertRowid);
    const launch = { runId: id, pid: fakePid(1), started: "proc:00000000-0000-0000-0000-000000000000:13", specDigest: "a".repeat(64) };
    const cursor = `run_host_cursor:${id}:${hostIdentityKey(launch)}`;
    const writeCursor = store.handle.prepare("INSERT OR REPLACE INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)");
    writeCursor.run(`run_launch:${id}`, JSON.stringify({ ...launch, phase: "host-launch-started" }), at);
    const event = { v: 1, seq: 1, at, kind: "stdout", data: "test" } as const;
    const original = runHostCustodyCallbacks(store, id, () => now, launch);
    const adopter = runHostCustodyCallbacks(peer, id, () => now, launch);
    const count = peer.handle.prepare("SELECT COUNT(*) AS n FROM run_note WHERE run = ?");
    const generation = peer.handle.prepare("SELECT lease_generation,released_at FROM claim WHERE lease_id = 'l'");
    const actions = ["reap", "release", "rollback", "apply", "lost-reply", "failed-write", "adopt", "early-seal", "busy", "take"] as const;
    const requested = inject("custodySeed") || undefined;
    if (requested !== undefined) assert.match(requested, /^\d{1,10}$/);
    peer.handle.exec("PRAGMA busy_timeout=0");
    store.handle.exec("BEGIN IMMEDIATE");
    try {
      assert.throws(() => briefly(peer, () => rebindAdoptedRunClaim(peer, id, "w", "peer", now), 0), /locked|busy/i);
    } finally { store.handle.exec("ROLLBACK"); }
    for (let i = 0; i < (requested === undefined ? 2048 : 1); i++) {
      const seed = requested === undefined ? i + 1 : Number(requested);
      let state = seed;
      const schedule: string[] = [];
      let prefix = 0;
      const note = () => store.addRunNote(id, "worker", "effect", now);
      try {
        for (let step = 0; step < 12; step++) {
          state ^= state << 13;
          state ^= state >>> 17;
          state ^= state << 5;
          const action = actions[(state >>> 0) % actions.length]!;
          schedule.push(action);
          switch (action) {
            case "busy":
              store.handle.exec("BEGIN IMMEDIATE");
              try { peer.handle.exec("PRAGMA busy_timeout=0"); assert.throws(() => peer.handle.exec("BEGIN IMMEDIATE"), /locked|busy/i); }
              finally { store.handle.exec("ROLLBACK"); }
              break;
            case "take": {
              const take = acquire(peer, task, "successor", { now, token: "runner-token" });
              assert.ok(!take.ok && take.reason === "held", JSON.stringify(take));
              break;
            }
            case "reap": assert.deepEqual(reap(peer, now), []); break;
            case "release": assert.throws(() => release(peer, "l", now), /custody/); break;
            case "rollback": assert.throws(() => handBackRunForSwitch(peer, id, "switch", now), /custody/); break;
            case "adopt": assert.ok(rebindAdoptedRunClaim(peer, id, "w", "second", now, 0)); break;
            case "early-seal": assert.throws(() => adopter.sealExit(1), /seal|prefix/); break;
            case "failed-write":
              if (prefix === 0) assert.throws(() => original.applyEvent(event, () => { note(); throw Error("interrupted"); }), /interrupted/);
              break;
            case "apply":
            case "lost-reply":
              original.applyEvent(event, note);
              adopter.applyEvent(event, () => assert.fail("duplicate effect"));
              prefix = 1;
              break;
          }
          assert.ok(hostedLeaseHeld(peer, "l", now));
          assert.equal(adopter.appliedThrough(), prefix);
          assert.equal(count.get(id)?.n, prefix);
          assert.equal(generation.get()?.lease_generation, 1);
          assert.equal(generation.get()?.released_at, null);
        }
        if (prefix > 0) assert.throws(() => adopter.applyEvent({ ...event, data: "changed" }, () => {}), /Conflicting/);
      } catch (error) { throw Error(`seed=${seed} schedule=${schedule.join(",")}`, { cause: error }); }
      store.transact(() => {
        store.handle.prepare("DELETE FROM run_note WHERE run = ?").run(id);
        store.handle.prepare("DELETE FROM service_cursor WHERE key LIKE 'host-prefix:%'").run();
        store.handle.prepare("DELETE FROM housekeeping_cursor WHERE key LIKE 'host-prefix:%'").run();
      });
    }
    original.applyEvent(event, () => {});
    original.applyEvent({ v: 1, seq: 2, kind: "exited", at, code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false }, () => {});
    const terminal = store.handle.prepare("INSERT INTO engine_event(kind,run_id,payload_json,created_at) VALUES('run_host.exited',?,'{}',?)").run(id, at);
    writeCursor.run(cursor, JSON.stringify({ terminal: true, hostSeq: 2, engineEventSeq: Number(terminal.lastInsertRowid) }), at);
    assert.throws(() => original.sealCrash(2), /seal/);
    original.sealExit(2);
    store.handle.prepare("UPDATE engine_event SET kind='run_host.crashed' WHERE seq=?").run(terminal.lastInsertRowid);
    writeCursor.run(cursor, JSON.stringify({ terminal: true, hostSeq: 2, engineEventSeq: Number(terminal.lastInsertRowid), eventGap: { committedSeq: 2, exitLastSeq: 2 } }), at);
    assert.throws(() => original.sealCrash(2), /seal/);
    writeCursor.run(cursor, JSON.stringify({ terminal: true, hostSeq: 2, engineEventSeq: Number(terminal.lastInsertRowid) }), at);
    original.sealCrash(2);
    assert.equal(reap(peer, now).length, 1);
    assert.equal(reap(store, now).length, 0);
    assert.equal(rebindAdoptedRunClaim(peer, id, "w", "third", now), false);
    assert.throws(() => handBackRunForSwitch(peer, id, "late rollback", now), /no longer owns/);
  } finally {
    peer.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The run is stamped as started before its host is launched, so a launch given up over a briefly busy database told the
// person "the agent ran, but its work couldn't be saved" when no agent had. The lock is let go by a timer: it only
// fires if the launch waits without holding the event loop.
for (const held of ["reserving the launch", "recording its process", "cleaning up after a refused gate"] as const) {
  test(`a database another process holds for a moment doesn't end a launch: ${held}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "custody-busy-"));
    const file = join(dir, "orders.db");
    const store = openStore(file), other = openStore(file);
    const now = new Date("2026-12-01T00:00:00.000Z"), at = now.toISOString();
    try {
      shortWriterWait(store, 1);
      const task = store.refFor("built-in", "custody-busy").id;
      store.handle.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,heartbeat_at,expires_at) VALUES('l-busy',?,1,'w',?,?,?)").run(task, at, at, new Date(now.getTime() + 60_000).toISOString());
      const runId = Number(store.handle.prepare("INSERT INTO run(task_ref,role,lease_id,runner,provider,branch,worktree,started_at) VALUES(?,'builder','l-busy','w','claude','task/busy','/busy',?)").run(task, at).lastInsertRowid);
      const hold = () => {
        other.raw().exec("BEGIN IMMEDIATE");
        setTimeout(() => other.raw().exec("ROLLBACK"), 0);
      };
      let opened = 0;
      const child = { pid: fakePid(9), started: "proc:00000000-0000-0000-0000-000000000000:13", releaseGate: () => { opened++; }, abortGate: async () => { hold(); return true; } };
      if (held === "reserving the launch") hold();
      const launch = launchWitnessedRunHost(store, runId, () => now, () => {
        if (held === "recording its process") hold();
        return child;
      }, () => { if (held === "cleaning up after a refused gate") throw Error("refused"); });
      if (held === "cleaning up after a refused gate") {
        await assert.rejects(launch, error => error instanceof AbortedHostLaunch && error.message === "refused");
        assert.equal(opened, 0);
        assert.equal(store.serviceCursor(`host-reserved:${runId}`), 0);
        assert.equal(store.openRunProcessCount(runId, now), 0);
      } else {
        await launch;
        assert.equal(opened, 1);
        assert.equal(store.serviceCursor(`host-reserved:${runId}`), 1);
      }
    } finally {
      other.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("pre-spawn failure clears host-reserved while post-spawn failure preserves it, and sealed launches allow sequential re-reservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "custody-gate-"));
  const file = join(dir, "orders.db");
  const store = openStore(file);
  const now = new Date("2026-12-01T00:00:00.000Z");
  const at = now.toISOString();
  try {
    const task = store.refFor("built-in", "custody-gate").id;
    store.placeTask(task, "/repo/custody");
    store.handle.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,acquired_at,heartbeat_at,expires_at) VALUES('l-gate',?,1,'w',?,?,?)").run(task, at, at, new Date(now.getTime() + 60_000).toISOString());
    const runId = Number(store.handle.prepare("INSERT INTO run(task_ref,role,lease_id,runner,provider,branch,worktree,started_at) VALUES(?,'builder','l-gate','w','claude','task/gate',?,?)").run(task, dir, at).lastInsertRowid);

    // 1) Pre-spawn throw before any OS process spawn attempt clears host-reserved.
    await assert.rejects(() => launchWitnessedRunHost(store, runId, () => now, () => {
      throw new Error("spec write failed before spawn");
    }, () => {}), /spec write failed/);
    assert.equal(store.serviceCursor(`host-reserved:${runId}`), 0);

    // 2) Post-spawn failure (hostSpawnAttempted = true) preserves both host-reserved and the open witness fail-closed.
    await assert.rejects(() => launchWitnessedRunHost(store, runId, () => now, () => {
      const err = new Error("started handshake failed after spawn") as Error & { hostSpawnAttempted?: boolean };
      err.hostSpawnAttempted = true;
      throw err;
    }, () => {}), /handshake failed/);
    assert.equal(store.serviceCursor(`host-reserved:${runId}`), 1);
    assert.equal(store.openRunProcessCount(runId, now), 1);

    // A different run id cannot bypass the unresolved reservation in the same attempt.
    const repair = Number(store.handle.prepare("INSERT INTO run(task_ref,role,parent_run,lease_id,runner,provider,branch,worktree,started_at) VALUES(?,'repair',?,'l-gate','w','claude','task/gate',?,?)").run(task, runId, dir, at).lastInsertRowid);
    assert.throws(() => reserveHostedLaunch(store, repair, now), /claim|host/i);
    assert.equal(store.serviceCursor(`host-reserved:${repair}`), 0);

    // Clear reservation and unspawned witness for sequential launch test.
    store.transact(() => {
      store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-reserved:${runId}`);
      store.handle.prepare("UPDATE run_process SET exited_at = ? WHERE run = ? AND exited_at IS NULL").run(at, runId);
    });

    // 3) Sequential launch on same runId (e.g. ACP resume-unsupported fallback) succeeds once prior launch is sealed & quiescent.
    const witness1 = reserveHostedLaunch(store, runId, now);
    const launch1 = { runId, pid: fakePid(2), started: "proc:00000000-0000-0000-0000-000000000000:21", specDigest: "b".repeat(64) };
    store.handle.prepare("INSERT OR REPLACE INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)")
      .run(`run_launch:${runId}`, JSON.stringify({ ...launch1, phase: "host-launch-started" }), at);
    store.finishUnspawnedProcess(witness1, now);
    const cb1 = runHostCustodyCallbacks(store, runId, () => now, launch1);
    cb1.applyEvent({ v: 1, seq: 1, at, kind: "exited", code: 0, timedOut: false, notFound: false, stopped: false, stoppedByPlane: false }, () => {});
    const term1 = store.handle.prepare("INSERT INTO engine_event(kind,run_id,payload_json,created_at) VALUES('run_host.exited',?,'{}',?)").run(runId, at);
    store.handle.prepare("INSERT OR REPLACE INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)")
      .run(`run_host_cursor:${runId}:${hostIdentityKey(launch1)}`, JSON.stringify({ terminal: true, hostSeq: 1, engineEventSeq: Number(term1.lastInsertRowid) }), at);
    cb1.sealExit(1);
    // Another worker takes the run's next launch while this one asks what still runs: the lease stays held.
    const ask = checkouts.worktreeProcessOccupancy;
    let asked = 0, taken = 0;
    const probe = vi.spyOn(checkouts, "worktreeProcessOccupancy").mockImplementation((...args) => {
      const answer = ask(...args);
      if (++asked === 1) taken = reserveHostedLaunch(store, runId, now);
      return answer;
    });
    assert.equal(hostedLeaseHeld(store, "l-gate", now), true);
    assert.ok(taken > 0);
    assert.equal(store.serviceCursor(`host-quiescent:${runId}`), 0);
    store.finishUnspawnedProcess(taken, now);
    // And when that launch comes and goes between two reads: the first one's proof isn't its own.
    const launch2 = { ...launch1, pid: fakePid(3), specDigest: "c".repeat(64) };
    const bind = (one: typeof launch1) => store.handle.prepare("UPDATE housekeeping_cursor SET value = ? WHERE key = ?").run(JSON.stringify({ ...one, phase: "host-launch-started" }), `run_launch:${runId}`);
    const prepare = store.handle.prepare.bind(store.handle);
    let replaced = false;
    const reads = vi.spyOn(store.handle, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (!sql.startsWith("WITH RECURSIVE owned") || replaced) return statement;
      return Object.assign(Object.create(statement) as typeof statement, { all: (...given: string[]) => {
        const rows = statement.all(...given);
        if (!replaced) { replaced = true; store.finishUnspawnedProcess(reserveHostedLaunch(store, runId, now), now); bind(launch2); }
        return rows;
      } });
    });
    assert.equal(hostedLeaseHeld(store, "l-gate", now), true);
    reads.mockRestore();
    assert.ok(replaced);
    assert.equal(store.serviceCursor(`host-quiescent:${runId}`), 0);
    bind(launch1);
    // So it does when the answer is only used later, under the lock.
    const ended = endedLaunches(store, "l-gate", [runId], now);
    assert.equal(store.serviceCursor(`host-quiescent:${runId}`), 0);
    taken = reserveHostedLaunch(store, runId, now);
    assert.equal(hostedLeaseHeld(store, "l-gate", now, ended), true);
    store.finishUnspawnedProcess(taken, now);
    assert.equal(hostedLeaseHeld(store, "l-gate", now, ended), true);
    store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(`host-quiescent:${runId}`);
    probe.mockRestore();
    // Quiescence settles once sealed + unoccupied; re-reserving the same runId then succeeds and re-holds the lease.
    assert.equal(hostedLeaseHeld(store, "l-gate", now), false);
    assert.equal(store.serviceCursor(`host-quiescent:${runId}`), 1);
    const witness2 = reserveHostedLaunch(store, runId, now);
    assert.equal(store.serviceCursor(`host-quiescent:${runId}`), 0);
    assert.equal(hostedLeaseHeld(store, "l-gate", now), true);
    store.finishUnspawnedProcess(witness2, now);

    // 4) Stale-runner bulk releaseClaimsOf preserves a live lease when only a closed unsealed reserved run remains on it.
    store.handle.prepare("UPDATE run SET outcome = 'failed', reason = 'interrupted', finished_at = ? WHERE id = ?").run(at, runId);
    store.handle.prepare("DELETE FROM service_cursor WHERE key LIKE 'host-sealed:%'").run();
    assert.deepEqual(store.releaseClaimsOf("w", new Date(now.getTime() + 1_000)), []);
    const claimRow = store.handle.prepare("SELECT released_at FROM claim WHERE lease_id = 'l-gate'").get() as { released_at: string | null };
    assert.equal(claimRow.released_at, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function lostWorker() {
  const store = openStore(":memory:");
  const now = new Date("2026-12-10");
  const at = now.toISOString();
  const task = store.refFor("built-in", "lost").id;
  store.placeTask(task, "/repo");
  register(store, { name: "worker", host: "here", repos: ["/repo"], now, newToken: () => "token" });
  store.handle.prepare("INSERT INTO claim(lease_id,task_ref,lease_generation,runner,incarnation,acquired_at,heartbeat_at,expires_at) VALUES('l',?,1,'worker','old',?,?,?)").run(task, at, at, at);
  const runId = Number(store.handle.prepare("INSERT INTO run(task_ref,role,lease_id,runner,provider,branch,worktree,started_at) VALUES(?,'builder','l','worker','claude','topic','/pool/lost',?)").run(task, at).lastInsertRowid);
  const launch = { runId, pid: fakePid(3), started: "proc:00000000-0000-0000-0000-000000000000:31", specDigest: "a".repeat(64) };
  store.handle.prepare("INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)")
    .run(`run_launch:${runId}`, JSON.stringify({ ...launch, phase: "host-launch-started" }), at);
  return { store, now, at, runId, launch };
}

test("crash replay saves the first session with its cursor even without an invocation listener", () => {
  for (const legacy of [false, true]) {
    const { store, runId, launch, at, now } = lostWorker();
    try {
      const replay = legacy ? legacyRunHostCustodyCallbacks(store, runId, () => now, launch, 0)
        : runHostCustodyCallbacks(store, runId, () => now, launch);
      const apply = "applyEvent" in replay ? replay.applyEvent : replay.applyLegacyEvent;
      const event = { v: 1, seq: 1, kind: "session", at, sessionId: "first" } as const;
      assert.throws(() => apply(event, () => { throw Error("lost write"); }), /lost write/);
      assert.equal(replay.appliedThrough(), 0);
      assert.equal(store.getRun(runId)?.sessionId, null);
      apply(event, () => {});
      assert.equal(store.getRun(runId)?.sessionId, "first");
      apply({ ...event, seq: 2, sessionId: "second" }, () => {});
      assert.equal(store.getRun(runId)?.sessionId, "first");
    } finally { store.close(); }
  }
});
