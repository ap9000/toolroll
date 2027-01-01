import { captureClaudeStatusLine } from "./claude-statusline-quota.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveExecutable } from "./attest.js";
import { ownCommand } from "./toolroll-guard.js";
import { runnerPathOf } from "./acp-inspect.js";
import { codingEnvironment } from "./agent-thread/providers.js";
import { readCodexLimits } from "./codex-limits.js";
import { parseAgyCatalog, recordAgyCatalog, type AgyCatalogModel } from "./model-catalog.js";
import { claudeLimitsOf, geminiLimitsOf, type LimitReading } from "./provider-limits.js";
import { billingOf } from "./spend.js";
import type { Store } from "./store.js";
import { directChatRunning } from "./plan-limits-demand.js";
import { readOpenRouterKey, readOpenRouterManagementKey } from "./openrouter-key.js";
import { readOpenRouterUsage, type OpenRouterUsage } from "./openrouter-usage.js";

export type GeminiSubscriptionStatus = {
  connected: boolean;
  provider: "antigravity";
  topModel: string | null;
  modelCount: number;
  models?: AgyCatalogModel[];
  observedAt: string;
  note: string | null;
};

type GeminiSubscriptionReading = GeminiSubscriptionStatus & { limits?: LimitReading | null };

export type SubscriptionRefreshResult = {
  claude: LimitReading | null;
  codex: LimitReading | null;
  gemini: GeminiSubscriptionStatus;
  /** OpenRouter's credits and key-limit windows (openrouter-usage.ts), read with the saved key; null when not read. */
  openrouter: LimitReading | null;
  refreshedAt: string;
};

/** The provider reads, replaceable in tests (each one starts a provider's own command; Claude's is a model turn). */
export type SubscriptionReaders = {
  claude?: () => Promise<LimitReading | null>;
  codex?: () => Promise<LimitReading | null>;
  gemini?: (now: Date) => Promise<GeminiSubscriptionReading>;
  /** OpenRouter's usage with the saved keys (openrouter-usage.ts); null when not read. */
  openrouter?: () => Promise<OpenRouterUsage | null>;
  /** Which OpenRouter keys are saved now (savedOpenRouterKeys), for the refresh gate. */
  openrouterKeys?: () => OpenRouterKeysPresent;
};

const CLAUDE_STALE_MS = 30 * 60_000;
export const GEMINI_STALE_MS = 15 * 60_000;
const OPENROUTER_STALE_MS = 15 * 60_000;

type KeyPlace = { home?: string; env?: Record<string, string | undefined> };
const keyPlaceOf = (input: KeyPlace): KeyPlace => ({ ...(input.home === undefined ? {} : { home: input.home }), ...(input.env === undefined ? {} : { env: input.env }) });

/** OpenRouter's usage with its keys: the inference key by the one rule (stored, then environment) for /key, and the
 * optional management key for /credits (openrouter-key.ts). Both are read here and go only to openrouter.ai. With no
 * key at all nothing is asked, and the reading clears both windows (a removed key's tiles go). */
export const readSavedOpenRouterUsage = async (input: KeyPlace & { fetcher?: typeof fetch } = {}): Promise<OpenRouterUsage> => {
  const where = keyPlaceOf(input);
  const key = readOpenRouterKey(where)?.key ?? null, managementKey = readOpenRouterManagementKey(where);
  return readOpenRouterUsage({ key, managementKey }, input.fetcher);
};

/** Which OpenRouter keys are saved now (no key is returned, only whether each is there). */
export type OpenRouterKeysPresent = { key: boolean; managementKey: boolean };
export const savedOpenRouterKeys = (input: KeyPlace = {}): OpenRouterKeysPresent => {
  const where = keyPlaceOf(input);
  return { key: readOpenRouterKey(where) !== null, managementKey: readOpenRouterManagementKey(where) !== null };
};

function subscriptionStatusPath(databaseFile: string): string {
  return join(dirname(databaseFile), ".toolroll-run", "subscription-status.json");
}

/** What OpenRouter's last usage read said about credits: they need a management key (Settings shows one line), and
 * which key read them (the refresh gate clears the Credits tile once that key is gone). */
type OpenRouterStatus = { creditsNeedManagementKey: boolean; observedAt: string; creditsFrom?: "management" | "key" };
type StoredStatus = { gemini?: GeminiSubscriptionStatus; openrouter?: OpenRouterStatus };

function readStoredStatus(databaseFile: string): StoredStatus {
  const path = subscriptionStatusPath(databaseFile);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as StoredStatus;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readStoredGeminiStatus(databaseFile: string): GeminiSubscriptionStatus | null {
  return readStoredStatus(databaseFile).gemini ?? null;
}

/** Whether OpenRouter's last answer said prepaid credits need a management key (false when unknown). */
export function openRouterCreditsNeedManagementKey(databaseFile: string): boolean {
  return readStoredStatus(databaseFile).openrouter?.creditsNeedManagementKey === true;
}

/** Writes one part of subscription-status.json, keeping the others (0600, written whole then renamed into place). */
function writeStoredStatus(databaseFile: string, part: StoredStatus): void {
  const path = subscriptionStatusPath(databaseFile);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const { gemini, openrouter } = { ...readStoredStatus(databaseFile), ...part };
  writeFileSync(tmp, JSON.stringify({ version: 1, ...(gemini ? { gemini } : {}), ...(openrouter ? { openrouter } : {}) }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function readClaudeLimits(options: { command?: string; timeoutMs?: number } = {}): Promise<LimitReading | null> {
  return new Promise(resolve => {
    const env = codingEnvironment();
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) {
      delete env[key];
    }
    let settled = false;
    let buffered = "";
    let found: LimitReading | null = null;
    let child;
    try {
      const launch = ownCommand(options.command ?? "claude",
        ["-p", ".", "--model", "haiku", "--max-turns", "1", "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'],
        { cwd: tmpdir(), env });
      child = spawn(launch.file, launch.args, { cwd: tmpdir(), env: launch.env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve(null);
      return;
    }
    const finish = (reading: LimitReading | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGTERM"); } catch {}
      resolve(reading);
    };
    const timer = setTimeout(() => finish(found), options.timeoutMs ?? 15_000);
    child.once("error", () => finish(null));
    child.once("exit", () => finish(found));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffered += chunk;
      let nl: number;
      while ((nl = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, nl).trim();
        buffered = buffered.slice(nl + 1);
        if (!line) continue;
        try {
          const reading = claudeLimitsOf(JSON.parse(line));
          if (reading !== null) {
            found = reading;
            finish(reading);
            return;
          }
        } catch {}
      }
    });
  });
}

/** Both commands only inspect the sign-in; neither starts a model turn. */
export async function readGeminiSubscription(options: { command?: string; timeoutMs?: number; now?: Date } = {}): Promise<GeminiSubscriptionStatus & { limits: LimitReading | null }> {
  const status: GeminiSubscriptionStatus = { connected: false, provider: "antigravity", topModel: null, modelCount: 0, observedAt: (options.now ?? new Date()).toISOString(), note: null };
  const bin = options.command ?? resolveExecutable("agy", runnerPathOf());
  if (!bin) return { ...status, note: "Install Antigravity CLI (agy)", limits: null };
  const models = await readAgyCommand(bin, ["models"], options.timeoutMs);
  const modelLines = models.out.replace(/\r/g, "\n").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split("\n").map(line => line.trim()).filter(line => /^gemini-/i.test(line));
  if (models.code !== 0 || modelLines.length === 0) {
    // Older or temporarily unavailable catalogues need not mean the Google session ended.
    const login = await readAgyCommand(bin, ["login", "--status"], options.timeoutMs);
    const connected = login.code === 0 && /^(?:Signed in as|Logged in as|Authenticated as):?\s+\S+/im.test(login.out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim());
    return { ...status, connected, note: connected ? "Gemini’s models are unavailable." : models.note ?? "Check your Google sign-in in Settings → Agents.", limits: null };
  }
  status.connected = true;
  const parsedModels = parseAgyCatalog(models.out);
  if (parsedModels.length > 0) status.models = parsedModels;
  status.modelCount = modelLines.length;
  status.topModel = modelLines.some(line => /gemini-4-neon/i.test(line)) ? "Gemini 4 Neon" : (modelLines[0]?.split(/\s{2,}/)[1] ?? modelLines[0]?.split(/\s+/)[0] ?? null);
  const usage = await readAgyCommand(bin, ["usage", "--json"], options.timeoutMs);
  let limits: LimitReading | null = null;
  if (usage.code === 0) {
    try { limits = geminiLimitsOf(JSON.parse(usage.out)); } catch { /* An old CLI may return text instead of JSON. */ }
  }
  return { ...status, limits, note: limits === null ? usage.note ?? "Gemini usage is unavailable." : null };
}

/** Bound output before retaining it; never echo CLI diagnostics or sign-in material into the console. */
function readAgyCommand(bin: string, args: string[], timeoutMs = 12_000): Promise<{ code: number | null; out: string; note: string | null }> {
  return new Promise(resolve => {
    let child;
    try {
      const launch = ownCommand(bin, args, { cwd: tmpdir(), env: codingEnvironment() });
      child = spawn(launch.file, launch.args, { cwd: tmpdir(), env: launch.env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve({ code: null, out: "", note: "Could not start agy" });
      return;
    }
    let settled = false;
    let out = "";
    let bytes = 0;
    const finish = (code: number | null, note: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill("SIGTERM"); } catch {}
      resolve({ code, out: code === 0 ? out : "", note });
    };
    const timer = setTimeout(() => finish(null, "Timed out checking Gemini"), timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 256 * 1024) { finish(null, "Gemini usage response was too large"); return; }
      if (!settled) out += chunk;
    });
    child.once("error", () => finish(null, "Could not run agy"));
    child.once("close", code => finish(code, null));
  });
}

function claudeNeedsRefresh(store: Store, now: Date): boolean {
  if (billingOf("claude") !== "subscription") return false;
  const recent = new Date(now.getTime() - 6 * 3_600_000).toISOString();
  if (store.handle.prepare("SELECT 1 AS live FROM run WHERE provider = 'claude' AND outcome IS NULL AND started_at > ? LIMIT 1").get(recent) !== undefined) {
    return false;
  }
  // A Direct Chat on Claude uses the same sign-in: a probe beside it would refresh the same credential.
  if (directChatRunning(store, "claude", now)) return false;
  const rows = store.providerLimits().filter(one => one.provider === "claude");
  if (rows.length === 0) return true;
  return rows.some(one => {
    const expired = one.resetsAt !== null && Date.parse(one.resetsAt) <= now.getTime();
    const stale = now.getTime() - Date.parse(one.observedAt) > CLAUDE_STALE_MS;
    return expired || stale;
  });
}

/** OpenRouter is read when it has no reading yet, its last one is over 15 minutes old (a read costs nothing, but the
 * limits loop runs every few minutes), or a saved window has lost the key that supplied it: Key limit without an
 * inference key, Credits without the key that read them (any key, when that isn't known). That read clears the window. */
function openRouterNeedsRefresh(store: Store, databaseFile: string | null, keys: () => OpenRouterKeysPresent, now: Date): boolean {
  const rows = store.providerLimits().filter(one => one.provider === "openrouter");
  if (rows.length === 0 || rows.some(one => now.getTime() - Date.parse(one.observedAt) > OPENROUTER_STALE_MS)) return true;
  const saved = keys();
  const creditsFrom = databaseFile === null ? undefined : readStoredStatus(databaseFile).openrouter?.creditsFrom;
  const creditsBacked = creditsFrom === "management" ? saved.managementKey : creditsFrom === "key" ? saved.key : saved.key || saved.managementKey;
  return rows.some(one => (one.window === "key_limit" && !saved.key) || (one.window === "credits" && !creditsBacked));
}

function geminiNeedsRefresh(databaseFile: string | null, now: Date): boolean {
  if (databaseFile === null) return false;
  const stored = readStoredGeminiStatus(databaseFile);
  if (stored === null) return true;
  return now.getTime() - Date.parse(stored.observedAt) > GEMINI_STALE_MS;
}

export async function refreshSubscriptions(
  store: Store,
  databaseFile: string | null,
  options: { geminiOnly?: boolean; forceClaude?: boolean; forceGemini?: boolean; skipCodex?: boolean; now?: Date; readers?: SubscriptionReaders;
    /** The limits loop's demand, asked right before each provider starts: false starts nothing (plan-limits-demand.ts). */
    stillWanted?: () => boolean;
    statusLine?: { payload: unknown; currentSession: () => boolean } } = {},
): Promise<SubscriptionRefreshResult> {
  const readers = options.readers ?? {};
  const gate = <T>(read: () => Promise<T>, otherwise: () => Promise<T>): Promise<T> => options.stillWanted?.() === false ? otherwise() : read();
  const now = options.now ?? new Date();
  // Automatic Gemini discovery must never start a Claude turn or contact other providers.
  const others = options.geminiOnly !== true;
  const shouldCodex = others && options.skipCodex !== true && billingOf("codex") === "subscription";
  const shouldClaude = others && !options.statusLine && (options.forceClaude === true || claudeNeedsRefresh(store, now));
  const shouldGemini = options.forceGemini === true || geminiNeedsRefresh(databaseFile, now);
  const readGemini = shouldGemini && options.stillWanted?.() !== false;
  const shouldOpenRouter = others && openRouterNeedsRefresh(store, databaseFile, readers.openrouterKeys ?? (() => savedOpenRouterKeys()), now);

  const [codex, claude, gemini, openrouter] = await Promise.all([
    shouldCodex ? gate(() => (readers.codex ?? (() => readCodexLimits()))(), () => Promise.resolve(null)) : Promise.resolve(null),
    shouldClaude ? gate(() => (readers.claude ?? (() => readClaudeLimits()))(), () => Promise.resolve(null)) : Promise.resolve(null),
    readGemini
      ? (readers.gemini ?? (at => readGeminiSubscription({ now: at })))(now)
      : Promise.resolve<GeminiSubscriptionReading>(
          (databaseFile !== null ? readStoredGeminiStatus(databaseFile) : null) ?? {
            connected: false,
            provider: "antigravity" as const,
            topModel: null,
            modelCount: 0,
            observedAt: now.toISOString(),
            note: null,
          },
        ),
    shouldOpenRouter ? gate(() => (readers.openrouter ?? readSavedOpenRouterUsage)(), () => Promise.resolve(null)) : Promise.resolve(null),
  ]);

  if (codex !== null) store.recordProviderLimits(codex, now);
  if (claude !== null) store.recordProviderLimits(claude, now);
  // A failed read keeps the last reading (the reading is partial: a window it couldn't read stays as it was); a key
  // OpenRouter says has no limit clears the key-limit window (`cleared`). The credits hint changes only on an answer.
  if (openrouter?.reading) store.recordProviderLimits(openrouter.reading, now);
  if (openrouter !== null && openrouter.creditsNeedManagementKey !== null && databaseFile !== null) {
    const creditsFrom = openrouter.creditsFrom ?? null;
    writeStoredStatus(databaseFile, { openrouter: { creditsNeedManagementKey: openrouter.creditsNeedManagementKey, observedAt: now.toISOString(), ...(creditsFrom === null ? {} : { creditsFrom }) } });
  }
  if (readGemini) {
    // A failed or timed-out read keeps the last reading: forgetting a spent window would route work into it.
    if (gemini.limits) store.recordProviderLimits(gemini.limits, now);
    if (gemini.models && gemini.models.length > 0) recordAgyCatalog(gemini.models, store);
    if (databaseFile !== null) {
      const { connected, provider, topModel, modelCount, models, observedAt, note } = gemini;
      writeStoredStatus(databaseFile, { gemini: { connected, provider, topModel, modelCount, ...(models ? { models } : {}), observedAt, note } });
    }
  }

  const passive = others && options.statusLine
    ? captureClaudeStatusLine(store, options.statusLine.payload, now, options.statusLine.currentSession) : null;
  return { claude: passive ?? claude, codex, gemini, openrouter: openrouter?.reading ?? null, refreshedAt: now.toISOString() };
}
