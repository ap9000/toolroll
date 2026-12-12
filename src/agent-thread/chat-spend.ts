/**
 * Direct Chat spend (docs/every-agent-plan.md step 2): nothing paid chats without passing here.
 *
 * Each turn's billing is decided from its agent, model and model source before the agent starts:
 *
 * - **subscription**: a CLI's own plan login. Unpriced, unrecorded, unchanged.
 * - **priced**: an API key or OpenRouter. Admitted transactionally with the turn's own row (direct_chat_spend): the
 *   unknown-spend hold on that key, the hard monthly budgets read as they are now (reservations count), and the
 *   per-run cap the builders' rule requires (operate.ts: a cap is the backstop and, for an agent that can hold one,
 *   what's left of the budget; an agent that can't hold a required cap doesn't run). The prices are pinned from the
 *   same catalogue builders price with (spend.ts priceFor, else the provider's highest listed price). It settles once:
 *   from the agent's own final usage, in the same transaction that reads that usage from its log (so a replay or a
 *   restart can't count it twice); as unknown spend when the turn ended without one (it counts at what it reserved and
 *   holds that key until a person accepts it, as the lead does); released when the agent never started.
 * - **untrusted**: an agent signed in its own way (Pi, an ACP agent). Its usage report is never priced. It runs only
 *   where an ACP builder would (invoke.ts): no hard budget covers it and no per-run cap is set.
 *
 * Pi is classed as its builds are (pi-build.ts piCredentialSnapshot): a model whose provider Pi is signed in to with a plan's
 * OAuth login is a subscription; anything else of Pi's (an API key, no sign-in, a model with no provider part) is
 * untrusted. Its "default" model is the provider its own settings name as default.
 */
import { ACP_AGENTS, isAcpProvider } from "../acp-agents.js";
import { isProviderId, MONEY_CAPABILITIES } from "../provider.js";
import { readAuthModeStrict } from "../keys.js";
import { budgetLabel, ceilingPriceFor, monthOf, priceFor, reportsCost } from "../spend.js";
import { forgetSpendCache, type Store } from "../store.js";
import type { DirectChatUsage } from "./providers.js";
import { piCredentialSnapshot, type PiCredentialSnapshot } from "../pi-build.js";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Where a Direct Chat turn's model and bill come from. */
export type DirectChatSource = "subscription" | "api-key" | "openrouter" | "agent-login";

/** How a turn would be billed, decided before it starts. */
export type DirectChatBilling =
  | { kind: "subscription" }
  | {
    kind: "priced"; source: "api-key" | "openrouter"; agent: string; model: string;
    /** The provider spend.ts prices this work as (claude, codex, gemini, openrouter). */
    ledgerProvider: string;
    /** Catalogue prices in US dollars per million tokens (micro-dollars per token), pinned at admission. */
    price: { inputUsd: number; outputUsd: number; basis: "catalog" | "ceiling" } | null;
    /** The agent's own output says what the turn cost (Claude's total_cost_usd). */
    reportsCost: boolean;
    /** The agent can hold a per-run dollar cap (Claude's --max-budget-usd). */
    nativeCap: boolean;
    /** The accounting identity of the key the turn launches with (the lead's for the same key, converse.ts
     * credentialKeyOf): an unknown charge on it holds the lead and Direct Chat alike. Null when the key isn't known here. */
    credentialKey: string | null;
  }
  | { kind: "untrusted"; agent: string; model: string };

const KEYED_CHAT_AGENTS = new Set(["claude", "codex", "gemini"]);

/**
 * The billing decision for one turn. A subscription is only a subscription on an agent with a plan login Toolroll
 * knows (Claude, Codex, Gemini); an agent's own sign-in is untrusted unless its billing declaration says plan
 * (`declared`, from Toolroll's own records, never the agent); an API key is priced only on a keyed agent, and anything
 * else is untrusted (fail closed: never read as free).
 */
export function directChatBillingOf(store: Store, input: { agent: string; model: string; source: DirectChatSource; declared?: "plan" | "metered" | null; home?: string; credentialKey?: string | null; pi?: DirectChatPiPin }): DirectChatBilling {
  const { agent, model, source } = input;
  if (source === "subscription") return KEYED_CHAT_AGENTS.has(agent) ? { kind: "subscription" } : { kind: "untrusted", agent, model };
  // Pi's own sign-in, read as its builds read it (never its own word): a plan's OAuth login is its plan. `pi` is the one
  // read the launch is pinned to (directChatPiPin); without it, the files are read now.
  if (source === "agent-login" && agent === "pi" && input.declared == null) {
    // A chat's Pi signs in from PI_CODING_AGENT_DIR when one is set (providers.ts keeps it): not the folder read here.
    if ((process.env["PI_CODING_AGENT_DIR"] ?? "") !== "") return { kind: "untrusted", agent, model };
    const pin = input.pi ?? directChatPiPin(model, input.home ?? homedir());
    return (input.pi === undefined || pin.model === model) && pin.snapshot.login.kind === "plan" ? { kind: "subscription" } : { kind: "untrusted", agent, model };
  }
  if (source === "agent-login") return input.declared === "plan" ? { kind: "subscription" } : { kind: "untrusted", agent, model };
  if (source === "api-key" && !KEYED_CHAT_AGENTS.has(agent)) return { kind: "untrusted", agent, model };
  const ledgerProvider = source === "openrouter" ? "openrouter" : agent;
  const listed = priceFor(store.handle, ledgerProvider, model);
  const ceiling = listed === null ? ceilingPriceFor(store.handle, ledgerProvider) : null;
  const price = listed !== null ? { inputUsd: listed.inputUsd, outputUsd: listed.outputUsd, basis: "catalog" as const }
    : ceiling !== null ? { inputUsd: ceiling.inputUsd, outputUsd: ceiling.outputUsd, basis: "ceiling" as const } : null;
  // OpenRouter runs on the Codex harness (provider.ts openrouter adapter): Codex can't hold a dollar cap.
  const nativeCap = source === "api-key" && isProviderId(agent) && MONEY_CAPABILITIES[agent].nativeDollarCapFlag !== null;
  return { kind: "priced", source, agent, model, ledgerProvider, price, reportsCost: reportsCost(ledgerProvider), nativeCap, credentialKey: input.credentialKey ?? null };
}

/** The model a chat turn launches with and is billed as — one value for both. Pi's "default" becomes the model Pi's
 * own settings name, so a project's .pi settings can't swap in another provider after billing has judged it;
 * unresolved, it stays "default" and bills as untrusted. Every other agent's model is taken as written. */
export function directChatLaunchModel(agent: string, model: string, home: string = homedir()): string {
  return agent === "pi" && model === "default" ? piChatModel(model, home) ?? model : model;
}

/** What a Pi chat turn is billed and launched as, read once: its model (its "default" resolved from Pi's own settings,
 * as directChatLaunchModel does) and its sign-in for that model (pi-build.ts piCredentialSnapshot). */
export type DirectChatPiPin = { model: string; snapshot: PiCredentialSnapshot };
export function directChatPiPin(model: string, home: string = homedir()): DirectChatPiPin {
  const resolved = directChatLaunchModel("pi", model, home);
  return { model: resolved, snapshot: piCredentialSnapshot(resolved === "default" ? null : resolved, home) };
}

/** Whether Pi's files still say what the pin read: the same model and the same sign-in, byte for byte. A Pi chat
 * launches from the operator's own Pi folder, which Pi reads as it starts, so a turn whose pin no longer holds there
 * right before its spawn doesn't start. */
export function directChatPiPinHolds(pin: DirectChatPiPin, model: string, home: string = homedir()): boolean {
  const now = directChatPiPin(model, home);
  return now.model === pin.model && JSON.stringify(now.snapshot) === JSON.stringify(pin.snapshot);
}

/** A Pi chat's model as `provider/model`: "default" is the provider and model Pi's own settings name as its default
 * (what `pi` runs with no --model), and anything else is taken as written. */
function piChatModel(model: string, home: string): string | null {
  if (model !== "default") return model;
  const path = join(home, ".pi", "agent", "settings.json");
  try {
    if (!existsSync(path) || lstatSync(path).size > 2_000_000) return null;
    const settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null;
    const provider = typeof settings?.["defaultProvider"] === "string" ? settings["defaultProvider"].trim() : "";
    const id = typeof settings?.["defaultModel"] === "string" ? settings["defaultModel"].trim() : "";
    if (id === "") return null;
    return id.includes("/") ? id : provider === "" ? null : `${provider}/${id}`;
  } catch { return null; }
}

/**
 * How an agent's builders authenticate, as Direct Chat will honour it: Claude and Codex by their auth-mode setting
 * (keys.ts, the same strict read builders use), OpenRouter always by its key. Direct Chat's Gemini is the Antigravity
 * CLI (agy), which signs in with its own Google login and takes no Gemini key, so it is its plan whatever the Gemini
 * CLI's setting says. Every other agent (Pi, the ACP agents) signs in its own way.
 */
export function directChatAuthModeOf(agent: string, home?: string): { ok: true; source: DirectChatSource } | { ok: false; problem: string } {
  if (agent === "openrouter") return { ok: true, source: "openrouter" };
  if (agent === "gemini") return { ok: true, source: "subscription" };
  if (agent !== "claude" && agent !== "codex") return { ok: true, source: "agent-login" };
  const mode = readAuthModeStrict(agent, home);
  if (!mode.ok) return mode;
  return { ok: true, source: mode.mode === "api-key" ? "api-key" : "subscription" };
}

/**
 * What a Direct Chat launch of an agent with no credential Toolroll establishes bills as: Gemini (agy) on its own
 * Google login, OpenRouter on its key, Pi and the ACP agents on their own sign-ins. A Claude or Codex turn bills as the
 * credential established for it instead (chat-credential.ts: its plan, proved live, or its managed API key); this
 * function's answer for them ("subscription") is never used to admit one.
 */
export function directChatLaunchSource(agent: string): DirectChatSource {
  if (agent === "openrouter") return "openrouter";
  return KEYED_CHAT_AGENTS.has(agent) ? "subscription" : "agent-login";
}

/** What a turn admitted on a paid or untrusted source carries to its launch. */
type DirectChatCharge = { turnId: string; trust: "priced" | "untrusted"; capMicrousd: number | null; reservedMicrousd: number };
type DirectChatRefusal = "turn-changed" | "turn-running" | "held-unknown" | "budget" | "budget-unpriced" | "cap-unenforceable" | "untrusted-budget" | "untrusted-cap";
export type DirectChatAdmission = { ok: true; charge: DirectChatCharge | null } | { ok: false; reason: DirectChatRefusal; message: string };

/** What an uncapped priced turn reserves against the budgets until it settles (clamped to what is left of them). */
const DIRECT_CHAT_RESERVE_MICROUSD = 2_000_000;

const AGENT_WORDS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", openrouter: "OpenRouter", pi: "Pi" };
// An ACP agent by the name a person knows it by (a Gemini chat over ACP is Gemini, never the CLI's id).
const agentWords = (agent: string): string => AGENT_WORDS[agent] ?? (isAcpProvider(agent) ? ACP_AGENTS[agent].name : agent.charAt(0).toUpperCase() + agent.slice(1));
const sourceWords = (billing: Extract<DirectChatBilling, { kind: "priced" }>): string => billing.source === "openrouter" ? "your OpenRouter key" : `your ${agentWords(billing.agent)} API key`;

/**
 * Admits one turn: decides, reserves and writes in one transaction, and `write` (the turn's own row) runs inside it, so
 * a refused turn writes nothing and an admitted one can't exist without its charge. A subscription turn is written as
 * before, with no charge. `billing` given as a function is decided inside that transaction, from records read there (an
 * ACP agent's billing declaration): a declaration changed a moment before can't stand in for the one admitted.
 */
export function admitDirectChatTurn(store: Store, input: { turnId: string; threadId: string; person: string; repo: string; billing: DirectChatBilling | (() => DirectChatBilling); now: Date; resumedSession?: string | null; expectedPredecessor?: string }, write: () => void): DirectChatAdmission {
  const { now } = input;
  return store.transact((): DirectChatAdmission => {
    // Check after asynchronous preparation, under the same write lock as the turn and any charge.
    if (input.expectedPredecessor !== undefined) {
      const last = store.handle.prepare("SELECT id, status FROM direct_chat_turn WHERE thread_id = ? ORDER BY seq DESC LIMIT 1").get(input.threadId);
      if (last?.["id"] !== input.expectedPredecessor || last["status"] !== "completed") {
        return { ok: false, reason: "turn-changed", message: "The conversation changed. Review and edit your message before sending." };
      }
    }
    // The home is reserved in the same transaction as the turn and its charge, across hosts too.
    if (store.handle.prepare("SELECT 1 FROM direct_chat_turn t WHERE t.thread_id = ? AND (t.status = 'running' OR EXISTS (SELECT 1 FROM direct_chat_custody c WHERE c.turn_id = t.id AND c.settled_at IS NULL)) LIMIT 1").get(input.threadId) !== undefined) {
      return { ok: false, reason: "turn-running", message: "A turn is already running or stopping in this chat." };
    }
    const billing = typeof input.billing === "function" ? input.billing() : input.billing;
    if (billing.kind === "subscription") { write(); return { ok: true, charge: null }; }
    // The month as it is now: another process's reservation a moment ago counts (the write lock is held from here on).
    forgetSpendCache(store);
    const month = monthOf(now).name;
    const backstop = store.getSpendDefaults()?.buildPerRunMicrousd ?? null;
    if (billing.kind === "untrusted") {
      const name = agentWords(billing.agent);
      const hold = store.budgetGate(now)({ project: input.repo, person: input.person, subagent: null, agents: [{ provider: billing.agent, billing: "api-key" }] });
      if (hold.over !== null) return { ok: false, reason: "untrusted-budget", message: `${name} doesn't report what its chats cost, and ${budgetLabel(hold.over).replace(/^The /, "the ")} budget covers this chat, so it can't run. Chat with a subscription agent, or change the budget in Settings → Spend.` };
      if (backstop !== null) return { ok: false, reason: "untrusted-cap", message: `${name} can't hold a per-run spending cap, and one is set. Chat with a subscription agent, or remove the cap in Settings → Spend.` };
      insertCharge(store, input, billing, { trust: "untrusted", cap: null, reserved: 0 });
      write();
      return { ok: true, charge: { turnId: input.turnId, trust: "untrusted", capMicrousd: null, reservedMicrousd: 0 } };
    }
    // One hold per key, shared with the lead (store.ts openChatTurn/openLeadTurn read Direct Chat's too): an unknown
    // charge on this key, the lead's or a chat's, holds it. A charge whose key wasn't known holds its whole source.
    const held = store.handle.prepare(`SELECT 1 AS hit FROM direct_chat_spend WHERE state = 'unknown' AND acknowledged_at IS NULL
        AND (credential_key = ? OR (credential_key IS NULL AND source = ? AND ledger_provider = ?) OR (? IS NULL AND source = ? AND ledger_provider = ?))
      UNION ALL SELECT 1 AS hit FROM chat_turn WHERE credential_key = ? AND unknown_spend = 1 AND acknowledged_at IS NULL LIMIT 1`)
      .get(billing.credentialKey, billing.source, billing.ledgerProvider, billing.credentialKey, billing.source, billing.ledgerProvider, billing.credentialKey);
    if (held !== undefined) return { ok: false, reason: "held-unknown", message: `An earlier chat on ${sourceWords(billing)} ended before Toolroll could see what it cost. Accept that charge in Settings → Spend, then chat again.` };
    const hold = store.budgetGate(now)({ project: input.repo, person: input.person, subagent: null, agents: [{ provider: billing.ledgerProvider, billing: "api-key" }] });
    if (hold.over !== null && hold.why === "unpriced") return { ok: false, reason: "budget-unpriced", message: `This chat would spend money on ${sourceWords(billing)}, and Toolroll has no prices for ${agentWords(billing.ledgerProvider)} yet, so the budget holds it. Load prices in Settings → Models.` };
    if (hold.over !== null) return { ok: false, reason: "budget", message: `This chat would spend money and ${budgetLabel(hold.over).replace(/^The /, "the ")} budget is used up for ${month}. Raise it in Settings → Spend.` };
    const left = hold.remainingMicrousd === null ? null : Math.max(1, hold.remainingMicrousd);
    let cap: number | null = null;
    if (billing.nativeCap) cap = [backstop, left].reduce<number | null>((least, one) => one === null ? least : least === null ? one : Math.min(least, one), null);
    else if (backstop !== null) return { ok: false, reason: "cap-unenforceable", message: `This chat would spend money, and ${agentWords(billing.source === "openrouter" ? "openrouter" : billing.agent)} can't hold the per-run spending cap that is set. Remove the cap in Settings → Spend, or chat on a subscription.` };
    const reserved = cap ?? Math.min(DIRECT_CHAT_RESERVE_MICROUSD, left ?? DIRECT_CHAT_RESERVE_MICROUSD);
    insertCharge(store, input, billing, { trust: "priced", cap, reserved });
    write();
    return { ok: true, charge: { turnId: input.turnId, trust: "priced", capMicrousd: cap, reservedMicrousd: reserved } };
  });
}

function insertCharge(store: Store, input: { turnId: string; threadId: string; person: string; repo: string; now: Date; resumedSession?: string | null }, billing: Exclude<DirectChatBilling, { kind: "subscription" }>,
  charge: { trust: "priced" | "untrusted"; cap: number | null; reserved: number }): void {
  const priced = billing.kind === "priced" ? billing : null;
  const basis = priced === null ? "none" : priced.price !== null ? priced.price.basis : priced.reportsCost ? "reported" : "none";
  store.handle.prepare(`INSERT INTO direct_chat_spend (turn_id, thread_id, person, repo, agent, source, trust, ledger_provider, model, price_basis, price_in_usd, price_out_usd,
      cap_microusd, reserved_microusd, admitted_at, state, resumed_session, credential_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`)
    .run(input.turnId, input.threadId, input.person, input.repo, billing.agent, priced === null ? "agent-login" : priced.source, charge.trust, priced === null ? billing.agent : priced.ledgerProvider,
      billing.model.slice(0, 200) || "default", basis, priced?.price?.inputUsd ?? null, priced?.price?.outputUsd ?? null, charge.cap, charge.reserved, input.now.toISOString(),
      priced === null ? null : sessionId(input.resumedSession ?? null), priced?.credentialKey ?? null);
  forgetSpendCache(store);
}

/** Whether a turn has a charge still waiting to settle. */
export function hasOpenDirectChatCharge(store: Store, turnId: string): boolean {
  return store.handle.prepare("SELECT 1 AS hit FROM direct_chat_spend WHERE turn_id = ? AND state = 'reserved'").get(turnId) !== undefined;
}

/** The tokens a turn is charged for, from its usage. The Codex harness (Codex, OpenRouter) counts cached input inside
 * its input; the others report cache reads and writes beside it. Claude counts thinking inside its output; the others
 * beside it. Never fewer tokens than the agent used. */
function chargeableTokens(agent: string, usage: DirectChatUsage): { tokensIn: number; tokensOut: number } {
  const codexHarness = agent === "codex" || agent === "openrouter";
  return {
    tokensIn: usage.inputTokens + (codexHarness ? 0 : usage.cacheReadTokens + usage.cacheCreationTokens),
    tokensOut: usage.outputTokens + (agent === "claude" ? 0 : usage.thinkingTokens),
  };
}

/** The agents whose usage on a resumed session is that session's running total, not the turn's own (Codex's
 * turn.completed, and OpenRouter on the Codex harness). */
const SESSION_TOTAL_AGENTS: ReadonlySet<string> = new Set(["codex", "openrouter"]);
const sessionId = (id: string | null): string | null => id === null || id.trim() === "" ? null : id.trim().slice(0, 256);

/** The running total the previous settled turn of this chat's session reported, or null when none is known. */
function previousSessionTotal(store: Store, threadId: string, session: string, turnId: string, admittedAt: string): { tokensIn: number; tokensOut: number } | null {
  const row = store.handle.prepare(`SELECT session_in, session_out FROM direct_chat_spend WHERE thread_id = ? AND session_id = ? AND state = 'settled' AND session_in IS NOT NULL
    AND turn_id <> ? AND admitted_at <= ? ORDER BY admitted_at DESC, rowid DESC LIMIT 1`).get(threadId, session, turnId, admittedAt);
  return row === undefined ? null : { tokensIn: Number(row["session_in"]), tokensOut: Number(row["session_out"]) };
}

/**
 * Settles a turn's charge from its agent's own final usage, once (a charge already settled or ended is left alone).
 * Called in the same transaction that reads that usage from the turn's log. A priced turn whose agent reported no
 * usage at all is unknown spend; an untrusted turn's report is never priced. `session` is the agent session the turn
 * ran in: for an agent that reports a running total, the turn is charged only what was added since that session's
 * previous settled turn, read from the database (so a restart reads the same total); without one it is charged the
 * whole total, never less than it used.
 */
export function settleDirectChatCharge(store: Store, turnId: string, usage: DirectChatUsage | null, now: Date, session: string | null = null): boolean {
  const row = store.handle.prepare("SELECT thread_id, agent, trust, ledger_provider, price_in_usd, price_out_usd, admitted_at, resumed_session FROM direct_chat_spend WHERE turn_id = ? AND state = 'reserved'").get(turnId);
  if (row === undefined) return false;
  let ran: { session: string | null; total: { tokensIn: number; tokensOut: number } } | null = null;
  const settle = (sets: { tokensIn: number | null; tokensOut: number | null; basis: "reported" | "estimated" | "unpriced"; microusd: number | null }) =>
    store.handle.prepare("UPDATE direct_chat_spend SET state = 'settled', ended_at = ?, tokens_in = ?, tokens_out = ?, cost_basis = ?, settled_microusd = ?, session_id = ?, session_in = ?, session_out = ? WHERE turn_id = ? AND state = 'reserved'")
      .run(now.toISOString(), sets.tokensIn, sets.tokensOut, sets.basis, sets.microusd, ran?.session ?? null, ran?.total.tokensIn ?? null, ran?.total.tokensOut ?? null, turnId);
  if (row["trust"] === "untrusted") { settle({ tokensIn: null, tokensOut: null, basis: "unpriced", microusd: null }); forgetSpendCache(store); return true; }
  const reported = usage !== null && usage.costUsd !== null && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 && reportsCost(String(row["ledger_provider"])) ? usage.costUsd : null;
  let tokens = usage === null ? null : chargeableTokens(String(row["agent"]), usage);
  if (reported === null && (tokens === null || (tokens.tokensIn === 0 && tokens.tokensOut === 0))) return endDirectChatCharge(store, turnId, "unknown", "The agent finished without saying what it used.", now);
  if (reported === null && tokens !== null && SESSION_TOTAL_AGENTS.has(String(row["agent"]))) {
    const resumed = row["resumed_session"] === null ? null : String(row["resumed_session"]);
    const base = resumed === null ? null : previousSessionTotal(store, String(row["thread_id"]), resumed, turnId, String(row["admitted_at"]));
    ran = { session: sessionId(session) ?? resumed, total: tokens };
    // A total below the last one is a counter that started again: the whole total is this turn's.
    if (base !== null && tokens.tokensIn >= base.tokensIn && tokens.tokensOut >= base.tokensOut) {
      const added = { tokensIn: tokens.tokensIn - base.tokensIn, tokensOut: tokens.tokensOut - base.tokensOut };
      if (added.tokensIn === 0 && added.tokensOut === 0) { ran = null; return endDirectChatCharge(store, turnId, "unknown", "The agent reported no new usage for this turn.", now); }
      tokens = added;
    }
  }
  if (reported !== null) settle({ tokensIn: tokens?.tokensIn ?? null, tokensOut: tokens?.tokensOut ?? null, basis: "reported", microusd: Math.round(reported * 1_000_000) });
  else if (row["price_in_usd"] !== null && row["price_out_usd"] !== null) {
    settle({ tokensIn: tokens!.tokensIn, tokensOut: tokens!.tokensOut, basis: "estimated", microusd: Math.round(tokens!.tokensIn * Number(row["price_in_usd"]) + tokens!.tokensOut * Number(row["price_out_usd"])) });
  } else settle({ tokensIn: tokens!.tokensIn, tokensOut: tokens!.tokensOut, basis: "unpriced", microusd: null });
  forgetSpendCache(store);
  return true;
}

/**
 * Ends a turn's charge without the agent's final usage, once: "unknown" when the agent may have run (it counts at what
 * it reserved and holds its key until a person accepts it), "released" when it never started. An untrusted turn has
 * no dollars to hold: it settles unpriced.
 */
export function endDirectChatCharge(store: Store, turnId: string, how: "unknown" | "released", detail: string, now: Date): boolean {
  const row = store.handle.prepare("SELECT trust FROM direct_chat_spend WHERE turn_id = ? AND state = 'reserved'").get(turnId);
  if (row === undefined) return false;
  const changed = row["trust"] === "untrusted" && how === "unknown"
    ? store.handle.prepare("UPDATE direct_chat_spend SET state = 'settled', ended_at = ?, end_detail = ?, cost_basis = 'unpriced' WHERE turn_id = ? AND state = 'reserved'").run(now.toISOString(), detail.slice(0, 400), turnId)
    : store.handle.prepare("UPDATE direct_chat_spend SET state = ?, ended_at = ?, end_detail = ? WHERE turn_id = ? AND state = 'reserved'").run(how, now.toISOString(), detail.slice(0, 400), turnId);
  forgetSpendCache(store);
  return Number(changed.changes) === 1;
}

/** After a restart: a charge still open whose turn is no longer running (or is gone) ended without its usage being
 * read, so it is unknown spend. A turn is written running in the same transaction as its charge, and its usage settles
 * in the same transaction as its terminal line, so nothing else leaves this state. */
export function sweepDirectChatCharges(store: Store, now: Date): number {
  const open = store.handle.prepare(`SELECT s.turn_id FROM direct_chat_spend s LEFT JOIN direct_chat_turn t ON t.id = s.turn_id
    WHERE s.state = 'reserved' AND (t.id IS NULL OR t.status <> 'running')`).all();
  let ended = 0;
  for (const row of open) if (endDirectChatCharge(store, String(row["turn_id"]), "unknown", "Toolroll stopped before this chat's usage was read.", now)) ended += 1;
  return ended;
}

/** A person accepts an unknown charge: it counts at what it reserved (never as free), and its key is free to chat again. */
export function acknowledgeDirectChatCharge(store: Store, turnId: string, by: string, now: Date): boolean {
  const changed = store.handle.prepare(`UPDATE direct_chat_spend SET acknowledged_at = ?, acknowledged_by = ?, settled_microusd = reserved_microusd
    WHERE turn_id = ? AND state = 'unknown' AND acknowledged_at IS NULL`).run(now.toISOString(), by, turnId);
  forgetSpendCache(store);
  return Number(changed.changes) === 1;
}

/** Charges on hold: unknown spend nobody has accepted yet, newest first. */
export function heldDirectChatCharges(store: Store): { turnId: string; threadId: string; person: string; source: string; ledgerProvider: string; reservedMicrousd: number; endedAt: string }[] {
  return store.handle.prepare("SELECT turn_id, thread_id, person, source, ledger_provider, reserved_microusd, ended_at FROM direct_chat_spend WHERE state = 'unknown' AND acknowledged_at IS NULL ORDER BY ended_at DESC").all()
    .map(row => ({ turnId: String(row["turn_id"]), threadId: String(row["thread_id"]), person: String(row["person"]), source: String(row["source"]), ledgerProvider: String(row["ledger_provider"]),
      reservedMicrousd: Number(row["reserved_microusd"]), endedAt: String(row["ended_at"]) }));
}

/** The launch arguments with a turn's per-run cap, or null when this agent can't carry one (it must not start). */
export function directChatCapArgs(agent: string, args: readonly string[], capMicrousd: number | null): string[] | null {
  if (capMicrousd === null) return [...args];
  if (agent !== "claude") return null;
  const flag = MONEY_CAPABILITIES.claude.nativeDollarCapFlag!;
  const at = args.indexOf("--");
  const usd = (capMicrousd / 1_000_000).toFixed(6);
  return at < 0 ? [...args, flag, usd] : [...args.slice(0, at), flag, usd, ...args.slice(at)];
}
