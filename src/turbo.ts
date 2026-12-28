import { createHash } from "node:crypto";
import { privateValue } from "./outbound-privacy.js";
import type { Store } from "./store.js";
import { classifyStep, scopeLabels, scopes, stepDetail, type Context, type Scope } from "./turbo-guardrails.js";

/** The agents whose every step passes the step gate (agent-thread/turbo-gate.ts). The others get no Turbo at all. */
export const hasTurbo = (provider: string) => provider === "claude";

export function turboProject(store: Store, repo: string) {
  const row = store.handle.prepare("SELECT * FROM turbo_project WHERE repo=?").get(repo);
  const selected: unknown = row ? JSON.parse(String(row["scopes"])) : scopes;
  if (!Array.isArray(selected) || selected.some(id => !scopes.includes(id))) throw Error("Can't read Turbo mode settings.");
  return {
    enabled: row?.["state"] === "on", selected: selected as Scope[], version: Number(row?.["version"] ?? 0),
    pausedBy: row?.["paused_by"] == null ? null : String(row["paused_by"]),
    pausedAt: row?.["paused_at"] == null ? null : String(row["paused_at"]),
    changed: row ? { by: String(row["updated_by"]), at: String(row["updated_at"]) } : null,
  };
}
export function turboSettings(store: Store, repo: string, canChange: boolean) {
  const { selected, ...project } = turboProject(store, repo);
  return { ...project, canChange, scopes: scopes.map(id => ({ id, label: scopeLabels[id], enabled: selected.includes(id) })) };
}
type Result = { ok: true; said: string } | { ok: false; status: number; error: string };
const fail = (error: string, status = 409): Result => ({ ok: false, status, error });
export function changeTurbo(store: Store, repo: string, actor: string, now: Date,
  change: { action: "pause" | "resume"; version?: number } | { action: "on" | "off" | "scopes"; version: number; selected: string[]; proved: boolean }): Result {
  return store.transact(() => {
    const before = turboProject(store, repo), at = now.toISOString();
    let { enabled, pausedBy, pausedAt, selected } = before;
    if (change.version !== undefined && before.version !== change.version) return fail("Turbo mode changed. Reload and try again.");
    if ("selected" in change) {
      if (change.action === "scopes" && !enabled) return fail("Turbo mode is off.");
      enabled = change.action !== "off";
      if (enabled) {
        selected = scopes.filter(id => change.selected.includes(id));
        if (selected.length !== change.selected.length) return fail("Choose valid Turbo mode scopes.", 400);
      }
      if (!change.proved && (enabled !== before.enabled || selected.some(id => !before.selected.includes(id))))
        return fail("Enter your Toolroll password to change Turbo mode.", 403);
      if (enabled && !before.enabled) pausedAt = pausedBy = null;
    } else {
      if (!enabled) return fail("Turbo mode is off.");
      if ((pausedBy !== null) === (change.action === "pause")) return fail("Turbo mode changed. Reload and try again.");
      pausedBy = change.action === "pause" ? actor : null;
      pausedAt = pausedBy === null ? null : at;
    }
    const version = before.version + 1;
    store.handle.prepare(`INSERT INTO turbo_project(repo,state,scopes,paused_by,paused_at,version,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(repo) DO UPDATE SET state=excluded.state, scopes=excluded.scopes,
      paused_by=excluded.paused_by, paused_at=excluded.paused_at, version=excluded.version, updated_by=excluded.updated_by, updated_at=excluded.updated_at`)
      .run(repo, enabled ? "on" : "off", JSON.stringify(selected), pausedBy, pausedAt, version, actor, at);
    store.recordAction({ actor, repo, at, taskId: null, runId: null, source: "policy", action: "Turbo mode", outcome: change.action,
      detail: JSON.stringify({ version, enabled, selected, pausedBy }) });
    return { ok: true, said: !enabled ? "Turbo mode is off. Running Turbo chats now ask before each step." :
      !before.enabled ? "Turbo mode starts with the next message." :
      change.action === "pause" ? "Turbo mode paused." : change.action === "resume" ? "Turbo mode resumed." : "Saved." };
  });
}

export const stepDigest = (tool: string, input: unknown) => createHash("sha256").update(JSON.stringify([tool,input])).digest("hex");
const key = (id: number) => `turbo:${id}`;
export const expired = (at: string, now: Date) => now.getTime() - Date.parse(at) >= 4 * 3600_000;
type Turn = { turnId: string; threadId: string; repo: string; person: string };
export function recordStep(store: Store, t: Turn, toolUse: string, tool: string, input: unknown,
  paths: Omit<Context,"scopes"|"paused">, now: Date, recheck?: number) {
  const digest = stepDigest(tool, input);
  const shown = stepDetail(tool, input);
  // Directory walks must not tie up the writer. Bind their verdict to the
  // exact settings version and re-read that version under the write lock.
  const snapshot = turboProject(store,t.repo);
  const checked = classifyStep(tool,input,{...paths,scopes:snapshot.selected,paused:!!snapshot.pausedBy});
  return store.transact(() => {
    const db = store.handle;
    if (!db.prepare("SELECT 1 FROM direct_chat_turn WHERE id=? AND thread_id=? AND status='running' AND stop_requested_at IS NULL").get(t.turnId,t.threadId))
      throw Error("The chat stopped.");
    const project = turboProject(store, t.repo);
    const verdict = snapshot.version === project.version && (project.enabled || checked.verdict === "ask") ? checked : {
      verdict:"ask" as const, reason:project.enabled ? "Turbo mode changed. Review this step." : "Turbo mode is off.", summary:checked.summary,
    };
    if (recheck !== undefined) {
      const row = db.prepare("SELECT created_at FROM turbo_step WHERE id=? AND turn_id=? AND tool_use_id=? AND input_digest=? AND state='auto'")
        .get(recheck,t.turnId,toolUse,digest);
      if (!row) return {id:recheck,digest,state:"denied",at:now.toISOString()};
      if (verdict.verdict === "auto") return {id:recheck,digest,state:"auto",at:String(row["created_at"])};
      // The original permission is immutable. Reserve this namespace for
      // a separate human decision when that permission no longer applies.
      toolUse = "turbo:recheck:" + recheck;
    }
    const state = verdict.verdict === "ask" ? "pending" : "auto";
    const at = now.toISOString();
    const id = Number(db.prepare(`INSERT INTO turbo_step(repo,thread_id,turn_id,tool_use_id,input_digest,scope,verdict,reason,summary,detail,hidden,state,created_at,decided_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(t.repo,t.threadId,t.turnId,toolUse,digest,verdict.verdict === "auto" ? verdict.scope : null,
        verdict.verdict,verdict.verdict === "ask" ? verdict.reason : null,verdict.summary,shown.detail,Number(shown.hidden),state,at,state === "auto" ? at : null).lastInsertRowid);
    if (state === "pending") {
      const title = String(db.prepare("SELECT title FROM direct_chat_thread WHERE id=?").get(t.threadId)?.["title"] ?? "").trim();
      const body = !title || privateValue(title) ? "A Direct Chat needs your permission." : title;
      store.enqueueNotification({ dedupeKey: key(id), kind: "direct-chat-step", subject: "Allow this step?", body,
        pushClass: "attention", link: `/direct-chats/${t.threadId}`, source: { project: t.repo }, recipient: t.person }, now);
    }
    db.prepare("UPDATE direct_chat_thread SET updated_at=? WHERE id=?").run(at,t.threadId);
    return { id, digest, state, at };
  });
}

export function settleStep(store: Store, id: number, state: "expired" | "withdrawn", now: Date) {
  store.transact(() => {
    const wrote = store.handle.prepare("UPDATE turbo_step SET state=?,decided_at=? WHERE id=? AND state='pending'").run(state,now.toISOString(),id);
    if (wrote.changes) store.resolveEpisode(key(id), now);
  });
}
export function withdrawSteps(store: Store, turn: string, now: Date) {
  for (;;) {
    const rows = store.handle.prepare("SELECT id FROM turbo_step WHERE turn_id=? AND state='pending' LIMIT 50").all(turn);
    for (const row of rows) settleStep(store, Number(row["id"]), "withdrawn", now);
    if (rows.length < 50) return;
  }
}

// Both transports re-admit the live person and the thread in this same write transaction.
export function decideStep(store: Store, threadId: string, actor: string, id: number, digest: string, decision: string, now: Date): Result {
  return store.transact(() => {
    if (decision !== "allow" && decision !== "deny") return fail("Choose Allow once or Don’t allow.", 400);
    const row = store.handle.prepare(`SELECT s.*,t.status,t.stop_requested_at FROM turbo_step s
      JOIN direct_chat_thread h ON h.id=s.thread_id AND h.repo=s.repo AND h.owner=? AND h.archived_at IS NULL
      JOIN direct_chat_turn t ON t.id=s.turn_id AND t.thread_id=h.id WHERE s.id=? AND s.thread_id=?`).get(actor,id,threadId);
    if (!row) return fail("Step not found.",404);
    if (row["input_digest"] !== digest) return fail("This step changed. Open the latest request.");
    if (row["state"] !== "pending") return fail(row["decided_by"] ? `${row["decided_by"]} already answered.` : "This step is no longer waiting.");
    if (expired(String(row["created_at"]),now)) { settleStep(store,id,"expired",now); return fail("This request expired."); }
    if (row["status"] !== "running" || row["stop_requested_at"] !== null) return fail("This step is no longer waiting.");
    if (decision === "allow" && row["hidden"]) return fail("Toolroll can’t show the full input. Only Don’t allow is available.");
    const state = decision === "allow" ? "allowed" : "denied", at = now.toISOString();
    const wrote = store.handle.prepare("UPDATE turbo_step SET state=?,decided_by=?,decided_at=? WHERE id=? AND state='pending' AND input_digest=?")
      .run(state,actor,at,id,digest);
    if (!wrote.changes) return fail("This step is no longer waiting.");
    store.resolveEpisode(key(id),now);
    store.recordAction({ actor,repo:String(row["repo"]),at,taskId:null,runId:null,source:"policy",action:"Direct Chat step",outcome:state,
      detail:JSON.stringify({ threadId,id,digest }) });
    store.handle.prepare("UPDATE direct_chat_thread SET updated_at=? WHERE id=?").run(at,threadId);
    return { ok:true,said:decision === "allow" ? "Allowed once." : "Denied." };
  });
}

type Thread = { id: string; repo: string; provider: string };
export function guardrails(store: Store, thread: Thread, label: string) {
  const p = turboProject(store,thread.repo);
  const covered = hasTurbo(thread.provider);
  const channel = covered ? store.handle.prepare(`SELECT c.value FROM direct_chat_turn t
    JOIN service_cursor c ON c.key='turbo-turn:' || t.id WHERE t.thread_id=? AND t.status='running' LIMIT 1`).get(thread.id)?.["value"] : undefined;
  const governed = covered && channel !== 0;
  const pending = store.handle.prepare(`SELECT id,input_digest,summary,reason,detail,hidden,created_at FROM turbo_step
    WHERE thread_id=? AND state='pending' ORDER BY id LIMIT 10`).all(thread.id).map(r => ({
      id:Number(r["id"]),digest:String(r["input_digest"]),title:String(r["summary"]),reason:String(r["reason"]),
      detail:String(r["detail"]),hidden:!!r["hidden"],askedAt:String(r["created_at"]),
    }));
  if (!p.enabled && !pending.length && channel !== 1) return null;
  // An open channel still takes answers when switched off. Clients hide an "off" channel.
  const paused = !p.enabled || p.pausedBy !== null;
  return { state: paused ? "paused" as const : "on" as const, governed,
    scopes:(p.enabled && governed ? p.selected : []).map(id => ({ id,label:scopeLabels[id] })),
    line:!covered ? label + " runs without asking" : !governed ? "Turbo starts next message" :
      !p.enabled ? "Turbo mode off" : paused ? "Turbo mode paused" : "Turbo mode on",
    note:!covered ? "Turbo mode covers Claude chats only for now." : !governed ? "Claude is using its usual permissions for this reply." :
      !p.enabled ? "Claude asks before each step for the rest of this reply." : null,
    canPause:governed && !paused,canResume:governed && p.enabled && paused,pending,
    autoCount:Number(store.handle.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM turbo_step WHERE thread_id=? AND state='auto' LIMIT 1000)").get(thread.id)?.["n"]) };
}
export function stepHistory(store: Store, thread: string, before: number) {
  const rows = store.handle.prepare(`SELECT id,summary,scope,state,decided_by,created_at,decided_at FROM turbo_step
    WHERE thread_id=? AND id<? ORDER BY id DESC LIMIT 51`).all(thread,before);
  const steps = rows.slice(0,50).map(r => ({ id:Number(r["id"]),summary:String(r["summary"]),scopeLabel:scopeLabels[r["scope"] as Scope] ?? null,
    outcome:String(r["state"]),by:r["decided_by"] == null ? null : String(r["decided_by"]),at:String(r["decided_at"] ?? r["created_at"]) }));
  return { steps,next:rows.length > 50 ? steps.at(-1)!.id : null };
}
