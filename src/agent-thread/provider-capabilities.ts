/**
 * Provider capability discovery for Direct Chat (RM-SLASH): reads what each provider reports about its own commands,
 * models and skills from the lines its turns already write, keeps the latest reading per provider in a small cache file
 * under the state root (no schema change), and falls back to the built-in defaults when nothing was discovered.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanLiveText, liveSecretHit } from "../live-records.js";
import type { ProviderCapabilities, ProviderCommandCapability, ProviderModelCapability } from "../contracts/provider-capabilities.js";

const MAX_ITEMS = 200, MAX_TEXT = 300, MAX_CACHE_BYTES = 512 * 1024;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._: -]{0,63}$/;

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
function text(v: unknown, cap = MAX_TEXT): string {
  if (typeof v !== "string") return "";
  const value = cleanLiveText(v).replace(/\s+/g, " ").trim();
  return liveSecretHit(value) ? "" : value.slice(0, cap);
}

function commandName(raw: unknown): string | null {
  const name = text(raw, 80).replace(/^\//, "").trim();
  return NAME_RE.test(name) ? name : null;
}

/** Commands a provider lists: plain names, or objects with a name and a description (and an optional input hint). */
function readProviderCommands(raw: unknown): ProviderCommandCapability[] {
  if (!Array.isArray(raw)) return [];
  const out: ProviderCommandCapability[] = [], seen = new Set<string>();
  for (const one of raw.slice(0, MAX_ITEMS * 2)) {
    const obj = isRecord(one) ? one : null;
    if (obj?.["enabled"] === false || obj?.["hidden"] === true) continue;
    const name = commandName(typeof one === "string" ? one : obj?.["name"]);
    if (name === null || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const input = obj && isRecord(obj["input"]) ? obj["input"] : null;
    const hint = text(input?.["hint"] ?? obj?.["argumentHint"] ?? obj?.["argsHint"], 80);
    out.push({ name, description: text(obj?.["description"]), ...(hint === "" ? {} : { argsHint: hint }) });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

/** Models a provider lists: ids, or objects naming the model (id, value, model, slug) and its label. */
function readProviderModels(raw: unknown): ProviderModelCapability[] {
  if (!Array.isArray(raw)) return [];
  const out: ProviderModelCapability[] = [], seen = new Set<string>();
  for (const one of raw.slice(0, MAX_ITEMS * 2)) {
    const obj = isRecord(one) ? one : null;
    if (obj?.["hidden"] === true || obj?.["visibility"] === "hide") continue;
    const id = typeof one === "string" ? text(one, 120) : text(obj?.["id"] ?? obj?.["value"] ?? obj?.["model"] ?? obj?.["slug"] ?? obj?.["modelId"], 120);
    if (id === "" || seen.has(id) || /[\s\u0000-\u001f]/.test(id)) continue;
    seen.add(id);
    const label = obj ? text(obj["displayName"] ?? obj["display_name"] ?? obj["label"] ?? obj["name"], 120) : "";
    out.push({ id, label: label || id });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

export type DiscoveredCapabilities = { commands?: ProviderCommandCapability[]; models?: ProviderModelCapability[]; skills?: ProviderCommandCapability[] };

/** Claude's system/init stream event: its slash_commands and, when it lists them, models. */
export function parseClaudeInitCapabilities(json: unknown): DiscoveredCapabilities | null {
  if (!isRecord(json) || json["type"] !== "system" || json["subtype"] !== "init") return null;
  const raw = json["slash_commands"] ?? json["slashCommands"];
  const commands = readProviderCommands(raw);
  const models = readProviderModels(json["models"] ?? json["available_models"]);
  if (!Array.isArray(raw) && !models.length) return null;
  return { ...(Array.isArray(raw) ? { commands } : {}), ...(models.length ? { models } : {}) };
}

function looksLikeModels(data: unknown): boolean {
  return Array.isArray(data) && data.length > 0 && data.every(one => isRecord(one) && one["skills"] === undefined && (typeof one["id"] === "string" || typeof one["model"] === "string" || typeof one["slug"] === "string"));
}

/** skills/list answers per folder ([{ cwd, skills: [...] }]) or as one flat list. */
function readCodexSkills(raw: unknown): ProviderCommandCapability[] {
  if (!Array.isArray(raw)) return [];
  const flat: unknown[] = [];
  for (const one of raw.slice(0, MAX_ITEMS)) {
    if (flat.length >= MAX_ITEMS * 2) break;
    if (isRecord(one) && Array.isArray(one["skills"])) flat.push(...one["skills"].slice(0, MAX_ITEMS * 2));
    else flat.push(one);
  }
  return readProviderCommands(flat);
}

/** A Codex app-server answer: model/list (result.data or result.models) or skills/list (result.data[].skills). */
export function parseCodexCapabilities(json: unknown, method?: "model/list" | "skills/list"): DiscoveredCapabilities | null {
  if (!isRecord(json)) return null;
  const result = isRecord(json["result"]) ? json["result"] : json;
  const found: DiscoveredCapabilities = {};
  if (method !== "skills/list") {
    const models = readProviderModels(result["models"] ?? (method === "model/list" || looksLikeModels(result["data"]) ? result["data"] : undefined));
    if (models.length > 0) found.models = models;
  }
  if (method !== "model/list") {
    const raw = result["skills"] ?? (!found.models ? result["data"] : undefined);
    if (Array.isArray(raw)) found.skills = readCodexSkills(raw);
  }
  if (Array.isArray(result["commands"])) found.commands = readProviderCommands(result["commands"]);
  return Object.keys(found).length ? found : null;
}

/** An ACP session update with available_commands_update, or the turn-log line an ACP turn writes for it. */
export function parseAcpAvailableCommands(json: unknown): DiscoveredCapabilities | null {
  if (!isRecord(json)) return null;
  const update = isRecord(json["acp"]) ? json["acp"] : json;
  const params = isRecord(update["params"]) && isRecord(update["params"]["update"]) ? update["params"]["update"] : update;
  const isUpdate = params["sessionUpdate"] === "available_commands_update" || (json["acpTurn"] === 1 && json["kind"] === "available_commands");
  if (!isUpdate) return null;
  const raw = params["availableCommands"] ?? params["commands"];
  return Array.isArray(raw) ? { commands: readProviderCommands(raw) } : null;
}

/** What one turn-log line of this provider says about its capabilities, or null. */
export function discoverFromTurnLine(line: string, provider: string): DiscoveredCapabilities | null {
  const trimmed = line.trim();
  if (trimmed[0] !== "{" || trimmed.length > MAX_CACHE_BYTES ||
      !/"(?:slash_commands|slashCommands|availableCommands|available_models|commands|models|skills|data)"/.test(trimmed)) return null;
  let json: unknown;
  try { json = JSON.parse(trimmed); } catch { return null; }
  if (provider === "claude") return parseClaudeInitCapabilities(json);
  if (provider === "codex" || provider === "openrouter") {
    return isRecord(json) && isRecord(json["result"]) ? parseCodexCapabilities(json) : null;
  }
  if (provider === "pi") {
    if (!isRecord(json) || json["command"] !== "get_commands" || json["success"] !== true || !isRecord(json["data"])) return null;
    const commands = json["data"]["commands"];
    return Array.isArray(commands) ? { commands: readProviderCommands(commands) } : null;
  }
  return parseAcpAvailableCommands(json);
}

// Skills and command descriptions can be project-specific. Keep them with this chat's logs.
export function capabilityDirectory(stateRoot: string, threadId: string): string {
  return join(stateRoot, "direct-chat", "turns", threadId);
}
const cacheFile = (directory: string, provider: string) => join(directory, "capabilities-" + provider.replace(/[^a-z0-9_-]/gi, "_") + ".json");

type CachedCapabilities = { provider: string; discoveredAt: string } & DiscoveredCapabilities;

export function readCachedCapabilities(stateRoot: string, provider: string): CachedCapabilities | null {
  const file = cacheFile(stateRoot, provider);
  try {
    if (statSync(file).size > MAX_CACHE_BYTES) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(parsed) || parsed["provider"] !== provider) return null;
    const commands = readProviderCommands(parsed["commands"]), models = readProviderModels(parsed["models"]), skills = readProviderCommands(parsed["skills"]);
    if (![parsed["commands"], parsed["models"], parsed["skills"]].some(Array.isArray)) return null;
    return { provider, discoveredAt: text(parsed["discoveredAt"], 40),
      ...(Array.isArray(parsed["commands"]) ? { commands } : {}),
      ...(models.length ? { models } : {}), ...(Array.isArray(parsed["skills"]) ? { skills } : {}) };
  } catch { return null; }
}

/** Merge a new reading into the provider's cache: a field the reading doesn't carry keeps its cached value. */
export function cacheDiscoveredCapabilities(stateRoot: string, provider: string, found: DiscoveredCapabilities, now: Date): void {
  try {
    const before = readCachedCapabilities(stateRoot, provider);
    const commands = found.commands ?? before?.commands, models = found.models ?? before?.models, skills = found.skills ?? before?.skills;
    const merged: CachedCapabilities = {
      provider, discoveredAt: now.toISOString(),
      ...(commands ? { commands } : {}), ...(models ? { models } : {}), ...(skills ? { skills } : {}),
    };
    const file = cacheFile(stateRoot, provider);
    mkdirSync(dirname(file), { recursive: true });
    const temp = file + "." + String(process.pid) + ".tmp";
    writeFileSync(temp, JSON.stringify(merged), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } catch { /* Discovery is advisory: a cache that can't be written leaves the defaults. */ }
}

/** The provider's capabilities: its cached live reading when there is one, else the built-in defaults. */
export function providerCapabilities(stateRoot: string, provider: string, defaults: { models?: readonly ProviderModelCapability[]; commands?: readonly ProviderCommandCapability[] } = {}): ProviderCapabilities {
  const cached = readCachedCapabilities(stateRoot, provider);
  return {
    provider, source: cached ? "cached" : "default", discoveredAt: cached?.discoveredAt || null,
    ...(defaults.commands ? { commands: [...defaults.commands] } : {}),
    ...(defaults.models ? { models: [...defaults.models] } : {}),
    ...(cached?.commands ? { commands: cached.commands } : {}),
    ...(cached?.models ? { models: cached.models } : {}),
    ...(cached?.skills ? { skills: cached.skills } : {}),
  };
}
