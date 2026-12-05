import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveExecutable } from "./attest.js";
import { runnerPathOf } from "./acp-inspect.js";
import { codingEnvironment } from "./agent-thread/providers.js";
import { readCodexLimits } from "./codex-limits.js";
import { parseAgyCatalog, recordAgyCatalog, type AgyCatalogModel } from "./model-catalog.js";
import { claudeLimitsOf, geminiLimitsOf, type LimitReading } from "./provider-limits.js";
import { billingOf } from "./spend.js";
import type { Store } from "./store.js";
import { directChatRunning } from "./plan-limits-demand.js";
import { readProviderKey } from "./keys.js";
import { readOpenRouterUsage } from "./openrouter-usage.js";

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
  /** OpenRouter's usage with the saved key (openrouter-usage.ts); null when there is no key or nothing could be read. */
  openrouter?: () => Promise<LimitReading | null>;
};

const CLAUDE_STALE_MS = 30 * 60_000;
const GEMINI_STALE_MS = 15 * 60_000;
const OPENROUTER_STALE_MS = 15 * 60_000;

/** The saved OpenRouter key's usage, or null with no key: the key is read here and goes only to openrouter.ai. */
const readSavedOpenRouterUsage = async (): Promise<LimitReading | null> => {
  const key = readProviderKey("openrouter");
  return key === null ? null : readOpenRouterUsage(key);
};

function subscriptionStatusPath(databaseFile: string): string {
  return join(dirname(databaseFile), ".toolroll-run", "subscription-status.json");
}

export function readStoredGeminiStatus(databaseFile: string): GeminiSubscriptionStatus | null {
  const path = subscriptionStatusPath(databaseFile);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { gemini?: GeminiSubscriptionStatus };
    if (!parsed || typeof parsed !== "object" || !parsed.gemini) return null;
    return parsed.gemini;
  } catch {
    return null;
  }
}

function writeStoredGeminiStatus(databaseFile: string, gemini: GeminiSubscriptionStatus): void {
  const path = subscriptionStatusPath(databaseFile);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, gemini }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function readClaudeLimits(options: { command?: string; timeoutMs?: number } = {}): Promise<LimitReading | null> {
  return new Promise(resolve => {
    const bin = options.command ?? resolveExecutable("claude");
    if (!bin) {
      resolve(null);
      return;
    }
    const env = codingEnvironment();
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) {
      delete env[key];
    }
    let settled = false;
    let buffered = "";
    let found: LimitReading | null = null;
    let child;
    try {
      child = spawn(
        bin,
        ["-p", ".", "--model", "haiku", "--max-turns", "1", "--output-format", "stream-json", "--verbose", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}'],
        { cwd: tmpdir(), env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
      );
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
  if (models.code !== 0 || modelLines.length === 0) return { ...status, note: models.note ?? "Sign in with `agy acp --login`", limits: null };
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
  return { ...status, limits, note: limits === null ? usage.note ?? "Usage unavailable. Sign in to Antigravity or update agy to 1.5.23 or later." : null };
}

/** Bound output before retaining it; never echo CLI diagnostics or sign-in material into the console. */
function readAgyCommand(bin: string, args: string[], timeoutMs = 12_000): Promise<{ code: number | null; out: string; note: string | null }> {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(bin, args, { cwd: tmpdir(), env: codingEnvironment(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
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

/** OpenRouter is read when it has no reading yet or its last one is over 15 minutes old (a read costs nothing, but the
 * limits loop runs every few minutes). */
function openRouterNeedsRefresh(store: Store, now: Date): boolean {
  const rows = store.providerLimits().filter(one => one.provider === "openrouter");
  return rows.length === 0 || rows.some(one => now.getTime() - Date.parse(one.observedAt) > OPENROUTER_STALE_MS);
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
  options: { forceClaude?: boolean; forceGemini?: boolean; skipCodex?: boolean; now?: Date; readers?: SubscriptionReaders;
    /** The limits loop's demand, asked right before each provider starts: false starts nothing (plan-limits-demand.ts). */
    stillWanted?: () => boolean } = {},
): Promise<SubscriptionRefreshResult> {
  const readers = options.readers ?? {};
  const gate = <T>(read: () => Promise<T>, otherwise: () => Promise<T>): Promise<T> => options.stillWanted?.() === false ? otherwise() : read();
  const now = options.now ?? new Date();
  const shouldCodex = options.skipCodex !== true && billingOf("codex") === "subscription";
  const shouldClaude = options.forceClaude === true || claudeNeedsRefresh(store, now);
  const shouldGemini = options.forceGemini === true || geminiNeedsRefresh(databaseFile, now);
  const readGemini = shouldGemini && options.stillWanted?.() !== false;
  const shouldOpenRouter = openRouterNeedsRefresh(store, now);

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
  // A failed read keeps the last reading (the reading is partial: a window it couldn't read stays as it was).
  if (openrouter !== null) store.recordProviderLimits(openrouter, now);
  if (readGemini) {
    // A failed or timed-out read keeps the last reading: forgetting a spent window would route work into it.
    if (gemini.limits) store.recordProviderLimits(gemini.limits, now);
    if (gemini.models && gemini.models.length > 0) recordAgyCatalog(gemini.models, store);
    if (databaseFile !== null) {
      const { connected, provider, topModel, modelCount, models, observedAt, note } = gemini;
      writeStoredGeminiStatus(databaseFile, { connected, provider, topModel, modelCount, ...(models ? { models } : {}), observedAt, note });
    }
  }

  return { claude, codex, gemini, openrouter, refreshedAt: now.toISOString() };
}
