/**
 * Interactive permission/question cards and durable two-store answer state machine for `agent-thread`.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, constants as fsConstants, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";
import { FLEXIBLE_LEVELS, FLEXIBLE_UNAVAILABLE, flexibleAvailable, flexibleDelegationAtUse, flexibleTurn, isFlexibleLevel, type FlexibleClock } from "./guards.js";
import { sqliteRuntime } from "../sqlite-runtime.js";
import type { Store } from "../store.js";
import { platformAcl, type AclVerdict } from "../trusted-path.js";
import { flexibleLaunch } from "./custody.js";

export type FlexibleAnswerState = "pending" | "decided" | "sending" | "sent" | "delivered" | "not-sent" | "uncertain" | "withdrawn";
export type FlexibleRequestKind = "permission" | "question";
export type FlexibleDecision = "accept" | "decline" | "cancel" | "answer";
export const FLEXIBLE_ANSWER_ACK_MS = 120_000;
export const FLEXIBLE_ANSWER_WRITE_MS = 10_000;
const MAX_ANSWER_BYTES = 1_048_576;
export const FLEXIBLE_ANSWER_RULES = Object.freeze({ "no-channel": "decline", lowered: "cancel" } as const);
export type FlexibleAnswerRule = keyof typeof FLEXIBLE_ANSWER_RULES;
type FlexibleAnswerReason =
  | "not-available" | "invalid-request" | "request-unknown" | "not-a-person" | "token-mismatch" | "already-answered" | "card-changed"
  | "not-owner" | "stale-generation" | "authority-changed" | "thread-changed" | "turn-changed" | "connection-changed"
  | "stores-disagree" | "too-late" | "not-sent" | "uncertain" | "catalog-unsafe" | "scope-unshown";
export type FlexibleAnswerRefusal = { ok: false; reason: FlexibleAnswerReason; message: string; state?: FlexibleAnswerState };

const WORDS: Readonly<Record<FlexibleAnswerReason, string>> = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE, "invalid-request": "That answer isn't one Toolroll can read. Nothing was sent.",
  "request-unknown": "There's no such request.", "not-a-person": "Only a person can answer an agent's request. Nothing was sent.",
  "token-mismatch": "This card isn't the one Toolroll made for this request. Nothing was sent.",
  "already-answered": "This request isn't waiting for an answer any more. Nothing was sent.",
  "card-changed": "The request changed since you saw it. Look at it again before answering. Nothing was sent.",
  "not-owner": "Only the person whose turn this is can answer it. Nothing was sent.",
  "stale-generation": "Your account changed since this started. Sign in again. Nothing was sent.",
  "authority-changed": "You can no longer answer for this thread (its Flexible terms or your access changed). Nothing was sent.",
  "thread-changed": "This thread isn't running any more. Nothing was sent.",
  "turn-changed": "The agent's turn ended or changed. Nothing was sent; if it asks again, you'll get a new card.",
  "connection-changed": "The agent that asked has stopped or restarted. Nothing was sent; if it asks again, you'll get a new card.",
  "stores-disagree": "Toolroll's records of this answer don't agree, so it wasn't sent.", "too-late": "Your answer was already sent, so it can't be cancelled.",
  "not-sent": "Your answer wasn't sent.", "uncertain": "We couldn't confirm the agent got your answer. Check its activity. If it asks again, you'll get a new card.",
  "catalog-unsafe": "Toolroll's record of agents' requests isn't where, or what, Toolroll made it, so it wasn't opened.",
  "scope-unshown": "This request couldn't be shown in full, so it can't be allowed. You can deny it. Nothing was sent.",
});
const refuse = (reason: FlexibleAnswerReason, state?: FlexibleAnswerState, message: string = WORDS[reason]): FlexibleAnswerRefusal =>
  state === undefined ? { ok: false, reason, message } : { ok: false, reason, message, state };

export type FlexibleSendResult = { written: number | null; complete: boolean };
export type FlexibleAnswerConnection = { id: string; frame: (requestRef: string, answer: FlexibleAnswerPayload) => Uint8Array; send: (bytes: Uint8Array, limits: { deadlineMs: number; signal: AbortSignal }) => Promise<FlexibleSendResult>; ready?: () => Promise<void> };
export function streamAnswerSender(stream: Writable): FlexibleAnswerConnection["send"] | FlexibleAnswerRefusal {
  return (bytes, { deadlineMs, signal }) => new Promise<FlexibleSendResult>(resolve => {
    if (stream.destroyed || !stream.writable || signal.aborted) { resolve({ written: 0, complete: false }); return; }
    let settled = false;
    const finish = (result: FlexibleSendResult) => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener("abort", onAbort); resolve(result); };
    const onAbort = () => finish({ written: null, complete: false }), timer = setTimeout(onAbort, deadlineMs);
    signal.addEventListener("abort", onAbort, { once: true });
    try { stream.write(bytes, err => finish(err == null ? { written: bytes.length, complete: true } : { written: null, complete: false })); } catch { finish({ written: null, complete: false }); }
  });
}
export type FlexibleAnswerPayload = { decision: "accept" | "decline" | "cancel" } | { answers: Record<string, { answers: string[] }> };

const CATALOG_SCHEMA = `CREATE TABLE IF NOT EXISTS thread_request (
  id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'), thread TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'), turn TEXT NOT NULL CHECK (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*'),
  connection_id TEXT NOT NULL CHECK (length(connection_id) = 32 AND connection_id NOT GLOB '*[^0-9a-f]*'), holder TEXT NOT NULL CHECK (length(holder) BETWEEN 1 AND 128), owner TEXT NOT NULL CHECK (length(owner) BETWEEN 1 AND 200), owner_generation INTEGER NOT NULL,
  request_ref TEXT NOT NULL CHECK (length(request_ref) BETWEEN 1 AND 200), kind TEXT NOT NULL CHECK (kind IN ('permission', 'question')), card TEXT NOT NULL CHECK (json_valid(card) AND length(card) <= 65536),
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*'), correlation TEXT CHECK (correlation IS NULL OR length(correlation) BETWEEN 1 AND 200), token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK (state IN ('pending', 'decided', 'sending', 'sent', 'delivered', 'not-sent', 'uncertain', 'withdrawn')),
  decision_id TEXT CHECK (decision_id IS NULL OR (length(decision_id) = 32 AND decision_id NOT GLOB '*[^0-9a-f]*')), source TEXT CHECK (source IS NULL OR source IN ('person', 'policy')), decision TEXT CHECK (decision IS NULL OR decision IN ('accept', 'decline', 'cancel', 'answer')),
  answer TEXT CHECK (answer IS NULL OR (json_valid(answer) AND length(answer) <= 200000)), payload_digest TEXT CHECK (payload_digest IS NULL OR (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*')),
  decided_by TEXT, decided_at TEXT, created_at TEXT NOT NULL, attempt_id TEXT CHECK (attempt_id IS NULL OR (length(attempt_id) = 32 AND attempt_id NOT GLOB '*[^0-9a-f]*')), write_started_at TEXT, sent_at TEXT, ended_at TEXT, detail TEXT CHECK (detail IS NULL OR length(detail) <= 500),
  CHECK ((attempt_id IS NULL) = (write_started_at IS NULL)), CHECK (attempt_id IS NULL OR state IN ('sending', 'sent', 'delivered', 'uncertain')),
  CHECK ((decision_id IS NULL) = (source IS NULL) AND (decision_id IS NULL) = (decision IS NULL) AND (decision_id IS NULL) = (answer IS NULL) AND (decision_id IS NULL) = (payload_digest IS NULL) AND (decision_id IS NULL) = (decided_by IS NULL) AND (decision_id IS NULL) = (decided_at IS NULL)),
  CHECK (state <> 'pending' OR decision_id IS NULL), CHECK (state IN ('pending', 'withdrawn') OR decision_id IS NOT NULL), CHECK ((ended_at IS NULL) = (state IN ('pending', 'decided', 'sending', 'sent'))),
  CHECK (sent_at IS NULL OR state IN ('sent', 'delivered', 'uncertain')), CHECK (state NOT IN ('sent', 'delivered') OR sent_at IS NOT NULL), CHECK (state NOT IN ('sent', 'delivered') OR attempt_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS thread_request_ref ON thread_request (connection_id, request_ref);
CREATE INDEX IF NOT EXISTS thread_request_open ON thread_request (thread, state);
CREATE TRIGGER IF NOT EXISTS thread_request_moves BEFORE UPDATE ON thread_request
WHEN NEW.id IS NOT OLD.id OR NEW.thread IS NOT OLD.thread OR NEW.turn IS NOT OLD.turn OR NEW.connection_id IS NOT OLD.connection_id OR NEW.holder IS NOT OLD.holder OR NEW.owner IS NOT OLD.owner OR NEW.owner_generation IS NOT OLD.owner_generation OR NEW.request_ref IS NOT OLD.request_ref OR NEW.kind IS NOT OLD.kind OR NEW.card IS NOT OLD.card OR NEW.request_digest IS NOT OLD.request_digest OR NEW.correlation IS NOT OLD.correlation OR NEW.token_digest IS NOT OLD.token_digest OR NEW.created_at IS NOT OLD.created_at
  OR (OLD.decision_id IS NOT NULL AND (NEW.decision_id IS NOT OLD.decision_id OR NEW.source IS NOT OLD.source OR NEW.decision IS NOT OLD.decision OR NEW.answer IS NOT OLD.answer OR NEW.payload_digest IS NOT OLD.payload_digest OR NEW.decided_by IS NOT OLD.decided_by OR NEW.decided_at IS NOT OLD.decided_at))
  OR (OLD.sent_at IS NOT NULL AND NEW.sent_at IS NOT OLD.sent_at) OR (OLD.attempt_id IS NOT NULL AND (NEW.attempt_id IS NOT OLD.attempt_id OR NEW.write_started_at IS NOT OLD.write_started_at)) OR (OLD.attempt_id IS NULL AND NEW.attempt_id IS NOT NULL AND (OLD.state <> 'sending' OR NEW.state <> 'sending'))
  OR OLD.state IN ('delivered', 'not-sent', 'uncertain', 'withdrawn') OR (OLD.state = 'pending' AND NEW.state NOT IN ('pending', 'decided', 'withdrawn')) OR (OLD.state = 'decided' AND NEW.state NOT IN ('decided', 'sending', 'not-sent', 'uncertain')) OR (OLD.state = 'sending' AND NEW.state NOT IN ('sending', 'sent', 'not-sent', 'uncertain')) OR (OLD.state = 'sent' AND NEW.state NOT IN ('sent', 'delivered', 'uncertain'))
BEGIN SELECT RAISE(ABORT, 'a thread request is written once and its answer only moves forward'); END`;

const CATALOG_OBJECTS = Object.freeze([["table", "thread_request"], ["index", "thread_request_ref"], ["index", "thread_request_open"], ["trigger", "thread_request_moves"]] as const);
const squash = (sql: string): string => sql.replace(/\bIF NOT EXISTS\b/i, "").replace(/\s+/g, " ").replace(/;$/, "").trim();
export type FlexibleAnswerCatalog = { readonly file: string; close: () => void };
const handles = new WeakMap<FlexibleAnswerCatalog, DatabaseSync>();
const dbOf = (catalog: FlexibleAnswerCatalog): DatabaseSync => { const db = handles.get(catalog); if (db === undefined) throw new Error("not a Flexible answer catalog"); return db; };

function folderBoundaryProblem(folder: string, acl: ((path: string) => AclVerdict) | null = platformAcl()): string | null {
  const uid = process.getuid?.(); if (uid === undefined) return "who owns its folder can't be checked on this system";
  try {
    const held = lstatSync(folder);
    if (!held.isDirectory() || held.isSymbolicLink()) return "its folder isn't a folder";
    if (held.uid !== uid) return "its folder is owned by another user";
    if ((held.mode & 0o022) !== 0) return "others can change its folder (group- or world-writable)";
    const verdict = acl?.(folder); if (verdict !== undefined && !verdict.ok) return `its folder's ACL ${verdict.why}`;
    for (let last = folder, up = dirname(folder); up !== last; last = up, up = dirname(up)) {
      const dir = lstatSync(up); if (!dir.isDirectory()) return `${up} isn't a folder`;
      if (dir.uid !== uid && dir.uid !== 0) return `${up} is owned by another user`;
      if ((dir.mode & 0o022) !== 0 && (dir.mode & 0o1000) === 0) return `others can change ${up} (group- or world-writable)`;
      const above = acl?.(up); if (above !== undefined && !above.ok) return `the ACL of ${up} ${above.why}`;
    }
  } catch { return "its folder can't be checked"; }
  return null;
}
function fileProblem(path: string): string | null {
  let held; try { held = lstatSync(path); } catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "it can't be read"; }
  return held.isSymbolicLink() ? "it is a link" : !held.isFile() ? "it isn't a file" : process.getuid !== undefined && held.uid !== process.getuid() ? "it isn't this user's" : held.nlink !== 1 ? "it has another name" : null;
}
export function openFlexibleAnswerCatalog(store: Store): { ok: true; catalog: FlexibleAnswerCatalog } | FlexibleAnswerRefusal {
  const database = store.databaseFile(); if (database === null || !isAbsolute(database)) return refuse("catalog-unsafe");
  const folder = dirname(database), file = join(folder, `${basename(database)}.coding.sqlite`), unsafe = (why: string) => refuse("catalog-unsafe", undefined, `${WORDS["catalog-unsafe"]} (${why})`);
  let real: string; try { real = realpathSync(folder); } catch { return unsafe("its folder can't be read"); }
  if (real !== folder) return unsafe("its folder is reached through a link");
  try { if (dirname(realpathSync(database)) !== folder) return unsafe("it isn't in the store's own state folder"); } catch { return unsafe("the store's file can't be read"); }
  if (/(^|\/)threads\/[0-9a-f]{32}(\/|$)/.test(folder)) return unsafe("it is inside a thread's folder");
  const boundary = folderBoundaryProblem(folder); if (boundary !== null) return unsafe(boundary);
  const fromThreads = relative(join(folder, "threads"), file);
  if (fromThreads === "" || (!fromThreads.startsWith("..") && !isAbsolute(fromThreads))) return unsafe("it is inside the threads' folder");
  for (const one of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) { const p = fileProblem(one); if (p !== null) return unsafe(`${basename(one)}: ${p}`); }
  try { closeSync(openSync(file, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW, 0o600)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") return unsafe("it couldn't be made"); }
  const before = lstatSync(file);
  if (fileProblem(file) !== null || (before.mode & 0o077) !== 0) return unsafe("it isn't a private file of this user's");
  const db = new (sqliteRuntime().DatabaseSync)(file);
  try {
    const after = lstatSync(file);
    if (after.ino !== before.ino || after.dev !== before.dev || fileProblem(file) !== null) { db.close(); return unsafe("it changed while it was opened"); }
    db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;");
    for (const one of [`${file}-wal`, `${file}-shm`, `${file}-journal`]) { const p = fileProblem(one); if (p !== null) { db.close(); return unsafe(`${basename(one)}: ${p}`); } }
    db.exec(CATALOG_SCHEMA);
    const statements = CATALOG_SCHEMA.split(/;\s*\n(?=CREATE )/).map(squash).filter(Boolean);
    for (const [type, name] of CATALOG_OBJECTS) {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?").get(type, name);
      const want = statements.find(o => new RegExp(`^CREATE (?:UNIQUE )?${type.toUpperCase()} ${name}\\b`).test(o));
      if (row === undefined || want === undefined || squash(String(row["sql"])) !== want) throw new Error(`${file}: the Flexible answers ${type} ${name} has an unknown shape`);
    }
  } catch (error) { db.close(); throw error; }
  const catalog: FlexibleAnswerCatalog = { file, close: () => { handles.delete(catalog); db.close(); } };
  handles.set(catalog, db); return { ok: true, catalog };
}
type RequestRow = { id: string; thread: string; turn: string; connection: string; holder: string; owner: string; ownerGeneration: number; requestRef: string; kind: FlexibleRequestKind; card: string; requestDigest: string; correlation: string | null; tokenDigest: string; state: FlexibleAnswerState; decisionId: string | null; answer: string | null; payloadDigest: string | null; attemptId: string | null; writeStartedAt: string | null; sentAt: string | null };
type DecisionRow = { id: number; decisionId: string; thread: string; turn: string; request: string | null; source: "person" | "policy" | "provider"; by: string; byGeneration: number | null; payloadDigest: string | null; connection: string; state: Exclude<FlexibleAnswerState, "pending" | "withdrawn">; writeStartedAt: string | null; attemptId: string | null; stateAt: string };
const text = (v: unknown) => (v === null || v === undefined ? null : String(v));
function readRequest(r: Record<string, unknown> | undefined): RequestRow | null {
  if (r === undefined) return null;
  return { id: String(r["id"]), thread: String(r["thread"]), turn: String(r["turn"]), connection: String(r["connection_id"]), holder: String(r["holder"]), owner: String(r["owner"]), ownerGeneration: Number(r["owner_generation"]), requestRef: String(r["request_ref"]), kind: String(r["kind"]) as FlexibleRequestKind, card: String(r["card"]), requestDigest: String(r["request_digest"]), correlation: text(r["correlation"]), tokenDigest: String(r["token_digest"]), state: String(r["state"]) as FlexibleAnswerState, decisionId: text(r["decision_id"]), answer: text(r["answer"]), payloadDigest: text(r["payload_digest"]), attemptId: text(r["attempt_id"]), writeStartedAt: text(r["write_started_at"]), sentAt: text(r["sent_at"]) };
}
const requestOf = (c: FlexibleAnswerCatalog, id: string) => readRequest(dbOf(c).prepare("SELECT * FROM thread_request WHERE id = ?").get(id) as Record<string, unknown> | undefined);
function decisionOf(store: Store, request: string): DecisionRow | null {
  const r = store.handle.prepare("SELECT * FROM thread_decision WHERE request = ?").get(request);
  if (r === undefined) return null;
  return { id: Number(r["id"]), decisionId: String(r["decision_id"]), thread: String(r["thread"]), turn: String(r["turn"]), request: text(r["request"]), source: String(r["source"]) as DecisionRow["source"], by: String(r["by"]), byGeneration: r["by_generation"] === null ? null : Number(r["by_generation"]), payloadDigest: text(r["payload_digest"]), connection: String(r["connection_id"]), state: String(r["state"]) as DecisionRow["state"], writeStartedAt: text(r["write_started_at"]), attemptId: text(r["attempt_id"]), stateAt: String(r["state_at"]) };
}

const ID = /^[0-9a-f]{32}$/, HOLDER = /^[A-Za-z0-9._:-]{1,128}$/, REF = /^[\x21-\x7e]{1,200}$/;
const sha256 = (t: string): string => createHash("sha256").update(t, "utf8").digest("hex");
const sameDigest = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const systemClock: FlexibleClock = () => new Date();
const OPEN: ReadonlySet<FlexibleAnswerState> = new Set(["pending", "decided", "sending", "sent"]);
const attempted = new Set<string>(), attempting = new Set<string>();
const ledger = (store: Store, at: string, actor: string, source: "work" | "policy", outcome: string, row: { thread: string; turn: string; decisionId: string }, detail?: string) =>
  store.recordAction({ at, actor, repo: null, taskId: null, runId: null, source, action: "flexible answer", outcome, detail: `thread ${row.thread} · turn ${row.turn} · decision ${row.decisionId}${detail === undefined ? "" : ` · ${detail}`}` });
const boundOf = (row: RequestRow) => ({ thread: row.thread, turn: row.turn, connection: row.connection, holder: row.holder, owner: row.owner, ownerGeneration: row.ownerGeneration });

function settle(store: Store, catalog: FlexibleAnswerCatalog, request: RequestRow, decision: DecisionRow | null, to: "not-sent" | "uncertain" | "delivered", at: string, detail: string, actor = "toolroll"): void {
  const from = to === "delivered" ? ["sent"] : to === "not-sent" ? ["decided", "sending"] : ["decided", "sending", "sent"];
  const unattempted = to === "not-sent" ? " AND attempt_id IS NULL" : "";
  dbOf(catalog).prepare(`UPDATE thread_request SET state = ?, ended_at = ?, detail = ? WHERE id = ? AND state IN (${from.map(() => "?").join(", ")})${unattempted}`).run(to, at, detail.slice(0, 500), request.id, ...from);
  if (decision === null || !["decided", "sending", "sent"].includes(decision.state) || (to === "not-sent" && decision.attemptId !== null)) return;
  store.handle.prepare("UPDATE thread_decision SET state = ?, state_at = ?, detail = ? WHERE id = ?").run(to, at, detail.slice(0, 500), decision.id);
  ledger(store, at, actor, decision.source === "person" ? "work" : "policy", to, { thread: decision.thread, turn: decision.turn, decisionId: decision.decisionId }, detail);
}

function standing(store: Store, bound: { thread: string; turn: string; connection: string; holder: string; owner: string; ownerGeneration: number }, person: { name: string; generation: number } | null): FlexibleAnswerRefusal | null {
  const thread = store.handle.prepare("SELECT state FROM flexible_thread WHERE id = ?").get(bound.thread);
  if (thread === undefined || thread["state"] !== "ready") return refuse("thread-changed");
  const turn = flexibleTurn(store, bound.turn);
  if (turn === null || turn.thread !== bound.thread || turn.status !== "running" || turn.holder !== bound.holder || turn.owner !== bound.owner || turn.ownerGeneration !== bound.ownerGeneration) return refuse("turn-changed");
  const launch = flexibleLaunch(store, bound.connection);
  if (launch === null || launch.thread !== bound.thread || launch.state !== "live" || launch.holder !== bound.holder) return refuse("connection-changed");
  if (person === null) return null;
  if (person.name !== bound.owner) return refuse("not-owner");
  const account = store.accountOf(bound.owner);
  if (account === null || account.revokedAt !== null) return refuse("authority-changed");
  if (account.generation !== bound.ownerGeneration || person.generation !== bound.ownerGeneration) return refuse("stale-generation");
  const delegation = flexibleDelegationAtUse(store, { repo: turn.repo, starter: { name: turn.owner, generation: turn.ownerGeneration }, digest: turn.termsDigest, level: turn.level, freshProof: true });
  if (!delegation.ok || delegation.termsId !== turn.termsId) return refuse("authority-changed");
  const chosen = store.handle.prepare("SELECT level FROM flexible_thread_level WHERE thread = ?").get(bound.thread);
  return chosen !== undefined && isFlexibleLevel(chosen["level"]) && FLEXIBLE_LEVELS.indexOf(turn.level) > FLEXIBLE_LEVELS.indexOf(chosen["level"]) ? refuse("authority-changed") : null;
}

const RESERVED_IDS = new Set(["__proto__", "constructor", "prototype"]);
export type FlexibleRequestCard = { title: string; detail?: string; tool?: string; input?: string; complete?: boolean; questions?: { id: string; question: string; options?: { label: string }[] }[] };
function cardProblem(kind: unknown, card: unknown): string | null {
  if (kind !== "permission" && kind !== "question") return "kind";
  if (typeof card !== "object" || card === null || Array.isArray(card)) return "card";
  const c = card as Record<string, unknown>;
  if (typeof c["title"] !== "string" || c["title"].length < 1 || c["title"].length > 200) return "title";
  if (c["detail"] !== undefined && (typeof c["detail"] !== "string" || c["detail"].length > 32_000)) return "detail";
  if (c["tool"] !== undefined && (typeof c["tool"] !== "string" || !/^[\x21-\x7e]{1,100}$/.test(c["tool"]))) return "tool";
  if (c["input"] !== undefined && (typeof c["input"] !== "string" || !/^[0-9a-f]{64}$/.test(c["input"]))) return "input";
  if (c["complete"] !== undefined && typeof c["complete"] !== "boolean") return "complete";
  if (kind === "permission" && (c["tool"] === undefined || c["input"] === undefined)) return "scope";
  const questions = c["questions"];
  if (kind === "question" && (!Array.isArray(questions) || questions.length < 1)) return "questions";
  if (questions !== undefined) {
    if (!Array.isArray(questions) || questions.length > 20) return "questions";
    const ids = new Set<string>();
    for (const one of questions as unknown[]) {
      const q = one as Record<string, unknown>;
      if (typeof one !== "object" || one === null || typeof q["id"] !== "string" || !/^[\x21-\x7e]{1,100}$/.test(q["id"]) || RESERVED_IDS.has(q["id"]) || ids.has(q["id"]) || typeof q["question"] !== "string" || q["question"].length > 4000) return "questions";
      ids.add(q["id"]);
    }
  }
  return null;
}
function answerFor(kind: FlexibleRequestKind, card: string, decision: FlexibleDecision, answers: unknown): FlexibleAnswerPayload | null {
  if (kind === "permission") return decision === "accept" || decision === "decline" || decision === "cancel" ? { decision } : null;
  if (decision === "cancel" || decision === "decline") return { answers: {} };
  if (decision !== "answer" || typeof answers !== "object" || answers === null || Array.isArray(answers)) return null;
  const proto = Object.getPrototypeOf(answers);
  if (proto !== Object.prototype && proto !== null) return null;
  const questions = (JSON.parse(card) as FlexibleRequestCard).questions ?? [], given = answers as Record<string, unknown>;
  if (Object.keys(given).some(k => RESERVED_IDS.has(k) || !questions.some(q => q.id === k))) return null;
  const entries: [string, { answers: string[] }][] = [];
  for (const q of questions) {
    if (RESERVED_IDS.has(q.id) || !Object.hasOwn(given, q.id)) return null;
    const entry = given[q.id];
    if (typeof entry !== "object" || entry === null || !Object.hasOwn(entry, "answers")) return null;
    const values = (entry as { answers: unknown }).answers;
    if (!Array.isArray(values) || values.length < 1 || values.length > 10 || values.some(v => typeof v !== "string" || v.length > 16_000)) return null;
    entries.push([q.id, { answers: [...values as string[]] }]);
  }
  return { answers: Object.fromEntries(entries) };
}

export type FlexibleRequestInput = { thread: string; turn: string; connection: string; holder: string; requestRef: string; kind: FlexibleRequestKind; card: FlexibleRequestCard; correlation?: string | null; clock?: FlexibleClock };
export function recordFlexibleRequest(store: Store, catalog: FlexibleAnswerCatalog, input: FlexibleRequestInput): { ok: true; request: string; token: string; requestDigest: string } | FlexibleAnswerRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  if (![input.thread, input.turn, input.connection].every(id => typeof id === "string" && ID.test(id)) || typeof input.holder !== "string" || !HOLDER.test(input.holder)
    || typeof input.requestRef !== "string" || !REF.test(input.requestRef) || cardProblem(input.kind, input.card) !== null
    || (input.correlation != null && (typeof input.correlation !== "string" || !REF.test(input.correlation)))) return refuse("invalid-request");
  const card = JSON.stringify(input.card);
  if (card.length > 65_536) return refuse("invalid-request");
  return store.transact(() => {
    const at = (input.clock ?? systemClock)().toISOString(), turn = flexibleTurn(store, input.turn);
    if (turn === null) return refuse("turn-changed");
    const problem = standing(store, { thread: input.thread, turn: input.turn, connection: input.connection, holder: input.holder, owner: turn.owner, ownerGeneration: turn.ownerGeneration }, null);
    if (problem !== null) return problem;
    const id = randomBytes(16).toString("hex"), token = randomBytes(32).toString("hex"), requestDigest = sha256(card);
    dbOf(catalog).prepare("INSERT INTO thread_request (id, thread, turn, connection_id, holder, owner, owner_generation, request_ref, kind, card, request_digest, correlation, token_digest, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)")
      .run(id, input.thread, input.turn, input.connection, input.holder, turn.owner, turn.ownerGeneration, input.requestRef, input.kind, card, requestDigest, input.correlation ?? null, sha256(token), at);
    return { ok: true as const, request: id, token, requestDigest };
  });
}

type Decided = { ok: true; decisionId: string; state: "decided" };
function decide(store: Store, catalog: FlexibleAnswerCatalog, input: { request: string; clock?: FlexibleClock }, who: { source: "person"; name: string; generation: number; token: string; shownDigest: string; held?: () => boolean } | { source: "policy"; rule: FlexibleAnswerRule }, decision: FlexibleDecision, answers: unknown): Decided | FlexibleAnswerRefusal {
  const clock = input.clock ?? systemClock;
  const made = store.transact((): FlexibleAnswerRefusal | { decisionId: string; answer: string; payloadDigest: string; tokenDigest: string; at: string; row: RequestRow } => {
    const at = clock().toISOString(), row = requestOf(catalog, input.request);
    if (row === null) return refuse("request-unknown");
    if (who.source === "person" && !sameDigest(sha256(who.token), row.tokenDigest)) return refuse("token-mismatch");
    if (row.state !== "pending" || decisionOf(store, row.id) !== null) return refuse("already-answered", row.state);
    if (who.source === "person" && who.shownDigest !== row.requestDigest) return refuse("card-changed");
    const problem = standing(store, boundOf(row), who.source === "person" ? { name: who.name, generation: who.generation } : null);
    if (problem !== null) return problem;
    if (who.source === "person" && who.held !== undefined) { let held = false; try { held = who.held() === true; } catch { held = false; } if (!held) return refuse("authority-changed"); }
    if (decision === "accept" && row.kind === "permission" && (JSON.parse(row.card) as FlexibleRequestCard).complete !== true) return refuse("scope-unshown");
    const payload = answerFor(row.kind, row.card, decision, answers);
    if (payload === null) return refuse("invalid-request");
    const answer = JSON.stringify(payload), payloadDigest = sha256(answer), decisionId = randomBytes(16).toString("hex"), by = who.source === "person" ? who.name : "toolroll";
    store.handle.prepare("INSERT INTO thread_decision (decision_id, thread, turn, request, request_ref, source, rule, decision, request_digest, payload_digest, connection_id, state, at, by, by_generation, state_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'decided', ?, ?, ?, ?)")
      .run(decisionId, row.thread, row.turn, row.id, row.requestRef, who.source, who.source === "policy" ? who.rule : null, decision, row.requestDigest, payloadDigest, row.connection, at, by, who.source === "person" ? who.generation : null, at);
    ledger(store, at, by, who.source === "person" ? "work" : "policy", "intended", { thread: row.thread, turn: row.turn, decisionId }, `${decision} · request ${row.id}${who.source === "policy" ? ` · rule ${who.rule}` : ""}`);
    return { decisionId, answer, payloadDigest, tokenDigest: row.tokenDigest, at, row };
  });
  if ("ok" in made) return made;
  const swapped = dbOf(catalog).prepare("UPDATE thread_request SET state = 'decided', decision_id = ?, source = ?, decision = ?, answer = ?, payload_digest = ?, decided_by = ?, decided_at = ? WHERE id = ? AND state = 'pending' AND token_digest = ?")
    .run(made.decisionId, who.source, decision, made.answer, made.payloadDigest, who.source === "person" ? who.name : "toolroll", made.at, made.row.id, made.tokenDigest);
  if (Number(swapped.changes) !== 1) { store.transact(() => settle(store, catalog, made.row, decisionOf(store, made.row.id), "not-sent", clock().toISOString(), "the request moved before the answer was recorded")); return refuse("already-answered", "not-sent"); }
  return { ok: true, decisionId: made.decisionId, state: "decided" };
}

export function decideFlexibleAnswer(store: Store, catalog: FlexibleAnswerCatalog, input: { request: string; token: string; shownDigest: string; by: { kind: "person"; name: string; generation: number }; decision: FlexibleDecision; answers?: unknown; clock?: FlexibleClock; held?: () => boolean }): Decided | FlexibleAnswerRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  if (input.by?.kind !== "person") return refuse("not-a-person");
  if (typeof input.request !== "string" || !ID.test(input.request) || typeof input.token !== "string" || !/^[0-9a-f]{64}$/.test(input.token)
    || typeof input.shownDigest !== "string" || typeof input.by.name !== "string" || !Number.isSafeInteger(input.by.generation)
    || !["accept", "decline", "cancel", "answer"].includes(input.decision) || (input.held !== undefined && typeof input.held !== "function")) return refuse("invalid-request");
  return decide(store, catalog, input, { source: "person", name: input.by.name, generation: input.by.generation, token: input.token, shownDigest: input.shownDigest, ...(input.held === undefined ? {} : { held: input.held }) }, input.decision, input.answers);
}
export function decideFlexibleAnswerByPolicy(store: Store, catalog: FlexibleAnswerCatalog, input: { request: string; rule: FlexibleAnswerRule; clock?: FlexibleClock }): Decided | FlexibleAnswerRefusal {
  if (typeof input.request !== "string" || !ID.test(input.request) || !Object.hasOwn(FLEXIBLE_ANSWER_RULES, input.rule)) return refuse("invalid-request");
  return decide(store, catalog, input, { source: "policy", rule: input.rule }, FLEXIBLE_ANSWER_RULES[input.rule], undefined);
}

function agreeing(store: Store, catalog: FlexibleAnswerCatalog, request: string): { row: RequestRow; decision: DecisionRow } | { row: RequestRow | null; decision: DecisionRow | null; problem: true } {
  const row = requestOf(catalog, request), decision = row === null ? null : decisionOf(store, row.id);
  if (row === null || decision === null || row.decisionId === null || row.answer === null || row.payloadDigest === null || decision.payloadDigest === null) return { row, decision, problem: true };
  const agree = row.decisionId === decision.decisionId && sameDigest(sha256(row.answer), decision.payloadDigest) && sameDigest(row.payloadDigest, decision.payloadDigest)
    && row.connection === decision.connection && row.turn === decision.turn && row.thread === decision.thread;
  return agree ? { row, decision } : { row, decision, problem: true };
}

export async function sendFlexibleAnswer(store: Store, catalog: FlexibleAnswerCatalog, input: { request: string; connection: FlexibleAnswerConnection; holder: string; clock?: FlexibleClock; writeMs?: number; held?: () => boolean }): Promise<{ ok: true; state: "sent"; decisionId: string } | FlexibleAnswerRefusal> {
  if (!flexibleAvailable(store)) return refuse("not-available");
  if (typeof input.request !== "string" || !ID.test(input.request) || typeof input.holder !== "string" || !HOLDER.test(input.holder)
    || typeof input.connection?.id !== "string" || typeof input.connection.frame !== "function" || typeof input.connection.send !== "function"
    || (input.writeMs !== undefined && (!Number.isSafeInteger(input.writeMs) || input.writeMs < 1 || input.writeMs > 60_000)) || (input.held !== undefined && typeof input.held !== "function")) return refuse("invalid-request");
  const clock = input.clock ?? systemClock, connection = input.connection, writeMs = input.writeMs ?? FLEXIBLE_ANSWER_WRITE_MS;
  const blocked = (row: RequestRow, decision: DecisionRow): FlexibleAnswerRefusal | null => {
    if (connection.id !== row.connection || input.holder !== row.holder) return refuse("connection-changed");
    const problem = standing(store, boundOf(row), decision.source === "person" ? { name: decision.by, generation: decision.byGeneration ?? -1 } : null);
    if (problem !== null) return problem;
    let held = true;
    try { held = input.held === undefined || input.held() === true; } catch { held = false; }
    return held ? null : refuse("authority-changed");
  };
  const queued = store.transact((): FlexibleAnswerRefusal | { decisionId: string } => {
    const at = clock().toISOString(), both = agreeing(store, catalog, input.request);
    if (both.row === null) return refuse("request-unknown");
    if (both.decision === null || both.row.state !== "decided" || both.decision.state !== "decided") return refuse("already-answered", both.decision?.state ?? both.row.state);
    if ("problem" in both) { settle(store, catalog, both.row, both.decision, "not-sent", at, "the two records of this answer disagree"); return refuse("stores-disagree", "not-sent"); }
    const problem = blocked(both.row, both.decision);
    if (problem !== null) { settle(store, catalog, both.row, both.decision, "not-sent", at, problem.message); return { ...problem, state: "not-sent" }; }
    if (Number(dbOf(catalog).prepare("UPDATE thread_request SET state = 'sending' WHERE id = ? AND state = 'decided' AND decision_id = ?").run(both.row.id, both.decision.decisionId).changes) !== 1) return refuse("stores-disagree");
    store.handle.prepare("UPDATE thread_decision SET state = 'sending', state_at = ? WHERE id = ? AND state = 'decided'").run(at, both.decision.id);
    return { decisionId: both.decision.decisionId };
  });
  if ("ok" in queued) return queued;
  let readyFailed = false;
  try { await connection.ready?.(); } catch { readyFailed = true; }
  let attempt: FlexibleAnswerRefusal | { attempt: { attemptId: string; bytes: Uint8Array; requestId: string } };
  try {
    attempt = store.transact((): typeof attempt => {
      const at = clock().toISOString(), both = agreeing(store, catalog, input.request);
      if (both.row === null || both.decision === null) return refuse("stores-disagree");
      if (both.decision.state !== "sending" || both.decision.attemptId !== null || both.row.attemptId !== null || attempted.has(both.decision.decisionId)) {
        return refuse(both.decision.state === "not-sent" ? "not-sent" : "already-answered", both.decision.state);
      }
      if ("problem" in both || both.row.state !== "sending") { settle(store, catalog, both.row, both.decision, "not-sent", at, "the two records of this answer disagree"); return refuse("stores-disagree", "not-sent"); }
      const problem = readyFailed ? refuse("connection-changed") : blocked(both.row, both.decision);
      if (problem !== null) { settle(store, catalog, both.row, both.decision, "not-sent", at, problem.message); return { ...problem, state: "not-sent" as const }; }
      const { row, decision } = both;
      let bytes: unknown;
      try { bytes = connection.frame(row.requestRef, JSON.parse(row.answer!) as FlexibleAnswerPayload); } catch { bytes = null; }
      if (!(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > MAX_ANSWER_BYTES) { settle(store, catalog, row, decision, "not-sent", at, "the answer couldn't be put in the agent's form"); return refuse("not-sent", "not-sent"); }
      const attemptId = randomBytes(16).toString("hex");
      if (Number(dbOf(catalog).prepare("UPDATE thread_request SET attempt_id = ?, write_started_at = ? WHERE id = ? AND state = 'sending' AND attempt_id IS NULL AND decision_id = ?").run(attemptId, at, row.id, decision.decisionId).changes) !== 1) return refuse("stores-disagree");
      attempted.add(decision.decisionId);
      store.handle.prepare("UPDATE thread_decision SET attempt_id = ?, write_started_at = ? WHERE id = ? AND state = 'sending' AND attempt_id IS NULL").run(attemptId, at, decision.id);
      ledger(store, at, decision.source === "person" ? decision.by : "toolroll", decision.source === "person" ? "work" : "policy", "attempt", { thread: row.thread, turn: row.turn, decisionId: decision.decisionId }, `attempt ${attemptId} · marked in the coding catalog first, then here`);
      return { attempt: { attemptId, bytes, requestId: row.id } };
    });
  } catch { markUncertain(store, catalog, input.request, clock, "the answer's attempt couldn't be recorded in both stores"); return refuse("uncertain", "uncertain"); }
  if (!("attempt" in attempt)) return attempt;
  const { attemptId, bytes } = attempt.attempt, decisionId = queued.decisionId;
  attempting.add(decisionId);
  let result: FlexibleSendResult;
  try { result = await boundedSend(connection, bytes, writeMs); } finally { attempting.delete(decisionId); }
  const outcome = result.complete && result.written === bytes.length ? "sent" : "uncertain";
  try {
    const recorded = store.transact(() => {
      const at = clock().toISOString(), row = requestOf(catalog, input.request), decision = decisionOf(store, input.request);
      if (row === null || decision === null || decision.attemptId !== attemptId || decision.state !== "sending" || row.attemptId !== attemptId || row.state !== "sending") return false;
      const moved = outcome === "sent"
        ? dbOf(catalog).prepare("UPDATE thread_request SET state = 'sent', sent_at = ? WHERE id = ? AND attempt_id = ? AND state = 'sending'").run(at, row.id, attemptId)
        : dbOf(catalog).prepare("UPDATE thread_request SET state = 'uncertain', ended_at = ?, detail = ? WHERE id = ? AND attempt_id = ? AND state = 'sending'").run(at, "the send didn't finish", row.id, attemptId);
      if (Number(moved.changes) !== 1) return false;
      store.handle.prepare("UPDATE thread_decision SET state = ?, state_at = ?, detail = ? WHERE id = ? AND attempt_id = ? AND state = 'sending'").run(outcome, at, outcome === "sent" ? null : result.written === null ? "the send didn't finish in time" : `${result.written} of ${bytes.length} bytes were handed over`, decision.id, attemptId);
      ledger(store, at, decision.source === "person" ? decision.by : "toolroll", decision.source === "person" ? "work" : "policy", outcome, { thread: row.thread, turn: row.turn, decisionId: decision.decisionId });
      return true;
    });
    if (!recorded) { markUncertain(store, catalog, input.request, clock, "the answer's attempt changed while it was sent"); return refuse("uncertain", "uncertain"); }
  } catch { markUncertain(store, catalog, input.request, clock, "the send's outcome couldn't be recorded"); return refuse("uncertain", "uncertain"); }
  return outcome === "sent" ? { ok: true, state: "sent", decisionId } : refuse("uncertain", "uncertain");
}

async function boundedSend(connection: FlexibleAnswerConnection, bytes: Uint8Array, writeMs: number): Promise<FlexibleSendResult> {
  const unknown: FlexibleSendResult = { written: null, complete: false }, controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<FlexibleSendResult>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(unknown); }, writeMs); });
  const valid = (r: unknown): r is FlexibleSendResult => typeof r === "object" && r !== null && typeof (r as FlexibleSendResult).complete === "boolean" && ((r as FlexibleSendResult).written === null || (Number.isSafeInteger((r as FlexibleSendResult).written) && (r as FlexibleSendResult).written! >= 0));
  try { return await Promise.race([Promise.resolve().then(() => connection.send(bytes, { deadlineMs: writeMs, signal: controller.signal })).then(r => valid(r) ? r : unknown, () => unknown), late]); }
  finally { clearTimeout(timer); }
}
function markUncertain(store: Store, catalog: FlexibleAnswerCatalog, request: string, clock: FlexibleClock, detail: string): void {
  try { store.transact(() => { const row = requestOf(catalog, request); if (row !== null) settle(store, catalog, row, decisionOf(store, request), "uncertain", clock().toISOString(), detail); }); } catch { /* reconcilers settle it */ }
}
const stoppable = (d: DecisionRow | null, r: RequestRow | null): boolean =>
  d !== null && r !== null && (d.state === "decided" || d.state === "sending") && (r.state === "decided" || r.state === "sending") && d.attemptId === null && r.attemptId === null && !attempted.has(d.decisionId);

export function cancelFlexibleAnswer(store: Store, catalog: FlexibleAnswerCatalog, input: { request: string; by: { kind: "person"; name: string; generation: number }; clock?: FlexibleClock }): { ok: true; state: "not-sent" } | FlexibleAnswerRefusal {
  if (input.by?.kind !== "person") return refuse("not-a-person");
  if (typeof input.request !== "string" || !ID.test(input.request) || typeof input.by.name !== "string" || !Number.isSafeInteger(input.by.generation)) return refuse("invalid-request");
  return store.transact(() => {
    const at = (input.clock ?? systemClock)().toISOString(), row = requestOf(catalog, input.request);
    if (row === null) return refuse("request-unknown");
    if (input.by.name !== row.owner) return refuse("not-owner");
    const account = store.accountOf(row.owner);
    if (account === null || account.revokedAt !== null || account.generation !== input.by.generation || input.by.generation !== row.ownerGeneration) return refuse("stale-generation");
    const decision = decisionOf(store, row.id);
    if (!stoppable(decision, row)) return refuse(decision === null ? "already-answered" : "too-late", decision?.state ?? row.state);
    settle(store, catalog, row, decision, "not-sent", at, `cancelled by ${input.by.name}`, input.by.name);
    return { ok: true as const, state: "not-sent" as const };
  });
}

export function revokeFlexibleAnswers(store: Store, catalog: FlexibleAnswerCatalog, input: { thread: string; turn?: string; connection?: string; reason: string; clock?: FlexibleClock }): { ok: true; withdrawn: number; notSent: number } | FlexibleAnswerRefusal {
  if (![input.thread, ...(input.turn === undefined ? [] : [input.turn]), ...(input.connection === undefined ? [] : [input.connection])].every(id => typeof id === "string" && ID.test(id)) || typeof input.reason !== "string" || input.reason.length < 1 || input.reason.length > 200) return refuse("invalid-request");
  return store.transact(() => {
    const at = (input.clock ?? systemClock)().toISOString();
    let withdrawn = 0, notSent = 0;
    const rows = dbOf(catalog).prepare("SELECT * FROM thread_request WHERE thread = ? AND state IN ('pending', 'decided', 'sending')").all(input.thread)
      .map(o => readRequest(o as Record<string, unknown>)!).filter(o => (input.turn === undefined || o.turn === input.turn) && (input.connection === undefined || o.connection === input.connection));
    for (const row of rows) {
      const decision = decisionOf(store, row.id);
      if (row.state === "pending") {
        dbOf(catalog).prepare("UPDATE thread_request SET state = 'withdrawn', ended_at = ?, detail = ? WHERE id = ? AND state = 'pending'").run(at, input.reason, row.id);
        withdrawn++;
        if (decision !== null) settle(store, catalog, row, decision, "not-sent", at, input.reason);
      } else if (stoppable(decision, row)) { settle(store, catalog, row, decision, "not-sent", at, input.reason); notSent++; }
    }
    return { ok: true as const, withdrawn, notSent };
  });
}

const deliverIfSent = (store: Store, catalog: FlexibleAnswerCatalog, row: RequestRow | null, at: string, detail: string): boolean => {
  if (row === null || row.state !== "sent") return false;
  const decision = decisionOf(store, row.id);
  if (decision === null || decision.state !== "sent" || decision.decisionId !== row.decisionId) return false;
  settle(store, catalog, row, decision, "delivered", at, detail); return true;
};
export function ackFlexibleAnswer(store: Store, catalog: FlexibleAnswerCatalog, input: { connection: string; requestRef: string; clock?: FlexibleClock }): { ok: true; delivered: boolean } | FlexibleAnswerRefusal {
  if (typeof input.connection !== "string" || !ID.test(input.connection) || typeof input.requestRef !== "string" || !REF.test(input.requestRef)) return refuse("invalid-request");
  return store.transact(() => ({ ok: true as const, delivered: deliverIfSent(store, catalog, readRequest(dbOf(catalog).prepare("SELECT * FROM thread_request WHERE connection_id = ? AND request_ref = ?").get(input.connection, input.requestRef) as Record<string, unknown> | undefined), (input.clock ?? systemClock)().toISOString(), "the agent acknowledged it") }));
}
export function noteFlexibleToolActivity(store: Store, catalog: FlexibleAnswerCatalog, input: { connection: string; turn: string; correlation: string; clock?: FlexibleClock }): { ok: true; delivered: string | null; matched: number } | FlexibleAnswerRefusal {
  if (![input.connection, input.turn].every(id => typeof id === "string" && ID.test(id)) || typeof input.correlation !== "string" || !REF.test(input.correlation)) return refuse("invalid-request");
  return store.transact(() => {
    const open = dbOf(catalog).prepare("SELECT * FROM thread_request WHERE connection_id = ? AND turn = ? AND correlation = ?").all(input.connection, input.turn, input.correlation).map(o => readRequest(o as Record<string, unknown>)!);
    return { ok: true as const, delivered: open.length === 1 && deliverIfSent(store, catalog, open[0]!, (input.clock ?? systemClock)().toISOString(), "the agent's next tool activity matched it") ? open[0]!.id : null, matched: open.length };
  });
}

export function expireFlexibleAnswers(store: Store, catalog: FlexibleAnswerCatalog, input: { clock?: FlexibleClock; ackMs?: number; writeMs?: number } = {}): { ok: true; uncertain: number } | FlexibleAnswerRefusal {
  const ackMs = input.ackMs ?? FLEXIBLE_ANSWER_ACK_MS, writeMs = input.writeMs ?? FLEXIBLE_ANSWER_WRITE_MS;
  if (!Number.isSafeInteger(ackMs) || ackMs < 0 || !Number.isSafeInteger(writeMs) || writeMs < 0) return refuse("invalid-request");
  return store.transact(() => {
    const now = (input.clock ?? systemClock)(), at = now.toISOString();
    const within = (since: string | null | undefined, limit: number) => { const t = Date.parse(String(since)); return Number.isFinite(t) && now.getTime() - t < limit; };
    let uncertain = 0;
    for (const raw of dbOf(catalog).prepare("SELECT * FROM thread_request WHERE state IN ('sending', 'sent')").all()) {
      const row = readRequest(raw as Record<string, unknown>)!, decision = decisionOf(store, row.id);
      if (decision !== null && attempting.has(decision.decisionId)) continue;
      const launch = flexibleLaunch(store, row.connection), gone = launch === null || launch.state !== "live";
      let why: string | null = null;
      if (row.state === "sent" || decision?.state === "sent") {
        if (row.state !== decision?.state) why = "the two records of this answer disagree";
        else if (gone) why = "the agent stopped before it acknowledged the answer";
        else if (!within(row.sentAt, ackMs)) why = "the agent never acknowledged the answer";
      } else { const started = row.writeStartedAt ?? decision?.writeStartedAt ?? null; if (started !== null && !within(started, writeMs)) why = "the answer's send was interrupted"; }
      if (why === null) continue;
      settle(store, catalog, row, decision, "uncertain", at, why); uncertain++;
    }
    for (const one of store.handle.prepare("SELECT request FROM thread_decision WHERE state IN ('sending', 'sent') AND request IS NOT NULL").all()) {
      const decision = decisionOf(store, String(one["request"]));
      if (decision === null || attempting.has(decision.decisionId)) continue;
      const row = requestOf(catalog, String(one["request"]));
      if (row !== null && OPEN.has(row.state)) continue;
      store.handle.prepare("UPDATE thread_decision SET state = 'uncertain', state_at = ?, detail = ? WHERE id = ?").run(at, "the two records of this answer disagree", decision.id);
      ledger(store, at, "toolroll", decision.source === "person" ? "work" : "policy", "uncertain", { thread: decision.thread, turn: decision.turn, decisionId: decision.decisionId }, "the two records of this answer disagree");
      uncertain++;
    }
    return { ok: true as const, uncertain };
  });
}

export function recoverFlexibleAnswersOf(store: Store, catalog: FlexibleAnswerCatalog, input: { holder: string; clock?: FlexibleClock }): { ok: true; withdrawn: number; uncertain: number; notSent: number } | FlexibleAnswerRefusal {
  if (typeof input.holder !== "string" || !HOLDER.test(input.holder)) return refuse("invalid-request");
  return store.transact(() => {
    const at = (input.clock ?? systemClock)().toISOString();
    let withdrawn = 0, uncertain = 0, notSent = 0;
    for (const row of dbOf(catalog).prepare("SELECT * FROM thread_request WHERE holder = ? AND state IN ('pending', 'decided', 'sending', 'sent')").all(input.holder).map(o => readRequest(o as Record<string, unknown>)!)) {
      const decision = decisionOf(store, row.id);
      if (row.state === "pending") {
        dbOf(catalog).prepare("UPDATE thread_request SET state = 'withdrawn', ended_at = ?, detail = ? WHERE id = ? AND state = 'pending'").run(at, "Toolroll restarted", row.id);
        withdrawn++;
        if (decision !== null) { settle(store, catalog, row, decision, "not-sent", at, "Toolroll restarted before the answer was recorded"); notSent++; }
      } else { settle(store, catalog, row, decision, "uncertain", at, "Toolroll restarted before the answer was confirmed"); uncertain++; }
    }
    for (const request of store.handle.prepare("SELECT d.request FROM thread_decision d JOIN flexible_thread_launch l ON l.id = d.connection_id WHERE l.holder = ? AND d.state IN ('decided', 'sending', 'sent') AND d.request IS NOT NULL").all(input.holder).map(o => String(o["request"]))) {
      const decision = decisionOf(store, request);
      if (decision === null) continue;
      const row = requestOf(catalog, request);
      const to = decision.state === "decided" && (row === null || row.state === "pending" || row.state === "withdrawn" || row.state === "not-sent") ? "not-sent" : "uncertain";
      store.handle.prepare("UPDATE thread_decision SET state = ?, state_at = ?, detail = ? WHERE id = ?").run(to, at, "Toolroll restarted", decision.id);
      ledger(store, at, "toolroll", decision.source === "person" ? "work" : "policy", to, { thread: decision.thread, turn: decision.turn, decisionId: decision.decisionId }, "Toolroll restarted");
      if (to === "not-sent") notSent++; else uncertain++;
    }
    return { ok: true as const, withdrawn, uncertain, notSent };
  });
}

export function recordFlexibleProviderDecision(store: Store, input: { thread: string; turn: string; connection: string; holder: string; requestRef: string; decision: "accept" | "decline"; provider: string; clock?: FlexibleClock }): { ok: true; decisionId: string } | FlexibleAnswerRefusal {
  if (![input.thread, input.turn, input.connection].every(id => typeof id === "string" && ID.test(id)) || typeof input.holder !== "string" || !HOLDER.test(input.holder)
    || typeof input.requestRef !== "string" || !REF.test(input.requestRef) || (input.decision !== "accept" && input.decision !== "decline") || typeof input.provider !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(input.provider)) return refuse("invalid-request");
  return store.transact(() => {
    const at = (input.clock ?? systemClock)().toISOString(), turn = flexibleTurn(store, input.turn);
    if (turn === null) return refuse("turn-changed");
    const problem = standing(store, { thread: input.thread, turn: input.turn, connection: input.connection, holder: input.holder, owner: turn.owner, ownerGeneration: turn.ownerGeneration }, null);
    if (problem !== null) return problem;
    const decisionId = randomBytes(16).toString("hex");
    store.handle.prepare("INSERT INTO thread_decision (decision_id, thread, turn, request, request_ref, source, decision, connection_id, state, at, by, state_at, detail) VALUES (?, ?, ?, NULL, ?, 'provider', ?, ?, 'delivered', ?, ?, ?, 'decided by the agent''s own rules')")
      .run(decisionId, input.thread, input.turn, input.requestRef, input.decision, input.connection, at, `provider:${input.provider}`, at);
    return { ok: true as const, decisionId };
  });
}

export type FlexibleRequestView = { request: string; turn: string; connection: string; requestRef: string; kind: FlexibleRequestKind; card: FlexibleRequestCard; requestDigest: string; state: FlexibleAnswerState; decision: FlexibleDecision | null; detail: string | null; createdAt: string };
export function flexibleRequestsOf(catalog: FlexibleAnswerCatalog, input: { thread: string; turn?: string; limit?: number }): { ok: true; requests: FlexibleRequestView[] } | FlexibleAnswerRefusal {
  const limit = input.limit ?? 20;
  if (typeof input.thread !== "string" || !ID.test(input.thread) || (input.turn !== undefined && (typeof input.turn !== "string" || !ID.test(input.turn))) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return refuse("invalid-request");
  const rows = dbOf(catalog).prepare("SELECT * FROM thread_request WHERE thread = ? AND (? IS NULL OR turn = ?) ORDER BY (state IN ('pending', 'decided', 'sending', 'sent')) DESC, created_at DESC, id LIMIT ?").all(input.thread, input.turn ?? null, input.turn ?? null, limit) as Record<string, unknown>[];
  return {
    ok: true,
    requests: rows.map(raw => {
      const row = readRequest(raw)!;
      return { request: row.id, turn: row.turn, connection: row.connection, requestRef: row.requestRef, kind: row.kind, card: JSON.parse(row.card) as FlexibleRequestCard, requestDigest: row.requestDigest, state: row.state, decision: raw["decision"] === null ? null : String(raw["decision"]) as FlexibleDecision, detail: text(raw["detail"]), createdAt: String(raw["created_at"]) };
    }).sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.request < b.request ? -1 : 1),
  };
}
