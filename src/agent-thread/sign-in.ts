/**
 * Each person's own Claude sign-in for interactive agent threads.
 *
 * Consolidates `flexible-sign-in.ts` and `flexible-sign-in-slot.ts`.
 */
import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { CLAUDE_EXACT } from "../model-catalog.js";
import { credentialProof, freshFacts, proveCredential } from "../scope.js";
import type { Store } from "../store.js";
import { createSignInSecret, readSignInSecret, removeSignInSecret, withSignInLockAsync, type SignInSecret } from "../tool-secret-store.js";
import { endThreadAuthorityFor, type ThreadAuthorityEnded } from "./custody.js";
import { FLEXIBLE_RELAY_UPSTREAMS, flexibleAvailable, relayCancel } from "./guards.js";

import { signInSlot } from "../names.js";
export { signInSlot };

/** The ledger's action for every change to a person's sign-in. */
const SIGN_IN_ACTION = "claude sign-in for threads";
/** How long a staged save may take before it is retired unused. */
export const SIGN_IN_STAGE_MS = 15 * 60_000;
const SETUP_TOKEN = FLEXIBLE_RELAY_UPSTREAMS.claude.auth["setup-token"];
const API_KEY = FLEXIBLE_RELAY_UPSTREAMS.claude.auth["api-key"];
const GENERATION = /^[0-9a-f]{32}$/;
const PERSON = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 200;

type SignInRefusalReason = "not-available" | "invalid-request" | "not-proved" | "shape" | "api-key" | "save-ended" | "not-saved" | "check-refused";
export type SignInRefusal = { ok: false; reason: SignInRefusalReason; message: string };
const WORDS: Readonly<Record<SignInRefusalReason, string>> = Object.freeze({
  "not-available": "Interactive agent threads are off: Settings → General, or `toolroll config set flexible on`. Nothing was saved.",
  "invalid-request": "That isn't a sign-in Toolroll can save. Nothing was saved.",
  "not-proved": "Saving your Claude sign-in needs your Toolroll password, typed now. Nothing was saved.",
  shape: "That doesn't look like a token from `claude setup-token`. Run it again and paste the whole token it prints. Nothing was saved.",
  "api-key": "That's an API key. Threads need your `claude setup-token` sign-in. Nothing was saved.",
  "save-ended": "This save didn't finish: your sign-in was removed, your account changed, or the save took too long. Nothing was saved; try again.",
  "not-saved": "Toolroll couldn't keep your sign-in in its folder for secrets. Nothing was saved; your earlier sign-in, if any, still works.",
  "check-refused": "Claude didn't accept this sign-in. Run `claude setup-token` again and paste the new token. Nothing was saved; your earlier sign-in, if any, still works.",
});
const refuse = (reason: SignInRefusalReason): SignInRefusal => ({ ok: false, reason, message: WORDS[reason] });

export function setupTokenFromPaste(paste: string): { ok: true; token: string } | SignInRefusal {
  if (typeof paste !== "string") return refuse("invalid-request");
  const token = paste.replace(/\s+/g, "");
  if (SETUP_TOKEN.shape.test(token)) return { ok: true, token };
  if (API_KEY.shape.test(token) || token.startsWith("sk-ant-api")) return refuse("api-key");
  return refuse("shape");
}

export const looksLikeClaudeCredential = (text: string): boolean => /sk-ant-[A-Za-z0-9_-]{6,}/.test(text.replace(/\s+/g, ""));

type SignInRow = { person: string; accountGeneration: number; generation: string; kind: "setup-token"; state: "staged" | "active" | "retiring"; saveOp: string | null; proof: "password-now" | "sso-now" | "restored"; stagedAt: string; retireAfter: string | null; activatedAt: string | null; retiredAt: string | null; checkOutcome: string; checkStatus: number | null; checkedAt: string | null };
const readRow = (r: Record<string, unknown> | undefined): SignInRow | null => r === undefined ? null : {
  person: String(r["person"]), accountGeneration: Number(r["account_generation"]), generation: String(r["generation"]), kind: "setup-token", state: String(r["state"]) as SignInRow["state"],
  saveOp: r["save_op"] == null ? null : String(r["save_op"]), proof: String(r["proof"]) as SignInRow["proof"], stagedAt: String(r["staged_at"]),
  retireAfter: r["retire_after"] == null ? null : String(r["retire_after"]), activatedAt: r["activated_at"] == null ? null : String(r["activated_at"]), retiredAt: r["retired_at"] == null ? null : String(r["retired_at"]),
  checkOutcome: String(r["check_outcome"]), checkStatus: r["check_status"] == null ? null : Number(r["check_status"]), checkedAt: r["checked_at"] == null ? null : String(r["checked_at"]),
};
const rowOf = (store: Store, person: string, generation: string) => readRow(store.handle.prepare("SELECT * FROM flexible_sign_in WHERE person = ? AND generation = ?").get(person, generation) as Record<string, unknown> | undefined);
const activeRowOf = (store: Store, person: string) => readRow(store.handle.prepare("SELECT * FROM flexible_sign_in WHERE person = ? AND state = 'active'").get(person) as Record<string, unknown> | undefined);
const refusedOnce = (store: Store, person: string, generation: string) => store.handle.prepare("SELECT 1 AS refused FROM thread_relay_call WHERE sign_in_person = ? AND sign_in_generation = ? AND sign_in_refused = 1 LIMIT 1").get(person, generation) !== undefined;
const standingAccount = (store: Store, person: string, generation: number) => { const a = store.accountOf(person); return a !== null && a.revokedAt === null && a.role === "approver" && a.generation === generation; };
const retireSignIns = (store: Store, where: string, at: string, ...args: unknown[]) => Number(store.handle.prepare(`UPDATE flexible_sign_in SET state = 'retiring', save_op = NULL, retire_after = NULL, retired_at = ? WHERE ${where}`).run(at, ...args).changes);

export type StagedSignIn = { person: string; generation: string; op: string; accountGeneration: number; proof: "password-now" | "sso-now" };
const CAPABILITY = /^[0-9a-f]{64}$/, mintedBy = new WeakMap<object, Set<string>>();
const opDigest = (op: string) => createHash("sha256").update(`toolroll:flexible-sign-in:save:${op}`, "utf8").digest("hex").slice(0, 32);

export function stageSignIn(store: Store, input: { person: string; password: string; now: Date }): { ok: true; staged: StagedSignIn } | SignInRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  if (!PERSON(input?.person) || typeof input.password !== "string" || !(input.now instanceof Date)) return refuse("invalid-request");
  return store.transact((): { ok: true; staged: StagedSignIn } | SignInRefusal => {
    if (!flexibleAvailable(store)) return refuse("not-available");
    const proved = proveCredential(store, input.person, input.password); if (!proved.ok || !credentialProof(proved.method)) return refuse("not-proved");
    const account = store.accountOf(input.person); if (account === null || !standingAccount(store, input.person, account.generation)) return refuse("not-proved");
    const generation = randomBytes(16).toString("hex"), op = randomBytes(32).toString("hex"), proof = proved.method as "password-now" | "sso-now";
    store.handle.prepare("INSERT INTO flexible_sign_in (person, account_generation, generation, kind, state, save_op, proof, staged_at, retire_after) VALUES (?, ?, ?, 'setup-token', 'staged', ?, ?, ?, ?)").run(input.person, account.generation, generation, opDigest(op), proof, input.now.toISOString(), new Date(input.now.getTime() + SIGN_IN_STAGE_MS).toISOString());
    const facts = freshFacts.getStore();
    if (proof === "sso-now" && facts != null) { const set = mintedBy.get(facts) ?? new Set<string>(); set.add(opDigest(op)); mintedBy.set(facts, set); }
    return { ok: true, staged: { person: input.person, generation, op, accountGeneration: account.generation, proof } };
  });
}
function placeFlexibleSignIn(state: string, staged: StagedSignIn, token: string): "ok" | "exists" {
  return createSignInSecret(state, { person: staged.person, generation: staged.generation, kind: "setup-token", value: token });
}
export function activateSignIn(store: Store, input: { staged: StagedSignIn; password: string; now: Date; check?: SignInCheck | null }): { ok: true; replaced: boolean } | SignInRefusal {
  const staged = input?.staged;
  if (staged === undefined || !PERSON(staged.person) || typeof staged.generation !== "string" || !GENERATION.test(staged.generation) || typeof staged.op !== "string" || !CAPABILITY.test(staged.op) || typeof input.password !== "string" || !(input.now instanceof Date)) return refuse("invalid-request");
  return store.transact((): { ok: true; replaced: boolean } | SignInRefusal => {
    const now = input.now.toISOString(), row = rowOf(store, staged.person, staged.generation), digest = opDigest(staged.op);
    if (row === null || row.state !== "staged" || row.saveOp !== digest || row.retireAfter === null || row.retireAfter <= now || row.accountGeneration !== staged.accountGeneration || !standingAccount(store, row.person, row.accountGeneration)) return refuse("save-ended");
    if (row.proof === "password-now") { const again = proveCredential(store, row.person, input.password); if (!again.ok || again.method !== "password-now") return refuse("not-proved"); }
    else if (row.proof === "sso-now") { const facts = freshFacts.getStore(); if (input.password !== "" || facts == null || facts.actor !== row.person || mintedBy.get(facts)?.has(digest) !== true || !facts.live()) return refuse("not-proved"); }
    else return refuse("not-proved");
    const replaced = Number(store.handle.prepare("UPDATE flexible_sign_in SET state = 'retiring', retired_at = ? WHERE person = ? AND state = 'active'").run(now, row.person).changes) > 0;
    if (Number(store.handle.prepare("UPDATE flexible_sign_in SET state = 'active', save_op = NULL, retire_after = NULL, activated_at = ? WHERE person = ? AND generation = ? AND state = 'staged' AND save_op = ? AND account_generation = ?").run(now, row.person, row.generation, digest, row.accountGeneration).changes) !== 1) throw new Error("a sign-in's staged save changed during its own activation");
    const check = input.check ?? null;
    if (check !== null) recordCheck(store, row.person, row.generation, check, now);
    store.recordAction({ at: now, actor: row.person, repo: null, taskId: null, runId: null, action: SIGN_IN_ACTION, outcome: replaced ? "replaced" : "saved", source: "policy", detail: `setup-token, ${check === null ? "not checked" : checkOutcomeOf(check)}` });
    return { ok: true as const, replaced };
  });
}
const abandonStaged = (store: Store, staged: StagedSignIn, now: Date) => { try { retireSignIns(store, "person = ? AND generation = ? AND state = 'staged'", now.toISOString(), staged.person, staged.generation); } catch {} };
export type SignInSaveSeams = { afterStage?: (staged: StagedSignIn) => void | Promise<void>; afterPlace?: (staged: StagedSignIn) => void | Promise<void> };
export async function saveFlexibleSignIn(store: Store, input: { state: string; person: string; password: string; token: string; check: boolean; clock?: () => Date; seams?: SignInSaveSeams }): Promise<{ ok: true; replaced: boolean; generation: string; check: SignInCheck | null } | SignInRefusal> {
  const clock = input.clock ?? (() => new Date()), paste = setupTokenFromPaste(input.token); if (!paste.ok) return paste;
  const staged = stageSignIn(store, { person: input.person, password: input.password, now: clock() }); if (!staged.ok) return staged;
  await input.seams?.afterStage?.(staged.staged);
  let saved: { ok: true; replaced: boolean; generation: string; check: SignInCheck | null } | SignInRefusal;
  try {
    saved = await withSignInLockAsync(input.state, input.person, async () => {
      let placed: "ok" | "exists"; try { placed = placeFlexibleSignIn(input.state, staged.staged, paste.token); } catch { placed = "exists"; }
      if (placed !== "ok") { abandonStaged(store, staged.staged, clock()); return refuse("not-saved"); }
      await input.seams?.afterPlace?.(staged.staged);
      const check = input.check === true ? await checkSignInToken(paste.token) : null;
      if (check !== null && check.outcome === "refused") { abandonStaged(store, staged.staged, clock()); return refuse("check-refused"); }
      let active: { ok: true; replaced: boolean } | SignInRefusal; try { active = activateSignIn(store, { staged: staged.staged, password: input.password, now: clock(), check }); } catch { active = refuse("save-ended"); }
      if (!active.ok) { abandonStaged(store, staged.staged, clock()); return active; }
      return { ok: true as const, replaced: active.replaced, generation: staged.staged.generation, check };
    });
  } catch { abandonStaged(store, staged.staged, clock()); saved = refuse("not-saved"); }
  try { await tidyFlexibleSignIns(store, input.state, { now: clock(), person: input.person }); } catch {}
  return saved;
}
export function removeFlexibleSignIn(store: Store, input: { person: string; by: string; now: Date }): { removed: boolean; ended: ThreadAuthorityEnded } {
  return store.transact(() => {
    const at = input.now.toISOString(), removed = retireSignIns(store, "person = ? AND state IN ('staged', 'active')", at, input.person) > 0;
    store.recordAction({ at, actor: input.by, repo: null, taskId: null, runId: null, action: SIGN_IN_ACTION, outcome: removed ? "removed" : "none to remove", source: "policy", detail: input.by === input.person ? null : `${input.person}'s` });
    raiseSignInEpoch(store, input.person); if (removed) relayCancel({ person: input.person });
    return { removed, ended: endThreadAuthorityFor(store, { person: input.person, cause: input.by === input.person ? "removed" : "removed-by-operator", at, signInsEnded: true }) };
  });
}
export function resetFlexibleSignInsForRestore(store: Store, input: { now: Date; carried: readonly { person: string; generation: string; accountGeneration: number }[] }): { reset: number } {
  const at = input.now.toISOString(), reset = retireSignIns(store, "state IN ('staged', 'active')", at);
  for (const row of store.handle.prepare("SELECT DISTINCT person FROM flexible_sign_in UNION SELECT person FROM flexible_sign_in_epoch").all()) raiseSignInEpoch(store, String(row["person"]));
  for (const one of input.carried) if (PERSON(one.person)) raiseSignInEpoch(store, one.person);
  for (const row of store.handle.prepare("SELECT DISTINCT owner AS person FROM thread_turn WHERE status IN ('admitted', 'running') UNION SELECT created_by AS person FROM flexible_thread").all()) endThreadAuthorityFor(store, { person: String(row["person"]), cause: "restored", at, signInsEnded: true });
  for (const one of input.carried) {
    if (!PERSON(one.person) || !GENERATION.test(one.generation) || !Number.isSafeInteger(one.accountGeneration) || one.accountGeneration < 0) continue;
    store.handle.prepare("INSERT INTO flexible_sign_in (person, account_generation, generation, kind, state, save_op, proof, staged_at, retired_at) VALUES (?, ?, ?, 'setup-token', 'retiring', NULL, 'restored', ?, ?) ON CONFLICT (person, generation) DO NOTHING").run(one.person, one.accountGeneration, one.generation, at, at);
  }
  store.recordAction({ at, actor: "command line", repo: null, taskId: null, runId: null, action: SIGN_IN_ACTION, outcome: "reset by restore", source: "policy", detail: "Everyone's Claude sign-in for threads needs saving again." });
  return { reset };
}
export async function tidyFlexibleSignIns(store: Store, state: string, input: { now: Date; person?: string; waitMs?: number }): Promise<{ deleted: number; left: number }> {
  const at = input.now.toISOString();
  // Read-before-lock: only open a write transaction when an expired staged row or non-standing account actually exists.
  const hasExpiredStaged = store.handle.prepare("SELECT 1 FROM flexible_sign_in WHERE state = 'staged' AND retire_after <= ? LIMIT 1").get(at) !== undefined;
  const openRows = store.handle.prepare("SELECT person, generation, account_generation FROM flexible_sign_in WHERE state IN ('staged', 'active')").all();
  const hasNonStanding = openRows.some(row => !standingAccount(store, String(row["person"]), Number(row["account_generation"])));
  if (hasExpiredStaged || hasNonStanding) {
    store.transact(() => {
      retireSignIns(store, "state = 'staged' AND retire_after <= ?", at, at);
      for (const row of store.handle.prepare("SELECT person, generation, account_generation FROM flexible_sign_in WHERE state IN ('staged', 'active')").all()) {
        if (!standingAccount(store, String(row["person"]), Number(row["account_generation"]))) retireSignIns(store, "person = ? AND generation = ? AND state IN ('staged', 'active')", at, String(row["person"]), String(row["generation"]));
      }
    });
  }
  const people = (input.person === undefined ? store.handle.prepare("SELECT DISTINCT person FROM flexible_sign_in WHERE state = 'retiring'").all() : store.handle.prepare("SELECT DISTINCT person FROM flexible_sign_in WHERE state = 'retiring' AND person = ?").all(input.person)).map(row => String(row["person"]));
  let deleted = 0, left = 0;
  for (const person of people) {
    try {
      await withSignInLockAsync(state, person, async () => {
        for (const row of store.handle.prepare("SELECT generation FROM flexible_sign_in WHERE person = ? AND state = 'retiring'").all(person)) {
          const generation = String(row["generation"]), again = rowOf(store, person, generation);
          if (again === null || again.state !== "retiring") continue;
          try { removeSignInSecret(state, person, generation); } catch { left++; continue; }
          store.transact(() => { if (Number(store.handle.prepare("DELETE FROM flexible_sign_in WHERE person = ? AND generation = ? AND state = 'retiring'").run(person, generation).changes) === 1) { store.recordAction({ at, actor: "upkeep", repo: null, taskId: null, runId: null, action: SIGN_IN_ACTION, outcome: "retired", source: "policy", detail: `${person}'s` }); deleted++; } });
        }
      }, { waitMs: input.waitMs ?? 2_000 });
    } catch { left++; }
  }
  return { deleted, left };
}
export type SignInStatus = { state: "none" } | { state: "active" | "refused"; savedAt: string; checkOutcome: string; checkStatus: number | null; checkedAt: string | null; generation: string };
export function flexibleSignInStatus(store: Store, person: string): SignInStatus {
  const account = store.accountOf(person), row = activeRowOf(store, person);
  return row === null || account === null || !standingAccount(store, person, row.accountGeneration) ? { state: "none" } : { state: refusedOnce(store, person, row.generation) ? "refused" : "active", savedAt: row.activatedAt ?? row.stagedAt, checkOutcome: row.checkOutcome, checkStatus: row.checkStatus, checkedAt: row.checkedAt, generation: row.generation };
}

export function flexibleSignInBilling(store: Store, by: { name: string; generation: number }): { ok: true; billing: "subscription" | "api-key" } | { ok: false; reason: "no-sign-in" | "sign-in-refused" } {
  if (!PERSON(by?.name) || !Number.isSafeInteger(by.generation)) return { ok: false, reason: "no-sign-in" };
  const row = activeRowOf(store, by.name);
  if (row === null || row.accountGeneration !== by.generation || !standingAccount(store, by.name, by.generation)) return { ok: false, reason: "no-sign-in" };
  if (refusedOnce(store, by.name, row.generation)) return { ok: false, reason: "sign-in-refused" };
  return { ok: true, billing: FLEXIBLE_RELAY_UPSTREAMS.claude.auth[row.kind].billing };
}

export type DispatchSignIn = { person: string; generation: string; kind: "setup-token"; value: string };

export function signInForTurn(store: Store, state: string, turn: { owner: string; ownerGeneration: number }): { ok: true; signIn: DispatchSignIn } | { ok: false; reason: "no-sign-in" | "sign-in-refused" } {
  const billing = flexibleSignInBilling(store, { name: turn.owner, generation: turn.ownerGeneration });
  if (!billing.ok) return billing;
  const row = activeRowOf(store, turn.owner);
  if (row === null) return { ok: false, reason: "no-sign-in" };
  let secret: SignInSecret | null;
  try { secret = readSignInSecret(state, row.person, row.generation); } catch { return { ok: false, reason: "no-sign-in" }; }
  if (secret === null || secret.person !== turn.owner || secret.generation !== row.generation || !SETUP_TOKEN.shape.test(secret.value)) return { ok: false, reason: "no-sign-in" };
  return { ok: true, signIn: { person: row.person, generation: row.generation, kind: row.kind, value: secret.value } };
}

export function signInStandsAt(store: Store, input: { thread: string; turn: string; person: string; generation: string }): null | "no-sign-in" | "sign-in-refused" {
  const thread = store.handle.prepare("SELECT created_by FROM flexible_thread WHERE id = ?").get(input.thread);
  const turn = store.handle.prepare("SELECT thread, owner, owner_generation, billing, status FROM thread_turn WHERE id = ?").get(input.turn);
  if (thread === undefined || turn === undefined || turn["thread"] !== input.thread || turn["status"] !== "running") return "no-sign-in";
  const owner = String(turn["owner"]), ownerGeneration = Number(turn["owner_generation"]);
  if (thread["created_by"] !== owner || owner !== input.person) return "no-sign-in";
  const row = rowOf(store, input.person, input.generation);
  if (row === null || row.state !== "active" || row.accountGeneration !== ownerGeneration || !standingAccount(store, input.person, ownerGeneration)) return "no-sign-in";
  if (FLEXIBLE_RELAY_UPSTREAMS.claude.auth[row.kind].billing !== turn["billing"]) return "no-sign-in";
  if (refusedOnce(store, input.person, input.generation)) return "sign-in-refused";
  return null;
}

export const signInRefusedBy = (status: number, errorType: string | null): boolean => status === 401 || (status === 403 && errorType === "authentication_error");
export const signInRefusedWords = (status: number): string =>
  `Toolroll couldn't use your Claude sign-in for threads: Claude answered ${status}. Replace it in Settings → General, or with \`toolroll config set flexible-sign-in\`.`;

export type SignInCheck = { outcome: "accepted"; status: 200 } | { outcome: "refused"; status: number } | { outcome: "inconclusive"; status: number } | { outcome: "unreachable"; status: null };
const SIGN_IN_CHECK_LIMITS = Object.freeze({ connectMs: 5_000, totalMs: 10_000, bodyBytes: 4 * 1024 });
const CHECK_MODEL = CLAUDE_EXACT.find(one => one.value.startsWith("claude-haiku-"))?.value ?? "claude-haiku-4-5";
const checkOutcomeOf = (check: SignInCheck): string => check.outcome === "accepted" ? "token-count check accepted" : `check ${check.outcome}${check.status === null ? "" : ` (HTTP ${check.status})`}`;

export function statusCheck(status: SignInStatus): SignInCheck | { outcome: "not-checked" } {
  if (status.state === "none") return { outcome: "not-checked" };
  const outcome = status.checkOutcome;
  if (outcome === "accepted") return { outcome, status: 200 };
  if ((outcome === "refused" || outcome === "inconclusive") && status.checkStatus !== null) return { outcome, status: status.checkStatus };
  if (outcome === "unreachable") return { outcome, status: null };
  return { outcome: "not-checked" };
}

export function signInCheckWords(check: SignInCheck | { outcome: "not-checked" }): string {
  switch (check.outcome) {
    case "not-checked": return "Not checked.";
    case "accepted": return "Token-count check accepted.";
    case "refused": return `Claude didn't accept this sign-in (HTTP ${check.status}).`;
    case "inconclusive": return check.status >= 300 && check.status < 400 ? "Check inconclusive (redirect refused)." : `Check inconclusive (HTTP ${check.status}).`;
    case "unreachable": return "Couldn't reach Claude to check.";
  }
}

export function checkSignInToken(token: string, limits: { connectMs: number; totalMs: number; bodyBytes: number } = SIGN_IN_CHECK_LIMITS): Promise<SignInCheck> {
  const upstream = FLEXIBLE_RELAY_UPSTREAMS.claude, auth = upstream.auth["setup-token"];
  if (!auth.shape.test(token)) return Promise.resolve({ outcome: "unreachable", status: null });
  const route = upstream.routes.find(one => one.kind === "count-tokens")!;
  const target = new URL(route.path, upstream.origin);
  const body = Buffer.from(JSON.stringify({ model: CHECK_MODEL, messages: [{ role: "user", content: "hi" }] }), "utf8");
  return new Promise<SignInCheck>(resolve => {
    let done = false;
    const finish = (check: SignInCheck) => { if (done) return; done = true; clearTimeout(total); clearTimeout(connect); try { outgoing.destroy(); } catch { /* gone */ } resolve(check); };
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing = send({
      protocol: target.protocol, hostname: target.hostname, port: target.port === "" ? undefined : Number(target.port), method: "POST", path: target.pathname, agent: false,
      ...(target.protocol === "https:" ? { servername: target.hostname } : {}),
      headers: {
        host: target.host, "content-type": "application/json", "content-length": String(body.length), "accept-encoding": "identity",
        "anthropic-version": "2023-06-01", "anthropic-beta": auth.betas.join(","), [auth.header]: `${auth.prefix}${token}`,
      },
    });
    const total = setTimeout(() => finish({ outcome: "unreachable", status: null }), limits.totalMs);
    const connect = setTimeout(() => finish({ outcome: "unreachable", status: null }), limits.connectMs);
    outgoing.on("socket", socket => {
      const connected = () => clearTimeout(connect);
      if (!socket.connecting) connected(); else socket.once(target.protocol === "https:" ? "secureConnect" : "connect", connected);
    });
    outgoing.on("error", () => finish({ outcome: "unreachable", status: null }));
    outgoing.on("response", (answer: IncomingMessage) => {
      const status = answer.statusCode ?? 0;
      if (status < 100 || status > 599) { finish({ outcome: "inconclusive", status: 502 }); return; }
      if (status >= 300 && status < 400) { finish({ outcome: "inconclusive", status }); return; }
      const parts: Buffer[] = [];
      let size = 0;
      const decide = () => {
        const text = Buffer.concat(parts).subarray(0, limits.bodyBytes).toString("utf8");
        let parsed: unknown = null;
        try { parsed = JSON.parse(text) as unknown; } catch { parsed = null; }
        const object = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
        if (status === 200) {
          const tokens = object?.["input_tokens"];
          finish(typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens >= 0 ? { outcome: "accepted", status: 200 } : { outcome: "inconclusive", status: 200 });
          return;
        }
        const error = object?.["error"];
        const type = error !== null && typeof error === "object" ? (error as Record<string, unknown>)["type"] : undefined;
        finish(signInRefusedBy(status, typeof type === "string" ? type : null) ? { outcome: "refused", status } : { outcome: "inconclusive", status });
      };
      answer.on("data", (chunk: Buffer) => {
        if (size < limits.bodyBytes) parts.push(chunk);
        size += chunk.length;
        if (size >= limits.bodyBytes) decide();
      });
      answer.on("end", decide);
      answer.on("error", () => finish({ outcome: "unreachable", status: null }));
    });
    outgoing.end(body);
  });
}

function recordCheck(store: Store, person: string, generation: string, check: SignInCheck, at: string): void {
  store.handle.prepare("UPDATE flexible_sign_in SET check_outcome = ?, check_status = ?, checked_at = ? WHERE person = ? AND generation = ?")
    .run(check.outcome, check.status, at, person, generation);
}

export async function recheckFlexibleSignIn(store: Store, state: string, input: { person: string; clock?: () => Date }): Promise<{ ok: true; check: SignInCheck } | { ok: false; reason: "no-sign-in" }> {
  const clock = input.clock ?? (() => new Date());
  return withSignInLockAsync(state, input.person, async () => {
    const account = store.accountOf(input.person);
    if (account === null) return { ok: false as const, reason: "no-sign-in" as const };
    const found = signInForTurn(store, state, { owner: input.person, ownerGeneration: account.generation });
    const row = activeRowOf(store, input.person);
    let value: string | null = found.ok ? found.signIn.value : null;
    if (!found.ok && found.reason === "sign-in-refused" && row !== null) { try { value = readSignInSecret(state, row.person, row.generation)?.value ?? null; } catch { value = null; } }
    if (value === null || row === null) return { ok: false as const, reason: "no-sign-in" as const };
    const check = await checkSignInToken(value);
    store.transact(() => {
      if (activeRowOf(store, input.person)?.generation !== row.generation) return;
      recordCheck(store, row.person, row.generation, check, clock().toISOString());
      store.recordAction({ at: clock().toISOString(), actor: input.person, repo: null, taskId: null, runId: null, action: SIGN_IN_ACTION, outcome: "checked", source: "policy", detail: checkOutcomeOf(check) });
    });
    return { ok: true as const, check };
  }, { waitMs: 15_000 });
}

export function threadsStatusNote(store: Store, person: string): string {
  if (!flexibleAvailable(store)) return "Threads are off for now. An instance operator turns them on in Settings → General.";
  const status = flexibleSignInStatus(store, person);
  if (status.state === "none") return "Threads use your own Claude sign-in: run `claude setup-token`, then `toolroll config set flexible-sign-in`.";
  if (status.state === "refused") return "Claude didn't accept your sign-in for threads. Run `claude setup-token` again and save the new token.";
  return `Threads use the Claude sign-in you saved on ${status.savedAt.slice(0, 10)}. ${signInCheckWords(statusCheck(status))}`;
}

export function signInHoldsFor(store: Store, input: { turn: string; person: string; epoch: number }): boolean {
  const turn = store.handle.prepare("SELECT owner, owner_generation FROM thread_turn WHERE id = ?").get(input.turn);
  if (turn === undefined || turn["owner"] !== input.person) return false;
  if (signInEpochOf(store, input.person) !== input.epoch) return false;
  const generation = Number(turn["owner_generation"]);
  const row = activeRowOf(store, input.person);
  return row !== null && row.accountGeneration === generation && standingAccount(store, input.person, generation);
}

export function signInEpochOf(store: Store, person: string): number {
  const row = store.handle.prepare("SELECT epoch FROM flexible_sign_in_epoch WHERE person = ?").get(person);
  return row === undefined ? 0 : Number(row["epoch"]);
}

function raiseSignInEpoch(store: Store, person: string): void {
  store.handle.prepare("INSERT INTO flexible_sign_in_epoch (person, epoch) VALUES (?, 1) ON CONFLICT (person) DO UPDATE SET epoch = epoch + 1").run(person);
}

export function signInForInteractiveStands(store: Store, sessionId: string): boolean {
  const session = store.handle.prepare("SELECT * FROM flexible_interactive_session WHERE id = ? AND state IN ('prepared', 'active')").get(sessionId);
  if (session === undefined || session["provider"] !== "claude" || session["billing"] !== "subscription") return false;
  const thread = store.handle.prepare("SELECT created_by FROM flexible_thread WHERE id = ?").get(session["thread"]);
  if (thread === undefined || thread["created_by"] !== session["owner"] || signInEpochOf(store, String(session["owner"])) !== session["sign_in_epoch"]) return false;
  const billing = flexibleSignInBilling(store, { name: String(session["owner"]), generation: Number(session["account_generation"]) });
  return billing.ok && billing.billing === "subscription";
}
