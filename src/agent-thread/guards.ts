/**
 * Pure guards, ceilings, availability switch, terms/delegation standing, turn
 * admission/accounting, laptop-ship predicates, merge guards, relay constants,
 * and cancellation bus for `agent-thread` (Layer 0 leaf).
 */
import { createHash, randomBytes } from "node:crypto";
import { USE_TOOLROLL_GUARD, promisedLimit } from "../launch-access.js";
import { canonicalJson } from "../canonical-json.js";
import { installModeNow } from "../install-mode.js";
import type { PermissionLevel } from "../policy.js";
import { budgetHoldWords, budgetLabel, budgetStates, canPrice, countsToward, monthOf, priceWork, spendItems, type Billing, type SpendItem } from "../spend.js";
import type { Store } from "../store.js";

// 1. Availability Switch (`flexible_setting`)
export const FLEXIBLE_SETTING_ACTION = "interactive agent threads";
export function flexibleAvailable(store: Pick<Store, "handle">): boolean {
  try { return store.handle.prepare("SELECT enabled FROM flexible_setting WHERE id = 1").get()?.["enabled"] === 1; } catch { return false; }
}
export function flexibleSetting(store: Pick<Store, "handle">): { on: boolean; by: string | null; at: string | null } {
  let row: Record<string, unknown> | undefined;
  try { row = store.handle.prepare("SELECT enabled, updated_by, updated_at FROM flexible_setting WHERE id = 1").get(); } catch { row = undefined; }
  return row === undefined ? { on: false, by: null, at: null } : { on: row["enabled"] === 1, by: String(row["updated_by"]), at: String(row["updated_at"]) };
}
export function setFlexibleSetting(store: Pick<Store, "handle" | "recordAction">, on: boolean, by: string, now: Date): { changed: boolean } {
  const was = flexibleAvailable(store);
  store.handle.prepare("INSERT INTO flexible_setting (id, enabled, updated_by, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(on ? 1 : 0, by, now.toISOString());
  store.recordAction({ at: now.toISOString(), actor: by, repo: null, taskId: null, runId: null, action: FLEXIBLE_SETTING_ACTION, outcome: on ? "on" : "off", source: "policy", detail: was === on ? "unchanged" : null });
  return { changed: was !== on };
}

// 2. Proven Level Ceiling Matrix
export const FLEXIBLE_LEVELS = ["supervised", "auto", "full"] as const;
export type FlexibleLevel = (typeof FLEXIBLE_LEVELS)[number];
export type FlexibleLevelAgent = "claude" | "codex" | "gemini" | "openrouter";
export type ProvenLevel = { offered: true; how: string; asksBeforeEveryAction?: true } | { offered: false; why: string };
export type FlexibleProvenMatrix = Readonly<Record<FlexibleLevelAgent, Readonly<Record<FlexibleLevel, ProvenLevel>>>>;
export const FLEXIBLE_LEVEL_WORDS: Readonly<Record<FlexibleLevel, string>> = Object.freeze({ supervised: "Supervised", auto: "Auto", full: "Full access" });

const off = (why: string): ProvenLevel => ({ offered: false, why }), NO_CHANNEL = "its permission requests can't reach you yet, so this level can't ask you anything";
const CODEX = "Codex can’t protect other threads’ files during a Flexible session";
export const FLEXIBLE_PROVEN: FlexibleProvenMatrix = Object.freeze({
  claude: Object.freeze({ supervised: off(NO_CHANNEL), auto: off(NO_CHANNEL), full: { offered: true, how: "Claude Code can run commands without asking. Toolroll relays your sign-in." } as ProvenLevel }),
  codex: Object.freeze({ supervised: off(CODEX), auto: off(CODEX), full: off(CODEX) }),
  openrouter: Object.freeze({ supervised: off(`OpenRouter uses Codex, which can’t protect other threads’ files during a Flexible session`), auto: off(`OpenRouter uses Codex, which can’t protect other threads’ files during a Flexible session`), full: off(`OpenRouter uses Codex, which can’t protect other threads’ files during a Flexible session`) }),
  gemini: Object.freeze({ supervised: off(NO_CHANNEL), auto: off(NO_CHANNEL), full: off("Gemini's turns can't be recorded yet and it has no sign-in relay") }),
});

const AGENT_WORDS: Readonly<Record<FlexibleLevelAgent, string>> = Object.freeze({ claude: "Claude", codex: "Codex", gemini: "Gemini", openrouter: "OpenRouter" });
const RANK: Readonly<Record<FlexibleLevel, number>> = Object.freeze({ supervised: 0, auto: 1, full: 2 });
const TOP: Readonly<Partial<Record<PermissionLevel, FlexibleLevel>>> = Object.freeze({ safe: "supervised", standard: "auto", escalated: "full" });
export type ThreadLevelRefusal = { ok: false; reason: "above-ceiling" | "level-unavailable"; message: string };

export function threadLevelAllowed(policy: { ceiling: PermissionLevel }, agent: FlexibleLevelAgent, level: FlexibleLevel, proven: FlexibleProvenMatrix = FLEXIBLE_PROVEN): { ok: true; how: string } | ThreadLevelRefusal {
  const entry = proven[agent]?.[level], top = TOP[policy.ceiling];
  if (entry === undefined || RANK[level] === undefined) return { ok: false, reason: "level-unavailable", message: "That agent or level isn't one Toolroll knows. Nothing was started." };
  if (top === undefined || RANK[level] > RANK[top]) return { ok: false, reason: "above-ceiling", message: `Your organisation's permission ceiling doesn't allow ${FLEXIBLE_LEVEL_WORDS[level]} threads. Nothing was started.` };
  if (!entry.offered) return { ok: false, reason: "level-unavailable", message: `${AGENT_WORDS[agent]} threads can't run at ${FLEXIBLE_LEVEL_WORDS[level]}: ${entry.why}. Nothing was started.` };
  if (policy.ceiling === "safe" && entry.asksBeforeEveryAction !== true) return { ok: false, reason: "above-ceiling", message: `Your organisation's permission ceiling allows only a Supervised that asks before every step, and ${AGENT_WORDS[agent]}'s doesn't yet. Nothing was started.` };
  return { ok: true, how: entry.how };
}

// 3. Laptop / Local-Owner Ship Seal & Flexible Merge Guards
export function laptopShipProblem(store: Pick<Store, "handle">, input: { owner: string; localGeneration?: number }): string | null {
  let mode: Record<string, unknown> | undefined;
  try { mode = store.handle.prepare("SELECT owner, generation, enabled FROM local_mode WHERE id = 1").get(); } catch { return "this install's local mode can't be read"; }
  if (mode === undefined || Number(mode["enabled"]) !== 1 || String(mode["owner"]) !== input.owner) return "this install isn't in laptop mode for you";
  if (input.localGeneration !== undefined && Number(mode["generation"]) !== input.localGeneration) return "laptop mode changed since you shipped it";
  if (store.handle.prepare("SELECT 1 AS hit FROM approver WHERE password_set = 1 AND revoked_at IS NULL LIMIT 1").get() !== undefined) return "an account on this install has a password now";
  if (store.handle.prepare("SELECT 1 AS hit FROM sso_identity LIMIT 1").get() !== undefined) return "an identity provider sign-in is linked on this install";
  const approvers = store.handle.prepare("SELECT name FROM approver WHERE revoked_at IS NULL AND role = 'approver'").all().map(r => String(r["name"]));
  return approvers.length !== 1 || approvers[0] !== input.owner ? "this install has another approver" : installModeNow(store).mode !== "solo" ? "this install isn't solo any more" : null;
}
export function laptopShipBinding(store: Pick<Store, "handle">, ship: string): { owner: string; localGeneration: number; accountGeneration: number } | null {
  const r = store.handle.prepare("SELECT owner, local_generation, account_generation FROM flexible_ship_laptop WHERE ship = ?").get(ship);
  return r === undefined ? null : { owner: String(r["owner"]), localGeneration: Number(r["local_generation"]), accountGeneration: Number(r["account_generation"]) };
}
const verifyLaptopShipSeal = (store: Pick<Store, "handle">, row: Record<string, unknown> | undefined, col: string, by: string, candidate: string | null, localGeneration: number | null) =>
  row !== undefined && row["approved_by"] === by && row["state"] === "imported" && row["proof"] === "local-owner" && row[col] === candidate && localGeneration !== null && laptopShipProblem(store, { owner: by, localGeneration }) === null;
export function laptopShipSealAllowed(store: Pick<Store, "handle">, input: { by: string; taskId: string; candidate: string | null }): boolean {
  const m = /^flexible-([0-9a-f]{32})$/.exec(input.taskId); if (m === null) return false;
  const b = laptopShipBinding(store, m[1]!);
  return verifyLaptopShipSeal(store, store.handle.prepare("SELECT approved_by, state, candidate, proof FROM flexible_ship WHERE id = ?").get(m[1]), "candidate", input.by, input.candidate, b !== null && b.owner === input.by ? b.localGeneration : null);
}
export function directChatShipSealAllowed(store: Pick<Store, "handle">, input: { by: string; taskId: string; candidate: string | null }): boolean {
  const m = /^dc-([0-9a-f]{32})$/.exec(input.taskId); if (m === null) return false;
  const row = store.handle.prepare("SELECT approved_by, state, candidate_sha, proof, local_generation FROM direct_chat_ship WHERE id = ?").get(m[1]) as Record<string, unknown> | undefined;
  return verifyLaptopShipSeal(store, row, "candidate_sha", input.by, input.candidate, typeof row?.["local_generation"] === "number" ? row["local_generation"] : null);
}
export const FLEXIBLE_FILED_PREFIX = "flexible:", FLEXIBLE_MERGE_WORDS = "This result came from a Flexible thread. It merges only by itself, through its Ship, after its check passed on this exact commit.";
export type MergeRoad = "pull-request" | "merge-when-green" | "publish-sweep" | "publish-merge" | "publish-refire";
export function flexibleMergeRefusal(store: Store, taskId: string | null, road: MergeRoad, authority: { ship?: string; token?: string; anyway?: boolean } = {}, moment: "start" | "reserve" = "start"): string | null {
  if (taskId === null) return null;
  const via = store.filedViaOf(taskId); if (via === null || !via.startsWith(FLEXIBLE_FILED_PREFIX)) return null;
  if (road !== "pull-request" || authority.anyway === true || authority.ship === undefined || authority.token === undefined || `${FLEXIBLE_FILED_PREFIX}${authority.ship}` !== via) return FLEXIBLE_MERGE_WORDS;
  let row: Record<string, unknown> | undefined;
  try { row = store.handle.prepare("SELECT state, merge_token FROM flexible_ship WHERE id = ? AND task_id = ?").get(authority.ship, taskId) as Record<string, unknown> | undefined; } catch { return FLEXIBLE_MERGE_WORDS; }
  if (row === undefined) return FLEXIBLE_MERGE_WORDS;
  return (moment === "start" && row["state"] === "completed") || (row["state"] === "merging" && row["merge_token"] === authority.token) ? null : FLEXIBLE_MERGE_WORDS;
}
export const FLEXIBLE_CANDIDATE_FIXED = "A Flexible Ship's task checks exactly the commit its Ship imported, so its prepared commit can't be replaced. Ship again from the thread instead.";
export const flexibleCandidateChangeRefusal = (store: Store, taskId: string, prev: string | null | undefined, next: string | null | undefined): string | null =>
  prev == null || (next ?? null) === prev || store.filedViaOf(taskId)?.startsWith(FLEXIBLE_FILED_PREFIX) !== true ? null : FLEXIBLE_CANDIDATE_FIXED;
export function flexibleAdoption(store: Store, taskId: string, prepared: string | null, scopeDigest: string | null): { adopt: { importRef: string; candidate: string } } | { refuse: string } | null {
  const via = store.filedViaOf(taskId); if (via === null || !via.startsWith(FLEXIBLE_FILED_PREFIX)) return null;
  const refusal = { refuse: "This task came from a Flexible thread, and its prepared commit isn't exactly the commit its Ship imported and sealed, so nothing was committed. Ship again from the thread." };
  let row: Record<string, unknown> | undefined;
  try { row = store.handle.prepare("SELECT id, candidate, import_ref, scope_digest, state FROM flexible_ship WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined; } catch { return refusal; }
  if (row === undefined || via !== `${FLEXIBLE_FILED_PREFIX}${String(row["id"])}` || !["armed", "completed"].includes(String(row["state"]))) return refusal;
  return prepared !== null && prepared === row["candidate"] && scopeDigest !== null && scopeDigest === row["scope_digest"] ? { adopt: { importRef: String(row["import_ref"]), candidate: prepared } } : refusal;
}

// 4. Flexible Terms, Delegation & Runtime
export type FlexibleStarters = "signer" | "approvers-with-access";
export type FlexibleNetwork = "confined" | "open";
export type FlexibleCaps = { liveThreads: number; turnsPerDayProject: number; turnsPerDayPerson: number; measuredMicrousdPerDay: number | null };
export type FlexibleTerms = { version: 1 | 2; repo: string; signer: string; signerGeneration: number; starters: FlexibleStarters; passwordFreeUpTo: FlexibleLevel; max: FlexibleLevel; default: FlexibleLevel; network: FlexibleNetwork; caps: FlexibleCaps };
export const FLEXIBLE_TERMS_VERSION = USE_TOOLROLL_GUARD ? 2 : 1;
export const FLEXIBLE_DEFAULT_CAPS: Readonly<FlexibleCaps> = Object.freeze({ liveThreads: 3, turnsPerDayProject: 300, turnsPerDayPerson: 150, measuredMicrousdPerDay: null });
const CAP_LIMITS = { liveThreads: 20, turnsPerDayProject: 10_000, turnsPerDayPerson: 10_000, measuredMicrousdPerDay: 100_000 * 1_000_000 } as const;
const rank = (level: FlexibleLevel): number => FLEXIBLE_LEVELS.indexOf(level);
const lowest = (a: FlexibleLevel, b: FlexibleLevel): FlexibleLevel => (rank(a) <= rank(b) ? a : b);
export const isFlexibleLevel = (v: unknown): v is FlexibleLevel => typeof v === "string" && (FLEXIBLE_LEVELS as readonly string[]).includes(v);
export const flexibleCeilingAllows = (ceiling: PermissionLevel, level: FlexibleLevel): boolean => { const top = TOP[ceiling] ?? null; return top !== null && rank(level) <= rank(top); };
export const flexibleTermsJson = (terms: FlexibleTerms): string => canonicalJson(terms);
export const flexibleDigestOf = (terms: FlexibleTerms): string => createHash("sha256").update(`standing-orders:flexible:${flexibleTermsJson(terms)}`, "utf8").digest("hex").slice(0, 32);

const TERMS_KEYS = ["caps", "default", "max", "network", "passwordFreeUpTo", "repo", "signer", "signerGeneration", "starters", "version"];
const CAPS_KEYS = ["liveThreads", "measuredMicrousdPerDay", "turnsPerDayPerson", "turnsPerDayProject"];
const plainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exactKeys = (v: Record<string, unknown>, keys: readonly string[]) => { const own = Object.keys(v).sort(); return own.length === keys.length && own.every((k, i) => k === keys[i]); };
const countOk = (v: unknown, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max;
const safeText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);

function validTerms(v: unknown): v is FlexibleTerms {
  if (!plainObject(v) || !exactKeys(v, TERMS_KEYS) || !plainObject(v["caps"]) || !exactKeys(v["caps"], CAPS_KEYS)) return false;
  const c = v["caps"];
  if (!countOk(c["liveThreads"], CAP_LIMITS.liveThreads) || !countOk(c["turnsPerDayProject"], CAP_LIMITS.turnsPerDayProject) || !countOk(c["turnsPerDayPerson"], CAP_LIMITS.turnsPerDayPerson)) return false;
  if (c["measuredMicrousdPerDay"] !== null && !countOk(c["measuredMicrousdPerDay"], CAP_LIMITS.measuredMicrousdPerDay)) return false;
  if ((v["version"] !== 1 && v["version"] !== 2) || !safeText(v["repo"], 4096) || !v["repo"].startsWith("/") || !safeText(v["signer"], 200) || !countOk(v["signerGeneration"], Number.MAX_SAFE_INTEGER)) return false;
  if ((v["starters"] !== "signer" && v["starters"] !== "approvers-with-access") || (v["network"] !== "confined" && v["network"] !== "open")) return false;
  return isFlexibleLevel(v["passwordFreeUpTo"]) && isFlexibleLevel(v["max"]) && isFlexibleLevel(v["default"]) && rank(v["default"]) <= rank(v["passwordFreeUpTo"]) && rank(v["passwordFreeUpTo"]) <= rank(v["max"]);
}
export function flexibleTermsFromJson(json: unknown): FlexibleTerms | null {
  if (typeof json !== "string" || json.length > 16_384) return null;
  try { const parsed = JSON.parse(json) as unknown; return validTerms(parsed) && canonicalJson(parsed) === json ? parsed : null; } catch { return null; }
}
export function flexibleNarrowerOrEqual(next: FlexibleTerms, signed: FlexibleTerms): boolean {
  if (next.version !== signed.version || next.repo !== signed.repo || next.signer !== signed.signer || next.signerGeneration !== signed.signerGeneration || next.network !== signed.network) return false;
  if (next.starters !== signed.starters && next.starters !== "signer") return false;
  if (rank(next.max) > rank(signed.max) || rank(next.passwordFreeUpTo) > rank(signed.passwordFreeUpTo) || rank(next.default) > rank(signed.default)) return false;
  const a = next.caps, b = signed.caps;
  return a.liveThreads <= b.liveThreads && a.turnsPerDayProject <= b.turnsPerDayProject && a.turnsPerDayPerson <= b.turnsPerDayPerson
    && (b.measuredMicrousdPerDay === null || (a.measuredMicrousdPerDay !== null && a.measuredMicrousdPerDay <= b.measuredMicrousdPerDay));
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const qGet = (s: { handle: { prepare(sql: string): { get(...a: unknown[]): unknown } } }, sql: string, ...a: unknown[]) => s.handle.prepare(sql).get(...a) as Record<string, unknown> | undefined;
const qAll = (s: { handle: { prepare(sql: string): { all(...a: unknown[]): unknown[] } } }, sql: string, ...a: unknown[]) => s.handle.prepare(sql).all(...a) as Record<string, unknown>[];
const qRun = (s: { handle: { prepare(sql: string): { run(...a: unknown[]): { changes: number | bigint; lastInsertRowid?: number | bigint } } } }, sql: string, ...a: unknown[]) => s.handle.prepare(sql).run(...a);
const policyAction = (store: Store, at: string, actor: string, repo: string | null, action: string, outcome: string, detail: string | null) =>
  store.recordAction({ at, actor, repo, taskId: null, runId: null, source: "policy", action, outcome, detail });
const emitPolicy = (store: Store, at: string, actor: string, repo: string | null, action: string, outcome: string, detail: string | null) => { policyAction(store, at, actor, repo, action, outcome, detail); store.bumpWake(); };
const LEGACY_FULL_ACCESS_WORDS = "Full access removes the agent's permission prompts inside the sandbox only. It never lets the agent leave the sandbox, use your keychain or SSH agent, read or change Toolroll's own data, write to your repository directly, or change how agents are started. It covers the agent's own tools, its MCP servers and plugins, and every program they start. Answering an agent's request never runs anything outside the sandbox, and if the sandbox can't hold, the thread doesn't run.";
export const FULL_ACCESS_WORDS = "Full access lets the agent and its tools run commands without asking. The agent can use this computer and the network. It can’t access Toolroll’s own data.";
export const OPEN_NETWORK_WORDS = [
  "The agent can send your files and conversation to any website.",
  "If it finds a credential Toolroll missed, such as a token in a project file, it can use it, including to push code anywhere that credential reaches. Branch protection and Toolroll's own push limits don't stop a credential the agent finds itself.",
  "Turn on branch protection for your default branch anyway.",
] as const;

export function flexibleTermsWords(terms: FlexibleTerms): string[] {
  const who = terms.starters === "signer" ? `Only ${terms.signer} may` : "People who can approve work in this project may";
  const start = `${who} start Flexible threads at ${FLEXIBLE_LEVEL_WORDS[terms.passwordFreeUpTo]} without a password.`;
  const raise = rank(terms.max) > rank(terms.passwordFreeUpTo) ? ` A thread can be raised to ${FLEXIBLE_LEVEL_WORDS[terms.max]} with that person's password.` : "";
  const levels: string[] = [];
  if (rank(terms.max) >= rank("full")) levels.push(terms.version === 1 ? LEGACY_FULL_ACCESS_WORDS : FULL_ACCESS_WORDS);
  if (rank(terms.max) >= rank("auto")) levels.push("Auto lets the agent run routine commands and asks before risky actions.");
  levels.push("Supervised asks you before each command and file change.");
  const c = terms.caps, spend = c.measuredMicrousdPerDay === null ? "" : ` New turns stop once today's measured spend reaches $${(c.measuredMicrousdPerDay / 1_000_000).toFixed(2)}; a turn already running may go past it.`;
  return [
    `${start}${raise} New threads start at ${FLEXIBLE_LEVEL_WORDS[terms.default]}.`, ...levels,
    "Each thread works in its own copy of the repository, on its own branch, and can read the repository's whole history. Toolroll merges its work only after the required check passes on that exact commit.",
    `Limits: ${plural(c.liveThreads, "thread")} at once, ${plural(c.turnsPerDayProject, "agent turn")} a day in this project, ${plural(c.turnsPerDayPerson, "turn")} a day per person. A limit on turns doesn't limit what one turn costs.${spend}`,
    ...(terms.network === "open" ? OPEN_NETWORK_WORDS : []),
    "This lasts until someone turns it off or lowers it, or until your account or access changes, the project needs two people to approve, or the organisation's permission ceiling drops. Turning it off or lowering it stops new threads at once.",
  ];
}

export type FlexibleLapse = "signer-revoked" | "signer-changed" | "signer-not-approver" | "signer-lost-access" | "two-person" | "network-changed" | "ceiling-lowered";
export const FLEXIBLE_LAPSE_WORDS: Readonly<Record<FlexibleLapse, string>> = Object.freeze({
  "signer-revoked": "The person who turned it on no longer has an account.",
  "signer-changed": "The account of the person who turned it on changed (password, role or project access).",
  "signer-not-approver": "The person who turned it on can no longer approve work.",
  "signer-lost-access": "The person who turned it on lost access to this project.",
  "two-person": "This project now needs two people to approve work.",
  "network-changed": "Toolroll no longer limits what threads can reach. Approve them again.",
  "ceiling-lowered": "The organisation's permission ceiling no longer allows these terms.",
});
export type FlexibleRow = { id: number; terms: FlexibleTerms; digest: string; signedDigest: string; signedBy: string; signedAt: string; changedBy: string; changedAt: string };
export type FlexibleStanding = { state: "secure" } | ({ state: "on" } & FlexibleRow) | ({ state: "lapsed"; reason: FlexibleLapse } & FlexibleRow) | { state: "unreadable"; id: number | null };
export const flexibleNetworkOf = (store: Store, repo: string): FlexibleNetwork => (store.projectNetwork(repo).mode === "open" ? "open" : "confined");
export const flexibleTwoPerson = (store: Store, repo: string): boolean => { const r = store.approvalRules(repo); return r.notRequester || r.protectProject; };

function approverHere(store: Store, name: string, repo: string): { generation: number } | null {
  const account = store.accountOf(name);
  return account !== null && account.revokedAt === null && account.role === "approver" && store.accountCanAccess(name, repo) ? { generation: account.generation } : null;
}
function lapseOf(store: Store, terms: FlexibleTerms): FlexibleLapse | null {
  const account = store.accountOf(terms.signer);
  if (account === null || account.revokedAt !== null) return "signer-revoked";
  if (account.generation !== terms.signerGeneration) return "signer-changed";
  if (account.role !== "approver") return "signer-not-approver";
  if (!store.accountCanAccess(terms.signer, terms.repo)) return "signer-lost-access";
  if (flexibleTwoPerson(store, terms.repo)) return "two-person";
  if (promisedLimit({ flexible: terms.version, network: terms.network }) || terms.version !== FLEXIBLE_TERMS_VERSION || flexibleNetworkOf(store, terms.repo) !== terms.network) return "network-changed";
  return flexibleCeilingAllows(store.orgPolicy().ceiling, terms.max) ? null : "ceiling-lowered";
}
function standingRefusal(standing: FlexibleStanding): FlexibleRefusal | null {
  return standing.state === "secure" ? refuse("not-flexible") : standing.state === "unreadable" ? refuse("terms-unreadable") : standing.state === "lapsed" ? lapsed(standing.reason) : null;
}
export function flexibleStanding(store: Store, repo: string): FlexibleStanding {
  let row: Record<string, unknown> | undefined;
  try { row = qGet(store, "SELECT * FROM flexible_terms WHERE repo = ? AND ended_at IS NULL", repo); } catch { return { state: "unreadable", id: null }; }
  if (row === undefined) return { state: "secure" };
  const terms = flexibleTermsFromJson(row["terms_json"]), signed = flexibleTermsFromJson(row["signed_terms_json"]);
  if (terms === null || signed === null || flexibleDigestOf(terms) !== row["digest"] || flexibleDigestOf(signed) !== row["signed_digest"]
    || row["repo"] !== repo || terms.repo !== repo || signed.signer !== row["signed_by"] || !flexibleNarrowerOrEqual(terms, signed)) return { state: "unreadable", id: Number(row["id"]) };
  const read: FlexibleRow = { id: Number(row["id"]), terms, digest: String(row["digest"]), signedDigest: String(row["signed_digest"]), signedBy: String(row["signed_by"]), signedAt: String(row["signed_at"]), changedBy: String(row["changed_by"]), changedAt: String(row["changed_at"]) };
  const lapse = lapseOf(store, read.terms);
  return lapse === null ? { state: "on", ...read } : { state: "lapsed", reason: lapse, ...read };
}

/** Whether the project's last approval ended because Toolroll's limits changed, and nobody has approved again since. */
export function flexibleAwaitsApproval(store: Store, repo: string): boolean {
  const last = qGet(store, "SELECT end_reason, end_detail FROM flexible_terms WHERE repo = ? ORDER BY id DESC LIMIT 1", repo);
  return last?.["end_reason"] === "lapsed" && last["end_detail"] === "network-changed";
}

export type FlexibleRefusalReason = "not-available" | "not-an-approver" | "proof-required" | "two-person" | "above-ceiling" | "invalid-choice" | "terms-changed" | "not-flexible" | "terms-lapsed" | "terms-unreadable" | "not-lower" | "stale-generation" | "not-a-starter" | "above-max";
export type FlexibleRefusal = { ok: false; reason: FlexibleRefusalReason; message: string };
export const FLEXIBLE_UNAVAILABLE = "Interactive agent threads are off: Settings → General, or `toolroll config set flexible on`.";
const TERMS_WORDS: Readonly<Record<Exclude<FlexibleRefusalReason, "terms-lapsed">, string>> = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE, "not-an-approver": "Only an approver for this project can do that. Nothing changed.",
  "proof-required": "Turning on Flexible needs your password, typed now. Nothing changed.",
  "two-person": "This project needs two people to approve work, so it can't be Flexible. Nothing changed.",
  "above-ceiling": "The organisation's permission ceiling doesn't allow that level. Nothing changed.",
  "invalid-choice": "Choose Supervised, Auto or Full access, with new threads starting no higher than the highest level. Nothing changed.",
  "terms-changed": "The terms changed since they were shown. Read them again before agreeing. Nothing changed.",
  "not-flexible": "This project isn't Flexible.", "terms-unreadable": "This project's Flexible terms can't be read, so they allow nothing. Turn Flexible off, then on again.",
  "not-lower": "Lowering can't raise a level. Turn Flexible on again, with your password, to sign higher terms. Nothing changed.",
  "stale-generation": "Your account changed since this started. Sign in again and retry.",
  "not-a-starter": "These terms let only the person who turned Flexible on start threads.",
  "above-max": "That level is above what this project's Flexible terms allow.",
});
const refuse = (reason: Exclude<FlexibleRefusalReason, "terms-lapsed">): FlexibleRefusal => ({ ok: false, reason, message: TERMS_WORDS[reason] });
const lapsed = (lapse: FlexibleLapse): FlexibleRefusal => ({ ok: false, reason: "terms-lapsed", message: lapse === "network-changed" ? FLEXIBLE_LAPSE_WORDS[lapse] : `This project's Flexible terms no longer count. ${FLEXIBLE_LAPSE_WORDS[lapse]} Turn it on again to sign new terms.` });
export type FlexibleChoice = { max?: FlexibleLevel; default?: FlexibleLevel };

export function proposedFlexibleTerms(store: Store, repo: string, signer: string, choice: FlexibleChoice = {}): { ok: true; terms: FlexibleTerms; digest: string } | FlexibleRefusal {
  const standing = approverHere(store, signer, repo); if (standing === null) return refuse("not-an-approver");
  if (flexibleTwoPerson(store, repo)) return refuse("two-person");
  const ceiling = store.orgPolicy().ceiling, ceilingTop = ([...FLEXIBLE_LEVELS].reverse() as FlexibleLevel[]).find(l => flexibleCeilingAllows(ceiling, l)) ?? null;
  if (ceilingTop === null) return refuse("above-ceiling");
  const max = choice.max ?? ceilingTop, level = choice.default ?? max;
  if (!isFlexibleLevel(max) || !isFlexibleLevel(level) || rank(level) > rank(max)) return refuse("invalid-choice");
  if (!flexibleCeilingAllows(ceiling, max)) return refuse("above-ceiling");
  const terms: FlexibleTerms = { version: FLEXIBLE_TERMS_VERSION, repo, signer, signerGeneration: standing.generation, starters: "approvers-with-access", passwordFreeUpTo: max, max, default: level, network: flexibleNetworkOf(store, repo), caps: { ...FLEXIBLE_DEFAULT_CAPS } };
  return validTerms(terms) ? { ok: true, terms, digest: flexibleDigestOf(terms) } : refuse("invalid-choice");
}
const levelsWords = (t: FlexibleTerms) => `max ${t.max}, password-free ${t.passwordFreeUpTo}, default ${t.default}`;
function endTermsRow(store: Store, id: number, reason: "off" | "lowered" | "replaced" | "lapsed", by: string, detail: string | null, now: Date): boolean {
  const at = now.toISOString();
  if (Number(qRun(store, "UPDATE flexible_terms SET ended_at = ?, ended_by = ?, end_reason = ?, end_detail = ? WHERE id = ? AND ended_at IS NULL", at, by, reason, detail, id).changes) !== 1) return false;
  for (const s of qAll(store, "SELECT id, repo, task_id FROM flexible_ship WHERE delegation_id = ? AND state IN ('armed', 'completed')", id)) {
    qRun(store, "UPDATE flexible_ship SET state = 'cancelled', detail = ?, state_at = ? WHERE id = ? AND state IN ('armed', 'completed')", `the project's Flexible terms it was shipped under ended (${reason})`, at, String(s["id"]));
    policyAction(store, at, by, String(s["repo"]), "flexible merge cancelled", "cancelled", `ship ${String(s["id"])} · the Flexible terms ended (${reason})`);
  }
  return true;
}
function insertTermsRow(store: Store, row: { repo: string; terms: FlexibleTerms; signedJson: string; signedDigest: string; signedBy: string; signedAt: string; proof: "password-now" | "sso-now"; changedBy: string; derivedFrom: number | null }, now: Date): number {
  return Number(store.handle.prepare("INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at, derived_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(row.repo, flexibleTermsJson(row.terms), flexibleDigestOf(row.terms), row.signedJson, row.signedDigest, row.signedBy, row.signedAt, row.proof, row.changedBy, now.toISOString(), row.derivedFrom).lastInsertRowid);
}

export function enableFlexible(store: Store, input: { repo: string; by: string; proof: string; choice?: FlexibleChoice; shownDigest: string; now: Date }): { ok: true; id: number; digest: string; terms: FlexibleTerms; replaced: boolean } | FlexibleRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  if (input.proof !== "password-now" && input.proof !== "sso-now") return refuse("proof-required");
  const proof = input.proof;
  return store.transact(() => {
    const proposed = proposedFlexibleTerms(store, input.repo, input.by, input.choice ?? {}); if (!proposed.ok) return proposed;
    if (proposed.digest !== input.shownDigest) return refuse("terms-changed");
    const live = qGet(store, "SELECT id FROM flexible_terms WHERE repo = ? AND ended_at IS NULL", input.repo), replaced = live !== undefined;
    if (replaced) endTermsRow(store, Number(live["id"]), "replaced", input.by, null, input.now);
    const json = flexibleTermsJson(proposed.terms), id = insertTermsRow(store, { repo: input.repo, terms: proposed.terms, signedJson: json, signedDigest: proposed.digest, signedBy: input.by, signedAt: input.now.toISOString(), proof, changedBy: input.by, derivedFrom: null }, input.now);
    emitPolicy(store, input.now.toISOString(), input.by, input.repo, "flexible turned on", "on", `terms ${proposed.digest} · ${levelsWords(proposed.terms)} · network ${proposed.terms.network}${replaced ? " · replaced earlier terms" : ""}`);
    return { ok: true as const, id, digest: proposed.digest, terms: proposed.terms, replaced };
  });
}

export function lowerFlexible(store: Store, input: { repo: string; by: string; max: FlexibleLevel; now: Date }): { ok: true; changed: boolean; digest: string; terms: FlexibleTerms } | FlexibleRefusal {
  if (!isFlexibleLevel(input.max)) return refuse("invalid-choice");
  return store.transact(() => {
    if (approverHere(store, input.by, input.repo) === null) return refuse("not-an-approver");
    const standing = flexibleStanding(store, input.repo), bad = standingRefusal(standing);
    if (bad !== null) return bad;
    if (standing.state !== "on") return refuse("not-flexible");
    const cur = standing.terms; if (rank(input.max) > rank(cur.max)) return refuse("not-lower");
    const next: FlexibleTerms = { ...cur, max: input.max, passwordFreeUpTo: lowest(cur.passwordFreeUpTo, input.max), default: lowest(cur.default, input.max) };
    if (flexibleTermsJson(next) === flexibleTermsJson(cur)) return { ok: true as const, changed: false, digest: standing.digest, terms: cur };
    const signed = qGet(store, "SELECT signed_terms_json, proof FROM flexible_terms WHERE id = ?", standing.id)!;
    endTermsRow(store, standing.id, "lowered", input.by, null, input.now);
    insertTermsRow(store, { repo: input.repo, terms: next, signedJson: String(signed["signed_terms_json"]), signedDigest: standing.signedDigest, signedBy: standing.signedBy, signedAt: standing.signedAt, proof: signed["proof"] === "sso-now" ? "sso-now" : "password-now", changedBy: input.by, derivedFrom: standing.id }, input.now);
    emitPolicy(store, input.now.toISOString(), input.by, input.repo, "flexible lowered", "lowered", `${levelsWords(cur)} → ${levelsWords(next)} · terms ${flexibleDigestOf(next)}`);
    return { ok: true as const, changed: true, digest: flexibleDigestOf(next), terms: next };
  });
}

export function turnFlexibleOff(store: Store, input: { repo: string; by: string; now: Date }): { ok: true; changed: boolean } | FlexibleRefusal {
  return store.transact(() => {
    if (approverHere(store, input.by, input.repo) === null) return refuse("not-an-approver");
    const live = qGet(store, "SELECT id FROM flexible_terms WHERE repo = ? AND ended_at IS NULL", input.repo);
    if (live === undefined) return { ok: true as const, changed: false };
    endTermsRow(store, Number(live["id"]), "off", input.by, null, input.now);
    emitPolicy(store, input.now.toISOString(), input.by, input.repo, "flexible turned off", "off", null);
    return { ok: true as const, changed: true };
  });
}

export function endLapsedFlexible(store: Store, which: { signer: string } | { repo: string } | "all", by: string, now: Date): number {
  const db = store.handle; db.exec("SAVEPOINT flexible_lapse");
  try {
    const sql = `SELECT repo, signed_by FROM flexible_terms WHERE ended_at IS NULL${which === "all" ? "" : "repo" in which ? " AND repo = ?" : " AND signed_by = ?"}`;
    const rows = qAll(store, sql, ...(which === "all" ? [] : ["repo" in which ? which.repo : which.signer]));
    let ended = 0;
    for (const row of rows) {
      const repo = String(row["repo"]), standing = flexibleStanding(store, repo);
      if (standing.state !== "lapsed" || !endTermsRow(store, standing.id, "lapsed", by, standing.reason, now)) continue;
      policyAction(store, now.toISOString(), by, repo, "flexible terms lapsed", "lapsed", FLEXIBLE_LAPSE_WORDS[standing.reason]); ended++;
    }
    db.exec("RELEASE flexible_lapse"); return ended;
  } catch { db.exec("ROLLBACK TO flexible_lapse"); db.exec("RELEASE flexible_lapse"); return 0; }
}

export function flexibleDelegationAtUse(store: Store, input: { repo: string; starter: { name: string; generation: number }; digest: string; level: FlexibleLevel; freshProof: boolean; now?: Date }): { ok: true; termsId: number; digest: string; terms: FlexibleTerms } | FlexibleRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  return store.transact(() => {
    const standing = flexibleStanding(store, input.repo), bad = standingRefusal(standing);
    if (standing.state === "lapsed" && standing.reason === "network-changed" && input.now) {
      endLapsedFlexible(store, { repo: input.repo }, "Toolroll", input.now);
    }
    if (bad !== null) return standing.state === "secure" && flexibleAwaitsApproval(store, input.repo) ? lapsed("network-changed") : bad;
    if (standing.state !== "on") return refuse("not-flexible");
    if (standing.digest !== input.digest) return refuse("terms-changed");
    const account = store.accountOf(input.starter.name);
    if (account === null || account.revokedAt !== null || account.role !== "approver" || !store.accountCanAccess(input.starter.name, input.repo)) return refuse("not-an-approver");
    if (account.generation !== input.starter.generation) return refuse("stale-generation");
    const terms = standing.terms;
    if (terms.starters === "signer" && input.starter.name !== terms.signer) return refuse("not-a-starter");
    if (!isFlexibleLevel(input.level) || rank(input.level) > rank(terms.max)) return refuse("above-max");
    if (!flexibleCeilingAllows(store.orgPolicy().ceiling, input.level)) return refuse("above-ceiling");
    if (rank(input.level) > rank(terms.passwordFreeUpTo) && input.freshProof !== true) return { ok: false as const, reason: "proof-required" as const, message: `Starting at ${FLEXIBLE_LEVEL_WORDS[input.level]} needs your password.` };
    return { ok: true as const, termsId: standing.id, digest: standing.digest, terms };
  });
}

export type FlexibleSettingsView = { repo: string; standing: FlexibleStanding; proposal: { terms: FlexibleTerms; digest: string } | { problem: string }; canChange: boolean };
export function flexibleSettingsView(store: Store, repo: string, viewer: { name: string; canChange: boolean }): FlexibleSettingsView | undefined {
  const standing = flexibleStanding(store, repo), on = flexibleAvailable(store);
  if (!on && standing.state === "secure") return undefined;
  const proposed = !on ? refuse("not-available") : viewer.canChange ? proposedFlexibleTerms(store, repo, viewer.name) : refuse("not-an-approver");
  return { repo, standing, canChange: viewer.canChange, proposal: proposed.ok ? { terms: proposed.terms, digest: proposed.digest } : { problem: proposed.message.replace(/ Nothing changed\.$/, "") } };
}

export type FlexibleRuntime = "stream-json" | "interactive";
export function flexibleRuntime(store: Pick<Store, "handle">, thread: string): FlexibleRuntime {
  const row = store.handle.prepare("SELECT runtime FROM flexible_thread_runtime WHERE thread = ?").get(thread);
  if (row === undefined) return "stream-json";
  if (row["runtime"] !== "stream-json" && row["runtime"] !== "interactive") throw new Error("unreadable thread runtime");
  return row["runtime"];
}
export function recordFlexibleRuntime(store: Store, thread: string, runtime: FlexibleRuntime): void {
  if (Number(store.handle.prepare("UPDATE flexible_thread_runtime SET runtime = ?, chosen = 1 WHERE thread = ?").run(runtime, thread).changes) !== 1) throw new Error("missing thread runtime");
}

// 5. Turn Admission & Accounting
export type FlexibleTurnStatus = "admitted" | "running" | "finished" | "interrupted" | "unknown" | "withdrawn";
export type FlexibleCostBasis = "measured" | "estimated" | "unknown";
export type FlexibleTurnProvider = "claude" | "codex";
export type FlexibleTurnRow = {
  id: string; thread: string; seq: number; repo: string; owner: string; ownerGeneration: number; termsId: number; termsDigest: string; level: FlexibleLevel;
  provider: FlexibleTurnProvider; model: string; billing: Billing; requestKey: string; holder: string; admittedAt: string; utcDay: string; status: FlexibleTurnStatus;
  startedAt: string | null; endedAt: string | null; tokensIn: number; tokensOut: number; costMicrousd: number; relayCalls: number; costBasis: FlexibleCostBasis | null;
};
export type FlexibleInstallationCaps = { liveThreads: number | null; turnsPerDay: number | null; measuredMicrousdPerDay: number | null };
export type FlexibleCap = "project-threads" | "project-turns" | "person-turns" | "project-dollars" | "installation-threads" | "installation-turns" | "installation-dollars" | "mode-runs" | "mode-dollars" | "plan" | "budget";
export type FlexibleTurnRefusalReason = "not-available" | "invalid-request" | "thread-unknown" | "thread-not-ready" | "not-owner" | "already-sent" | "turn-in-progress" | "level-pending" | "cap-reached" | "spend-unknown" | "turn-unknown" | "turn-not-admitted" | "turn-not-running" | "held-elsewhere" | "not-an-operator" | "request-changed" | "turn-expired" | "level-unavailable" | "thread-ended";
export type FlexibleTurnRefusal = { ok: false; reason: FlexibleTurnRefusalReason | FlexibleRefusalReason; message: string; cap?: FlexibleCap; resetsAt?: string | null };
export type FlexibleClock = () => Date;
export type FlexibleTurnRequest = { thread: string; starter: { name: string; generation: number }; digest: string; level: FlexibleLevel; freshProof: boolean; provider: FlexibleTurnProvider; model: string; billing: Billing; requestKey: string; holder: string; opening?: boolean; clock?: FlexibleClock };
export type FlexibleTurnAdmission = { ok: true; turn: string; seq: number; replayed: boolean; resent?: { seq: number; detail: string | null } };
export type FlexibleUsage = { tokensIn: number; tokensOut: number; costUsd: number | null };

const TURN_ID = /^[0-9a-f]{32}$/, TURN_KEY = /^[A-Za-z0-9._:-]{1,128}$/, TURN_MODEL = /^[A-Za-z0-9._:/@+-]{1,200}$/, AGAIN = ":again-";
const optText = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const nextUtcDay = (now: Date): string => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
const dollars = (microusd: number) => `$${(microusd / 1_000_000).toFixed(2)}`;
const PROVIDER_WORDS: Readonly<Record<FlexibleTurnProvider, string>> = Object.freeze({ claude: "Claude", codex: "Codex" });
const TOMORROW = "New turns can start after midnight UTC.";
const clockOk = (clock: unknown): boolean => clock === undefined || typeof clock === "function";
const capReached = (cap: FlexibleCap, message: string, resetsAt: string | null): FlexibleTurnRefusal => ({ ok: false, reason: "cap-reached", message, cap, resetsAt });
const threadEnded = (store: Store, thread: string): boolean => store.handle.prepare("SELECT 1 AS ended FROM flexible_thread_meta WHERE thread = ? AND ended_at IS NOT NULL").get(thread) !== undefined;
function timeOf(clock: FlexibleClock | undefined): Date {
  const now = (clock ?? (() => new Date()))();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("the Flexible turn clock gave no usable time");
  return now;
}
const readTurn = (r: Record<string, unknown> | undefined): FlexibleTurnRow | null => r === undefined ? null : {
  id: String(r["id"]), thread: String(r["thread"]), seq: Number(r["seq"]), repo: String(r["repo"]), owner: String(r["owner"]), ownerGeneration: Number(r["owner_generation"]),
  termsId: Number(r["terms_id"]), termsDigest: String(r["terms_digest"]), level: String(r["level"]) as FlexibleLevel, provider: String(r["provider"]) as FlexibleTurnProvider,
  model: String(r["model"]), billing: r["billing"] === "subscription" ? "subscription" : "api-key", requestKey: String(r["request_key"]), holder: String(r["holder"]),
  admittedAt: String(r["admitted_at"]), utcDay: String(r["utc_day"]), status: String(r["status"]) as FlexibleTurnStatus, startedAt: optText(r["started_at"]), endedAt: optText(r["ended_at"]),
  tokensIn: Number(r["tokens_in"]), tokensOut: Number(r["tokens_out"]), costMicrousd: Number(r["cost_microusd"]), relayCalls: Number(r["relay_calls"]), costBasis: r["cost_basis"] === null ? null : String(r["cost_basis"]) as FlexibleCostBasis,
};
export const flexibleTurn = (store: Store, id: string): FlexibleTurnRow | null => TURN_ID.test(id) ? readTurn(qGet(store, "SELECT * FROM thread_turn WHERE id = ?", id)) : null;
export function flexibleInstallationCaps(store: Store): FlexibleInstallationCaps {
  const r = qGet(store, "SELECT live_threads, turns_per_day, measured_microusd_per_day FROM flexible_installation_caps WHERE id = 1"), limit = (v: unknown) => (v == null ? null : Number(v));
  return { liveThreads: limit(r?.["live_threads"]), turnsPerDay: limit(r?.["turns_per_day"]), measuredMicrousdPerDay: limit(r?.["measured_microusd_per_day"]) };
}

const TURN_WORDS: Readonly<Record<Exclude<FlexibleTurnRefusalReason, "cap-reached" | "spend-unknown" | "level-pending" | "level-unavailable">, string>> = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE, "invalid-request": "That turn request isn't one Toolroll can read. Nothing was started.",
  "thread-unknown": "There's no such thread.", "thread-not-ready": "This thread isn't ready, so it can't take a turn. Start a new thread.",
  "not-owner": "Only the person who started this thread can send it messages.", "already-sent": "That message already started a turn. Nothing new was started.",
  "turn-in-progress": "This thread is already working on a turn. Wait for it to finish, or stop it.", "turn-unknown": "There's no such turn.",
  "turn-not-admitted": "This turn isn't waiting to start, so it wasn't started again.", "turn-not-running": "This turn isn't running, so nothing was charged to it.",
  "held-elsewhere": "Another Toolroll process holds this turn, so this one didn't touch it.",
  "not-an-operator": "Only an instance operator can change the installation's Flexible limits. Nothing changed.",
  "request-changed": "That message is already waiting to start with different settings (level, agent, billing or session). Send it again as a new message.",
  "turn-expired": "This turn waited past midnight UTC, so it didn't start. Send the message again.", "thread-ended": "This thread has ended. Start a new thread to go on.",
});
const turnRefuse = (reason: keyof typeof TURN_WORDS): FlexibleTurnRefusal => ({ ok: false, reason, message: TURN_WORDS[reason] });

function usageOf(store: Store, day: string, repo: string | null) {
  const where = repo === null ? "" : " AND repo = ?";
  const today = qGet(store, `SELECT COUNT(*) AS turns, COALESCE(SUM(cost_microusd), 0) AS spent, COALESCE(SUM(CASE WHEN billing = 'api-key' AND status IN ('finished', 'interrupted', 'unknown') AND (cost_basis = 'unknown' OR id IN (SELECT turn FROM thread_relay_pending)) THEN 1 ELSE 0 END), 0) AS blind FROM thread_turn WHERE utc_day = ? AND status <> 'withdrawn'${where}`, ...(repo === null ? [day] : [day, repo]))!;
  const live = qGet(store, `SELECT COUNT(DISTINCT thread) AS n FROM thread_turn WHERE status IN ('admitted', 'running')${where}`, ...(repo === null ? [] : [repo]))!;
  return { threads: Number(live["n"]), turns: Number(today["turns"]), spent: Number(today["spent"]), blind: Number(today["blind"]) };
}
function dollarsRefusal(cap: FlexibleCap, who: string, limit: number | null, usage: { spent: number; blind: number }, now: Date): FlexibleTurnRefusal | null {
  if (limit === null) return null;
  if (usage.blind > 0) return { ok: false, reason: "spend-unknown", cap, resetsAt: nextUtcDay(now), message: `A turn today on an API key ended without a cost Toolroll could measure, so ${who} ${dollars(limit)} daily limit can't be checked. ${TOMORROW}` };
  return usage.spent >= limit ? capReached(cap, `${who[0]!.toUpperCase()}${who.slice(1)} measured spend today reached its ${dollars(limit)} limit. ${TOMORROW}`, nextUtcDay(now)) : null;
}
function planSpent(store: Store, provider: FlexibleTurnProvider, now: Date): { until: string | null } | null {
  const stamp = now.toISOString();
  const win = qGet(store, "SELECT resets_at FROM provider_limit WHERE provider = ? AND (provider NOT IN ('gemini', 'antigravity') OR window IN ('five_hour', 'seven_day')) AND reached = 1 AND (resets_at IS NULL OR resets_at > ?) ORDER BY resets_at IS NULL DESC, resets_at DESC LIMIT 1", provider, stamp);
  if (win !== undefined) return { until: optText(win["resets_at"]) };
  const quota = qGet(store, "SELECT reset_at FROM quota WHERE provider = ? AND state = 'exhausted' AND (reset_at IS NULL OR reset_at > ?) ORDER BY reset_at IS NULL DESC, reset_at DESC LIMIT 1", provider, stamp);
  return quota === undefined ? null : { until: optText(quota["reset_at"]) };
}
function modeDollarCap(store: Store, repo: string, now: Date): number | null {
  const mode = store.activeMode(repo, now); if (mode === null) return null;
  try { const terms = JSON.parse(mode.termsJson) as { dailyMeasuredCapMicrousd?: unknown }; return typeof terms.dailyMeasuredCapMicrousd === "number" ? terms.dailyMeasuredCapMicrousd : null; } catch { return null; }
}
const reservedStarts = (store: Store, repo: string, day: string): number => Number(qGet(store, "SELECT reserved_starts FROM mode_rail WHERE repo = ? AND utc_day = ?", repo, day)?.["reserved_starts"] ?? 0);
type PrepareHandle = { handle: { prepare(sql: string): { run(...args: unknown[]): { changes: number | bigint }; get(...args: unknown[]): Record<string, unknown> | undefined } } };
export const withdrawTurn = (store: PrepareHandle, turn: { id: string; repo: string; utcDay: string; relayCalls: number; startedAt: string | null }, detail: string, at: string): void => {
  if (turn.relayCalls === 0 && turn.startedAt === null && Number(qGet(store, "SELECT rail_reserved FROM thread_turn WHERE id = ?", turn.id)?.["rail_reserved"] ?? 0) === 1) {
    qRun(store, "UPDATE mode_rail SET reserved_starts = reserved_starts - 1 WHERE repo = ? AND utc_day = ? AND reserved_starts > 0", turn.repo, turn.utcDay);
  }
  qRun(store, "UPDATE thread_turn SET status = 'withdrawn', ended_at = ?, end_detail = ? WHERE id = ? AND status = 'admitted'", at, detail.slice(0, 2000), turn.id);
};
export const interruptTurnRow = (store: PrepareHandle, turn: Pick<FlexibleTurnRow, "id" | "billing" | "costBasis">, detail: string, at: string, whereStatus = ""): boolean => {
  const basis: FlexibleCostBasis = turn.billing === "subscription" ? turn.costBasis ?? "unknown" : "unknown";
  const changed = Number(qRun(store, `UPDATE thread_turn SET status = 'interrupted', ended_at = ?, end_detail = ?, cost_basis = ? WHERE id = ?${whereStatus}`, at, detail.slice(0, 2000), basis, turn.id).changes) === 1;
  if (changed) relayCancel({ turn: turn.id });
  return changed;
};
function budgetRefusal(store: Store, repo: string, person: string, provider: FlexibleTurnProvider, now: Date): FlexibleTurnRefusal | null {
  const hard = store.budgets().filter(one => one.hardStop);
  if (hard.length === 0) return null;
  const month = monthOf(now), items = spendItems(store.handle, month.from, month.to), mine = budgetStates(hard, items).filter(o => countsToward({ project: repo, person, subagent: null } as SpendItem, o));
  if (mine.length === 0) return null;
  const over = mine.find(o => o.spentMicrousd >= o.limitMicrousd) ?? null;
  if (over !== null) return capReached("budget", `${budgetHoldWords({ over, why: "used-up", unpricedProvider: null, remainingMicrousd: null }, month.name)}. Turns on an API key wait for next month or a higher budget.`, month.to);
  const blind = mine.find(b => items.some(i => i.kind === "flexible" && i.microusd === null && countsToward(i, b))) ?? null;
  if (blind !== null) return { ok: false, reason: "spend-unknown", cap: "budget", resetsAt: month.to, message: `A turn this month on an API key ended without a cost Toolroll could measure, so ${budgetLabel(blind).replace(/^The /, "the ")} budget can't be checked. Turns on an API key it covers wait for next month.` };
  return canPrice(store.handle, provider) ? null : capReached("budget", `${budgetHoldWords({ over: mine[0]!, why: "unpriced", unpricedProvider: provider, remainingMicrousd: null }, month.name)}.`, null);
}
function modeSpentToday(store: Store, repo: string, day: string): number {
  const runs = store.handle.prepare("SELECT COALESCE(SUM(CAST(ROUND(run.cost_usd * 1000000) AS INTEGER)), 0) AS total FROM run JOIN task_ref ON task_ref.id = run.task_ref WHERE task_ref.repo = ? AND run.cost_usd IS NOT NULL AND run.provider_started_at >= ? AND run.provider_started_at < ?").get(repo, `${day}T00:00:00.000Z`, `${day}T23:59:59.999Z`);
  const threads = store.handle.prepare("SELECT COALESCE(SUM(cost_microusd), 0) AS total FROM thread_turn WHERE repo = ? AND utc_day = ? AND status <> 'withdrawn'").get(repo, day);
  return Number(runs?.["total"] ?? 0) + Number(threads?.["total"] ?? 0);
}
function spendRefusal(store: Store, repo: string, owner: string, provider: FlexibleTurnProvider, billing: Billing, terms: FlexibleTerms, now: Date, modeReached: boolean): FlexibleTurnRefusal | null {
  const day = now.toISOString().slice(0, 10), own = flexibleInstallationCaps(store);
  if (own.measuredMicrousdPerDay !== null) { const r = dollarsRefusal("installation-dollars", "the installation's", own.measuredMicrousdPerDay, usageOf(store, day, null), now); if (r !== null) return r; }
  const project = usageOf(store, day, repo), proj = dollarsRefusal("project-dollars", "this project's", terms.caps.measuredMicrousdPerDay, project, now);
  if (proj !== null) return proj;
  const modeCap = modeDollarCap(store, repo, now);
  if (modeCap !== null && (project.blind > 0 || modeReached)) { const r = dollarsRefusal("mode-dollars", "this project's mode", modeCap, { spent: modeReached ? modeSpentToday(store, repo, day) : 0, blind: project.blind }, now); if (r !== null) return r; }
  if (billing === "subscription") {
    const spent = planSpent(store, provider, now); if (spent === null) return null;
    return capReached("plan", `Your ${PROVIDER_WORDS[provider]} plan's usage limit is reached. New turns can start ${spent.until === null ? "when it resets" : `after it resets at ${spent.until.slice(11, 16)} UTC on ${spent.until.slice(0, 10)}`}.`, spent.until);
  }
  return budgetRefusal(store, repo, owner, provider, now);
}

const validRequest = (i: FlexibleTurnRequest): boolean =>
  typeof i === "object" && i !== null && TURN_ID.test(i.thread) && typeof i.starter?.name === "string" && Number.isSafeInteger(i.starter.generation)
  && typeof i.digest === "string" && isFlexibleLevel(i.level) && typeof i.freshProof === "boolean" && (i.provider === "claude" || i.provider === "codex")
  && typeof i.model === "string" && TURN_MODEL.test(i.model) && (i.billing === "subscription" || i.billing === "api-key")
  && typeof i.requestKey === "string" && TURN_KEY.test(i.requestKey) && typeof i.holder === "string" && TURN_KEY.test(i.holder)
  && (i.opening === undefined || typeof i.opening === "boolean") && clockOk(i.clock);
const turnLaunched = (store: Store, turn: string): boolean => qGet(store, "SELECT 1 AS hit FROM action_ledger WHERE action = 'flexible agent launched' AND detail LIKE ? LIMIT 1", `turn ${turn} · %`) !== undefined;
const personTurnsToday = (store: Store, person: string, day: string) => Number(qGet(store, "SELECT COUNT(*) AS n FROM thread_turn WHERE owner = ? AND utc_day = ? AND status <> 'withdrawn'", person, day)!["n"]);
function countsRefusal(store: Store, repo: string, person: string, terms: FlexibleTerms, now: Date): FlexibleTurnRefusal | null {
  const day = now.toISOString().slice(0, 10), tomorrow = nextUtcDay(now), caps = terms.caps, project = usageOf(store, day, repo);
  if (project.threads >= caps.liveThreads) return capReached("project-threads", `This project already has ${plural(project.threads, "thread")} working, the most its Flexible terms allow. Try again when one finishes.`, null);
  if (project.turns >= caps.turnsPerDayProject) return capReached("project-turns", `This project used its ${plural(caps.turnsPerDayProject, "agent turn")} for today. ${TOMORROW}`, tomorrow);
  if (personTurnsToday(store, person, day) >= caps.turnsPerDayPerson) return capReached("person-turns", `You used your ${plural(caps.turnsPerDayPerson, "agent turn")} for today across Flexible projects. ${TOMORROW}`, tomorrow);
  const own = flexibleInstallationCaps(store);
  if (own.liveThreads !== null || own.turnsPerDay !== null) {
    const all = usageOf(store, day, null);
    if (own.liveThreads !== null && all.threads >= own.liveThreads) return capReached("installation-threads", `Toolroll already has ${plural(all.threads, "thread")} working, the most this installation allows. Try again when one finishes.`, null);
    if (own.turnsPerDay !== null && all.turns >= own.turnsPerDay) return capReached("installation-turns", `This installation used its ${plural(own.turnsPerDay, "agent turn")} for today. ${TOMORROW}`, tomorrow);
  }
  return null;
}
function deliveredWords(turn: FlexibleTurnRow, detail: string | null): string {
  const state = turn.status === "running" ? "it is still working" : turn.status === "finished" ? "it finished" : turn.status === "interrupted" ? "it was stopped" : "its outcome is unknown";
  const why = detail === null || detail.trim() === "" || turn.status === "running" || turn.status === "finished" ? "" : ` (${detail.trim().slice(0, 300)})`;
  return `That message already reached the agent in turn ${turn.seq}, and ${state}${why}. Nothing new was started.`;
}

export function admitFlexibleTurn(store: Store, input: FlexibleTurnRequest): FlexibleTurnAdmission | FlexibleTurnRefusal {
  if (!flexibleAvailable(store)) return turnRefuse("not-available");
  if (!validRequest(input)) return turnRefuse("invalid-request");
  return store.transact((): FlexibleTurnAdmission | FlexibleTurnRefusal => {
    const now = timeOf(input.clock), thread = qGet(store, "SELECT repo, state, created_by, live_pid FROM flexible_thread WHERE id = ?", input.thread);
    if (thread === undefined) return turnRefuse("thread-unknown");
    const opening = input.opening === true && thread["state"] === "preparing" && qGet(store, "SELECT 1 AS hit FROM thread_turn WHERE thread = ? LIMIT 1", input.thread) === undefined;
    if (thread["state"] !== "ready" && !opening) return turnRefuse("thread-not-ready");
    if (thread["created_by"] !== input.starter.name) return turnRefuse("not-owner");
    if (threadEnded(store, input.thread)) return turnRefuse("thread-ended");
    const repo = String(thread["repo"]), delegation = flexibleDelegationAtUse(store, { now, repo, starter: input.starter, digest: input.digest, level: input.level, freshProof: input.freshProof });
    if (!delegation.ok) return delegation;
    const attempts = qAll(store, "SELECT * FROM thread_turn WHERE thread = ? AND (request_key = ? OR substr(request_key, 1, ?) = ?) AND status <> 'withdrawn' ORDER BY seq DESC", input.thread, input.requestKey, input.requestKey.length + AGAIN.length, `${input.requestKey}${AGAIN}`);
    let same = readTurn(attempts[0]), requestKey = input.requestKey, resent: { seq: number; detail: string | null } | undefined;
    if (same !== null && same.status !== "admitted") {
      const detail = optText(attempts[0]!["end_detail"]);
      if (same.status === "running" || turnLaunched(store, same.id)) return { ok: false as const, reason: "already-sent" as const, message: deliveredWords(same, detail) };
      requestKey = `${input.requestKey}${AGAIN}${attempts.length}`;
      if (requestKey.length > 128) return turnRefuse("already-sent");
      resent = { seq: same.seq, detail }; same = null;
    }
    if (same !== null) {
      if (same.termsId !== delegation.termsId) withdrawTurn(store, same, "admitted under terms that have since ended", now.toISOString());
      else {
        const exact = same.owner === input.starter.name && same.ownerGeneration === input.starter.generation && same.termsDigest === delegation.digest && same.level === input.level && same.provider === input.provider && same.model === input.model && same.billing === input.billing && same.holder === input.holder;
        return exact ? { ok: true as const, turn: same.id, seq: same.seq, replayed: true } : turnRefuse("request-changed");
      }
    }
    if (qGet(store, "SELECT 1 AS hit FROM thread_turn WHERE thread = ? AND status IN ('admitted', 'running')", input.thread) !== undefined) return turnRefuse("turn-in-progress");
    const launch = qGet(store, "SELECT level, provider, state FROM flexible_thread_launch WHERE thread = ? AND state <> 'exited'", input.thread);
    if (launch !== undefined) {
      if (launch["state"] !== "live") return { ok: false as const, reason: "level-pending" as const, message: "Some of this thread's agent's processes are still being stopped, so no new turn starts until they have. Try again in a moment." };
      if (launch["level"] !== input.level || launch["provider"] !== input.provider) {
        const was = isFlexibleLevel(launch["level"]) ? FLEXIBLE_LEVEL_WORDS[launch["level"]] : "another level";
        return { ok: false as const, reason: "level-pending" as const, message: `This thread's agent is still running at ${was}. Stop it, and its next turn starts at ${FLEXIBLE_LEVEL_WORDS[input.level]}.` };
      }
    }
    const chosen = qGet(store, "SELECT level FROM flexible_thread_level WHERE thread = ?", input.thread), chosenLevel = chosen !== undefined && isFlexibleLevel(chosen["level"]) ? chosen["level"] : null;
    if (chosenLevel !== null && rank(input.level) > rank(chosenLevel) && input.freshProof !== true) return { ok: false as const, reason: "proof-required" as const, message: `This thread was lowered to ${FLEXIBLE_LEVEL_WORDS[chosenLevel]}. Raising it to ${FLEXIBLE_LEVEL_WORDS[input.level]} needs your password.` };
    const allowed = threadLevelAllowed(store.orgPolicy(), input.provider, input.level); if (!allowed.ok) return allowed;
    const limits = countsRefusal(store, repo, input.starter.name, delegation.terms, now) ?? spendRefusal(store, repo, input.starter.name, input.provider, input.billing, delegation.terms, now, false);
    if (limits !== null) return limits;
    const day = now.toISOString().slice(0, 10), before = reservedStarts(store, repo, day), rail = store.reserveModeRail(repo, 1, now);
    if (!rail.ok) return capReached(rail.rail === "daily-runs" ? "mode-runs" : "mode-dollars", `This project's mode limits it: ${rail.detail}.`, nextUtcDay(now));
    const railReserved = reservedStarts(store, repo, day) > before ? 1 : 0, id = randomBytes(16).toString("hex"), seq = Number(qGet(store, "SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM thread_turn WHERE thread = ?", input.thread)!["n"]), at = now.toISOString();
    qRun(store, "INSERT INTO thread_turn (id, thread, seq, repo, owner, owner_generation, terms_id, terms_digest, level, provider, model, billing, request_key, holder, admitted_at, utc_day, rail_reserved, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'admitted')", id, input.thread, seq, repo, input.starter.name, input.starter.generation, delegation.termsId, delegation.digest, input.level, input.provider, input.model, input.billing, requestKey, input.holder, at, day, railReserved);
    if (chosenLevel !== null && rank(input.level) > rank(chosenLevel)) qRun(store, "UPDATE flexible_thread_level SET level = ?, set_by = ?, set_at = ? WHERE thread = ?", input.level, input.starter.name, at, input.thread);
    policyAction(store, at, input.starter.name, repo, "flexible turn admitted", "admitted", `thread ${input.thread} · turn ${seq} · ${input.level} · ${input.provider} ${input.model} · ${input.billing} · terms ${delegation.digest}`);
    return { ok: true as const, turn: id, seq, replayed: false, ...(resent === undefined ? {} : { resent }) };
  });
}

export function beginFlexibleTurn(store: Store, input: { turn: string; holder: string; clock?: FlexibleClock }): { ok: true; turn: FlexibleTurnRow } | FlexibleTurnRefusal {
  if (!flexibleAvailable(store)) return turnRefuse("not-available");
  if (!clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact((): { ok: true; turn: FlexibleTurnRow } | FlexibleTurnRefusal => {
    const now = timeOf(input.clock), turn = flexibleTurn(store, input.turn);
    if (turn === null) return turnRefuse("turn-unknown");
    if (turn.status !== "admitted") return turnRefuse("turn-not-admitted");
    if (turn.holder !== input.holder) return turnRefuse("held-elsewhere");
    const at = now.toISOString(), withdraw = (r: FlexibleTurnRefusal) => { withdrawTurn(store, turn, r.message, at); return r; };
    if (at.slice(0, 10) !== turn.utcDay) return withdraw(turnRefuse("turn-expired"));
    const thread = qGet(store, "SELECT state, created_by FROM flexible_thread WHERE id = ?", turn.thread);
    if (thread === undefined || thread["state"] !== "ready") return withdraw(turnRefuse("thread-not-ready"));
    if (thread["created_by"] !== turn.owner) return withdraw(turnRefuse("not-owner"));
    if (threadEnded(store, turn.thread)) return withdraw(turnRefuse("thread-ended"));
    const delegation = flexibleDelegationAtUse(store, { now, repo: turn.repo, starter: { name: turn.owner, generation: turn.ownerGeneration }, digest: turn.termsDigest, level: turn.level, freshProof: true });
    if (!delegation.ok) return withdraw(delegation);
    const chosen = qGet(store, "SELECT level FROM flexible_thread_level WHERE thread = ?", turn.thread);
    if (chosen !== undefined && isFlexibleLevel(chosen["level"]) && rank(turn.level) > rank(chosen["level"])) return withdraw({ ok: false, reason: "level-pending", message: `This thread was lowered to ${FLEXIBLE_LEVEL_WORDS[chosen["level"]]} after this message was sent, so it didn't start. Send it again.` });
    if (delegation.termsId !== turn.termsId) return withdraw({ ok: false, reason: "terms-changed", message: "This project's Flexible terms changed since this turn was admitted, so it didn't start. Send the message again." });
    const spend = spendRefusal(store, turn.repo, turn.owner, turn.provider, turn.billing, delegation.terms, now, true);
    if (spend !== null) return withdraw(spend);
    qRun(store, "UPDATE thread_turn SET status = 'running', started_at = ? WHERE id = ? AND status = 'admitted'", at, turn.id);
    const epoch = Number(qGet(store, "SELECT epoch FROM flexible_sign_in_epoch WHERE person = ?", turn.owner)?.["epoch"] ?? 0);
    qRun(store, "INSERT INTO flexible_turn_dispatch (turn, person, sign_in_epoch, account_generation) VALUES (?, ?, ?, ?) ON CONFLICT (turn) DO NOTHING", turn.id, turn.owner, epoch, turn.ownerGeneration);
    return { ok: true as const, turn: flexibleTurn(store, turn.id)! };
  });
}

const BASIS_RANK: Readonly<Record<FlexibleCostBasis, number>> = Object.freeze({ measured: 0, estimated: 1, unknown: 2 });
const worse = (a: FlexibleCostBasis | null, b: FlexibleCostBasis): FlexibleCostBasis => (a === null || BASIS_RANK[b] > BASIS_RANK[a] ? b : a);
const validUsage = (u: FlexibleUsage): boolean => typeof u === "object" && u !== null && Number.isSafeInteger(u.tokensIn) && u.tokensIn >= 0 && Number.isSafeInteger(u.tokensOut) && u.tokensOut >= 0 && (u.costUsd === null || (typeof u.costUsd === "number" && Number.isFinite(u.costUsd) && u.costUsd >= 0));
function priced(store: Store, turn: FlexibleTurnRow, usage: FlexibleUsage, model: string): { microusd: number; basis: FlexibleCostBasis } {
  const price = priceWork(store.handle, { provider: turn.provider, model, costUsd: usage.costUsd, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, billing: turn.billing });
  return price.microusd === null || price.source === "unpriced" ? { microusd: 0, basis: "unknown" } : { microusd: Math.max(0, price.microusd), basis: price.source === "reported" ? "measured" : "estimated" };
}
export function chargeFlexibleTurn(store: Store, input: { turn: string; usage: FlexibleUsage; model?: string; incomplete?: boolean }): { ok: true; costMicrousd: number; basis: FlexibleCostBasis } | FlexibleTurnRefusal {
  if (!validUsage(input.usage) || (input.model !== undefined && (typeof input.model !== "string" || !TURN_MODEL.test(input.model))) || (input.incomplete !== undefined && typeof input.incomplete !== "boolean")) return turnRefuse("invalid-request");
  return store.transact((): { ok: true; costMicrousd: number; basis: FlexibleCostBasis } | FlexibleTurnRefusal => {
    const turn = flexibleTurn(store, input.turn); if (turn === null) return turnRefuse("turn-unknown");
    if (turn.status === "admitted" || turn.status === "withdrawn") return turnRefuse("turn-not-running");
    const p = priced(store, turn, input.usage, input.model ?? turn.model), cost = input.incomplete === true ? { microusd: p.microusd, basis: "unknown" as const } : p;
    const basis = turn.status === "running" ? worse(turn.costBasis, cost.basis) : cost.basis === "unknown" ? "unknown" : turn.costBasis!;
    qRun(store, "UPDATE thread_turn SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ?, cost_microusd = cost_microusd + ?, relay_calls = relay_calls + 1, cost_basis = ? WHERE id = ?", input.usage.tokensIn, input.usage.tokensOut, cost.microusd, basis, turn.id);
    return { ok: true as const, costMicrousd: cost.microusd, basis: cost.basis };
  });
}
export function finishFlexibleTurn(store: Store, input: { turn: string; holder: string; outcome: "finished" | "unknown"; usage: FlexibleUsage | null; detail?: string; clock?: FlexibleClock }): { ok: true; turn: FlexibleTurnRow } | FlexibleTurnRefusal {
  if ((input.outcome !== "finished" && input.outcome !== "unknown") || (input.usage !== null && !validUsage(input.usage)) || !clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact((): { ok: true; turn: FlexibleTurnRow } | FlexibleTurnRefusal => {
    const turn = flexibleTurn(store, input.turn); if (turn === null) return turnRefuse("turn-unknown");
    if (turn.status !== "running") return turnRefuse("turn-not-running");
    if (turn.holder !== input.holder) return turnRefuse("held-elsewhere");
    const at = timeOf(input.clock).toISOString(), detail = input.detail === undefined ? null : input.detail.slice(0, 2000);
    if (turn.relayCalls === 0 && input.usage !== null) {
      const cost = priced(store, turn, input.usage, turn.model);
      qRun(store, "UPDATE thread_turn SET status = ?, ended_at = ?, end_detail = ?, tokens_in = ?, tokens_out = ?, cost_microusd = ?, cost_basis = ? WHERE id = ?", input.outcome, at, detail, input.usage.tokensIn, input.usage.tokensOut, cost.microusd, cost.basis, turn.id);
    } else qRun(store, "UPDATE thread_turn SET status = ?, ended_at = ?, end_detail = ?, cost_basis = ? WHERE id = ?", input.outcome, at, detail, turn.relayCalls > 0 ? (turn.costBasis ?? "unknown") : "unknown", turn.id);
    relayCancel({ turn: turn.id });
    return { ok: true as const, turn: flexibleTurn(store, turn.id)! };
  });
}
const endMatchingTurns = (store: Store, sql: string, args: unknown[], at: string, detail: string, opts: { interrupt?: boolean; interruptDetail?: string; except?: string; maxLevel?: FlexibleLevel } = {}) => {
  let withdrawn = 0, interrupted = 0;
  for (const row of qAll(store, sql, ...args)) {
    const turn = readTurn(row)!;
    if ((opts.except !== undefined && turn.id === opts.except) || (opts.maxLevel !== undefined && rank(turn.level) <= rank(opts.maxLevel))) continue;
    if (turn.status === "admitted") { withdrawTurn(store, turn, detail, at); withdrawn++; }
    else if (opts.interrupt && interruptTurnRow(store, turn, opts.interruptDetail ?? detail, at, " AND status = 'running'")) interrupted++;
  }
  return { withdrawn, interrupted };
};
export function interruptFlexibleTurnsOf(store: Store, input: { holder: string; clock?: FlexibleClock }): { ok: true; withdrawn: number; interrupted: number } | FlexibleTurnRefusal {
  if (typeof input.holder !== "string" || !TURN_KEY.test(input.holder) || !clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact(() => {
    const at = timeOf(input.clock).toISOString();
    const res = endMatchingTurns(store, "SELECT * FROM thread_turn WHERE holder = ? AND status IN ('admitted', 'running') ORDER BY admitted_at, id", [input.holder], at, "not started before Toolroll restarted", { interrupt: true, interruptDetail: "interrupted when Toolroll restarted" });
    if (res.withdrawn + res.interrupted > 0) policyAction(store, at, "toolroll", null, "flexible turns ended at restart", "interrupted", `${plural(res.interrupted, "turn")} interrupted, ${plural(res.withdrawn, "turn")} not started withdrawn`);
    return { ok: true as const, ...res };
  });
}

const INSTALLATION_LIMITS = { liveThreads: 1000, turnsPerDay: 1_000_000, measuredMicrousdPerDay: 100_000_000 * 1_000_000 } as const;
const limitOk = (v: unknown, max: number) => v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max);
export function setFlexibleInstallationCaps(store: Store, input: { by: string; caps: FlexibleInstallationCaps; clock?: FlexibleClock }): { ok: true; caps: FlexibleInstallationCaps } | FlexibleTurnRefusal {
  const caps = input.caps;
  if (typeof caps !== "object" || caps === null || !limitOk(caps.liveThreads, INSTALLATION_LIMITS.liveThreads) || !limitOk(caps.turnsPerDay, INSTALLATION_LIMITS.turnsPerDay) || !limitOk(caps.measuredMicrousdPerDay, INSTALLATION_LIMITS.measuredMicrousdPerDay) || !clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact(() => {
    const account = store.accountOf(input.by);
    if (account === null || account.revokedAt !== null || !store.isInstanceOperator(input.by)) return turnRefuse("not-an-operator");
    const before = flexibleInstallationCaps(store), tighter = (now: number | null, was: number | null) => now !== null && (was === null || now <= was);
    if (!flexibleAvailable(store) && !(tighter(caps.liveThreads, before.liveThreads) && tighter(caps.turnsPerDay, before.turnsPerDay) && tighter(caps.measuredMicrousdPerDay, before.measuredMicrousdPerDay))) return turnRefuse("not-available");
    const at = timeOf(input.clock).toISOString(), words = (o: FlexibleInstallationCaps) => `threads ${o.liveThreads ?? "none"}, turns a day ${o.turnsPerDay ?? "none"}, dollars a day ${o.measuredMicrousdPerDay === null ? "none" : dollars(o.measuredMicrousdPerDay)}`;
    qRun(store, "INSERT INTO flexible_installation_caps (id, live_threads, turns_per_day, measured_microusd_per_day, updated_by, updated_at) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET live_threads = excluded.live_threads, turns_per_day = excluded.turns_per_day, measured_microusd_per_day = excluded.measured_microusd_per_day, updated_by = excluded.updated_by, updated_at = excluded.updated_at", caps.liveThreads, caps.turnsPerDay, caps.measuredMicrousdPerDay, input.by, at);
    policyAction(store, at, input.by, null, "flexible installation limits changed", "changed", `${words(before)} → ${words(caps)}`);
    return { ok: true as const, caps: { liveThreads: caps.liveThreads, turnsPerDay: caps.turnsPerDay, measuredMicrousdPerDay: caps.measuredMicrousdPerDay } };
  });
}
export function withdrawFlexibleTurn(store: Store, input: { turn: string; holder: string; detail: string; clock?: FlexibleClock }): { ok: true } | FlexibleTurnRefusal {
  if (typeof input.detail !== "string" || !clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact(() => {
    const at = timeOf(input.clock).toISOString(), turn = flexibleTurn(store, input.turn);
    if (turn === null) return turnRefuse("turn-unknown");
    if (turn.status !== "admitted") return turnRefuse("turn-not-admitted");
    if (turn.holder !== input.holder) return turnRefuse("held-elsewhere");
    withdrawTurn(store, turn, input.detail, at); return { ok: true as const };
  });
}
export function interruptFlexibleThreadTurns(store: Store, input: { thread: string; detail: string; clock?: FlexibleClock; except?: string }): { ok: true; withdrawn: number; interrupted: number } | FlexibleTurnRefusal {
  if (typeof input.thread !== "string" || typeof input.detail !== "string" || !clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact(() => ({ ok: true as const, ...endMatchingTurns(store, "SELECT * FROM thread_turn WHERE thread = ? AND status IN ('admitted', 'running')", [input.thread], timeOf(input.clock).toISOString(), input.detail, { interrupt: true, ...(input.except === undefined ? {} : { except: input.except }) }) }));
}
export function withdrawFlexibleTurnsAbove(store: Store, input: { thread: string; level: FlexibleLevel; detail: string; clock?: FlexibleClock }): { ok: true; withdrawn: number } | FlexibleTurnRefusal {
  if (typeof input.thread !== "string" || !isFlexibleLevel(input.level) || typeof input.detail !== "string" || !clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact(() => ({ ok: true as const, withdrawn: endMatchingTurns(store, "SELECT * FROM thread_turn WHERE thread = ? AND status = 'admitted'", [input.thread], timeOf(input.clock).toISOString(), input.detail, { maxLevel: input.level }).withdrawn }));
}
export function interruptFlexibleTurnSignIn(store: Store, input: { turn: string; detail: string; clock?: FlexibleClock }): { ok: true; interrupted: boolean } | FlexibleTurnRefusal {
  if (typeof input.turn !== "string" || typeof input.detail !== "string" || !clockOk(input.clock)) return turnRefuse("invalid-request");
  return store.transact(() => { const t = flexibleTurn(store, input.turn); return { ok: true as const, interrupted: t !== null && t.status === "running" && interruptTurnRow(store, t, input.detail, timeOf(input.clock).toISOString(), " AND status = 'running'") }; });
}
// 6. Relay Upstreams Constant & Process-Local Cancellation Bus
export type RelayCredentialKind = "api-key" | "setup-token";
export type RelayUpstream = {
  origin: string; routes: readonly { path: string; kind: "messages" | "count-tokens"; queries: readonly string[] }[];
  auth: Readonly<Record<RelayCredentialKind, { header: string; prefix: string; betas: readonly string[]; billing: "api-key" | "subscription"; shape: RegExp }>>;
  passHeaders: Readonly<Record<string, RegExp>>; refused: RegExp; betas: readonly string[]; refusedFields: readonly string[];
  clientToolTypes: readonly string[]; serverToolTypes: Readonly<Record<string, string>>;
  contentBlocks: Readonly<Record<string, readonly string[]>>; serverResultBlocks: readonly string[];
  models: RegExp; helperModels: RegExp; usage: "anthropic-messages"; limits: { maxBodyBytes: number; maxTokens: number; concurrency: number };
};
export const FLEXIBLE_RELAY_UPSTREAMS: Readonly<{ claude: RelayUpstream }> = Object.freeze({
  claude: Object.freeze({
    origin: "https://api.anthropic.com",
    routes: Object.freeze([Object.freeze({ path: "/v1/messages", kind: "messages", queries: Object.freeze(["", "beta=true"]) }), Object.freeze({ path: "/v1/messages/count_tokens", kind: "count-tokens", queries: Object.freeze(["", "beta=true"]) })]),
    auth: Object.freeze({
      "setup-token": Object.freeze({ header: "authorization", prefix: "Bearer ", betas: Object.freeze(["oauth-2025-04-20"]), billing: "subscription", shape: /^sk-ant-oat\d{2}-[A-Za-z0-9_-]{20,400}$/ }),
      "api-key": Object.freeze({ header: "x-api-key", prefix: "", betas: Object.freeze([]), billing: "api-key", shape: /^sk-ant-api\d{2}-[A-Za-z0-9_-]{20,400}$/ }),
    }),
    passHeaders: Object.freeze({ "content-type": /^application\/json(?:;\s*charset=utf-8)?$/i, accept: /^[A-Za-z0-9*/+.;=, -]{1,200}$/, "anthropic-version": /^\d{4}-\d{2}-\d{2}$/, "anthropic-beta": /^[a-z0-9-]{1,80}(?:\s*,\s*[a-z0-9-]{1,80}){0,30}$/, "user-agent": /^[\x20-\x7e]{1,200}$/, "x-app": /^[a-z0-9-]{1,40}$/ }),
    refused: /^(?:x-api-key|authorization|proxy-authorization|cookie|anthropic-(?!version$|beta$).+|x-goog-api-key|.*api[-_]?key.*|.*auth[-_]?token.*)$/,
    betas: Object.freeze(["claude-code-20250219", "interleaved-thinking-2025-05-14", "fine-grained-tool-streaming-2025-05-14", "context-management-2025-06-27", "context-1m-2025-08-07", "prompt-caching-2024-07-31", "token-counting-2024-11-01", "effort-2025-11-24", "tool-examples-2025-10-29"]),
    refusedFields: Object.freeze(["mcp_servers", "container"]), clientToolTypes: Object.freeze(["custom"]),
    // Exact server-side web search only (no container, code execution, web fetch, or dynamic-filter search).
    serverToolTypes: Object.freeze({ web_search_20250305: "web_search" }),
    contentBlocks: Object.freeze({ text: Object.freeze([]), image: Object.freeze(["base64"]), document: Object.freeze(["base64", "text", "content"]), tool_use: Object.freeze([]), tool_result: Object.freeze([]), thinking: Object.freeze([]), redacted_thinking: Object.freeze([]) }),
    serverResultBlocks: Object.freeze(["web_search_tool_result"]),
    models: /^claude-(?:opus|sonnet|haiku|fable)-\d{1,2}(?:-\d{1,2})?(?:-\d{8})?$/, helperModels: /^claude-haiku-\d{1,2}(?:-\d{1,2})?(?:-\d{8})?$/,
    usage: "anthropic-messages", limits: Object.freeze({ maxBodyBytes: 32 * 1024 * 1024, maxTokens: 128_000, concurrency: 6 }),
  }),
});
export type RelayCancel = { turn?: string; launch?: string; digest?: string; person?: string };
type RelayCancelListener = { hear: (cancel: RelayCancel) => void; failed: () => void };
const relayCancelListeners = new Set<RelayCancelListener>();
export const onRelayCancel = (hear: (c: RelayCancel) => void, failed: () => void): (() => void) => { const l = { hear, failed }; relayCancelListeners.add(l); return () => { relayCancelListeners.delete(l); }; };
export function relayCancel(cancel: RelayCancel): void {
  for (const l of [...relayCancelListeners]) { try { l.hear(cancel); } catch { try { l.failed(); } catch { /* relay poll is the last line */ } } }
}
