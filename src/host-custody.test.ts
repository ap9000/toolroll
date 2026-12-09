import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inject, test } from "vitest";

declare module "vitest" { interface ProvidedContext { custodySeed: string } }
import { briefly, openStore, rebindAdoptedRunClaim, handBackRunForSwitch } from "./store.js";
import { hostedLeaseHeld, hostIdentityKey } from "./host-custody.js";
import { runHostCustodyCallbacks } from "./process-custody.js";
import { register } from "./runner.js";
import { acquire, reap, release } from "./claim.js";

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
    const launch = { runId: id, pid: 73, started: "proc:00000000-0000-0000-0000-000000000000:13", specDigest: "a".repeat(64) };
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
