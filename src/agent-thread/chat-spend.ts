/**
 * Direct Chat spend (docs/every-agent-plan.md step 2): nothing paid chats without passing here.
 *
 * Each turn's billing is decided from its agent, model and model source before the agent starts:
 *
 * - **subscription**: a CLI's own plan login. Unpriced, unrecorded, unchanged.
 * - **priced**: an API key or OpenRouter. Admitted transactionally with the turn's own row (direct_chat_spend): the
 *   hard monthly budgets read as they are now (reservations count), and the
 *   per-run cap the builders' rule requires (operate.ts: a cap is the backstop and, for an agent that can hold one,
 *   what's left of the budget; an agent that can't hold a required cap doesn't run). The prices are pinned from the
 *   same catalogue builders price with (spend.ts). A final reading settles with the log offset. Without it,
 *   the reservation and any higher usage already seen still count. A turn that never started releases its charge.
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
import { chatMicrousd } from "../reported-usage.js";
import { budgetLabel, countsToward, ceilingPriceFor, monthOf, priceFor, reportsCost } from "../spend.js";
import { forgetSpendCache, type Store } from "../store.js";
import { parseUsageJson, type DirectChatBackgroundTask, type DirectChatUsage } from "./providers.js";
import { predecessorUnchangedByLaterTurns } from "./slash-commands.js";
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
  }
  | { kind: "untrusted"; agent: string; model: string };

const KEYED_CHAT_AGENTS = new Set(["claude", "codex", "gemini"]);

/**
 * The billing decision for one turn. A subscription is only a subscription on an agent with a plan login Toolroll
 * knows (Claude, Codex, Gemini); an agent's own sign-in is untrusted unless its billing declaration says plan
 * (`declared`, from Toolroll's own records, never the agent); an API key is priced only on a keyed agent, and anything
 * else is untrusted (fail closed: never read as free).
 */
export function directChatBillingOf(store: Store, input: { agent: string; model: string; source: DirectChatSource; declared?: "plan" | "metered" | null; home?: string; pi?: DirectChatPiPin }): DirectChatBilling {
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
  return { kind: "priced", source, agent, model, ledgerProvider, price, reportsCost: reportsCost(ledgerProvider), nativeCap };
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
type DirectChatRefusal = "turn-changed" | "turn-running" | "budget" | "budget-unpriced" | "cap-unenforceable" | "untrusted-budget" | "untrusted-cap";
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
export function admitDirectChatTurn(store: Store, input: { turnId: string; threadId: string; person: string; repo: string; billing: DirectChatBilling | (() => DirectChatBilling); now: Date; resumedSession?: string | null; expectedPredecessor?: string; stillAllowed?: () => boolean }, write: () => void): DirectChatAdmission {
  const { now } = input;
  return store.transact((): DirectChatAdmission => {
    // Check after asynchronous preparation, under the same write lock as the turn and any charge.
    if (input.stillAllowed?.() === false) return { ok: false, reason: "turn-changed", message: "Your access changed. Nothing was sent." };
    if (input.expectedPredecessor !== undefined) {
      const last = predecessorUnchangedByLaterTurns(store.handle, input.threadId, input.expectedPredecessor);
      if (!last.found || !last.unchanged || last.status !== "completed") {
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
      cap_microusd, reserved_microusd, admitted_at, state, resumed_session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?)`)
    .run(input.turnId, input.threadId, input.person, input.repo, billing.agent, priced === null ? "agent-login" : priced.source, charge.trust, priced === null ? billing.agent : priced.ledgerProvider,
      billing.model.slice(0, 200) || "default", basis, priced?.price?.inputUsd ?? null, priced?.price?.outputUsd ?? null, charge.cap, charge.reserved, input.now.toISOString(),
      priced === null ? null : sessionId(input.resumedSession ?? null));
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

/** Keep the session high point even when a harness restarts its counter. The last raw
 * reading also lets us recognize a repeated or advancing reading below that high point. */
function previousSessionTotal(store: Store, threadId: string, session: string, turnId: string, admittedAt: string) {
  const row = store.handle.prepare(`SELECT s.session_in, s.session_out, t.usage_json FROM direct_chat_spend s
    LEFT JOIN direct_chat_turn t ON t.id=s.turn_id AND t.status='completed'
    WHERE s.thread_id=? AND session_id=? AND state='settled' AND session_in IS NOT NULL
    AND turn_id<>? AND admitted_at<=? ORDER BY admitted_at DESC, s.rowid DESC LIMIT 1`).get(threadId, session, turnId, admittedAt);
  return row && { tokensIn: Number(row["session_in"]), tokensOut: Number(row["session_out"]), last: parseUsageJson(row["usage_json"]) };
}

export type ClaudeRounds = {
  completedUsage: DirectChatUsage | null;
  billedUsage?: DirectChatUsage;
  lastRoundBilled?: boolean;
  roundUsage: DirectChatUsage | null;
  endingForNewMessage: boolean;
  waitingOnly: boolean;
  tasks: DirectChatBackgroundTask[];
};

/** Price a cumulative reading against the pinned prices and previous session total. A progress
 * reading never releases room. Return true only when the host should stop a still-running agent. */
export function recordDirectChatUsage(store: Store, turnId: string, usage: DirectChatUsage | null, now: Date,
  session: string | null, mode: "progress" | "final" | "interrupted", bg?: ClaudeRounds): boolean {
  const row = store.handle.prepare("SELECT * FROM direct_chat_spend WHERE turn_id = ? AND state = 'reserved'").get(turnId);
  if (!row) return false;
  const agent = String(row["agent"]), cumulative = SESSION_TOTAL_AGENTS.has(agent);
  const claude = agent === "claude" && row["trust"] === "priced";
  if (mode === "progress" && ((!cumulative && !claude) || row["trust"] !== "priced")) return false;
  const total = usage && row["trust"] === "priced" ? chargeableTokens(agent, usage) : null;
  const resumed = row["resumed_session"] === null ? null : String(row["resumed_session"]);
  const base = cumulative && resumed ? previousSessionTotal(store, String(row["thread_id"]), resumed, turnId, String(row["admitted_at"])) : null;
  let tokens = total;
  if (base && total) {
    const reset = total.tokensIn < base.tokensIn || total.tokensOut < base.tokensOut;
    const prior = reset ? base.last && chargeableTokens(agent, base.last) : base;
    if (prior && total.tokensIn >= prior.tokensIn && total.tokensOut >= prior.tokensOut)
      tokens = { tokensIn: total.tokensIn - prior.tokensIn, tokensOut: total.tokensOut - prior.tokensOut };
  }
  const dollars = total && chatMicrousd(usage?.costUsd);
  let reported = mode === "final" && reportsCost(String(row["ledger_provider"])) ? dollars : null;
  const price = (counts: NonNullable<typeof tokens>) =>
    counts.tokensIn * Number(row["price_in_usd"]) + counts.tokensOut * Number(row["price_out_usd"]);
  let priced = tokens && (tokens.tokensIn || tokens.tokensOut) && row["price_in_usd"] !== null ? Math.round(price(tokens)) : null;
  const reserved = Number(row["reserved_microusd"]), seen = Number(row["settled_microusd"] ?? 0);
  if (claude) {
    // Only a new message cancelling still-pending jobs can finish on the previous
    // bill. Once the jobs empty, another round could start before its first frame.
    // A shutdown result without new activity leaves us waiting just like a silent exit.
    const cancelledJobs = mode !== "progress" && bg?.endingForNewMessage && bg.waitingOnly
      && bg.tasks.length > 0 && bg.lastRoundBilled;
    reported = cancelledJobs || (mode === "final" && bg?.roundUsage?.costUsd != null) ? dollars : null;
    // Bills supersede earlier estimates. Price only tokens since the last bill.
    // A sweep without round boundaries retains the estimate saved with the log offset.
    const billed = bg?.billedUsage && chargeableTokens(agent, bg.billedUsage);
    const extra = total && (billed || dollars === null)
      ? price({ tokensIn: total.tokensIn - (billed?.tokensIn ?? 0), tokensOut: total.tokensOut - (billed?.tokensOut ?? 0) }) : 0;
    priced = Math.max(bg ? 0 : seen, (dollars ?? 0) + Math.ceil(extra));
    if (mode !== "progress" && reported === null && priced <= reserved) {
      closeCharge(store, turnId, "unknown", "Ended without a final bill.", now);
      return false;
    }
  }
  const observed = reported ?? (cumulative ? Math.max(seen, dollars ?? 0, priced ?? 0) : priced ?? 0);
  if (mode === "progress") {
    const save = claude && observed <= reserved ? null : observed;
    if ((save ?? 0) !== seen) {
      store.handle.prepare("UPDATE direct_chat_spend SET settled_microusd=? WHERE turn_id=? AND state='reserved'").run(save, turnId);
      forgetSpendCache(store);
    }
    return cumulative && observed >= reserved && store.budgets().some(b => b.hardStop && countsToward({ project: String(row["repo"]), person: String(row["person"]), subagent: null }, b));
  }
  const incomplete = cumulative && (mode === "interrupted" || (reported === null && priced === null));
  if (row["trust"] === "priced" && reported === null && priced === null && !observed && (!tokens || !tokens.tokensIn && !tokens.tokensOut || cumulative)) {
    closeCharge(store, turnId, "unknown", "The agent finished without reporting new usage.", now);
    return false;
  }
  const amount = row["trust"] !== "priced" || (!incomplete && reported === null && priced === null) ? null
    : incomplete ? Math.max(reserved, observed) : observed;
  const basis = amount === null ? "unpriced" : reported === null ? "estimated" : "reported";
  store.handle.prepare(`UPDATE direct_chat_spend SET state='settled', ended_at=?, tokens_in=?, tokens_out=?, cost_basis=?, settled_microusd=?,
      session_id=?, session_in=?, session_out=? WHERE turn_id=? AND state='reserved'`)
    .run(now.toISOString(), tokens?.tokensIn ?? null, tokens?.tokensOut ?? null, basis, amount,
      cumulative ? sessionId(session) ?? resumed : null,
      cumulative && total ? Math.max(total.tokensIn, base?.tokensIn ?? 0) : null,
      cumulative && total ? Math.max(total.tokensOut, base?.tokensOut ?? 0) : null, turnId);
  forgetSpendCache(store);
  return false;
}

/** No terminal event. Read the same saved usage on a stop and after restarting between log drains. */
export function endDirectChatCharge(store: Store, turnId: string, how: "unknown" | "released", detail: string, now: Date): boolean {
  if (how === "unknown") {
    const row = store.handle.prepare(`SELECT t.usage_json, h.provider_session_id, s.settled_microusd FROM direct_chat_spend s
      LEFT JOIN direct_chat_turn t ON t.id=s.turn_id LEFT JOIN direct_chat_thread h ON h.id=s.thread_id
      WHERE s.turn_id=? AND s.state='reserved' AND s.agent IN ('claude','codex','openrouter') AND s.trust='priced'`).get(turnId);
    if (row && (row["usage_json"] != null || row["settled_microusd"] != null)) {
      recordDirectChatUsage(store, turnId, parseUsageJson(row["usage_json"]), now, row["provider_session_id"] == null ? null : String(row["provider_session_id"]), "interrupted");
      return true;
    }
  }
  return closeCharge(store, turnId, how, detail, now);
}

function closeCharge(store: Store, turnId: string, how: "unknown" | "released", detail: string, now: Date): boolean {
  const changed = store.handle.prepare(`UPDATE direct_chat_spend SET
      state=CASE WHEN trust='untrusted' AND ?='unknown' THEN 'settled' ELSE ? END,
      cost_basis=CASE WHEN trust='untrusted' AND ?='unknown' THEN 'unpriced' END,
      settled_microusd=NULL, ended_at=?, end_detail=? WHERE turn_id=? AND state='reserved'`)
    .run(how, how, how, now.toISOString(), detail.slice(0, 400), turnId);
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

/** The launch arguments with a turn's per-run cap, or null when this agent can't carry one (it must not start). */
export function directChatCapArgs(agent: string, args: readonly string[], capMicrousd: number | null): string[] | null {
  if (capMicrousd === null) return [...args];
  if (agent !== "claude") return null;
  const flag = MONEY_CAPABILITIES.claude.nativeDollarCapFlag!;
  const at = args.indexOf("--");
  const usd = (capMicrousd / 1_000_000).toFixed(6);
  return at < 0 ? [...args, flag, usd] : [...args.slice(0, at), flag, usd, ...args.slice(at)];
}
