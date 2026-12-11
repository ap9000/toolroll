/**
 * Spend (v105): what agent work cost, priced for every provider, and who and
 * what it counts toward. Work on a subscription (a Claude or Codex login)
 * costs nothing extra and counts as $0 (its limits are what bind it; see
 * provider-limits.ts). Work billed to an API key costs what its provider
 * reported; otherwise its tokens at the model's catalogue price (Settings →
 * Models), or at the provider's highest listed price when the model isn't
 * listed; work with no tokens and no cost is "unpriced" and said so.
 *
 * Spend counts toward a project (a run's task, a subagent's, a project chat),
 * a person (who filed the task, or had the chat), a subagent (its turns, and
 * tasks it filed), and the whole installation. Budgets are per calendar
 * month (UTC).
 */
import { realpathSync } from "node:fs";
import type { Database } from "./store.js";
import { SUBSCRIPTION_CAPABLE, readAuthMode, readAuthModeStrict, type AuthMode } from "./keys.js";
import type { ProviderId } from "./provider.js";

export type PriceSource = "reported" | "estimated" | "unpriced" | "subscription";
export type Billing = "subscription" | "api-key";

/** How a provider's work is billed right now: an API key when Toolroll is set to use one, or when the CLI
 * itself was last seen billing a key (a key helper, a Console login, Bedrock or Vertex, `codex login --with-api-key`);
 * otherwise its plan. `db` supplies what was seen (provider_account); without it, the setting alone. */
export function billingOf(provider: string, db?: Database): Billing {
  const base = provider.replace(/-(subscription|api)$/, "");
  if (provider.endsWith("-api")) return "api-key";
  const setting: Billing = provider.endsWith("-subscription") ? "subscription"
    // An ACP agent's work is metered until its billing declaration says otherwise (that is per run, not here).
    : Object.hasOwn(SUBSCRIPTION_CAPABLE, provider) ? (readAuthMode(provider as ProviderId) === "subscription" ? "subscription" : "api-key") : "api-key";
  if (setting === "api-key" || db === undefined) return setting;
  return seenBilling(db, base) ?? setting;
}

/** How a provider's CLI was last seen billing (provider_account), or null. */
export function seenBilling(db: Database, provider: string): Billing | null {
  const row = db.prepare("SELECT billing FROM provider_account WHERE provider = ?").get(provider);
  return row?.["billing"] === "api-key" || row?.["billing"] === "subscription" ? row["billing"] : null;
}

/** How a Claude turn was really billed, from its own stream. Only a plan reports its usage windows (Claude Code 2.1
 * does on every turn), so that is the one sign of the plan; a named key source or a cloud model id (Bedrock, Vertex)
 * is a key, and so is "none" without windows (a gateway's bearer token or a cloud provider says "none" too). Null when
 * the stream said nothing. */
export function claudeBillingFrom(seen: { keySource: string | null; model: string | null; planWindows: boolean }): Billing | null {
  if (seen.keySource !== null && seen.keySource !== "none") return "api-key";
  if (seen.model !== null && /^arn:|(^|\.)anthropic\.|@/.test(seen.model)) return "api-key";
  if (seen.planWindows) return "subscription";
  return seen.keySource === "none" ? "api-key" : null;
}

/** How Claude bills on this computer when Toolroll gives it no key (subagent turns, drafts): as its keyless runs
 * were last seen, and its plan until one has been. */
export function claudeMachineBilling(db: Database): Billing {
  return seenBilling(db, "claude") ?? "subscription";
}

/** Providers whose own output says what a turn cost (Claude's total_cost_usd; OpenRouter's usage.cost). */
const REPORTS_COST = new Set(["claude", "openrouter", "anthropic-api", "openrouter-api"]);
/** Whether a provider's own output says what its work cost. */
export const reportsCost = (provider: string): boolean => REPORTS_COST.has(provider);
/** Whether API work on this provider can be priced: it reports its cost, or the catalogue has its prices. */
export function canPrice(db: Database, provider: string): boolean {
  return REPORTS_COST.has(provider) || ceilingPriceFor(db, provider) !== null;
}
export type Price = { inputUsd: number; outputUsd: number; model: string };

const CLAUDE_FAMILIES = ["opus", "sonnet", "haiku", "fable"];
const catalogSource = (provider: string): string | null =>
  provider === "claude" || provider === "claude-subscription" || provider === "anthropic-api" ? "claude"
    : provider === "codex" || provider === "codex-subscription" ? "codex"
    : provider === "gemini" || provider === "gemini-subscription" ? "gemini"
    : provider === "openrouter" || provider === "openrouter-api" ? "openrouter" : null;

/** A model's catalogue price (US dollars per million tokens), or null when the catalogue doesn't list one. A
 * Claude short name ("sonnet") is priced as the newest of its family, as the Claude CLI runs it. */
export function priceFor(db: Database, provider: string, model: string | null): Price | null {
  const source = catalogSource(provider);
  if (source === null || model === null || model === "" || model === "default") return null;
  const priced = (row: Record<string, unknown> | undefined): Price | null =>
    row === undefined || row["input_usd"] == null || row["output_usd"] == null ? null
      : { inputUsd: Number(row["input_usd"]), outputUsd: Number(row["output_usd"]), model: String(row["id"]) };
  const exact = priced(db.prepare("SELECT id, input_usd, output_usd FROM model_seen WHERE source = ? AND id = ?").get(source, model));
  if (exact !== null || source !== "claude" || !CLAUDE_FAMILIES.includes(model)) return exact;
  return priced(db.prepare(`SELECT id, input_usd, output_usd FROM model_seen WHERE source = 'claude' AND id LIKE ? AND last_seen_at = (SELECT MAX(last_seen_at) FROM model_seen WHERE source = 'claude')
    ORDER BY COALESCE(released_at, '') DESC, id DESC LIMIT 1`).get(`claude-${model}-%`));
}

/** The provider's highest listed price, for API work whose model the catalogue doesn't list (or that ran the CLI's
 * default): a budget that stops work must never see it as free. */
export function ceilingPriceFor(db: Database, provider: string): Price | null {
  const source = catalogSource(provider);
  if (source === null) return null;
  const row = db.prepare(`SELECT MAX(input_usd) AS input_usd, MAX(output_usd) AS output_usd FROM model_seen WHERE source = ? AND input_usd IS NOT NULL AND output_usd IS NOT NULL
    AND last_seen_at = (SELECT MAX(last_seen_at) FROM model_seen WHERE source = ?)`).get(source, source);
  return row === undefined || row["input_usd"] == null || row["output_usd"] == null ? null
    : { inputUsd: Number(row["input_usd"]), outputUsd: Number(row["output_usd"]), model: "highest listed price" };
}

/** What a piece of work cost, in micro-dollars: nothing on a subscription; otherwise reported, or tokens at the
 * catalogue price (usd per million tokens times tokens is micro-dollars), or unpriced. */
export function priceWork(db: Database, work: { provider: string; model: string | null; costUsd: number | null; tokensIn: number | null; tokensOut: number | null; billing: Billing },
  lookup: (provider: string, model: string | null) => Price | null = (provider, model) => priceFor(db, provider, model) ?? ceilingPriceFor(db, provider)):
  { microusd: number | null; source: PriceSource; price: Price | null } {
  if (work.billing === "subscription") return { microusd: 0, source: "subscription", price: null };
  if (work.costUsd !== null && Number.isFinite(work.costUsd)) return { microusd: Math.round(work.costUsd * 1_000_000), source: "reported", price: null };
  if (work.tokensIn === null && work.tokensOut === null) return { microusd: null, source: "unpriced", price: null };
  const price = lookup(work.provider, work.model);
  if (price === null) return { microusd: null, source: "unpriced", price: null };
  return { microusd: Math.round((work.tokensIn ?? 0) * price.inputUsd + (work.tokensOut ?? 0) * price.outputUsd), source: "estimated", price };
}


export type BudgetScope = "installation" | "project" | "person" | "subagent";
export type Budget = { id: number; scope: BudgetScope; key: string; limitMicrousd: number; hardStop: boolean; updatedBy: string; updatedAt: string };

/** One piece of spend, whatever made it, with what it counts toward. */
export type SpendItem = {
  at: string; kind: "run" | "subagent" | "chat" | "sort" | "draft" | "flexible" | "eval"; microusd: number | null; source: PriceSource;
  project: string | null; person: string | null; subagent: number | null; provider: string; model: string | null;
  tokensIn: number | null; tokensOut: number | null; taskId: string | null; runId: number | null; authMode: string | null;
};

/** The calendar month (UTC) `at` falls in: [start, end) as ISO strings, and its name (YYYY-MM). */
export function monthOf(at: Date): { from: string; to: string; name: string } {
  const from = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  const to = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
  return { from: from.toISOString(), to: to.toISOString(), name: from.toISOString().slice(0, 7) };
}

/** A month by its name (YYYY-MM), or null. */
export function monthNamed(name: string | null): { from: string; to: string; name: string } | null {
  if (name === null || !/^\d{4}-(0[1-9]|1[0-2])$/.test(name)) return null;
  return monthOf(new Date(`${name}-01T00:00:00.000Z`));
}

/** The subagent behind a filing: tasks a subagent files are filed as its name ("Maya (AI)", from its soul file), in
 * its project. A later subagent with the same name and project wins, as it would read on the card. */
/** A subagent's name as its soul file gives it ("Maya"), or null. */
const soulName = (soul: unknown): string | null => {
  const front = /^---\s*\n([\s\S]*?)\n---/.exec(String(soul ?? ""));
  return front === null ? null : /^name:\s*(.+?)\s*$/m.exec(front[1]!)?.[1] ?? null;
};

/** Every subagent's name by id (its handle when its soul file names none). */
export function subagentNames(db: Database): Map<number, string> {
  return new Map(db.prepare("SELECT id, handle, soul FROM subagent").all().map(row => [Number(row["id"]), soulName(row["soul"]) ?? String(row["handle"])]));
}

export function subagentFilers(db: Database): (repo: string | null, filedBy: string | null, kind: string | null) => number | null {
  const byName = new Map<string, number>();
  for (const row of db.prepare("SELECT id, repo, handle, soul FROM subagent ORDER BY id").all()) {
    const name = soulName(row["soul"]);
    for (const one of [String(row["handle"]), ...(name === null ? [] : [name])]) byName.set(`${String(row["repo"])}\n${one} (AI)`, Number(row["id"]));
  }
  return (repo, filedBy, kind) => kind !== "subagent" || repo === null || filedBy === null ? null : byName.get(`${repo}\n${filedBy}`) ?? null;
}

/** Who a task's work counts toward: its own filer, or, for a revision filed by automation (an automatic repair), the
 * filer of the task it revises, up its ancestry (bounded). */
export function filersOf(db: Database): (taskRef: number) => { repo: string | null; filedBy: string | null; kind: string | null } {
  const memo = new Map<number, { repo: string | null; filedBy: string | null; kind: string | null }>();
  const read = db.prepare("SELECT id, backend, repo, filed_by, filed_by_kind, revision_of FROM task_ref WHERE id = ?");
  const source = db.prepare("SELECT id, backend, repo, filed_by, filed_by_kind, revision_of FROM task_ref WHERE backend = ? AND external_id = ? ORDER BY id DESC LIMIT 1");
  return taskRef => {
    const known = memo.get(taskRef);
    if (known !== undefined) return known;
    let row = read.get(taskRef);
    const repo = row?.["repo"] == null ? null : String(row["repo"]);
    const seen = new Set<number>();
    while (row !== undefined && row["filed_by"] == null && row["revision_of"] != null && !seen.has(Number(row["id"])) && seen.size < 64) {
      seen.add(Number(row["id"]));
      row = source.get(row["backend"], row["revision_of"]);
    }
    const found = { repo, filedBy: row?.["filed_by"] == null ? null : String(row["filed_by"]), kind: row?.["filed_by_kind"] == null ? null : String(row["filed_by_kind"]) };
    memo.set(taskRef, found);
    return found;
  };
}

/** Every piece of spend in [from, to): runs (by when they started), subagent turns and chat turns. `modeOf` says how
 * a provider bills when a record doesn't (older rows): its current login or key. */
export function spendItems(db: Database, from: string, to: string, readMode: (provider: string) => Billing = provider => billingOf(provider, db)): SpendItem[] {
  // One read per provider (how it bills) and per model (its price) for the whole call, never one per row: the same
  // answers, since nothing is written while this runs.
  const modes = new Map<string, Billing>();
  const modeOf = (provider: string): Billing => { let mode = modes.get(provider); if (mode === undefined) { mode = readMode(provider); modes.set(provider, mode); } return mode; };
  const prices = new Map<string, Price | null>();
  const lookup = (provider: string, model: string | null): Price | null => {
    const key = `${provider}\n${model ?? ""}`;
    if (!prices.has(key)) prices.set(key, priceFor(db, provider, model) ?? ceilingPriceFor(db, provider));
    return prices.get(key)!;
  };
  // Which sources have anything in the window, in one read: a source with nothing there isn't read at all (a short
  // window, like today's for the terminal's cost line, usually has a few).
  const has = db.prepare(`SELECT EXISTS(SELECT 1 FROM run WHERE started_at >= ?1 AND started_at < ?2) AS runs,
      EXISTS(SELECT 1 FROM subagent_turn WHERE at >= ?1 AND at < ?2) AS subagent,
      (EXISTS(SELECT 1 FROM chat_turn WHERE created_at >= ?1 AND created_at < ?2) OR EXISTS(SELECT 1 FROM mate_turn WHERE created_at >= ?1 AND created_at < ?2)) AS chat,
      EXISTS(SELECT 1 FROM side_spend WHERE at >= ?1 AND at < ?2) AS side,
      EXISTS(SELECT 1 FROM flow_step_run WHERE kind = 'sort' AND started_at >= ?1 AND started_at < ?2) AS sort,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_turn') AS threads,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'thread_relay_pending') AS reservations,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'direct_chat_spend') AS direct,
      EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'eval_invocation') AS evals`).get(from, to) ?? {};
  const any = (key: string) => Number(has[key]) === 1;
  let filers: ReturnType<typeof subagentFilers> | null = null;
  const subagentOf: ReturnType<typeof subagentFilers> = (repo, filedBy, kind) => (filers ??= subagentFilers(db))(repo, filedBy, kind);
  const filerOf = filersOf(db);
  const text = (value: unknown) => value == null ? null : String(value);
  const count = (value: unknown) => value == null ? null : Number(value);
  const runs = !any("runs") ? [] : db.prepare(`SELECT run.id, run.task_ref, run.provider, run.model, run.cost_usd, run.tokens_in, run.tokens_out, run.started_at, run.auth_mode,
      r.external_id AS task, r.repo, r.filed_by, r.filed_by_kind, r.revision_of, s.microusd, s.source, s.billing
    FROM run JOIN task_ref r ON r.id = run.task_ref LEFT JOIN run_spend s ON s.run = run.id
    WHERE run.started_at >= ? AND run.started_at < ? ORDER BY run.id`).all(from, to);
  const items: SpendItem[] = runs.map(row => {
    const provider = String(row["provider"]);
    const billing: Billing = row["billing"] === "subscription" || row["billing"] === "api-key" ? row["billing"]
      : row["auth_mode"] === "subscription" || row["auth_mode"] === "api-key" ? row["auth_mode"] : modeOf(provider);
    const settled = row["source"] != null;
    const priced = settled ? null : priceWork(db, { provider, model: text(row["model"]), costUsd: count(row["cost_usd"]), tokensIn: count(row["tokens_in"]), tokensOut: count(row["tokens_out"]), billing }, lookup);
    // Most tasks name their filer; only an automation-filed revision walks to its source's.
    const filer = row["filed_by"] == null && row["revision_of"] != null ? filerOf(Number(row["task_ref"]))
      : { repo: text(row["repo"]), filedBy: text(row["filed_by"]), kind: text(row["filed_by_kind"]) };
    const kind = filer.kind;
    return {
      at: String(row["started_at"]), kind: "run", microusd: settled ? count(row["microusd"]) : priced!.microusd,
      source: settled ? String(row["source"]) as PriceSource : priced!.source,
      project: text(row["repo"]),
      person: kind === "person" || kind === "coordinator" ? filer.filedBy : null,
      subagent: subagentOf(filer.repo, filer.filedBy, kind), provider, model: text(row["model"]),
      tokensIn: count(row["tokens_in"]), tokensOut: count(row["tokens_out"]),
      taskId: String(row["task"]), runId: Number(row["id"]), authMode: billing,
    };
  });
  // A subagent's own turns get no key from Toolroll (subagents.ts claudeTurnRunner): they bill as this computer's
  // Claude sign-in was seen billing when the turn ran (a plan, or a Console login, key helper or gateway).
  for (const row of !any("subagent") ? [] : db.prepare(`SELECT t.at, t.subagent, t.model, t.provider, t.cost_usd, t.tokens_in, t.tokens_out, t.billing, m.repo FROM subagent_turn t JOIN subagent m ON m.id = t.subagent
      WHERE t.at >= ? AND t.at < ? ORDER BY t.id`).all(from, to)) {
    const billing: Billing = row["billing"] === "api-key" ? "api-key" : "subscription";
    const priced = priceWork(db, { provider: String(row["provider"]), model: text(row["model"]), costUsd: count(row["cost_usd"]), tokensIn: count(row["tokens_in"]), tokensOut: count(row["tokens_out"]), billing }, lookup);
    items.push({ at: String(row["at"]), kind: "subagent", microusd: priced.microusd, source: priced.source, project: String(row["repo"]), person: null,
      subagent: Number(row["subagent"]), provider: String(row["provider"]), model: text(row["model"]),
      tokensIn: count(row["tokens_in"]), tokensOut: count(row["tokens_out"]), taskId: null, runId: null, authMode: billing });
  }
  // A chat turn that mirrors a project chat's turn is that turn: counted once, as the project chat's. A task's chat
  // counts toward the task's project.
  for (const row of !any("chat") ? [] : db.prepare(`SELECT created_at AS at, approver, provider, model, settled_microusd, tokens_in, tokens_out, NULL AS project
      FROM chat_turn WHERE mate_turn IS NULL AND created_at >= ? AND created_at < ?
    UNION ALL SELECT t.created_at, t.approver, COALESCE((SELECT c.provider FROM chat_turn c WHERE c.mate_turn = t.id ORDER BY c.id LIMIT 1), 'lead'),
        (SELECT c.model FROM chat_turn c WHERE c.mate_turn = t.id ORDER BY c.id LIMIT 1), t.settled_microusd, t.tokens_in, t.tokens_out,
        CASE th.scope_kind WHEN 'project' THEN th.scope_key WHEN 'task' THEN (SELECT r.repo FROM task_ref r WHERE r.external_id = th.scope_key ORDER BY r.id DESC LIMIT 1) END
      FROM mate_turn t LEFT JOIN lead_thread th ON th.id = t.thread WHERE t.created_at >= ? AND t.created_at < ?`).all(from, to, from, to)) {
    const provider = String(row["provider"]);
    const subscription = provider.endsWith("-subscription") && modeOf(provider) === "subscription";
    const settled = count(row["settled_microusd"]);
    items.push({ at: String(row["at"]), kind: "chat", microusd: subscription ? 0 : settled, source: subscription ? "subscription" : settled === null ? "unpriced" : "reported",
      project: text(row["project"]), person: text(row["approver"]), subagent: null, provider, model: text(row["model"]),
      tokensIn: count(row["tokens_in"]), tokensOut: count(row["tokens_out"]), taskId: null, runId: null, authMode: subscription ? "subscription" : "api-key" });
  }
  // A flow's Claude drafts: like a subagent's turns, billed as the sign-in was.
  for (const row of !any("side") ? [] : db.prepare("SELECT at, kind, repo, provider, model, cost_usd, billing FROM side_spend WHERE at >= ? AND at < ? ORDER BY id").all(from, to)) {
    const billing: Billing = row["billing"] === "api-key" ? "api-key" : "subscription";
    const priced = priceWork(db, { provider: String(row["provider"]), model: text(row["model"]), costUsd: count(row["cost_usd"]), tokensIn: null, tokensOut: null, billing }, lookup);
    items.push({ at: String(row["at"]), kind: "draft", microusd: priced.microusd, source: priced.source, project: text(row["repo"]), person: null, subagent: null,
      provider: String(row["provider"]), model: text(row["model"]), tokensIn: null, tokensOut: null, taskId: null, runId: null, authMode: billing });
  }
  // A flow's Sort zone asks Jev on OpenRouter (the key's credit): what it cost is kept with its answer.
  for (const row of !any("sort") ? [] : db.prepare(`SELECT fs.started_at AS at, json_extract(fs.decision_json, '$.cost') AS cost, json_extract(fs.decision_json, '$.model') AS model, f.repo
      FROM flow_step_run fs JOIN flow_card c ON c.id = fs.card JOIN flow f ON f.id = c.flow
      WHERE fs.kind = 'sort' AND fs.decision_json IS NOT NULL AND fs.started_at >= ? AND fs.started_at < ? ORDER BY fs.started_at`).all(from, to)) {
    const cost = typeof row["cost"] === "number" && Number.isFinite(row["cost"]) && row["cost"] >= 0 ? row["cost"] : null;
    items.push({ at: String(row["at"]), kind: "sort", microusd: cost === null ? null : Math.round(cost * 1_000_000), source: cost === null ? "unpriced" : "reported",
      project: text(row["repo"]), person: null, subagent: null, provider: "openrouter", model: text(row["model"]), tokensIn: null, tokensOut: null, taskId: null, runId: null, authMode: "api-key" });
  }
  // v164: a Flexible thread's turns (flexible-turns.ts), by when they started, counted toward the thread's project and
  // its owner. A withdrawn turn never reached the provider. A plan's turn is $0; a keyed turn whose cost Toolroll couldn't
  // measure is unpriced (never free); a turn still running counts what it has cost so far.
  if (any("threads")) {
    // v166: a relay call whose charge was never recorded (its reservation is still there) leaves an ended keyed turn's
    // cost unknown too.
    const reservations = any("reservations");
    for (const row of db.prepare(`SELECT COALESCE(started_at, admitted_at) AS at, repo, owner, provider, model, billing, status, cost_basis, cost_microusd, tokens_in, tokens_out,
        ${reservations ? "(status IN ('finished', 'interrupted', 'unknown') AND id IN (SELECT turn FROM thread_relay_pending))" : "0"} AS unsettled
        FROM thread_turn WHERE status <> 'withdrawn' AND COALESCE(started_at, admitted_at) >= ? AND COALESCE(started_at, admitted_at) < ? ORDER BY admitted_at, id`).all(from, to)) {
      const billing: Billing = row["billing"] === "subscription" ? "subscription" : "api-key";
      const blind = billing === "api-key" && (row["cost_basis"] === "unknown" || Number(row["unsettled"]) === 1);
      items.push({ at: String(row["at"]), kind: "flexible", microusd: billing === "subscription" ? 0 : blind ? null : Number(row["cost_microusd"]),
        source: billing === "subscription" ? "subscription" : blind ? "unpriced" : row["cost_basis"] === "measured" ? "reported" : "estimated",
        project: String(row["repo"]), person: String(row["owner"]), subagent: null, provider: String(row["provider"]), model: text(row["model"]),
        tokensIn: count(row["tokens_in"]), tokensOut: count(row["tokens_out"]), taskId: null, runId: null, authMode: billing });
    }
  }
  // v196: Direct Chat turns on a paid or untrusted source (agent-thread/chat-spend.ts), by when they were admitted,
  // toward their chat's project and person. A turn still running, or one that ended without its usage (unknown spend),
  // counts at what it reserved; a settled one at what it cost; one the agent never started at nothing. An untrusted
  // turn (an agent's own sign-in) is unpriced, never free. A subscription turn has no row: it costs nothing extra.
  if (any("direct")) {
    for (const row of db.prepare(`SELECT admitted_at, person, repo, agent, trust, ledger_provider, model, state, cost_basis, reserved_microusd, settled_microusd, tokens_in, tokens_out
        FROM direct_chat_spend WHERE state <> 'released' AND admitted_at >= ? AND admitted_at < ? ORDER BY admitted_at, turn_id`).all(from, to)) {
      const untrusted = row["trust"] === "untrusted";
      const settled = row["state"] === "settled";
      const microusd = untrusted || (settled && row["cost_basis"] === "unpriced") ? null : settled ? Number(row["settled_microusd"]) : count(row["settled_microusd"]) ?? Number(row["reserved_microusd"]);
      const source: PriceSource = microusd === null ? "unpriced" : settled && row["cost_basis"] === "reported" ? "reported" : "estimated";
      items.push({ at: String(row["admitted_at"]), kind: "chat", microusd, source, project: String(row["repo"]), person: String(row["person"]), subagent: null,
        provider: String(row["ledger_provider"]), model: text(row["model"]), tokensIn: count(row["tokens_in"]), tokensOut: count(row["tokens_out"]), taskId: null, runId: null,
        authMode: untrusted ? "agent-login" : "api-key" });
    }
  }
  if (any("evals")) {
    for (const row of db.prepare(`SELECT a.started_at AS at, c.started_by AS person, i.kind, i.amount, i.api_microusd, i.model_reported, a.model_pinned
        FROM eval_invocation i JOIN eval_attempt a ON a.id = i.attempt JOIN eval_campaign c ON c.id = a.campaign
        WHERE a.started_at >= ? AND a.started_at < ? ORDER BY i.id`).all(from, to)) {
      const amount = String(row["amount"]);
      const billing: Billing = amount === "subscription" ? "subscription" : "api-key";
      const microusd = billing === "subscription" ? 0 : amount === "api" ? count(row["api_microusd"]) : null;
      const source: PriceSource = billing === "subscription" ? "subscription" : microusd === null ? "unpriced" : "reported";
      const rawKind = String(row["kind"]);
      const provider = rawKind.includes(":")
        ? rawKind.split(":")[0]!
        : (rawKind === "codex" || rawKind === "gemini" || rawKind === "openrouter" || rawKind === "antigravity" ? rawKind : "claude");
      items.push({
        at: String(row["at"]), kind: "eval", microusd, source, project: null, person: text(row["person"]), subagent: null,
        provider, model: text(row["model_reported"]) ?? text(row["model_pinned"]), tokensIn: null, tokensOut: null, taskId: null, runId: null, authMode: billing,
      });
    }
  }
  return items;
}

const canonicalRepoPath = (value: string): string => { try { return realpathSync(value); } catch { return value; } };

/** Whether a piece of spend counts toward a budget. */
export function countsToward(item: SpendItem, budget: Pick<Budget, "scope" | "key">): boolean {
  if (budget.scope === "installation") return true;
  if (budget.scope === "project") return item.project !== null && (item.project === budget.key || canonicalRepoPath(item.project) === canonicalRepoPath(budget.key));
  if (budget.scope === "person") return item.person === budget.key;
  return item.subagent !== null && String(item.subagent) === budget.key;
}

export type BudgetState = Budget & { spentMicrousd: number; unpriced: number; percent: number };

/** A piece of work's agents as a budget sees them: which provider, billed how. */
export type BudgetAgent = { provider: string; billing: Billing };
/** What a budget gate says: nothing holds it, or the budget it's over (used up), or the budget that covers API work it
 * can't price (no reported cost, no catalogue prices yet: never counted as free). */
export type BudgetHold = { over: BudgetState | null; why: "used-up" | "unpriced" | null; unpricedProvider: string | null; remainingMicrousd: number | null };

const PROVIDER_WORDS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", openrouter: "OpenRouter" };
/** Why work waits on a budget, in words. */
export function budgetHoldWords(hold: BudgetHold, month: string, subagentName?: string): string {
  if (hold.over === null) return "";
  const label = budgetLabel(hold.over, subagentName);
  return hold.why === "unpriced"
    ? `${label} budget can't price ${PROVIDER_WORDS[hold.unpricedProvider ?? ""] ?? hold.unpricedProvider} work on a key yet. Open Settings → Models to load prices`
    : `${label} budget is used up for ${month}`;
}

/** Each budget's month so far: what counted toward it, and how many pieces of work had no price. */
export function budgetStates(budgets: readonly Budget[], items: readonly SpendItem[]): BudgetState[] {
  return budgets.map(budget => {
    const mine = items.filter(item => countsToward(item, budget));
    const spent = mine.reduce((sum, item) => sum + (item.microusd ?? 0), 0);
    return { ...budget, spentMicrousd: spent, unpriced: mine.filter(item => item.microusd === null && item.source === "unpriced" && (item.tokensIn !== null || item.kind !== "run")).length,
      percent: Math.floor((spent / budget.limitMicrousd) * 100) };
  });
}

/** A budget in words: "The shop project's", "alex's", "Maya's (subagent)", "The whole installation's". */
export function budgetLabel(budget: Pick<Budget, "scope" | "key">, subagentName?: string): string {
  if (budget.scope === "installation") return "The whole installation's";
  if (budget.scope === "project") return `The ${budget.key.split("/").filter(Boolean).pop() ?? budget.key} project's`;
  if (budget.scope === "person") return `${budget.key}'s`;
  return `${subagentName ?? `Subagent ${budget.key}`}'s`;
}

export const usd = (microusd: number | null): string => microusd === null ? "unpriced" : `$${(microusd / 1_000_000).toFixed(microusd !== 0 && Math.abs(microusd) < 10_000_000 ? 2 : 0)}`;

/** Live billing for a provider at the moment of use (fail-closed if auth settings cannot be read cleanly). */
export function resolveLiveBilling(
  db: Database,
  provider: string,
  opts: {
    authModeOf?: (provider: ProviderId) => AuthMode | null;
    billingOf?: (provider: string) => Billing;
  } = {},
): { ok: true; billing: Billing } | { ok: false; problem: string } {
  if (opts.billingOf !== undefined) return { ok: true, billing: opts.billingOf(provider) };
  if (provider.endsWith("-api")) return { ok: true, billing: "api-key" };
  if (Object.hasOwn(SUBSCRIPTION_CAPABLE, provider)) {
    const mode = opts.authModeOf !== undefined
      ? opts.authModeOf(provider as ProviderId)
      : (() => {
          const read = readAuthModeStrict(provider as ProviderId);
          return read.ok ? read.mode : null;
        })();
    if (mode === null) {
      return { ok: false, problem: `${provider} authentication settings cannot be read cleanly` };
    }
    const subCapable = SUBSCRIPTION_CAPABLE[provider as keyof typeof SUBSCRIPTION_CAPABLE] === true;
    if (!subCapable || mode !== "subscription") return { ok: true, billing: "api-key" };
    return { ok: true, billing: billingOf(provider, db) };
  }
  return { ok: true, billing: billingOf(provider, db) };
}

function subscriptionPlanLimitProblem(db: Database, provider: string, now: Date): string | null {
  const base = provider.replace(/-(subscription|api)$/, "");
  const has = db.prepare(
    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_limit') AS limits, EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'quota') AS quota",
  ).get() ?? {};
  if (Number(has["limits"]) === 1) {
    const rows = db.prepare(
      "SELECT window, used_percent, window_minutes, resets_at, reached, observed_at FROM provider_limit WHERE provider = ? ORDER BY COALESCE(window_minutes, 1e9), window",
    ).all(base);
    for (const row of rows) {
      const resetsAt = row["resets_at"] == null ? null : String(row["resets_at"]);
      if (resetsAt !== null && Date.parse(resetsAt) <= now.getTime()) continue;
      const age = now.getTime() - Date.parse(String(row["observed_at"]));
      if (!Number.isFinite(age)) continue;
      const windowMinutes = row["window_minutes"] == null ? null : Number(row["window_minutes"]);
      if (windowMinutes !== null && age > windowMinutes * 60_000) continue;
      const reached = Number(row["reached"]) === 1;
      const usedPercent = Number(row["used_percent"]);
      if (reached || usedPercent >= 100) {
        const resetNote = resetsAt === null ? "" : ` (resets ${resetsAt})`;
        return `${base} ${String(row["window"])} plan limit is reached (${usedPercent}%)${resetNote}`;
      }
    }
  }
  if (Number(has["quota"]) === 1) {
    const quotaRow = db.prepare(
      "SELECT reason, reset_at FROM quota WHERE provider = ? AND auth_mode = 'subscription' AND state = 'exhausted' AND (reset_at IS NULL OR reset_at > ?) LIMIT 1",
    ).get(base, now.toISOString()) as { reason?: string; reset_at?: string | null } | undefined;
    if (quotaRow !== undefined) {
      return `${base} subscription quota is exhausted (${quotaRow.reason ?? "limit reached"})`;
    }
  }
  return null;
}

/** API spend already accrued inside an in-flight eval world DB (before host `recordEvalAttempt` writes). */
export function worldInTrialApiSpend(
  worldDb: Database,
  hostDb: Database,
  from: string,
  to: string,
  liveBillingOf: (provider: string) => Billing,
): { apiMicrousd: number; unpricedApi: number } {
  let apiMicrousd = 0;
  let unpricedApi = 0;
  const has = worldDb.prepare(
    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'run') AS runs, EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_turn') AS chats",
  ).get() ?? {};
  if (Number(has["runs"]) === 1) {
    const rows = worldDb.prepare(`SELECT r.provider, r.model, r.cost_usd, r.tokens_in, r.tokens_out, r.auth_mode, r.outcome,
        s.microusd, s.source, s.billing
      FROM run r LEFT JOIN run_spend s ON s.run = r.id
      WHERE r.provider_started_at IS NOT NULL AND r.started_at >= ? AND r.started_at < ?`).all(from, to);
    for (const row of rows) {
      const provider = String(row["provider"]);
      const billing: Billing = row["billing"] === "api-key" || row["billing"] === "subscription"
        ? row["billing"]
        : row["auth_mode"] === "api-key" || row["auth_mode"] === "subscription"
          ? row["auth_mode"]
          : liveBillingOf(provider);
      if (billing !== "api-key") continue;
      if ((row["source"] === "reported" || row["source"] === "estimated") && row["microusd"] != null) {
        apiMicrousd += Number(row["microusd"]);
        continue;
      }
      const priced = priceWork(hostDb, {
        provider,
        model: row["model"] == null ? null : String(row["model"]),
        costUsd: row["cost_usd"] == null ? null : Number(row["cost_usd"]),
        tokensIn: row["tokens_in"] == null ? null : Number(row["tokens_in"]),
        tokensOut: row["tokens_out"] == null ? null : Number(row["tokens_out"]),
        billing: "api-key",
      });
      if (priced.microusd !== null) {
        apiMicrousd += priced.microusd;
      } else if (row["outcome"] != null) {
        unpricedApi += 1;
      }
    }
  }
  if (Number(has["chats"]) === 1) {
    const rows = worldDb.prepare(`SELECT provider, state, settled_microusd, reserved_microusd, billing_reported
      FROM chat_turn WHERE state IN ('running','answered','failed') AND created_at >= ? AND created_at < ?`).all(from, to);
    for (const row of rows) {
      const provider = String(row["provider"]);
      const sub = provider.endsWith("-subscription") && row["billing_reported"] !== "api-key" && liveBillingOf(provider) !== "api-key";
      if (sub) continue;
      if (row["settled_microusd"] != null) apiMicrousd += Number(row["settled_microusd"]);
      else if (row["state"] === "running" && row["reserved_microusd"] != null) apiMicrousd += Number(row["reserved_microusd"]);
      else unpricedApi += 1;
    }
  }
  return { apiMicrousd, unpricedApi };
}

function checkHardStopBudgets(
  db: Database,
  input: {
    project: string | null;
    person: string | null;
    subagent: number | null;
    agents: readonly BudgetAgent[];
    now: Date;
    extraApiMicrousd?: number;
    extraUnpricedApi?: number;
  },
): BudgetHold {
  const none: BudgetHold = { over: null, why: null, unpricedProvider: null, remainingMicrousd: null };
  const keyed = input.agents.filter(agent => agent.billing === "api-key");
  if (keyed.length === 0) return none;
  const hasBudget = db.prepare("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'budget') AS ok").get();
  if (Number(hasBudget?.["ok"] ?? 0) !== 1) return none;
  const hard: Budget[] = db.prepare(
    "SELECT id, scope_kind, scope_key, limit_microusd, hard_stop, updated_by, updated_at FROM budget WHERE removed_at IS NULL AND hard_stop = 1 ORDER BY scope_kind, scope_key",
  ).all().map(row => ({
    id: Number(row["id"]),
    scope: String(row["scope_kind"]) as BudgetScope,
    key: String(row["scope_key"]),
    limitMicrousd: Number(row["limit_microusd"]),
    hardStop: Number(row["hard_stop"]) === 1,
    updatedBy: String(row["updated_by"]),
    updatedAt: String(row["updated_at"]),
  }));
  if (hard.length === 0) return none;
  const probe: SpendItem = {
    project: input.project, person: input.person, subagent: input.subagent,
    kind: "run", at: "", microusd: 0, source: "reported", provider: "", model: null,
    tokensIn: null, tokensOut: null, taskId: null, runId: null, authMode: null,
  };
  const covering = hard.filter(budget => countsToward(probe, budget));
  if (covering.length === 0) return none;
  const month = monthOf(input.now);
  const items = spendItems(db, month.from, month.to);
  const extra = input.extraApiMicrousd ?? 0;
  const states = budgetStates(covering, items).map(state => {
    const spentMicrousd = state.spentMicrousd + extra;
    return { ...state, spentMicrousd, percent: Math.floor((spentMicrousd / state.limitMicrousd) * 100) };
  });
  const remaining = Math.min(...states.map(state => state.limitMicrousd - state.spentMicrousd));
  const over = states.find(state => state.spentMicrousd >= state.limitMicrousd) ?? null;
  if (over !== null) return { over, why: "used-up", unpricedProvider: null, remainingMicrousd: remaining };
  if ((input.extraUnpricedApi ?? 0) > 0) {
    return { over: states[0]!, why: "unpriced", unpricedProvider: keyed[0]!.provider, remainingMicrousd: remaining };
  }
  const blind = keyed.find(agent => !canPrice(db, agent.provider));
  if (blind !== undefined) return { over: states[0]!, why: "unpriced", unpricedProvider: blind.provider, remainingMicrousd: remaining };
  return { ...none, remainingMicrousd: remaining };
}

type ProviderSpendAuthResult =
  | { ok: true; billing: Billing }
  | { ok: false; reason: "auth-unreadable" | "paid-approval-required" | "budget" | "plan-limit"; message: string };

/**
 * Shared live spend-authorization check (used by committee planning, compare-eval admission, and the per-invocation
 * eval dispatch gate): checks live billing, paid-model approval, uncached hard-stop host budgets (including any
 * in-trial world API spend), and (when enabled) subscription plan limits.
 */
export function authorizeProviderSpend(
  db: Database,
  input: {
    provider: string;
    paidApproved: boolean;
    project: string | null;
    person: string | null;
    subagent: number | null;
    now: Date;
    extraApiMicrousd?: number;
    extraUnpricedApi?: number;
    checkPlanLimits?: boolean;
    extraPlanLimitDb?: Database;
    authModeOf?: (provider: ProviderId) => AuthMode | null;
    billingOf?: (provider: string) => Billing;
    paidDeniedMessage?: (provider: string) => string;
    budgetDeniedPrefix?: string;
  },
): ProviderSpendAuthResult {
  const live = resolveLiveBilling(db, input.provider, {
    ...(input.authModeOf === undefined ? {} : { authModeOf: input.authModeOf }),
    ...(input.billingOf === undefined ? {} : { billingOf: input.billingOf }),
  });
  if (!live.ok) {
    return { ok: false, reason: "auth-unreadable", message: `Blocked by spend settings: ${live.problem}` };
  }
  if (live.billing === "api-key" && !input.paidApproved) {
    return {
      ok: false,
      reason: "paid-approval-required",
      message: input.paidDeniedMessage?.(input.provider)
        ?? `Blocked by spend settings: ${input.provider} bills per use (API key) and paid eval spend is not approved. Pass --allow-paid to authorize paid models.`,
    };
  }
  if (live.billing === "api-key") {
    const hold = checkHardStopBudgets(db, {
      project: input.project,
      person: input.person,
      subagent: input.subagent,
      agents: [{ provider: input.provider, billing: live.billing }],
      now: input.now,
      ...(input.extraApiMicrousd === undefined ? {} : { extraApiMicrousd: input.extraApiMicrousd }),
      ...(input.extraUnpricedApi === undefined ? {} : { extraUnpricedApi: input.extraUnpricedApi }),
    });
    if (hold.over !== null) {
      const prefix = input.budgetDeniedPrefix ?? "Blocked by budget limit";
      return { ok: false, reason: "budget", message: `${prefix}: ${budgetHoldWords(hold, monthOf(input.now).name)}` };
    }
  }
  if (live.billing === "subscription" && input.checkPlanLimits !== false) {
    const hostProblem = subscriptionPlanLimitProblem(db, input.provider, input.now);
    if (hostProblem !== null) {
      return { ok: false, reason: "plan-limit", message: `Blocked by plan limit: ${hostProblem}` };
    }
    if (input.extraPlanLimitDb !== undefined) {
      const worldProblem = subscriptionPlanLimitProblem(input.extraPlanLimitDb, input.provider, input.now);
      if (worldProblem !== null) {
        return { ok: false, reason: "plan-limit", message: `Blocked by plan limit: ${worldProblem}` };
      }
    }
  }
  return { ok: true, billing: live.billing };
}

/** One row per piece of spend, for a spreadsheet (the command line's `spend --csv`). */
export function spendCsv(items: readonly SpendItem[], subagentNames: Map<number, string>): string {
  const cell = (value: unknown) => {
    const text = value === null || value === undefined ? "" : String(value);
    const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const head = ["time_utc", "kind", "project", "person", "subagent", "task", "run", "provider", "model", "tokens_in", "tokens_out", "cost_usd", "priced_by", "billing"];
  const rows = items.map(item => [item.at, item.kind, item.project, item.person, item.subagent === null ? null : subagentNames.get(item.subagent) ?? item.subagent,
    item.taskId, item.runId, item.provider, item.model, item.tokensIn, item.tokensOut, item.microusd === null ? null : (item.microusd / 1_000_000).toFixed(6), item.source, item.authMode].map(cell).join(","));
  return `\uFEFF${head.join(",")}\r\n${rows.map(row => `${row}\r\n`).join("")}`;
}
