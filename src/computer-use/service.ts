import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readInstance } from "../console-instance.js";
import type { Store } from "../store.js";
import { cancelOption } from "./consent.js";
import { chatRecord, computerUseEligibility, type Launch, type LaunchKey } from "./eligibility.js";
import { audit, causes, type Cause } from "./ledger.js";
import { interruptMac, leases, pending, syncDecisionPause, transition } from "./lifecycle.js";
import { connections, type VerifiedPeer } from "./native.js";
import type { Operation } from "./wire.js";
import { termDigest, termJson } from "./term.js";

const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");
export const CALL_PATH = "/engine/computer-use/call";

/** Only the preparing process receives this closure's credential. Identity and terms
 * come from the same write transaction as the mint, never the broker request. */
export function mintLaunch(store: Store, launch: Launch, send: (credential: string, op?: Operation) => Promise<string>, now: Date, verified?: VerifiedPeer) {
  return store.transact(() => {
    const a = computerUseEligibility(store, launch, now, verified);
    if (!a.allow) return a;
    const credential = randomBytes(32).toString("hex"), launchId = randomUUID();
    const key = launch.kind === "build" ? [launch.runId, null] : [null, launch.turnId];
    // No fixed timeout for "until this task ends". Run/turn state is checked on every use.
    const inserted = store.handle.prepare(`INSERT INTO computer_use_launch
      (launch_id,kind,run_id,turn_id,task,approved_digest,thread_id,person,repo,provider,model,
       peer_id,uid,session_id,terms_json,credential_hash,expires_at,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active') ON CONFLICT DO NOTHING`)
      .run(launchId, launch.kind, ...key, a.task, a.digest, a.thread, a.person, a.repo, launch.provider, a.model,
        a.peer.peerId, a.peer.uid, a.peer.sessionId, termJson(a.term), hash(credential), Number.MAX_SAFE_INTEGER);
    if (!inserted.changes) return { allow: false as const, reason: "already_launched" };
    return { allow: true as const, launchId, digest: termDigest(a.term), call: (op?: Operation) => send(credential, op), close: () => store.transact(() => {
      const end = new Date();
      // Workers have no live Mac connection. Do not fabricate a lost heartbeat at cleanup.
      if (connections.has(store)) currentLaunch(store, launchId, end);
      transition(store, launchId, "launch_ended", end);
    }) };
  });
}

/** Re-read the exact run/turn, consent ceiling and login binding, in the caller's transaction. */
export function currentLaunch(store: Store, launchId: string, now: Date) {
  const row = store.handle.prepare("SELECT * FROM computer_use_launch WHERE launch_id=?").get(launchId);
  if (!row || row["state"] !== "active") return { ok: false as const, reason: "launch_ended" };
  const key: LaunchKey = row["kind"] === "build" ? { kind: "build", runId: Number(row["run_id"]) } : { kind: "chat", turnId: String(row["turn_id"]) };
  const a = computerUseEligibility(store, { ...key, phase: key.kind, platform: "darwin", fence: "macos-sandbox", provider: String(row["provider"]) }, now);
  let reason: string | null = null;
  if (now.getTime() >= Number(row["expires_at"])) reason = "expired";
  else if (!a.allow && a.reason === "not_connected") {
    // A missing heartbeat suspends the window. A different verified login revokes it.
    const lost = store.handle.prepare("SELECT 1 FROM computer_use_grant WHERE launch_id=? AND state='paused' AND reason='lease_lost'").get(launchId);
    const cause = lost ? "lease_lost" : "heartbeat_lost";
    transition(store, launchId, cause, now);
    return { ok: false as const, reason: cause };
  } else if (!a.allow) reason = a.reason;
  else if (a.peer.peerId !== row["peer_id"] || a.peer.uid !== row["uid"] || a.peer.sessionId !== row["session_id"]) reason = "session_mismatch";
  else if (a.task !== row["task"] || a.thread !== row["thread_id"] || a.digest !== row["approved_digest"] ||
    a.repo !== row["repo"] || a.person !== row["person"] || a.model !== row["model"] || termJson(a.term) !== row["terms_json"]) reason = "term_mismatch";
  if (reason === null && a.allow) {
    syncDecisionPause(store, launchId);
    return { ok: true as const, row, evidence: a };
  }
  const cause = reason && Object.hasOwn(causes, reason) ? reason as Cause : "ineligible";
  audit(store, { v: "cu.v1", launchId, event: "revalidation", outcome: "refused", cause }, now);
  if (cause === "session_mismatch") interruptMac(store, cause, now);
  else transition(store, launchId, cause, now);
  return { ok: false as const, reason: reason ?? cause };
}

export function computerCall(store: Store, header: string | undefined, now: Date, instanceSecret: string | null) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(header ?? "")?.[1];
  const unauthorized = { status: 401, error: "unauthorized" };
  if (!token || !instanceSecret) return unauthorized;
  return store.transact(() => {
    if (readInstance(store)?.secret !== instanceSecret) return unauthorized;
    const row = store.handle.prepare("SELECT launch_id FROM computer_use_launch WHERE credential_hash=?").get(hash(token));
    if (!row) return unauthorized;
    const id = String(row["launch_id"]);
    const checked = currentLaunch(store, id, now);
    if (!checked.ok) return { status: checked.reason === "lease_lost" || checked.reason === "heartbeat_lost" ? 409 : 403, error: checked.reason };
    if (connections.get(store)?.app) return { status: 200, launchId: id, error: null, checked };
    const paused = store.handle.prepare("SELECT reason FROM computer_use_grant WHERE launch_id=? AND state='paused' LIMIT 1").get(id);
    return { status: 409, error: paused ? String(paused["reason"]) : "not connected" };
  });
}

/** The console never adopts a lease from a previous incarnation. Direct Chat's
 * broker may still be running. Reconcile its own custody instead of the console PID. */
export function reconcileComputerUse(store: Store, secret: string, now: Date, restarted = false): void {
  const db = store.handle;
  if (!leases.has(store) && !pending.has(store) && !db.prepare("SELECT 1 FROM computer_use_launch WHERE state='active' LIMIT 1").get()) return;
  store.transact(() => {
    if (readInstance(store)?.secret !== secret) return;
    // A detached broker can end its row from a different process.
    const job = pending.get(store), held = leases.get(store);
    const active = (id: string) => db.prepare("SELECT 1 FROM computer_use_launch WHERE launch_id=? AND state='active'").get(id);
    if (job && !active(job.launchId)) job.interrupt("launch_ended");
    if (held && !active(held.launchId)) {
      leases.delete(store);
      connections.get(store)?.app?.tell({ type: "release", launchId: held.launchId });
    }
    for (const row of db.prepare("SELECT * FROM computer_use_launch WHERE state='active'").all()) {
      const id = String(row["launch_id"]);
      let cause: Cause | null = null;
      if (row["kind"] === "chat") {
        const turn = chatRecord(store, String(row["turn_id"]));
        if (turn?.["stop_requested_at"] != null) cause = "turn_stopped";
        else if (!turn || turn["settled_at"] !== null || turn["status"] !== "running") cause = "launch_ended";
      } else {
        const run = store.getRun(Number(row["run_id"]));
        if (run && store.stopOf(run.id)) cause = "task_stopped";
        else if (!run || run.outcome !== null || store.currentLiveLease(run.taskRef, now) !== run.leaseId) cause = "launch_ended";
      }
      if (cause || Number(row["expires_at"]) <= now.getTime()) transition(store, id, cause ?? "expired", now);
      else {
        if (restarted) transition(store, id, "lease_lost", now);
        else {
          const card = db.prepare("SELECT recommendation FROM decision WHERE run=? AND state IN ('open','expired')").get(row["run_id"] ?? null);
          if (job?.launchId === id && job.cancelPicker && row["run_id"] !== null && card?.["recommendation"] !== cancelOption(id)) job.cancelPicker();
          if (card && held?.launchId === id && held.state === "active") transition(store, id, "decision_open", now);
          if (held?.launchId === id || job?.launchId === id) currentLaunch(store, id, now);
        }
        for (const g of db.prepare("SELECT grant_id FROM computer_use_grant WHERE launch_id=? AND expires_at<=? AND state IN ('active','paused')").all(id,now.getTime())) {
          transition(store, id, "expired", now, String(g["grant_id"]));
        }
      }
    }
  });
}
