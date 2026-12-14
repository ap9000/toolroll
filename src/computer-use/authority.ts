import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Store } from "../store.js";
import { audit, type Cause } from "./ledger.js";
import { interruptMac, leases, transition } from "./lifecycle.js";
import { currentLaunch } from "./service.js";
import { application } from "./term.js";

const target = z.strictObject({
  launchId: z.uuid(), uid: z.number().int().nonnegative(), sessionId: z.string().min(1),
  bundleId: application, windowId: z.number().int().positive(), codeRequirement: z.string().min(1),
  kind: z.enum(["view", "control"]),
});
const answer = target.extend({
  windowTitleHash: z.string().regex(/^[a-f0-9]{64}$/), answeredBy: z.string().min(1),
  answeredVia: z.enum(["mac","web","phone"]), decisionId: z.uuid(), duration: z.enum(["launch","15m"]),
});
const request = target.extend({ grantId: z.uuid() });
type Target = z.infer<typeof target>;
function matches(row: Record<string, unknown>, wanted: Target): Cause | null {
  if (row["session_id"] !== wanted.sessionId || row["uid"] !== wanted.uid) return "session_mismatch";
  if (row["bundle_id"] !== wanted.bundleId || row["code_requirement"] !== wanted.codeRequirement) return "app_mismatch";
  return row["window_id"] === wanted.windowId ? null : "window_mismatch";
}
const refused = (reason: string) => ({ ok: false as const, reason });

// The console supplies a verified decision. Kind is the grant's sole
// operation, never a mutable list.
export function grant(store: Store, decision: z.infer<typeof answer>, now: Date) {
  const d = answer.parse(decision);
  return store.transact(() => {
    const checked = currentLaunch(store, d.launchId, now);
    if (!checked.ok) return checked;
    const { term, person, peer } = checked.evidence;
    if (peer.sessionId !== d.sessionId || peer.uid !== d.uid) return refused("session_mismatch");
    if (person !== d.answeredBy || !term.apps.includes(d.bundleId) || !term.ops.some(op => op === d.kind)) return refused("outside_term");
    let expires = Math.min(Number(checked.row["expires_at"]), d.duration === "launch" ? Infinity : now.getTime() + 900_000);
    if (d.kind === "control") {
      const view = store.handle.prepare("SELECT * FROM computer_use_grant WHERE launch_id=? AND kind='view' AND state='active'").get(d.launchId);
      if (!view || matches(view, d) || view["answered_by"] !== checked.evidence.person || !Number.isSafeInteger(view["expires_at"]) || Number(view["expires_at"]) <= now.getTime()) return refused("consent_required");
      expires = Math.min(expires, Number(view["expires_at"]));
    }
    const grantId = randomUUID();
    const result = store.handle.prepare(`INSERT INTO computer_use_grant(grant_id,launch_id,kind,uid,session_id,bundle_id,
      code_requirement,window_id,window_title_hash,expires_at,answered_by,answered_via,decision_id,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'active') ON CONFLICT DO NOTHING`)
      .run(grantId,d.launchId,d.kind,d.uid,d.sessionId,d.bundleId,d.codeRequirement,d.windowId,d.windowTitleHash,
        expires,d.answeredBy,d.answeredVia,d.decisionId);
    if (!result.changes) return refused("consent_required");
    audit(store, { v: "cu.v1", launchId: d.launchId, grantId, bundleId: d.bundleId, op: d.kind, event: "grant", outcome: "active" }, now);
    return { ok: true as const, grantId, expiresAt: expires };
  });
}

export function lease(store: Store, input: z.infer<typeof request>, now: Date, resumeBy?: string) {
  const d = request.parse(input);
  return store.transact(() => {
    const db = store.handle;
    const row = db.prepare("SELECT * FROM computer_use_grant WHERE grant_id=? AND launch_id=?").get(d.grantId,d.launchId);
    if (!row || !["active","paused"].includes(String(row["state"])) || row["kind"] !== d.kind) return refused("consent_required");
    const checked = currentLaunch(store, d.launchId, now);
    if (!checked.ok) return checked;
    const { peer, term, person } = checked.evidence;
    const mismatch = matches(row, d) ?? (
      peer.uid !== d.uid || peer.sessionId !== d.sessionId ? "session_mismatch" :
      row["answered_by"] !== person || !term.apps.includes(d.bundleId) || !term.ops.some(op => op === d.kind) ||
      !Number.isSafeInteger(row["expires_at"]) || Number(row["expires_at"]) > Number(checked.row["expires_at"])
        ? "term_mismatch" : null);
    if (mismatch) {
      audit(store, { v: "cu.v1", launchId: d.launchId, grantId: d.grantId, event: "revalidation", outcome: "refused", cause: mismatch }, now);
      if (mismatch === "session_mismatch") interruptMac(store, mismatch, now);
      else transition(store, d.launchId, mismatch, now);
      return refused(mismatch);
    }
    if (Number(row["expires_at"]) <= now.getTime()) {
      transition(store, d.launchId, "expired", now, d.grantId);
      return refused("expired");
    }
    const paused = row["state"] === "paused";
    if (paused && resumeBy !== checked.evidence.person) return refused("paused");
    if (d.kind === "control") {
      const view = db.prepare("SELECT * FROM computer_use_grant WHERE launch_id=? AND kind='view' AND state='active'").get(d.launchId);
      if (!view || matches(view, d) || view["answered_by"] !== checked.evidence.person || !Number.isSafeInteger(view["expires_at"]) || Number(view["expires_at"]) <= now.getTime()) return refused("consent_required");
    }
    const held = leases.get(store);
    if (held && held.launchId !== d.launchId && db.prepare(`SELECT 1 FROM computer_use_grant g JOIN computer_use_launch l USING(launch_id)
      WHERE g.grant_id=? AND g.state IN ('active','paused') AND g.expires_at>? AND l.state='active'`).get(held.grantId, now.getTime())) return refused("busy");
    if (!paused && held?.grantId === d.grantId && held.state === "active" && held.launchId === d.launchId &&
        held.uid === d.uid && held.sessionId === d.sessionId) return { ok: true as const };
    if (paused) db.prepare("UPDATE computer_use_grant SET state='active',reason=NULL WHERE grant_id=? AND state='paused'").run(d.grantId);
    audit(store, { v: "cu.v1", launchId: d.launchId, grantId: d.grantId, event: paused ? "resume" : "lease", outcome: "active" }, now);
    leases.set(store, { grantId: d.grantId, launchId: d.launchId, sessionId: d.sessionId, uid: d.uid, state: "active", pausedReason: null });
    return { ok: true as const };
  });
}
