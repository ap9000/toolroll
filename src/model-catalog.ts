/**
 * The live model and tool catalog. OpenRouter's public list (no key, nothing
 * about the person sent) names what Anthropic, OpenAI and Google currently
 * ship and what each costs; the Codex CLI's own cache names what this
 * account may run; `--version` and the npm registry say whether the
 * installed CLIs are current. Everything lands in orders.db so pickers,
 * spend pins and "new model" notices read one saved snapshot.
 */
import { isAcpProvider, type AcpProviderId } from "./acp-agents.js";
import { npmCommand, ownCommand } from "./toolroll-guard.js";
import { personPath } from "./program-folders.js";
import { runnerPathOf } from "./acp-inspect.js";
import { piBuildModels } from "./pi-build.js";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { Store } from "./store.js";
import { fetchOpenRouterModels, type OpenRouterModel } from "./openrouter-models.js";
import { localClaudeModels, localOpenCodeModels } from "./local-models.js";
import { codexCatalog } from "./lead-effort.js";
export { codexCatalog } from "./lead-effort.js";
import { npmLatestSchema } from "./contracts/model-catalog.js";
import { MODEL_ID } from "./contracts/provider.js";
import { isDirectChatProvider, isSupersededFallbackPrice, priceOf, readCappedBody } from "./converse.js";
import { withoutLeadTokenEnv } from "./names.js";
import { ALL_CREDENTIAL_ENV, type ProviderId } from "./provider.js";
import { activeUpdateWork } from "./update-gate.js";


export type ModelSource = "claude" | "codex" | "gemini" | "openrouter";
export type SeenModel = {
  source: ModelSource; id: string; name: string; inputUsd: number | null; outputUsd: number | null;
  context: number | null; tools: boolean; releasedAt: string | null; firstSeenAt: string;
};
export type RuntimeTool = "claude" | "codex" | "gemini";
export type RuntimeState = {
  tool: RuntimeTool; name: string; installed: string | null; latest: string | null;
  updateCommand: string[] | null; problem: string | null; checkedAt: string; updatedAt: string | null; updatedBy: string | null;
  behind: boolean;
};
export type VersionRunner = (command: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal }) => Promise<{ code: number; stdout: string; stderr: string }>;
/** `signal`: a stopping watch ends the check at once (its probes and fetches are cancelled, nothing is recorded as checked). */
export type CatalogSeams = { fetcher?: typeof fetch; runner?: VersionRunner; home?: string; path?: string; signal?: AbortSignal };

export const RUNTIME_TOOLS: Record<RuntimeTool, { name: string; command: string; pkg: string }> = {
  claude: { name: "Claude Code", command: "claude", pkg: "@anthropic-ai/claude-code" },
  codex: { name: "Codex", command: "codex", pkg: "@openai/codex" },
  gemini: { name: "Gemini CLI", command: "gemini", pkg: "@google/gemini-cli" },
};
const WATCH_EVERY_MS = 6 * 3_600_000;
/** A model counts as new for two weeks after its release. */
const NEW_FOR_MS = 14 * 86_400_000;
const FAMILIES = ["opus", "sonnet", "haiku", "fable"] as const;
/** The current Claude models by exact id, offered even before the first catalog check has run. */
export const CLAUDE_EXACT: readonly { value: string; label: string }[] = Object.freeze([
  { value: "claude-opus-5-6", label: "Claude Opus 5.6" },
  { value: "claude-sonnet-5-6", label: "Claude Sonnet 5.6" },
  { value: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
  { value: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
]);

const title = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const stripVendor = (name: string) => name.replace(/^(Anthropic|OpenAI|Google): /, "");

/** `anthropic/claude-opus-5.5` → `claude-opus-5-5`, the name the Claude CLI and API use. */
function claudeIdOf(openrouterId: string): string | null {
  const hit = /^anthropic\/(claude-(?:opus|sonnet|haiku|fable)-[0-9][0-9.]*)$/.exec(openrouterId);
  return hit === null ? null : hit[1]!.replaceAll(".", "-");
}
/** `google/gemini-4-neon` → `gemini-4-neon`; a versionless codename (`google/gemini-helium`) counts too. */
function geminiIdOf(openrouterId: string): string | null {
  const hit = /^google\/(gemini-[0-9a-z][0-9a-z.-]*)$/.exec(openrouterId);
  return hit === null || /image|tts|audio|embed/.test(hit[1]!) ? null : hit[1]!;
}

type Row = Omit<SeenModel, "firstSeenAt">;
/** Pure: the catalog rows each source should hold after a fetch. */
function catalogRows(openrouter: OpenRouterModel[], codex: { id: string; name: string }[]): Row[] {
  const released = (model: OpenRouterModel) => model.created === null ? null : new Date(model.created * 1000).toISOString();
  const base = (model: OpenRouterModel) => ({ inputUsd: model.input, outputUsd: model.output, context: model.context, tools: model.tools, releasedAt: released(model) });
  const rows: Row[] = [];
  const byId = new Map(openrouter.map(model => [model.id, model]));
  for (const model of openrouter) {
    if (model.id.includes(":")) continue;
    rows.push({ source: "openrouter", id: model.id, name: model.name, ...base(model) });
    const claude = claudeIdOf(model.id);
    if (claude !== null) rows.push({ source: "claude", id: claude, name: stripVendor(model.name), ...base(model) });
    const gemini = geminiIdOf(model.id);
    if (gemini !== null) rows.push({ source: "gemini", id: gemini, name: stripVendor(model.name), ...base(model) });
  }
  for (const one of codex) {
    const priced = byId.get(`openai/${one.id}`);
    rows.push({ source: "codex", id: one.id, name: one.name, ...(priced === undefined
      ? { inputUsd: null, outputUsd: null, context: null, tools: true, releasedAt: null } : base(priced)) });
  }
  return rows;
}

const readRow = (row: Record<string, unknown>): SeenModel => ({
  source: row["source"] as ModelSource, id: String(row["id"]), name: String(row["name"]),
  inputUsd: row["input_usd"] == null ? null : Number(row["input_usd"]), outputUsd: row["output_usd"] == null ? null : Number(row["output_usd"]),
  context: row["context"] == null ? null : Number(row["context"]), tools: Number(row["tools"]) === 1,
  releasedAt: row["released_at"] == null ? null : String(row["released_at"]), firstSeenAt: String(row["first_seen_at"]),
});

/** Upsert a fetch. Returns models first seen now, except on a source's first
 * fetch (the baseline would otherwise announce every model at once). */
export function recordCatalog(store: Store, rows: Row[], now: Date): SeenModel[] {
  const stamp = now.toISOString();
  return store.transact(() => {
    const had = new Set((store.handle.prepare("SELECT DISTINCT source FROM model_seen").all() as Record<string, unknown>[]).map(row => String(row["source"])));
    const added: SeenModel[] = [];
    const exists = store.handle.prepare("SELECT 1 AS hit FROM model_seen WHERE source = ? AND id = ?");
    const upsert = store.handle.prepare(
      `INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, id) DO UPDATE SET name = excluded.name, input_usd = excluded.input_usd, output_usd = excluded.output_usd,
         context = excluded.context, tools = excluded.tools, released_at = COALESCE(excluded.released_at, model_seen.released_at), last_seen_at = excluded.last_seen_at`);
    for (const row of rows) {
      const fresh = exists.get(row.source, row.id) === undefined;
      upsert.run(row.source, row.id, row.name.slice(0, 150), row.inputUsd, row.outputUsd, row.context, row.tools ? 1 : 0, row.releasedAt, stamp, stamp);
      if (fresh && had.has(row.source)) added.push({ ...row, firstSeenAt: stamp });
    }
    // A model the source no longer lists stops being offered; its row stays
    // so a saved choice can still be named.
    reconcileStaleChatPricePin(store, now);
    return added;
  });
}

export function seenModels(store: Store, source: ModelSource, options: { current?: boolean } = {}): SeenModel[] {
  const latest = options.current === false ? null : store.handle.prepare("SELECT MAX(last_seen_at) AS at FROM model_seen WHERE source = ?").get(source) as Record<string, unknown> | undefined;
  return (store.handle.prepare(
    `SELECT * FROM model_seen WHERE source = ? AND (? IS NULL OR last_seen_at = ?) ORDER BY COALESCE(released_at, '') DESC, name`,
  ).all(source, latest?.["at"] ?? null, latest?.["at"] ?? null) as Record<string, unknown>[]).map(readRow);
}
export function seenModel(store: Store, source: ModelSource, id: string): SeenModel | null {
  const row = store.handle.prepare("SELECT * FROM model_seen WHERE source = ? AND id = ?").get(source, id) as Record<string, unknown> | undefined;
  return row === undefined ? null : readRow(row);
}
export function isNewModel(model: SeenModel, now: Date): boolean {
  return model.releasedAt !== null && now.getTime() - Date.parse(model.releasedAt) < NEW_FOR_MS;
}

/** Newest catalog entry in a family. Only the installed CLI knows where a short name points. */
export function newestClaudeModel(store: Store, family: string): SeenModel | null {
  if (!(FAMILIES as readonly string[]).includes(family)) return null;
  return seenModels(store, "claude").find(model => model.id.startsWith(`claude-${family}-`)) ?? null;
}

export function dollars(amount: number | null): string {
  if (amount === null) return "price not listed";
  if (amount === 0) return "free";
  return `$${Number(amount.toPrecision(3))}`;
}
export function priceWords(model: SeenModel): string {
  return model.inputUsd === null && model.outputUsd === null ? "price not listed" : `${dollars(model.inputUsd)} / ${dollars(model.outputUsd)} per 1M tokens`;
}
/** The friendly name for a saved provider + model, with short names left unversioned. */
export function modelWords(store: Store, provider: string, model: string | null): string {
  if (model === null || model === "" || model === "default") return "its default model";
  if (provider === "claude" || provider === "claude-subscription" || provider === "anthropic-api") {
    if ((FAMILIES as readonly string[]).includes(model)) return `${title(model)} (CLI default)`;
    return seenModel(store, "claude", model)?.name ?? model;
  }
  if (provider === "antigravity") {
    // A base id (`gemini-helium`) when agy lists only its effort variants (`gemini-helium-high`) reads as the model.
    const captured = readCapturedAgyCatalog(store);
    const exact = captured.find(one => one.id === model) ?? captured.find(one => agyBaseId(one.id) === model);
    return exact === undefined ? knownGeminiModel(model)?.label ?? model : exact.id === model ? exact.label : stripAgyTier(exact.label) || model;
  }
  const source: ModelSource | null = provider === "codex" || provider === "codex-subscription" ? "codex" : provider === "gemini" || provider === "gemini-subscription" ? "gemini" : provider === "openrouter" || provider === "openrouter-api" ? "openrouter" : null;
  const named = source === null ? null : seenModel(store, source, model)?.name ?? null;
  return named ?? (source === "gemini" ? knownGeminiModel(model)?.label : undefined) ?? model;
}

/** `name`: the model alone, when `label` says its price too. */
export type ModelOption = { value: string; label: string; isNew: boolean; name?: string };

/** How many of one agent's models a short list shows before "More models". */
const CURRENT_MODELS = 4;
/** The models a short list keeps behind "More models": previews, older versions of a model it already shows, and the
 * short names that stand for one. The list comes newest first. What an agent offers is never empty: with nothing else,
 * its first model stays. */
export function earlierModels(options: readonly { value: string; label: string; name?: string }[]): Set<string> {
  const newest = new Map<string, { value: string; version: number[] }>();
  for (const { value, label, name = label } of options) {
    if (value === "default" || /\bpreview\b|\bexperimental\b/i.test(`${name} ${value}`) || name.endsWith("(CLI default)")) continue;
    const words = name.toLowerCase().split(/[\s-]+/);
    const numeric = /^\d+(?:\.\d+)*$/;
    const family = words.filter(word => !numeric.test(word)).join(" ");
    const version = words.filter(word => numeric.test(word)).flatMap(word => word.split(".").map(Number));
    const known = newest.get(family);
    if (known === undefined || newer(version, known.version)) newest.set(family, { value, version });
  }
  const current = new Set([...newest.values()].map(one => one.value));
  const shown = new Set(options.filter(one => current.has(one.value)).slice(0, CURRENT_MODELS).map(one => one.value));
  if (shown.size === 0 && options[0] !== undefined) shown.add(options[0].value);
  return new Set(options.filter(one => !shown.has(one.value)).map(one => one.value));
}
function newer(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

/** Every model a provider can run, newest first, with prices. */
export function modelOptions(store: Store, provider: ProviderId, now: Date, home = homedir(), codex?: ReturnType<typeof codexCatalog>): ModelOption[] {
  const option = (model: SeenModel): ModelOption => ({ value: model.id, name: model.name, label: `${model.name} · ${priceWords(model)}${isNewModel(model, now) ? " · New" : ""}`, isNew: isNewModel(model, now) });
  if (provider === "claude") {
    // Exact ids first (Settings → Models presets write only these); the installed CLI resolves short names.
    const seen = seenModels(store, "claude").slice(0, 20);
    const builtIn = CLAUDE_EXACT.filter(one => !seen.some(model => model.id === one.value)).map(one => ({ ...one, isNew: false }));
    const aliases = ["sonnet", "opus", "haiku"].map(alias => ({
      value: alias, label: `${title(alias)} (CLI default)`, isNew: false,
    }));
    const known = [...seen.map(option), ...builtIn, ...aliases];
    const local = localClaudeModels(home).map(one => known.find(model => model.value === one.value) ?? { ...one, isNew: false });
    return [...local, ...known.filter(model => !local.some(one => one.value === model.value))];
  }
  if (provider === "codex") {
    const live = codex ?? codexCatalog(home);
    return live.map(one => {
      const seen = seenModel(store, "codex", one.id);
      return seen === null ? { value: one.id, label: one.name, isNew: false } : option({ ...seen, name: one.name });
    });
  }
  if (provider === "gemini") return seenModels(store, "gemini").slice(0, 20).map(option);
  // ACP agents offer the models they themselves list: for antigravity, captured `agy models` output first, else the
  // models of the last passing check on a live runner; for every other ACP agent, the models of its last passing check.
  if (isAcpProvider(provider)) {
    const attested = acpAttestedModels(store, provider);
    if (provider === "antigravity") {
      const fromAgy = readCapturedAgyCatalog(store);
      if (fromAgy.length > 0) {
        const listed = new Set(fromAgy.map(one => one.id));
        return [
          ...fromAgy.map(one => ({ value: one.id, label: one.label, isNew: false })),
          ...attested.filter(id => !listed.has(id)).map(id => ({ value: id, label: id, isNew: false })),
        ];
      }
    }
    const offered = provider === "opencode" ? [...new Set([...attested, ...localOpenCodeModels(home)])] : attested;
    return offered.map(id => ({ value: id, label: id, isNew: false }));
  }
  // Pi: the exact provider/model ids its own settings name (pi-build.ts); any other is typed in full.
  if (provider === "pi") return piBuildModels(home).map(id => ({ value: id, label: id, isNew: false }));
  return seenModels(store, "openrouter").filter(model => model.tools).sort((a, b) => a.name.localeCompare(b.name)).map(option);
}

/** Exact live list price per token in micro-dollars (= USD per 1M tokens, no per-token rounding).
 * Reservation and settlement round up once at the end of the calculation.
 * Returns null when uncached, invalid, or matching a known-superseded stale rate. */
export function livePin(store: Store, chatProvider: string, model: string): { inMicrousd: number; outMicrousd: number } | null {
  const seen = chatProvider === "anthropic-api" ? seenModel(store, "claude", model) : chatProvider === "openrouter-api" ? seenModel(store, "openrouter", model) : null;
  if (seen === null || seen.inputUsd === null || seen.outputUsd === null) return null;
  if (!Number.isFinite(seen.inputUsd) || seen.inputUsd < 0 || !Number.isFinite(seen.outputUsd) || seen.outputUsd < 0) return null;
  // USD per million tokens is micro-dollars per token. Keep exact catalog prices ($1.75 stays 1.75).
  const exact = (usd: number) => (usd === 0 ? 0 : Number(usd.toPrecision(12)));
  const inMicrousd = exact(seen.inputUsd);
  const outMicrousd = exact(seen.outputUsd);
  // A cached catalog entry repeating a known-superseded price is treated as stale so it cannot defeat correction.
  if (isSupersededFallbackPrice(model, inMicrousd, outMicrousd)) return null;
  return { inMicrousd, outMicrousd };
}

/**
 * Reconcile a saved `chat_config` pin matching a known-superseded wrong fallback value
 * (e.g. `claude-opus-5` $15/$75 or `claude-sonnet-5` $3/$15) to the cached live catalog
 * price when present and non-superseded, else the corrected compiled fallback (or NULL
 * when no verified fallback exists). Writes at most once per stale pin (idempotent) and
 * records one policy ledger entry.
 */
export function reconcileStaleChatPricePin(store: Store, now: Date): boolean {
  return store.transact(() => {
    const cur = store.getChatConfig();
    if (cur === null || !isDirectChatProvider(cur.provider)) return false;
    if (!isSupersededFallbackPrice(cur.model, cur.priceInMicrousd, cur.priceOutMicrousd)) return false;
    const live = livePin(store, cur.provider, cur.model);
    const usableLive =
      live !== null && !isSupersededFallbackPrice(cur.model, live.inMicrousd, live.outMicrousd)
        ? live
        : null;
    const replacement = usableLive ?? priceOf(cur.model);
    const nextIn = replacement?.inMicrousd ?? null;
    const nextOut = replacement?.outMicrousd ?? null;
    if (nextIn === cur.priceInMicrousd && nextOut === cur.priceOutMicrousd) return false;
    const changed = store.handle.prepare(
      `UPDATE chat_config
          SET price_in_microusd = ?, price_out_microusd = ?, updated_at = ?, updated_by = 'system'
        WHERE id = 1 AND provider = ? AND model = ? AND price_in_microusd = ? AND price_out_microusd = ?`,
    ).run(nextIn, nextOut, now.toISOString(), cur.provider, cur.model, cur.priceInMicrousd, cur.priceOutMicrousd);
    if (Number(changed.changes) !== 1) return false;
    const detail = replacement === null
      ? `${cur.model}: cleared stale $${cur.priceInMicrousd}/$${cur.priceOutMicrousd} pin (no verified fallback)`
      : `${cur.model}: $${cur.priceInMicrousd}/$${cur.priceOutMicrousd} -> $${replacement.inMicrousd}/$${replacement.outMicrousd}`;
    store.recordAction({
      at: now.toISOString(),
      actor: "system",
      repo: null,
      taskId: null,
      runId: null,
      action: "lead price pin corrected",
      outcome: "changed",
      source: "policy",
      detail,
    });
    return true;
  });
}

// ---------------------------------------------------------------- runtimes

function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).slice(0, 3).map(part => Number.parseInt(part, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}
const versionIn = (text: string) => /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1] ?? null;

/** The seams with `signal` carried into every probe and fetch, so stopping cancels them rather than waiting them out. */
function withStop(seams: CatalogSeams): CatalogSeams {
  const signal = seams.signal;
  if (signal === undefined) return seams;
  const runner = seams.runner ?? defaultRunner, fetcher = seams.fetcher ?? fetch;
  return {
    ...seams,
    runner: (command, args, options) => runner(command, args, { ...options, signal }),
    fetcher: ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      fetcher(input, { ...init, signal: init?.signal == null ? signal : AbortSignal.any([init.signal, signal]) })) as typeof fetch,
  };
}

const defaultRunner: VersionRunner = (command, args, options) => new Promise(resolve => {
  // Neither a version nor an update needs a key.
  const at = { env: withoutLeadTokenEnv(options.env ?? process.env) };
  for (const name of ALL_CREDENTIAL_ENV) delete at.env[name];
  let launch: ReturnType<typeof npmCommand>;
  try { launch = command === "npm" ? npmCommand(args, at) : ownCommand(command, args, at); } catch (error) { resolve({ code: 1, stdout: "", stderr: (error as Error).message }); return; }
  execFile(launch.file, launch.args, { timeout: options.timeoutMs, maxBuffer: 1_000_000, env: launch.env, ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }), ...(options.signal === undefined ? {} : { signal: options.signal }) }, (error, stdout, stderr) => {
    const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? Number((error as { code: number }).code) : 1;
    resolve({ code, stdout: String(stdout), stderr: String(stderr) });
  });
});

function onPath(command: string, path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, command);
    try { accessSync(candidate, constants.X_OK); return realpathSync(candidate); } catch { /* next */ }
  }
  return null;
}
/** How this copy was installed decides the one safe update command. */
function updateCommandFor(tool: RuntimeTool, resolved: string): string[] | null {
  const pkg = RUNTIME_TOOLS[tool].pkg;
  // Claude's own installer ends by replacing the link in ~/.local/bin, which nothing in the guard may.
  if (resolved.includes(`/node_modules/${pkg}/`)) return ["npm", "install", "-g", `${pkg}@latest`];
  return null;
}

async function latestVersion(pkg: string, fetcher: typeof fetch): Promise<string | null> {
  try {
    const response = await fetcher(`https://registry.npmjs.org/${pkg}/latest`, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(8_000) });
    if (!response.ok) { await response.body?.cancel(); return null; }
    const body = await readCappedBody(response, 2_000_000);
    if (body === null) return null;
    const latest = npmLatestSchema.safeParse(JSON.parse(new TextDecoder().decode(body)));
    return latest.success ? latest.data.version : null;
  } catch { return null; }
}

function readRuntime(row: Record<string, unknown>): RuntimeState {
  const tool = row["tool"] as RuntimeTool;
  const installed = row["installed"] == null ? null : String(row["installed"]);
  const latest = row["latest"] == null ? null : String(row["latest"]);
  let command: string[] | null = null;
  try { command = row["update_command"] == null ? null : JSON.parse(String(row["update_command"])) as string[]; } catch { command = null; }
  return {
    tool, name: RUNTIME_TOOLS[tool].name, installed, latest, updateCommand: command,
    problem: row["problem"] == null ? null : String(row["problem"]), checkedAt: String(row["checked_at"]),
    updatedAt: row["updated_at"] == null ? null : String(row["updated_at"]), updatedBy: row["updated_by"] == null ? null : String(row["updated_by"]),
    behind: installed !== null && latest !== null && compareVersions(latest, installed) > 0,
  };
}
export function runtimeStates(store: Store): RuntimeState[] {
  return (store.handle.prepare("SELECT * FROM runtime_check WHERE installed IS NOT NULL ORDER BY CASE tool WHEN 'claude' THEN 0 WHEN 'codex' THEN 1 ELSE 2 END").all() as Record<string, unknown>[]).map(readRuntime);
}

async function checkRuntimes(store: Store, now: Date, seams: CatalogSeams = {}): Promise<RuntimeState[]> {
  const runner = seams.runner ?? defaultRunner, fetcher = seams.fetcher ?? fetch, path = seams.path ?? personPath();
  for (const tool of Object.keys(RUNTIME_TOOLS) as RuntimeTool[]) {
    if (seams.signal?.aborted === true) break;
    const spec = RUNTIME_TOOLS[tool];
    const resolved = onPath(spec.command, path);
    let installed: string | null = null, problem: string | null = null;
    if (resolved !== null) {
      const ran = await runner(spec.command, ["--version"], { timeoutMs: 15_000 });
      installed = ran.code === 0 ? versionIn(ran.stdout) : null;
      if (installed === null) problem = `${spec.name} did not report its version.`;
    }
    const latest = resolved === null ? null : await latestVersion(spec.pkg, fetcher);
    if (resolved !== null && latest === null && problem === null) problem = "The latest version could not be checked.";
    store.handle.prepare(
      `INSERT INTO runtime_check (tool, installed, latest, update_command, problem, checked_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tool) DO UPDATE SET installed = excluded.installed, latest = COALESCE(excluded.latest, runtime_check.latest),
         update_command = excluded.update_command, problem = excluded.problem, checked_at = excluded.checked_at`,
    ).run(tool, installed, latest, resolved === null ? null : JSON.stringify(updateCommandFor(tool, resolved)), problem, now.toISOString());
  }
  return runtimeStates(store);
}

/** Update one CLI, only while nothing is running, then read its version again. */
export async function updateRuntime(store: Store, tool: RuntimeTool, by: string, now: Date, seams: CatalogSeams = {}): Promise<{ ok: boolean; message: string }> {
  const state = runtimeStates(store).find(one => one.tool === tool);
  if (state === undefined) return { ok: false, message: `${RUNTIME_TOOLS[tool].name} is not installed on this computer.` };
  if (state.updateCommand === null) return { ok: false, message: tool === "claude" ? "Toolroll can’t update this Claude Code. Run claude update in a terminal." : `${state.name} was installed in a way Toolroll cannot update. Update it the way you installed it.` };
  const work = activeUpdateWork(store.handle);
  const busy = Object.values(work).reduce((sum, n) => sum + n, 0);
  if (busy > 0) return { ok: false, message: `Work is running (${busy} item${busy === 1 ? "" : "s"}). Update ${state.name} when it finishes.` };
  const runner = seams.runner ?? defaultRunner;
  const [command, ...args] = state.updateCommand;
  const env = withoutLeadTokenEnv({ ...process.env });
  delete env["NODE_OPTIONS"];
  const ran = await runner(command!, args, { timeoutMs: 300_000, env });
  const after = (await checkRuntimes(store, now, seams)).find(one => one.tool === tool);
  if (ran.code !== 0) return { ok: false, message: `${state.name} did not update. ${(ran.stderr || ran.stdout).trim().split("\n").at(-1)?.slice(0, 200) ?? ""}`.trim() };
  store.handle.prepare("UPDATE runtime_check SET updated_at = ?, updated_by = ? WHERE tool = ?").run(now.toISOString(), by, tool);
  return after?.installed === state.installed
    ? { ok: true, message: `${state.name} is already at ${after?.installed ?? state.installed}.` }
    : { ok: true, message: `${state.name} updated to ${after?.installed ?? "the latest version"}. New work uses it; nothing running was touched.` };
}

// ---------------------------------------------------------------- the watch

export type WatchState = { enabled: boolean; checkedAt: string | null; problem: string | null; changedBy: string | null };
export function watchState(store: Store): WatchState {
  const row = store.handle.prepare("SELECT * FROM model_watch WHERE id = 1").get() as Record<string, unknown> | undefined;
  return { enabled: Number(row?.["enabled"] ?? 0) === 1, checkedAt: row?.["checked_at"] == null ? null : String(row["checked_at"]),
    problem: row?.["problem"] == null ? null : String(row["problem"]), changedBy: row?.["changed_by"] == null ? null : String(row["changed_by"]) };
}
export function setWatch(store: Store, enabled: boolean, by: string, now: Date): void {
  store.handle.prepare(`INSERT INTO model_watch (id, enabled, changed_by, changed_at) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, changed_by = excluded.changed_by, changed_at = excluded.changed_at`).run(enabled ? 1 : 0, by, now.toISOString());
}

/** One full check: the catalog, the CLIs, and a notice for each new model or
 * newly available update. Idempotent per model and per released version. */
export async function checkModels(store: Store, now: Date, given: CatalogSeams = {}): Promise<{ ok: boolean; added: SeenModel[]; runtimes: RuntimeState[]; problem: string | null }> {
  const seams = withStop(given);
  const stopped = { ok: false, added: [] as SeenModel[], runtimes: [] as RuntimeState[], problem: "the check was stopped" };
  const isStopped = (): boolean => seams.signal?.aborted === true;
  const fetched = await fetchOpenRouterModels(null, seams.fetcher ?? fetch);
  if (isStopped()) return stopped;
  let added: SeenModel[] = [];
  if (fetched.ok) added = recordCatalog(store, catalogRows(fetched.models, codexCatalog(seams.home)), now);
  const runtimes = await checkRuntimes(store, now, seams);
  if (isStopped()) return stopped;
  await captureAgyModels(store, seams);
  if (isStopped()) return stopped;
  const problem = fetched.ok ? null : fetched.problem;
  store.handle.prepare(`INSERT INTO model_watch (id, checked_at, problem) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET checked_at = excluded.checked_at, problem = excluded.problem`).run(now.toISOString(), problem);
  for (const model of added.filter(one => one.source !== "openrouter")) {
    const maker = model.source === "claude" ? "Anthropic" : model.source === "codex" ? "OpenAI" : "Google";
    store.enqueueNotification({ dedupeKey: `model-new:${model.source}:${model.id}`, kind: "model-available",
      subject: `New model: ${model.name}`, body: `${maker} released ${model.name} (${priceWords(model)}). Choose it in Settings → Models.`,
      link: "/settings/models", source: { installation: true } }, now);
  }
  for (const runtime of runtimes.filter(one => one.behind)) {
    store.enqueueNotification({ dedupeKey: `runtime-update:${runtime.tool}:${runtime.latest}`, kind: "runtime-update",
      subject: `${runtime.name} ${runtime.latest} is available`, body: `This computer has ${runtime.installed}. ${runtime.updateCommand === null ? "Update it the way you installed it." : "Update it in Settings → Models when no work is running."}`,
      link: "/settings/models", source: { installation: true } }, now);
  }
  return { ok: fetched.ok, added, runtimes, problem };
}

/** The background pass: runs only when the person turned checks on. */
export async function modelWatchPass(store: Store, now: Date, seams: CatalogSeams = {}): Promise<boolean> {
  const state = watchState(store);
  if (!state.enabled) return false;
  if (state.checkedAt !== null && now.getTime() - Date.parse(state.checkedAt) < WATCH_EVERY_MS) return false;
  await checkModels(store, now, seams);
  return true;
}

// ---------------------------------------------------------------- ACP / agy catalog

export type AgyCatalogModel = { id: string; label: string };

const agyCatalogByStore = new WeakMap<Store, AgyCatalogModel[]>();
let liveAgyCatalog: AgyCatalogModel[] | null = null;

const AGY_EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};
/** A trailing effort tier in an agy label, as agy or Toolroll writes it: "(High)", "(XHigh)", "(Extra High)". */
const AGY_TIER_SUFFIX = /\s*\((?:low|medium|high|xhigh|x-high|extra[ -]?high|max)\)\s*$/i;
/** An agy model id's effort suffix: `gemini-helium-xhigh` → `gemini-helium` + `xhigh`. */
const AGY_EFFORT_SUFFIX = /^(.+)-(low|medium|high|xhigh|max)$/;
/** `gemini-helium-high` → `gemini-helium`; an id without an effort suffix is its own base. */
export const agyBaseId = (id: string): string => AGY_EFFORT_SUFFIX.exec(id)?.[1] ?? id;
/** "Gemini Helium (Extra High)" → "Gemini Helium". */
export const stripAgyTier = (label: string): string => label.replace(AGY_TIER_SUFFIX, "").trim();

type GeminiEffort = "low" | "medium" | "high" | "xhigh";
export type KnownGeminiModel = { id: string; label: string; efforts: readonly GeminiEffort[] };
const UP_TO_HIGH: readonly GeminiEffort[] = Object.freeze(["low", "medium", "high"]);
const UP_TO_XHIGH: readonly GeminiEffort[] = Object.freeze(["low", "medium", "high", "xhigh"]);
/**
 * The Gemini models agy runs, by base id, offered before `agy models` has been captured here (agent-thread/providers.ts
 * geminiAgyModels). Ids carry no version pattern: Gemini Helium is `gemini-helium`. Each defaults to `high`. Gemini
 * Helium (agy 1.6.0) replaced Gemini 4 Hydrogen as the fast model.
 */
export const GEMINI_AGY_MODELS: readonly KnownGeminiModel[] = Object.freeze([
  { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: UP_TO_XHIGH },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: UP_TO_HIGH },
  { id: "gemini-4-argon", label: "Gemini 4 Argon", efforts: UP_TO_HIGH },
  { id: "gemini-helium", label: "Gemini Helium", efforts: UP_TO_XHIGH },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", efforts: UP_TO_HIGH },
]);
/** No longer offered, still named and run for a chat or setting saved with it. */
const GEMINI_AGY_RETIRED: readonly KnownGeminiModel[] = Object.freeze([
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: UP_TO_XHIGH },
]);
/** A known Gemini model by its base id or an effort variant of it (`gemini-helium-xhigh`). */
export function knownGeminiModel(id: string): KnownGeminiModel | null {
  const base = agyBaseId(id.trim());
  return GEMINI_AGY_MODELS.find(one => one.id === base) ?? GEMINI_AGY_RETIRED.find(one => one.id === base) ?? null;
}

/** Parse `agy models` stdout into exact listed model ids and human labels (strips ANSI; never invents unlisted ids). */
export function parseAgyCatalog(stdout: string): AgyCatalogModel[] {
  const cleaned = stdout.replace(/\r/g, "\n").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  const byId = new Map<string, string>();
  const order: string[] = [];
  for (const rawLine of cleaned.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.toLowerCase().startsWith("fetching ") || line.startsWith("---")) continue;
    const parts = line.split(/\t+|\s{2,}/);
    const rawId = (parts[0] ?? "").trim();
    const rawLabel = (parts[1] ?? "").trim();
    if (rawId === "" || /\s/.test(rawId) || rawId.startsWith("claude-") || /^(model|id)$/i.test(rawId)) continue;
    if (!MODEL_ID.test(rawId)) continue;
    let label = rawLabel || rawId;
    if (rawLabel !== "") {
      const eff = /^.+-(low|medium|high|xhigh|max)$/i.exec(rawId);
      const tier = eff ? AGY_EFFORT_LABELS[eff[1]!.toLowerCase()] : undefined;
      if (tier !== undefined && !AGY_TIER_SUFFIX.test(rawLabel)) {
        label = `${rawLabel} (${tier})`;
      }
    }
    if (!byId.has(rawId)) {
      byId.set(rawId, label.slice(0, 120));
      order.push(rawId);
    }
  }
  return order.map(id => ({ id, label: byId.get(id)! }));
}

function normalizeAgyCatalog(models: readonly AgyCatalogModel[]): AgyCatalogModel[] {
  const seen = new Set<string>();
  const out: AgyCatalogModel[] = [];
  for (const one of models) {
    const id = typeof one.id === "string" ? one.id.trim() : "";
    if (id === "" || !MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = typeof one.label === "string" && one.label.trim() !== "" ? one.label.trim().slice(0, 120) : id;
    out.push({ id, label });
  }
  return out;
}

function agyCatalogFile(databaseFile: string): string {
  return join(dirname(databaseFile), ".toolroll-run", "agy-models.json");
}

function subscriptionStatusFile(databaseFile: string): string {
  return join(dirname(databaseFile), ".toolroll-run", "subscription-status.json");
}

/** Remember models returned by `agy models` for this store (and on disk when file-backed) or for the running process. */
export function recordAgyCatalog(models: readonly AgyCatalogModel[], store?: Store): void {
  const clean = normalizeAgyCatalog(models);
  if (clean.length === 0) return;
  if (store === undefined) {
    liveAgyCatalog = clean;
    return;
  }
  agyCatalogByStore.set(store, clean);
  const dbFile = store.databaseFile();
  if (dbFile === null) return;
  try {
    const path = agyCatalogFile(dbFile);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, models: clean }, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch { /* Non-fatal cache write failure; in-memory entry still serves this store. */ }
}

function readAgyCatalogJson(path: string, pick: (doc: unknown) => unknown): AgyCatalogModel[] {
  if (!existsSync(path)) return [];
  try {
    if (lstatSync(path).size >= 512_000) return [];
    const list = pick(JSON.parse(readFileSync(path, "utf8")));
    if (!Array.isArray(list)) return [];
    return normalizeAgyCatalog(list.filter((one): one is AgyCatalogModel => one !== null && typeof one === "object" && typeof (one as Record<string, unknown>)["id"] === "string"));
  } catch { return []; }
}

export function readCapturedAgyCatalog(store: Store): AgyCatalogModel[] {
  const inMemory = agyCatalogByStore.get(store);
  // The Mac usage bridge can refresh this file from a different process while the daemon stays open.
  const dbFile = store.databaseFile();
  if (dbFile === null) return inMemory ?? [];
  const fromCatalog = readAgyCatalogJson(agyCatalogFile(dbFile), doc => (doc as { models?: unknown } | null)?.models);
  if (fromCatalog.length > 0) return fromCatalog;
  const fromSubscription = readAgyCatalogJson(subscriptionStatusFile(dbFile), doc => (doc as { gemini?: { models?: unknown } } | null)?.gemini?.models);
  if (fromSubscription.length > 0) return fromSubscription;
  return inMemory ?? liveAgyCatalog ?? [];
}

function acpAttestedModels(store: Store, provider: AcpProviderId): string[] {
  const runners = store.listRunners().filter(one => one.retiredAt === null).map(one => one.name);
  const offered = runners.map(name => store.acpAttestationFor(provider, name)).filter(one => one !== null);
  return [...new Set(offered.flatMap(one => one.models))];
}

async function captureAgyModels(store: Store, seams: CatalogSeams): Promise<void> {
  const path = seams.path ?? runnerPathOf();
  const agy = onPath("agy", path);
  if (agy === null) return;
  const runner = seams.runner ?? defaultRunner;
  try {
    const ran = await runner(agy, ["models"], { timeoutMs: 8_000, env: withoutLeadTokenEnv(process.env) });
    if (ran.code !== 0) return;
    const models = parseAgyCatalog(ran.stdout);
    if (models.length > 0) recordAgyCatalog(models, store);
  } catch { /* Never fail the whole catalog check if agy models is unavailable. */ }
}
