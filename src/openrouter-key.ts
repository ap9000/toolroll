/**
 * The OpenRouter key: one key for the lead, builders and Direct Chat (docs/every-agent-plan.md step 5).
 *
 * Where it lives: the 0600 file keys/openrouter under the configured home (keys.ts keysDir), written from Settings →
 * Agents, the lead's form or `toolroll keys set openrouter`, never into the database or an argv.
 *
 * Precedence, the one rule everything reads it by: **the stored key, then the environment** (OPENROUTER_API_KEY). A
 * stored key is deliberate, so it wins; the environment is the fallback it always was. Builders read it so (invoke.ts),
 * the lead reads it so (serve.ts chatKeyFor, lead-cli.ts, memory-pass.ts), and Direct Chat hands it to its OpenRouter
 * turns so (agent-thread/providers.ts).
 *
 * The lead kept its own file beside the database (chat-key-openrouter-api), read environment first. adoptLeadOpenRouterKey
 * folds it in, never overwriting a key:
 * - only the lead's file: it becomes the stored key, and the lead's file is removed;
 * - both, the same key: the lead's file is removed;
 * - both, different keys: nothing is overwritten or removed. The stored key is used, and Settings says so in one line
 *   until a person with authority picks which to keep (keepOpenRouterKey).
 * Unknown-spend holds are on the key's identity (converse.ts credentialKeyOf), one hold for the lead and Direct Chat: a
 * lead turn's (chat_turn) and a Direct Chat turn's (direct_chat_spend) each hold both. When the fold changes which key
 * is used, the holds of both move to the identity used now (store.ts carryLeadChatHolds), so a held charge still holds.
 *
 * Every change to the key's copies (save, forget, the fold, a person's pick) runs under one lock beside the stored key,
 * across processes (the server and the CLI), so a fold never re-saves a key a forget is removing, nor removes one a
 * save just wrote. SQLite holds it, so a process that dies holding it releases it.
 *
 * Caches that depend on the key (the lead's catalogue, Settings → Models' list) are keyed by its identity, so a key
 * written by another process (the CLI) is noticed on the next read.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { credentialKeyOf } from "./converse.js";
import { clearProviderKey, keyFileFor, keysDir, keyStatus, plausibleKey, readProviderKey, saveProviderKey } from "./keys.js";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { carryLeadChatHolds, type Store } from "./store.js";

const OPENROUTER_KEY_ENV = "OPENROUTER_API_KEY";
/** The lead's old key file, beside the database. */
const LEAD_KEY_FILE = "chat-key-openrouter-api";

type Env = Record<string, string | undefined>;
export type OpenRouterKey = { key: string; source: "stored" | "environment" };

/** The OpenRouter key by the one rule: the stored key, then the environment. Null when neither is set. */
export function readOpenRouterKey(input: { home?: string; env?: Env } = {}): OpenRouterKey | null {
  const stored = readProviderKey("openrouter", input.home ?? homedir());
  if (stored !== null) return { key: stored, source: "stored" };
  const fromEnv = (input.env ?? process.env)[OPENROUTER_KEY_ENV];
  return fromEnv !== undefined && fromEnv.trim() !== "" ? { key: fromEnv.trim(), source: "environment" } : null;
}

/**
 * The optional OpenRouter management key: OpenRouter answers GET /api/v1/credits (the account's prepaid credits) only
 * for a management key, so the plan-limits view reads credits with it (openrouter-usage.ts). It is used for nothing
 * else: no run, chat or model list. Kept like the other keys: the 0600 file keys/openrouter-management under the
 * configured home, saved with `toolroll keys set openrouter-management` (piped or --key-file), falling back to the
 * environment (OPENROUTER_MANAGEMENT_KEY). Never logged, put in an argv or URL, or stored in the database.
 */
export const OPENROUTER_MANAGEMENT = "openrouter-management";
export const OPENROUTER_MANAGEMENT_ENV = "OPENROUTER_MANAGEMENT_KEY";
export const openRouterManagementKeyFile = (home: string = homedir()): string => join(keysDir(home), OPENROUTER_MANAGEMENT);

/** The management key: the stored file, then the environment. Null when neither is set or the file isn't a key. */
export function readOpenRouterManagementKey(input: { home?: string; env?: Env } = {}): string | null {
  try {
    const stored = readFileSync(openRouterManagementKeyFile(input.home), "utf8").trim();
    if (plausibleKey(stored)) return stored;
  } catch { /* none stored */ }
  const fromEnv = (input.env ?? process.env)[OPENROUTER_MANAGEMENT_ENV]?.trim() ?? "";
  return fromEnv !== "" ? fromEnv : null;
}

/** Saves the management key (0600). Refuses what doesn't look like a key; nothing is written then. */
export function saveOpenRouterManagementKey(value: string, home: string = homedir()): { ok: true } | { ok: false; reason: "implausible" } {
  const trimmed = value.trim();
  if (!plausibleKey(trimmed)) return { ok: false, reason: "implausible" };
  mkdirSync(keysDir(home), { recursive: true, mode: 0o700 });
  const file = openRouterManagementKeyFile(home);
  writeFileSync(file, trimmed, { mode: 0o600 });
  // An existing file keeps its old mode through writeFileSync: restate it.
  chmodSync(file, 0o600);
  return { ok: true };
}

/** Forgets the stored management key. False when none was stored (an environment variable, if set, still applies). */
export function forgetOpenRouterManagementKey(home: string = homedir()): boolean {
  const file = openRouterManagementKeyFile(home);
  if (!existsSync(file)) return false;
  rmSync(file, { force: true });
  return true;
}

/** What a surface may say about the management key: whether it is stored, and when — never the value. */
export function openRouterManagementKeyStatus(home: string = homedir()): { set: boolean; updatedAt: string | null } {
  try { return { set: true, updatedAt: statSync(openRouterManagementKeyFile(home)).mtime.toISOString() }; }
  catch { return { set: false, updatedAt: null }; }
}

/** Where the key's copies live: the configured home, and the folder beside the database where the lead kept its old
 * file (when the caller knows it). A bare string is the home. */
type KeyPlaces = string | { home?: string; configDir?: string | undefined };
const placesOf = (where: KeyPlaces | undefined): { home: string; configDir: string | undefined } =>
  typeof where === "string" ? { home: where, configDir: undefined } : { home: where?.home ?? homedir(), configDir: where?.configDir };

/** Saves the key (0600, under the configured home). Refuses what doesn't look like a key; nothing is written then. A
 * person's new key is the only one left: the lead's old file goes too, so the next fold can't bring another key back.
 * Every place a person saves the key goes through here (Settings → Agents, Settings → Lead, `toolroll keys set`). */
export function saveOpenRouterKey(value: string, where?: KeyPlaces): { ok: true } | { ok: false; reason: "implausible" } {
  const { home, configDir } = placesOf(where);
  return underKeyLock(home, () => saveUnlocked(value, home, configDir));
}
function saveUnlocked(value: string, home: string, configDir: string | undefined): { ok: true } | { ok: false; reason: "implausible" } {
  const saved = saveProviderKey("openrouter", value, home);
  if (saved.ok) dropLeadOpenRouterKeyFile(configDir);
  return saved;
}

/** Forgets the key: the stored copy and the lead's old file both go, two different keys included, so a restart's fold
 * finds nothing to bring back (an environment variable, if set, still applies). Reports incomplete removal and records
 * the forget before removing either copy. Every place a person forgets the key goes through here (Settings → Agents, Settings → Lead, `toolroll keys clear`). Caches keyed
 * by the key's identity (the lead's catalogue, Settings → Models) find no key on their next read. */
export function forgetOpenRouterKey(where?: KeyPlaces): { removed: boolean; warning: string | null } {
  const { home, configDir } = placesOf(where);
  return underKeyLock(home, () => forgetUnlocked(home, configDir));
}
function forgetUnlocked(home: string, configDir: string | undefined): { removed: boolean; warning: string | null } {
  const lead = configDir !== undefined && existsSync(leadKeyFile(configDir));
  // Written before removing either copy. Failure here aborts forgetting: a later startup must never readopt a key.
  mkdirSync(keysDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(legacyForgottenFile(home), "forgotten\n", { mode: 0o600 });
  const stored = clearProviderKey("openrouter", home);
  let warning: string | null = null;
  if (configDir !== undefined) {
    try { rmSync(leadKeyFile(configDir), { force: true }); }
    catch { warning = `Toolroll couldn't remove the old OpenRouter key file at ${leadKeyFile(configDir)}. Delete it by hand.`; }
  }
  return { removed: stored || lead, warning };
}

/** The key's accounting identity: what the lead's spend, sessions and unknown-spend holds are keyed on. Never secret. */
export function openRouterCredentialKey(key: string): string {
  return credentialKeyOf("openrouter-api", key);
}

const legacyForgottenFile = (home: string): string => join(keysDir(home), "openrouter.legacy-forgotten");

/** Runs a change to the key's copies under the one lock (this file's header). */
function underKeyLock<T>(home: string, change: () => T): T {
  mkdirSync(keysDir(home), { recursive: true, mode: 0o700 });
  let lock: ReturnType<typeof acquireDeploymentLock>;
  try { lock = acquireDeploymentLock(join(keysDir(home), "openrouter-change")); }
  catch (cause) { throw new Error("Another Toolroll process is changing the OpenRouter key. Try again in a moment.", { cause }); }
  try { return change(); } finally { lock.release(); }
}
const leadKeyFile = (configDir: string): string => join(configDir, LEAD_KEY_FILE);

function readLeadFile(configDir: string | undefined): string | null {
  if (configDir === undefined) return null;
  try {
    const read = readFileSync(leadKeyFile(configDir), "utf8").trim();
    return read === "" ? null : read;
  } catch { return null; }
}

/** What the stored file holds: absent, a key, or a file that is there but isn't a readable key (never overwritten). */
function storedState(home: string): { kind: "absent" } | { kind: "key"; key: string } | { kind: "unreadable" } {
  if (!keyStatus("openrouter", home).set) return { kind: "absent" };
  const key = readProviderKey("openrouter", home);
  return key === null ? { kind: "unreadable" } : { kind: "key", key };
}

/** Two different OpenRouter keys are saved (the lead's old file and the stored key): Settings asks a person to pick.
 * A read only: it changes nothing. */
export function openRouterKeyConflict(input: { configDir?: string; home?: string }): boolean {
  if (existsSync(legacyForgottenFile(input.home ?? homedir()))) return false;
  const lead = readLeadFile(input.configDir);
  if (lead === null) return false;
  const stored = storedState(input.home ?? homedir());
  return stored.kind === "unreadable" || (stored.kind === "key" && stored.key !== lead);
}

/** Writes the stored key only if there is none (O_EXCL, 0600): a key another process saved a moment ago is never
 * overwritten by the fold. False when one appeared first. */
function createOnly(key: string, home: string): boolean {
  try {
    mkdirSync(keysDir(home), { recursive: true, mode: 0o700 });
    writeFileSync(keyFileFor("openrouter", home), key, { mode: 0o600, flag: "wx" });
    return true;
  } catch { return false; }
}

function removeLeadFile(configDir: string): void {
  try { rmSync(leadKeyFile(configDir), { force: true }); } catch { /* tried again on the next fold */ }
}

/** Moves the lead's holds from each identity it may have used to the one it uses now. */
function carryHolds(store: Store | null, from: readonly (string | null)[], to: string | null): void {
  if (store === null || to === null) return;
  const target = openRouterCredentialKey(to);
  for (const key of new Set(from.filter((one): one is string => one !== null && one !== to))) carryLeadChatHolds(store, openRouterCredentialKey(key), target);
}

/**
 * Folds the lead's old key file into the shared key (the cases are in this file's header). Idempotent and safe to run
 * at every start: a fold that already happened finds nothing to do. Never overwrites a stored key. Returns whether two
 * different keys are saved (Settings shows it until a person picks one).
 */
export function adoptLeadOpenRouterKey(store: Store | null, input: { configDir?: string; home?: string; env?: Env }): { conflict: boolean } {
  const home = input.home ?? homedir();
  return underKeyLock(home, () => adoptUnlocked(store, home, input));
}
function adoptUnlocked(store: Store | null, home: string, input: { configDir?: string; env?: Env }): { conflict: boolean } {
  const envKey = (input.env ?? process.env)[OPENROUTER_KEY_ENV]?.trim() || null;
  const lead = existsSync(legacyForgottenFile(home)) ? null : readLeadFile(input.configDir);
  // The key the lead used before: the environment first, then its own file (its old order).
  const leadUsed = envKey ?? lead;
  let stored = storedState(home);
  if (lead !== null && input.configDir !== undefined) {
    if (stored.kind === "absent" && plausibleKey(lead)) {
      if (createOnly(lead, home)) { removeLeadFile(input.configDir); stored = { kind: "key", key: lead }; }
    } else if (stored.kind === "key" && stored.key === lead) {
      removeLeadFile(input.configDir);
    }
  }
  const now = readOpenRouterKey({ home, env: input.env ?? process.env });
  carryHolds(store, [leadUsed, lead], now?.key ?? null);
  return { conflict: openRouterKeyConflict({ ...(input.configDir === undefined ? {} : { configDir: input.configDir }), home }) };
}

/**
 * A person with authority picks which of two saved keys to keep (the caller proves who they are). Re-reads both files
 * now: when they no longer differ there is nothing to pick. "stored" keeps the stored key and removes the lead's old
 * file; "lead" makes the lead's old key the stored one (its holds follow it) and removes the old file.
 */
export function keepOpenRouterKey(store: Store, which: "stored" | "lead", input: { configDir?: string; home?: string }): { ok: true } | { ok: false; problem: string } {
  const home = input.home ?? homedir();
  return underKeyLock(home, () => keepUnlocked(store, which, home, input.configDir));
}
function keepUnlocked(store: Store, which: "stored" | "lead", home: string, configDir: string | undefined): { ok: true } | { ok: false; problem: string } {
  const input = { configDir };
  if (input.configDir === undefined || !openRouterKeyConflict({ configDir: input.configDir, home })) return { ok: false, problem: "Only one OpenRouter key is saved now, so there is nothing to choose. Nothing changed." };
  const lead = readLeadFile(input.configDir)!;
  const stored = storedState(home);
  if (which === "lead") {
    if (!saveUnlocked(lead, home, input.configDir).ok) return { ok: false, problem: "The lead's key doesn't look like an API key, so it can't be kept. Nothing changed." };
    carryHolds(store, [stored.kind === "key" ? stored.key : null], lead);
  }
  removeLeadFile(input.configDir);
  return { ok: true };
}

/** After the lead's form removes or replaces the key: its old file goes too, so it can't come back on the next fold. */
function dropLeadOpenRouterKeyFile(configDir: string | undefined): void {
  if (configDir !== undefined && existsSync(leadKeyFile(configDir))) removeLeadFile(configDir);
}
