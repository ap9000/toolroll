import { detachedWork } from "../remote-run.js";
import { CLAUDE_EFFORTS, claudeEfforts } from "../claude-efforts.js";
import { COMPUTER_ACCESS } from "../launch-access.js";
import { personEnv } from "../program-folders.js";
/**
 * Agent provider definitions, stream parsers, subscription model catalog,
 * child environment sanitization, turn launcher, and Codex transport for `agent-thread`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { TextDecoder } from "node:util";
import { directPlan, sanitizeBackgroundDescription, WEB_SEARCH_TOOL_LABEL, webSearchSummary, type DirectStep } from "./direct-progress.js";
import type { DirectChatTimelineItem } from "./direct-timeline.js";
import { ACP_AGENTS, ACP_PROVIDER_IDS, isAcpProvider, type AcpProviderId } from "../acp-agents.js";
import { guardCommand, GUARD_REFUSAL, type GuardPaths } from "../toolroll-guard.js";
import { plainAgentEnv } from "../agent-fence.js";
import { resolveExecutable } from "../attest.js";
import { currentBootId } from "../boot-identity.js";
import { createContainer, currentContainment, type Container } from "../containment.js";
import { isEgressRefusalText } from "../egress.js";
import { cleanLiveText, HIDDEN_LINE, HIDDEN_TARGET, isWebSearchToolName, liveSecretHit } from "../live-records.js";
import { currentMachineId } from "../machine-identity.js";
import { localClaudeModels } from "../local-models.js";
import { GEMINI_AGY_MODELS, knownGeminiModel, parseAgyCatalog, readCapturedAgyCatalog, stripAgyTier, type AgyCatalogModel } from "../model-catalog.js";
import { isOwnEnv } from "../names.js";
import { parsePiJsonlLine } from "../pi-rpc.js";
import { processMayBeAlive } from "../process-liveness.js";
import { observeProcessTree, sampleProcessTree, stopProcessTree, type ProcessObservationFailure } from "../process-tree.js";
import { effectiveSkillsForRepo, materializeProjectSkills } from "../project-skills.js";
import { isProtectedEnvName, type ProtectedStorage } from "../protected-storage.js";
import { CLAUDE_BUILD_ISOLATION_ARGV, HEADLESS_DISALLOWED_TOOLS, openRouterCodexArgs } from "../provider.js";
import { formatSkillsBrief } from "../skill-library.js";
import { sleep } from "../sleep.js";
import type { Store } from "../store.js";
import type { DirectChatArtifactRow } from "./artifacts.js";
import { flexibleLaunch, freshProviderFolder, onLaunchStopped, unsettledLaunch, watchLaunch, type CustodyIO, type FlexibleAgentProvider, type SettleResult } from "./custody.js";
import { flexibleThreadFence, flexibleThreadSpawn, stopFlexibleThreadAgent, type FlexibleThreadSpawnSeams } from "./fence.js";
import { flexibleThread, withFlexibleThreadLock, type FlexibleThreadRefusal } from "./git-workspace.js";
import { FLEXIBLE_LEVEL_WORDS, FLEXIBLE_LEVELS, FLEXIBLE_PROVEN, FLEXIBLE_UNAVAILABLE, beginFlexibleTurn, finishFlexibleTurn, flexibleAvailable, flexibleDelegationAtUse, flexibleTurn, interruptFlexibleTurnsOf, isFlexibleLevel, threadLevelAllowed, withdrawFlexibleTurn, withdrawFlexibleTurnsAbove, type FlexibleClock, type FlexibleLevel, type FlexibleProvenMatrix, type FlexibleTurnRefusal } from "./guards.js";
import { relayUrlInside, type FlexibleRelay, type FlexibleRelayEndpoint } from "./relay.js";

// ---------------------------------------------------------------------------
// 1. Flexible Agent Turn Launch & Level Lowering
// ---------------------------------------------------------------------------
export type FlexibleAgentRefusal = { ok: false; reason: "not-available" | "codex-unsupported" | "invalid-request" | "level-pending" | "not-owner" | "not-lower" | "thread-unknown" | "stale-generation"; message: string };
const AGENT_WORDS = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE,
  "codex-unsupported": "Codex can’t protect other threads’ files during a Flexible session, so Codex and OpenRouter threads can't run yet. Nothing was started.",
  "invalid-request": "That request isn't one Toolroll can read. Nothing was started.",
  "level-pending": "This thread's agent is still running with other settings. Stop it, and the next turn starts with the new ones.",
  "not-owner": "Only the person who started this thread can change its level. Nothing changed.",
  "not-lower": "Lowering can't raise a thread's level. Send the next message at the higher level with your password instead. Nothing changed.",
  "thread-unknown": "There's no such thread.",
  "stale-generation": "Your account changed since this started. Sign in again and retry. Nothing changed.",
} as const);
const refuse = (reason: keyof typeof AGENT_WORDS, message: string = AGENT_WORDS[reason]): FlexibleAgentRefusal => ({ ok: false, reason, message });
const AGENT_MODEL = /^[A-Za-z0-9._:/@+-]{1,200}$/, EMPTY_MCP = '{"mcpServers":{}}';
export type FlexibleAgentSpec = { file: string; args: string[]; env: Record<string, string> };

export function flexibleAgentLaunch(provider: FlexibleAgentProvider, level: FlexibleLevel, input: { model: string; relay: Pick<FlexibleRelayEndpoint, "url" | "token">; configHome: string }): { ok: true; spec: FlexibleAgentSpec } | FlexibleAgentRefusal {
  if (typeof input.model !== "string" || !AGENT_MODEL.test(input.model) || !isFlexibleLevel(level)) return refuse("invalid-request");
  if (provider === "codex" || provider === "openrouter") return refuse("codex-unsupported");
  if (level !== "full") return refuse("invalid-request", `${FLEXIBLE_LEVEL_WORDS[level]} isn't offered for any agent yet. Nothing was started.`);
  if (provider === "claude") {
    return { ok: true, spec: { file: "claude", args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--model", input.model, ...CLAUDE_BUILD_ISOLATION_ARGV, "--mcp-config", EMPTY_MCP, "--disallowedTools", HEADLESS_DISALLOWED_TOOLS.join(","), "--settings", JSON.stringify({ autoMemoryEnabled: false })], env: { ANTHROPIC_BASE_URL: input.relay.url, ANTHROPIC_AUTH_TOKEN: input.relay.token, CLAUDE_CONFIG_DIR: input.configHome, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } } };
  }
  return { ok: true, spec: { file: "gemini", args: ["--output-format", "stream-json", "--approval-mode", "yolo", "-m", input.model], env: { GOOGLE_GEMINI_BASE_URL: input.relay.url, GEMINI_API_KEY: input.relay.token, GEMINI_CLI_HOME: input.configHome } } };
}

type FlexibleTurnSeams = FlexibleThreadSpawnSeams & { exitSettled?: (launch: string, settled: SettleResult | FlexibleThreadRefusal | null) => void };
export type FlexibleTurnStartInput = { turn: string; holder: string; clock?: FlexibleClock; network: { proxyPort?: number; token?: string; proxyEnv: Record<string, string>; close: () => void | Promise<void> }; relay: FlexibleRelay; storage: ProtectedStorage; proven?: FlexibleProvenMatrix; platform?: NodeJS.Platform; seams?: FlexibleTurnSeams };
export type FlexibleTurnStarted = { ok: true; launched: "started"; launchId: string; pid: number; child: ChildProcess; stopWatching: () => void; skillsPrompt?: string };

function stillMayStart(store: Store, turnId: string, holder: string): string | null {
  const turn = flexibleTurn(store, turnId); if (turn === null || turn.status !== "running" || turn.holder !== holder) return "the turn is no longer running";
  const chosen = store.handle.prepare("SELECT level FROM flexible_thread_level WHERE thread = ?").get(turn.thread);
  if (chosen !== undefined && isFlexibleLevel(chosen["level"]) && FLEXIBLE_LEVELS.indexOf(turn.level) > FLEXIBLE_LEVELS.indexOf(chosen["level"])) return `the thread was lowered to ${FLEXIBLE_LEVEL_WORDS[chosen["level"]]}`;
  const delegation = flexibleDelegationAtUse(store, { repo: turn.repo, starter: { name: turn.owner, generation: turn.ownerGeneration }, digest: turn.termsDigest, level: turn.level, freshProof: true });
  if (!delegation.ok) return delegation.message; if (delegation.termsId !== turn.termsId) return "the project's Flexible terms changed";
  const allowed = threadLevelAllowed(store.orgPolicy(), turn.provider, turn.level); return allowed.ok ? null : allowed.message;
}

export async function startFlexibleTurn(store: Store, input: FlexibleTurnStartInput): Promise<FlexibleTurnStarted | FlexibleAgentRefusal | FlexibleTurnRefusal | FlexibleThreadRefusal> {
  if (!flexibleAvailable(store)) return refuse("not-available");
  const first = flexibleTurn(store, input.turn); if (first === null) return { ok: false, reason: "turn-unknown", message: "There's no such turn." };
  const unused = async () => { try { await input.network.close(); } catch {} };
  let started: Awaited<ReturnType<typeof startLocked>> | FlexibleThreadRefusal;
  try { started = await withFlexibleThreadLock(first.thread, () => startLocked(store, input)); } catch (e) { await unused(); throw e; }
  if (!started.ok) await unused();
  return started;
}

async function startLocked(store: Store, input: FlexibleTurnStartInput): Promise<FlexibleTurnStarted | FlexibleAgentRefusal | FlexibleTurnRefusal | FlexibleThreadRefusal> {
  const turn = flexibleTurn(store, input.turn); if (turn === null) return { ok: false, reason: "turn-unknown", message: "There's no such turn." };
  if (turn.status !== "admitted") return { ok: false, reason: "turn-not-admitted", message: "This turn isn't waiting to start, so it wasn't started again." };
  const clocked = input.clock === undefined ? {} : { clock: input.clock };
  if (turn.holder !== input.holder) return { ok: false, reason: "held-elsewhere", message: "Another Toolroll process holds this turn, so this one didn't touch it." };
  const withdraw = <R extends { message: string }>(r: R): R => { withdrawFlexibleTurn(store, { turn: turn.id, holder: input.holder, detail: r.message, ...clocked }); return r; };
  const allowed = threadLevelAllowed(store.orgPolicy(), turn.provider, turn.level, input.proven ?? FLEXIBLE_PROVEN); if (!allowed.ok) return withdraw(allowed);
  const network = { relayPort: input.relay.port };
  const fenced = flexibleThreadFence(store, { id: turn.thread, network, storage: input.storage }); if (!fenced.ok) return withdraw(fenced);
  const running = unsettledLaunch(store, turn.thread);
  if (running !== null) {
    const stopped = await stopFlexibleThreadAgent(store, { id: turn.thread, reason: "its agent was replaced", ...clocked, ...(input.seams?.io === undefined ? {} : { io: input.seams.io }), keepTurn: turn.id, expect: { launch: running.id, holder: running.holder } });
    if ("reason" in stopped) return withdraw(stopped);
    if (!stopped.ok) return withdraw(refuse("level-pending", `This thread's earlier agent couldn't be stopped (${stopped.why}), so no new one started.`));
  }
  const configHome = join(fenced.paths.cache, "provider", turn.id), platform = input.platform ?? process.platform, relayInside = relayUrlInside(input.relay.port);
  const agent = flexibleAgentLaunch(turn.provider, turn.level, { model: turn.model, relay: { url: relayInside, token: "0".repeat(57) }, configHome });
  if (!agent.ok) return withdraw(agent);
  const begun = beginFlexibleTurn(store, { turn: turn.id, holder: input.holder, ...clocked }); if (!begun.ok) return begun;
  const endTurn = (detail: string) => finishFlexibleTurn(store, { turn: turn.id, holder: input.holder, outcome: "unknown", usage: { tokensIn: 0, tokensOut: 0, costUsd: 0 }, detail, ...clocked });
  const providerProblem = freshProviderFolder(store, turn.thread, fenced.paths, configHome);
  if (providerProblem !== null) {
    endTurn(`the agent's configuration folder couldn't be made: ${providerProblem}`);
    store.recordAction({ at: (input.clock ?? (() => new Date()))().toISOString(), actor: "toolroll", repo: null, taskId: null, runId: null, source: "policy", action: "flexible turn refused", outcome: "refused", detail: `thread ${turn.thread} · turn ${turn.id} · ${providerProblem}` });
    return { ok: false, reason: "setup-failed", message: "The agent's configuration folder isn't the one Toolroll made, so it didn't start. Nothing was removed." };
  }
  let skillsDir: string | null = null, skillsPrompt = "";
  try {
    const snapshot = effectiveSkillsForRepo(store, turn.repo);
    if (snapshot.packages.length > 0) { const supplied = materializeProjectSkills(snapshot, join(fenced.paths.home, "skills"), turn.id.slice(0, 16)); skillsDir = supplied.directory; skillsPrompt = formatSkillsBrief(supplied.catalog, "Skills supplied for this thread. "); }
  } catch {}
  let endpoint: FlexibleRelayEndpoint | null = null;
  const agentEnvFor = (launchId: string): Record<string, string> => {
    endpoint = input.relay.issue({ thread: turn.thread, turn: turn.id, launch: launchId });
    const spec = flexibleAgentLaunch(turn.provider, turn.level, { model: turn.model, relay: { url: relayInside, token: endpoint.token }, configHome });
    if (!spec.ok) throw new Error(spec.message);
    return skillsDir === null ? spec.spec.env : { ...spec.spec.env, TOOLROLL_SKILLS_DIR: skillsDir };
  };
  const spawned = await detachedWork(() => flexibleThreadSpawn(store, { id: turn.thread, network, storage: input.storage, proxyEnv: input.network.proxyEnv, agentEnvFor, launch: { provider: turn.provider, level: turn.level, turn: turn.id, holder: input.holder }, beforeOpen: () => stillMayStart(store, turn.id, input.holder) }, agent.spec.file, agent.spec.args, platform, input.seams ?? {}));
  const issued = endpoint as FlexibleRelayEndpoint | null;
  if (!spawned.ok) { issued?.revoke(); endTurn(`the agent didn't start: ${spawned.message}`); return spawned; }
  onLaunchStopped(spawned.launchId, input.network.close); if (issued !== null) onLaunchStopped(spawned.launchId, issued.revoke);
  const stopWatching = detachedWork(() => watchLaunch(store, spawned.launchId, fenced.paths.folder, input.seams?.io)), launchId = spawned.launchId;
  spawned.child.once("exit", () => {
    void stopFlexibleThreadAgent(store, { id: turn.thread, reason: "its agent exited", expect: { launch: launchId, holder: input.holder }, ...(input.seams?.io === undefined ? {} : { io: input.seams.io }) })
      .then(s => { input.seams?.exitSettled?.(launchId, s); }, () => { input.seams?.exitSettled?.(launchId, null); });
  });
  return { ok: true, launched: "started", launchId: spawned.launchId, pid: spawned.pid, child: spawned.child, stopWatching, ...(skillsPrompt !== "" ? { skillsPrompt } : {}) };
}

export async function lowerFlexibleThreadLevel(store: Store, input: { thread: string; by: { name: string; generation: number }; level: FlexibleLevel; clock?: FlexibleClock; io?: CustodyIO }): Promise<{ ok: true; level: FlexibleLevel; stopped: "none" | "stopped" | "pending"; message: string } | FlexibleAgentRefusal | FlexibleThreadRefusal> {
  if (!isFlexibleLevel(input.level) || typeof input.by?.name !== "string" || !Number.isSafeInteger(input.by.generation)) return refuse("invalid-request");
  return withFlexibleThreadLock(input.thread, async () => {
    const rank = (l: FlexibleLevel) => FLEXIBLE_LEVELS.indexOf(l), words = FLEXIBLE_LEVEL_WORDS[input.level];
    const written = store.transact((): FlexibleAgentRefusal | null => {
      const thread = flexibleThread(store, input.thread);
      if (thread === null || thread.state !== "ready") return refuse("thread-unknown");
      if (thread.createdBy !== input.by.name) return refuse("not-owner");
      const account = store.accountOf(input.by.name);
      if (account === null || account.revokedAt !== null) return refuse("not-owner");
      if (account.generation !== input.by.generation) return refuse("stale-generation");
      const chosen = store.handle.prepare("SELECT level FROM flexible_thread_level WHERE thread = ?").get(input.thread);
      const running = unsettledLaunch(store, input.thread), last = store.handle.prepare("SELECT level FROM thread_turn WHERE thread = ? AND status <> 'withdrawn' ORDER BY seq DESC LIMIT 1").get(input.thread);
      const current = [chosen?.["level"], running?.level, last?.["level"]].find(isFlexibleLevel) ?? null;
      if (current !== null && rank(input.level) > rank(current)) return refuse("not-lower");
      const at = (input.clock ?? (() => new Date()))().toISOString();
      store.handle.prepare("INSERT INTO flexible_thread_level (thread, level, set_by, set_at) VALUES (?, ?, ?, ?) ON CONFLICT (thread) DO UPDATE SET level = excluded.level, set_by = excluded.set_by, set_at = excluded.set_at").run(input.thread, input.level, input.by.name, at);
      withdrawFlexibleTurnsAbove(store, { thread: input.thread, level: input.level, detail: `the thread was lowered to ${words}`, clock: () => new Date(at) });
      store.recordAction({ at, actor: input.by.name, repo: thread.repo, taskId: null, runId: null, source: "policy", action: "flexible thread lowered", outcome: "lowered", detail: `thread ${input.thread} · ${current ?? "unset"} → ${input.level}` });
      return null;
    });
    if (written !== null) return written;
    const running = unsettledLaunch(store, input.thread);
    if (running === null || rank(running.level) <= rank(input.level)) return { ok: true, level: input.level, stopped: "none", message: `Lowered to ${words}. The next turn starts at ${words}.` };
    const stopped = await stopFlexibleThreadAgent(store, { id: input.thread, reason: `lowered to ${words}`, ...(input.clock === undefined ? {} : { clock: input.clock }), ...(input.io === undefined ? {} : { io: input.io }) });
    if ("reason" in stopped) return stopped;
    return stopped.ok ? { ok: true, level: input.level, stopped: "stopped", message: `Lowered to ${words}; the current step was stopped.` } : { ok: true, level: input.level, stopped: "pending", message: `Lowered to ${words}. Some of the agent's processes are still running, so no new turn starts until they stop (${stopped.why}).` };
  });
}

export async function recoverFlexibleLaunchesOf(store: Store, input: { holder: string; clock?: FlexibleClock; io?: CustodyIO }): Promise<{ ok: true; settled: number; unresolved: number; withdrawn: number; interrupted: number } | FlexibleAgentRefusal> {
  if (typeof input.holder !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.holder)) return refuse("invalid-request");
  const launches = store.handle.prepare("SELECT thread, id FROM flexible_thread_launch WHERE holder = ? AND state <> 'exited' ORDER BY started_at, id").all(input.holder).map(r => ({ thread: String(r["thread"]), launch: String(r["id"]) }));
  let settled = 0, unresolved = 0;
  for (const one of launches) {
    const res = await stopFlexibleThreadAgent(store, { id: one.thread, reason: "Toolroll restarted", holderGone: true, expect: { launch: one.launch, holder: input.holder }, ...(input.clock === undefined ? {} : { clock: input.clock }), ...(input.io === undefined ? {} : { io: input.io }) });
    if ("reason" in res || !res.ok || (res.how === "replaced" && flexibleLaunch(store, one.launch)?.state !== "exited")) unresolved++; else settled++;
  }
  if (unresolved > 0) return { ok: true, settled, unresolved, withdrawn: 0, interrupted: 0 };
  const ended = interruptFlexibleTurnsOf(store, { holder: input.holder, ...(input.clock === undefined ? {} : { clock: input.clock }) });
  return { ok: true, settled, unresolved, withdrawn: ended.ok ? ended.withdrawn : 0, interrupted: ended.ok ? ended.interrupted : 0 };
}

// ---------------------------------------------------------------------------
// 2. Direct Chat Subscription Catalog
// ---------------------------------------------------------------------------
const DIRECT_CHAT_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max", "ultra"] as const);
export type DirectChatEffort = (typeof DIRECT_CHAT_EFFORTS)[number];
export { CLAUDE_EFFORTS };
const CODEX_DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const, GEMINI_DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export const PI_DEFAULT_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export type DirectChatModelOption = { provider: DirectChatProvider; id: string; label: string; efforts: string[]; defaultEffort: string | null; contextWindow: number | null };

export function normalizeDirectChatEffort(raw: string | null | undefined, provider?: DirectChatProvider): DirectChatEffort | null {
  // An ACP agent is asked for a model only: it offers no effort setting Toolroll can confirm. Nor is an OpenRouter model
  // (each model takes reasoning its own way, and Codex's effort setting isn't one OpenRouter promises to honour).
  if (typeof raw !== "string" || (provider !== undefined && (isAcpProvider(provider) || provider === "openrouter"))) return null;
  const lower = raw.trim().toLowerCase();
  if (!(DIRECT_CHAT_EFFORTS as readonly string[]).includes(lower)) return null;
  if (provider === "pi" && (lower === "ultra" || lower === "max")) return "xhigh";
  return (provider === "claude" || provider === "gemini") && lower === "ultra" ? "max" : lower as DirectChatEffort;
}
const prettyCodexLabel = (slug: string, displayName?: string) => typeof displayName === "string" && displayName.trim() !== "" && /[A-Z]/.test(displayName.trim()) ? displayName.trim().slice(0, 80) : slug.split("-").map(p => p.toLowerCase() === "gpt" ? "GPT" : /^[0-9]/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)).join(" ").replace(/^GPT /, "GPT-");
export const prettyClaudeLabel = (id: string) => ({ opus: "Claude Opus (CLI default)", sonnet: "Claude Sonnet (CLI default)", haiku: "Claude Haiku (CLI default)", fable: "Claude Fable" } as Record<string, string>)[id] ?? id.replace(/^claude-/, "Claude ").replace(/-([0-9]+)-([0-9]+)$/, " $1.$2").replace(/-/g, " ").replace(/\b[a-z]/g, c => c.toUpperCase());

type CodexCacheEntry = { slug: string; label: string; efforts: string[]; defaultEffort: string | null; contextWindow: number | null };
export function readCodexSubscriptionModels(homeDir = homedir()): CodexCacheEntry[] {
  const path = join(homeDir, ".codex", "models_cache.json");
  try {
    if (!existsSync(path) || lstatSync(path).size >= 2_000_000) return [];
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const rawModels = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>)["models"]) ? (parsed as Record<string, unknown>)["models"] as unknown[] : []);
    const out: CodexCacheEntry[] = [], seen = new Set<string>();
    for (const raw of rawModels) {
      if (!raw || typeof raw !== "object") continue;
      const e = raw as Record<string, unknown>, slug = typeof e["slug"] === "string" ? e["slug"].trim() : "";
      if (slug === "" || seen.has(slug) || slug === "codex-auto-review" || e["visibility"] === "hide") continue;
      seen.add(slug);
      const efforts: string[] = [];
      for (const lvl of Array.isArray(e["supported_reasoning_levels"]) ? e["supported_reasoning_levels"] : []) {
        const norm = normalizeDirectChatEffort(typeof lvl === "string" ? lvl : (lvl && typeof lvl === "object" && typeof (lvl as Record<string, unknown>)["effort"] === "string" ? String((lvl as Record<string, unknown>)["effort"]) : ""), "codex");
        if (norm && !efforts.includes(norm)) efforts.push(norm);
      }
      const effective = efforts.length > 0 ? efforts : [...CODEX_DEFAULT_EFFORTS];
      const rawDef = normalizeDirectChatEffort(typeof e["default_reasoning_level"] === "string" ? e["default_reasoning_level"] : null, "codex");
      out.push({ slug, label: prettyCodexLabel(slug, typeof e["display_name"] === "string" ? e["display_name"] : undefined), efforts: effective, defaultEffort: rawDef && effective.includes(rawDef) ? rawDef : (effective.includes("high") ? "high" : effective[0] ?? null), contextWindow: typeof e["context_window"] === "number" && Number.isFinite(e["context_window"]) && e["context_window"] > 0 ? Math.round(e["context_window"]) : null });
      if (out.length >= 24) break;
    }
    return out;
  } catch { return []; }
}

type AgyParsedCatalog = { models: DirectChatModelOption[]; variantMap: Map<string, string> };
const AGY_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
export function parseAgyModelsOutput(stdout: string): AgyParsedCatalog {
  return groupAgyModels(parseAgyCatalog(stdout));
}

function groupAgyModels(rows: readonly AgyCatalogModel[]): AgyParsedCatalog {
  const variantMap = new Map<string, string>(), grouped = new Map<string, { id: string; label: string; efforts: string[]; contextWindow: number | null }>(), order: string[] = [];
  for (const { id: rawId, label: rawLabel } of rows) {
    if (rawId.startsWith("claude-")) continue;
    const m = /^(.+)-(low|medium|high|xhigh|max)$/.exec(rawId);
    if (m) {
      const baseId = m[1]!, eff = m[2]!;
      variantMap.set(`${baseId}:${eff}`, rawId);
      const clean = stripAgyTier(rawLabel || baseId);
      let entry = grouped.get(baseId);
      if (!entry) { entry = { id: baseId, label: clean || baseId, efforts: [], contextWindow: baseId.startsWith("gemini-") ? 1_000_000 : null }; grouped.set(baseId, entry); order.push(baseId); }
      if (!entry.efforts.includes(eff)) entry.efforts.push(eff);
    } else if (!grouped.has(rawId)) { grouped.set(rawId, { id: rawId, label: rawLabel || rawId, efforts: [...GEMINI_DEFAULT_EFFORTS], contextWindow: rawId.startsWith("gemini-") ? 1_000_000 : null }); order.push(rawId); }
  }
  return { variantMap, models: order.map(id => { const g = grouped.get(id)!; const sorted = [...g.efforts].sort((a, b) => AGY_EFFORT_ORDER.indexOf(a as (typeof AGY_EFFORT_ORDER)[number]) - AGY_EFFORT_ORDER.indexOf(b as (typeof AGY_EFFORT_ORDER)[number])); return { provider: "gemini", id: g.id, label: g.label, efforts: sorted, defaultEffort: sorted.includes("high") ? "high" : (sorted[0] ?? null), contextWindow: g.contextWindow }; }) };
}

// Checks populate the per-store catalog. Picker reads never run the CLI.
function agyCatalog(store?: Store): AgyParsedCatalog {
  const rows = store ? readCapturedAgyCatalog(store) : [];
  return groupAgyModels(rows);
}
export function resolveAgyModelForEffort(modelId: string, effort: DirectChatEffort | null, store?: Store): string {
  const trimmed = modelId.trim();
  if (trimmed === "") return trimmed;
  const eff = effort ?? "high", baseId = /^(.+)-(low|medium|high|xhigh|max)$/.exec(trimmed)?.[1] ?? trimmed;
  const variant = agyCatalog(store).variantMap.get(`${baseId}:${eff}`);
  if (variant) return variant;
  // A known model without a captured catalogue: the effort asked, else its highest (max → xhigh, xhigh → high).
  const known = knownGeminiModel(baseId);
  if (known === null) return trimmed;
  const offered: readonly string[] = known.efforts;
  return `${baseId}-${offered.includes(eff) ? eff : offered.at(-1)!}`;
}

export function readPiConfiguredModels(homeDir = homedir(), env: NodeJS.ProcessEnv = process.env): DirectChatModelOption[] {
  const out: DirectChatModelOption[] = [];
  const seen = new Set<string>(["default"]);
  const push = (idRaw: string, labelRaw?: string, contextWindow?: number | null) => {
    const id = idRaw.trim();
    if (id === "" || id.length > 160 || /\s/.test(id) || seen.has(id) || out.length >= 24) return;
    seen.add(id);
    const label = sanitizeLine((labelRaw && labelRaw.trim() !== "" ? labelRaw : id).slice(0, 80)) || id;
    out.push({
      provider: "pi",
      id,
      label,
      efforts: [...PI_DEFAULT_EFFORTS],
      defaultEffort: "high",
      contextWindow: typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? Math.round(contextWindow) : 200_000,
    });
  };
  const envDir = env["PI_CODING_AGENT_DIR"];
  const piDir = envDir && isAbsolute(envDir) ? envDir : join(homeDir, ".pi", "agent");
  const readJson = (filename: string): unknown => {
    const p = join(piDir, filename);
    try {
      if (!existsSync(p) || lstatSync(p).size >= 2_000_000) return null;
      return JSON.parse(readFileSync(p, "utf8")) as unknown;
    } catch { return null; }
  };
  const settings = readJson("settings.json");
  if (settings && typeof settings === "object" && !Array.isArray(settings)) {
    const s = settings as Record<string, unknown>;
    const defModel = typeof s["defaultModel"] === "string" ? s["defaultModel"].trim() : "";
    const defProv = typeof s["defaultProvider"] === "string" ? s["defaultProvider"].trim() : "";
    if (defModel !== "") {
      out.push({ provider: "pi", id: "default", label: "Pi Default", efforts: [...PI_DEFAULT_EFFORTS], defaultEffort: "high", contextWindow: 200_000 });
      push(defProv && !defModel.includes("/") ? `${defProv}/${defModel}` : defModel);
    }
    if (Array.isArray(s["enabledModels"])) {
      for (const entry of s["enabledModels"]) {
        if (typeof entry === "string") push(entry);
      }
    }
  }
  const modelsDoc = readJson("models.json");
  const ingestEntry = (raw: unknown, prefix?: string) => {
    if (typeof raw === "string") { push(prefix && !raw.includes("/") ? `${prefix}/${raw}` : raw); return; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const m = raw as Record<string, unknown>;
    const id = typeof m["id"] === "string" ? m["id"].trim() : "";
    if (id === "") return;
    const fullId = prefix && !id.includes("/") ? `${prefix}/${id}` : id;
    const label = typeof m["name"] === "string" ? m["name"] : typeof m["label"] === "string" ? m["label"] : fullId;
    const cw = typeof m["contextWindow"] === "number" ? m["contextWindow"] : typeof m["context_window"] === "number" ? m["context_window"] : null;
    push(fullId, label, cw);
  };
  if (Array.isArray(modelsDoc)) {
    for (const entry of modelsDoc) ingestEntry(entry);
  } else if (modelsDoc && typeof modelsDoc === "object") {
    const doc = modelsDoc as Record<string, unknown>;
    if (Array.isArray(doc["models"])) for (const entry of doc["models"]) ingestEntry(entry);
    const providers = doc["providers"];
    if (providers && typeof providers === "object" && !Array.isArray(providers)) {
      for (const [provName, provVal] of Object.entries(providers as Record<string, unknown>)) {
        if (!provVal || typeof provVal !== "object" || Array.isArray(provVal)) continue;
        const pModels = (provVal as Record<string, unknown>)["models"];
        if (Array.isArray(pModels)) for (const entry of pModels) ingestEntry(entry, provName);
      }
    }
  }
  return out;
}

/** The models each ACP agent offered when it passed its check on this computer (acp-chat.ts acpChatModels), as picker
 * options: no efforts, no known context window. */
export function acpChatModelOptions(models: (provider: AcpProviderId) => readonly string[] | null): DirectChatModelOption[] {
  return ACP_PROVIDER_IDS.flatMap(provider => (models(provider) ?? []).map(id => ({ provider, id, label: id, efforts: [], defaultEffort: null, contextWindow: null })));
}

export function codexSubscriptionModels(homeDir = homedir()): DirectChatModelOption[] {
  const codexCache = readCodexSubscriptionModels(homeDir);
  return codexCache.length > 0
    ? codexCache.map(o => ({ provider: "codex", id: o.slug, label: o.label, efforts: o.efforts, defaultEffort: o.defaultEffort, contextWindow: o.contextWindow }))
    : [
      ["gpt-6.3-astra", "GPT-6.3 Astra", 272_000, true],
      ["gpt-6.2-sol", "GPT-6.2 Sol", 500_000, true], ["gpt-6.2-astra", "GPT-6.2 Astra", 272_000, true],
      ["gpt-6-astra", "GPT-6 Astra", 272_000, true], ["gpt-6-sol", "GPT-6 Sol", 272_000, true], ["gpt-6-luna", "GPT-6 Luna", 272_000, false],
    ].map(([id, label, ctx, ultra]) => ({ provider: "codex" as const, id: id as string, label: label as string, efforts: ultra ? [...CODEX_DEFAULT_EFFORTS, "ultra"] : [...CODEX_DEFAULT_EFFORTS], defaultEffort: "high", contextWindow: ctx as number }));
}

export function listDirectChatSubscriptionModels(store?: Store, homeDir = homedir()): DirectChatModelOption[] {
  const claudeModels: DirectChatModelOption[] = [
    { provider: "claude", id: "claude-opus-5-6", label: "Claude Opus 5.6", efforts: [...CLAUDE_EFFORTS], defaultEffort: "high", contextWindow: 1_000_000 },
    { provider: "claude", id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", efforts: [...CLAUDE_EFFORTS], defaultEffort: "high", contextWindow: 1_000_000 },
    { provider: "claude", id: "opus", label: "Claude Opus (CLI default)", efforts: [...CLAUDE_EFFORTS], defaultEffort: "high", contextWindow: 1_000_000 },
    { provider: "claude", id: "sonnet", label: "Claude Sonnet (CLI default)", efforts: [...CLAUDE_EFFORTS], defaultEffort: "high", contextWindow: 1_000_000 },
    { provider: "claude", id: "haiku", label: "Claude Haiku (CLI default)", efforts: ["low", "medium", "high"], defaultEffort: "medium", contextWindow: 200_000 },
    { provider: "claude", id: "fable", label: "Claude Fable", efforts: [...CLAUDE_EFFORTS], defaultEffort: "high", contextWindow: 1_000_000 },
    // Opus 5.6 needs 30-day data retention, so the earlier versions stay offered without a catalog check.
    { provider: "claude", id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: [...CLAUDE_EFFORTS], defaultEffort: "high", contextWindow: 1_000_000 },
    { provider: "claude", id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: [...CLAUDE_EFFORTS], defaultEffort: "high", contextWindow: 1_000_000 },
  ];
  if (store) {
    try {
      const seen = new Set(claudeModels.map(model => model.id));
      for (const r of store.handle.prepare("SELECT id, name, context FROM model_seen WHERE source = 'claude' ORDER BY last_seen_at DESC LIMIT 12").all() as Array<{ id: string; name: string; context: number | null }>) {
        if (!r.id || seen.has(r.id)) continue;
        seen.add(r.id);
        claudeModels.push({ provider: "claude", id: r.id, label: r.name?.trim() || prettyClaudeLabel(r.id), efforts: [...claudeEfforts(r.id, CLAUDE_EFFORTS)], defaultEffort: "high", contextWindow: typeof r.context === "number" && r.context > 0 ? r.context : 200_000 });
      }
    } catch { /* ignore */ }
  }
  const codexModels = codexSubscriptionModels(homeDir);
  const piModels = readPiConfiguredModels(homeDir);
  const local = localClaudeModels(homeDir).map(({ value: id, label }) =>
    claudeModels.find(model => model.id === id) ?? {
      provider: "claude" as const, id, label, efforts: [...claudeEfforts(id, CLAUDE_EFFORTS)], defaultEffort: "high", contextWindow: null,
    });
  return [...local, ...claudeModels.filter(model => !local.some(one => one.id === model.id)), ...codexModels, ...geminiAgyModels(store), ...piModels];
}
/** The models Direct Chat's own Gemini (`agy -p`) offers: agy's catalogue from the last check, else the
 * known list. Ids are base ids; a turn adds the effort (resolveAgyModelForEffort). */
export function geminiAgyModels(store?: Store): DirectChatModelOption[] {
  const { models } = agyCatalog(store);
  return models.length > 0 ? models : GEMINI_AGY_MODELS.map(one => ({ provider: "gemini" as const, id: one.id, label: one.label, efforts: [...one.efforts], defaultEffort: "high", contextWindow: 1_000_000 }));
}
export function defaultContextWindowFor(provider: DirectChatProvider, modelId: string, homeDir = homedir()): number | null {
  const lower = modelId.trim().toLowerCase();
  if (provider === "claude") return lower.includes("haiku") ? 200_000 : 1_000_000;
  if (provider === "codex") { const f = readCodexSubscriptionModels(homeDir).find(m => m.slug.toLowerCase() === lower); return f?.contextWindow ?? ((lower.includes("6.2-sol") || lower.includes("6.1-sol") || lower.includes("6.1-terra")) ? 500_000 : 272_000); }
  if (provider === "pi") { const f = readPiConfiguredModels(homeDir).find(m => m.id.toLowerCase() === lower); return f?.contextWindow ?? 200_000; }
  return provider === "gemini" ? 1_000_000 : null;
}

// ---------------------------------------------------------------------------
// 3. Direct Chat Provider Types, Parsers, Commands & Allowlist Env
// ---------------------------------------------------------------------------
/** The agents Direct Chat runs: its own five (a per-turn CLI; OpenRouter is Codex pointed at an OpenRouter model) and every
 * ACP agent (a per-turn `toolroll internal acp-turn`). */
export type DirectChatProvider = "claude" | "codex" | "gemini" | "pi" | "openrouter" | AcpProviderId;
/** Direct Chat's own agents that sign in with their own CLI login, each a per-turn CLI (buildProviderCommand). */
export const DIRECT_CHAT_PROVIDERS: readonly DirectChatProvider[] = Object.freeze(["claude", "codex", "gemini", "pi"]);
/** Every agent a Direct Chat may hold: its own, OpenRouter (Codex on the stored OpenRouter key and catalogue, refused
 * until both exist), then every ACP agent (admitted by its check, acp-chat.ts). */
const DIRECT_CHAT_AGENTS: readonly string[] = Object.freeze([...DIRECT_CHAT_PROVIDERS, "openrouter", ...ACP_PROVIDER_IDS]);
export type DirectChatTurnStatus = "running" | "completed" | "stopped" | "failed" | "interrupted";
export type DirectChatToolStatus = "running" | "done" | "error";
export const isDirectChatProvider = (v: unknown): v is DirectChatProvider => typeof v === "string" && DIRECT_CHAT_AGENTS.includes(v);
/** A Direct Chat agent spoken to over ACP (acp-turn.ts), not one of Direct Chat's own CLIs. */
export const isAcpChatProvider = (p: DirectChatProvider): p is AcpProviderId => isAcpProvider(p);
/**
 * How a Direct Chat agent gets its earlier turns, chosen per agent: `resume` hands the agent's own session id back
 * (Claude, Codex, Gemini, Pi); `replay` starts a fresh session every turn and passes the last turns in the prompt (every
 * ACP agent, until `session/load` is advertised and tested for one). A replay agent's session id is never saved.
 */
export const directChatHistoryOf = (p: DirectChatProvider): "resume" | "replay" => isAcpProvider(p) ? "replay" : "resume";
export type DirectChatPosture = { summary: string; detail: string; sandboxed: boolean };
const providerPosture = (p: DirectChatProvider): DirectChatPosture => isAcpProvider(p)
  ? { summary: "Runs commands without asking", detail: `Runs ${ACP_AGENTS[p].name} in this chat’s copy of the project; each permission it asks for is allowed once.`, sandboxed: true }
  : process.platform === "win32" && (p === "codex" || p === "claude")
  ? { summary: "Runs commands without asking", detail: "On Windows, Toolroll can’t keep this agent away from your files or sign-ins.", sandboxed: false }
  : p === "claude"
  ? { summary: "Runs commands without asking", detail: "Uses Claude auto mode in this chat’s copy of the project.", sandboxed: true }
  : p === "codex" ? { summary: "Runs commands without asking", detail: "Runs Codex in this chat’s copy of the project, with a Codex folder of this chat's own.", sandboxed: true }
  // The disclosed limit builders share (provider.ts openRouterCodexArgs): Codex holds the OpenRouter key in its own
  // environment, and its commands can read it.
  : p === "openrouter" ? { summary: "Runs commands without asking", detail: "Runs Codex on your OpenRouter key in this chat’s copy of the project. Commands Codex runs can read that key.", sandboxed: true }
  : p === "pi" ? { summary: "Runs commands without asking", detail: "Runs Pi in this chat’s copy of the project, signed in with a copy of the one sign-in its model uses.", sandboxed: true }
  : process.platform === "win32" ? { summary: "Runs commands without asking", detail: "Gemini uses the Antigravity CLI’s own sandbox without project tools.", sandboxed: false }
  : { summary: "Runs commands without asking", detail: "Gemini runs without project tools.", sandboxed: true };
export function directChatPostureOf(p: DirectChatProvider): DirectChatPosture {
  const posture = providerPosture(p);
  return process.platform === "win32" ? posture : { ...posture, detail: `${COMPUTER_ACCESS} ${posture.detail}` };
}
/** An ACP agent has no default of Toolroll's: its model is one its check recorded (acp-chat.ts acpChatDefaultModel); an
 * OpenRouter chat's is one from OpenRouter's catalogue (openrouter-chat.ts). */
export const defaultModelForProvider = (p: DirectChatProvider): string => isAcpProvider(p) || p === "openrouter" ? "" : p === "claude" ? "claude-opus-5-6" : p === "codex" ? "gpt-6.3-astra" : p === "pi" ? "default" : "gemini-4-neon-high";

export type DirectChatUsage = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; thinkingTokens: number; contextTokens: number; contextWindow: number | null; costUsd: number | null };
type DirectChatToolRow = { id: string; ordinal: number; name: string; detail: string; status: DirectChatToolStatus; updatedAt: string };
export type DirectChatTurnRow = {
  id: string; threadId: string; seq: number; requestId: string | null; userPrompt: string; switchedFromProvider: DirectChatProvider | null;
  logPath: string; stderrPath: string; byteOffset: number; pid: number | null; startIdentity: string | null; pgid: number | null; bootId: string | null;
  status: DirectChatTurnStatus; stopRequestedAt: string | null; assistantText: string; errorText: string | null; createdAt: string; finishedAt: string | null;
  usage: DirectChatUsage | null; tools: DirectChatToolRow[]; artifacts: DirectChatArtifactRow[];
  timeline?: DirectChatTimelineItem[];
};
export type DirectChatDiffSummary = { changedFiles: string[]; diffText: string; dirty: boolean; unread?: boolean };
export type DirectChatThreadRow = {
  id: string; owner: string; localGeneration: number | null; accountGeneration: number; createRequestId: string | null;
  title: string; repo: string; project: string; clonePath: string; gitDir: string | null; configSha256: string | null;
  branch: string; baseSha: string; provider: DirectChatProvider; modelId: string; effort: DirectChatEffort | null;
  providerSessionId: string | null; mainDirtyFiles: string[]; diffCache: DirectChatDiffSummary; usage: DirectChatUsage | null;
  isLegacy: boolean; archivedAt: string | null; createdAt: string; updatedAt: string;
};
export type DirectChatBackgroundTask = { id: string; type: string; description: string };
export type DirectChatStreamEvent =
  | { kind: "session_id"; sessionId: string } | { kind: "message_start" } | { kind: "text_delta"; delta: string }
  | { kind: "text_replace"; text: string; fromResult?: true } | { kind: "usage"; usage: Partial<DirectChatUsage>; cumulative?: boolean; sessionCost?: boolean }
  | { kind: "tool"; id: string; name: string; detail: string; status: DirectChatToolStatus } | { kind: "tool_status"; id: string; status: DirectChatToolStatus; blocked?: boolean }
  | { kind: "plan"; steps: DirectStep[] } | { kind: "started" }
  | { kind: "background_tasks"; tasks: DirectChatBackgroundTask[] }
  | { kind: "completed" } | { kind: "failed"; message: string };
export type DirectChatNotification = { threadId: string; turnId: string | null; event: "turn" | "change" };

const MAX_LINE_BYTES = 8 * 1024 * 1024;
export const sanitizeDisplay = (raw: string): string => raw.replace(/\r\n/g, "\n").split("\n").map(l => { const c = cleanLiveText(l); return liveSecretHit(c) ? HIDDEN_LINE : c; }).join("\n");
export const sanitizeLine = (raw: string): string => { const c = cleanLiveText(raw).replace(/\s+/g, " ").trim(); return c === "" ? "" : liveSecretHit(c) ? HIDDEN_LINE : c; };
const FRIENDLY_TOOLS: Record<string, string> = { view_file: "Read", read: "Read", read_file: "Read", list_dir: "Browse", find_by_name: "Browse", grep_search: "Search", web_fetch: "WebFetch", read_url_content: "WebFetch", replace_file_content: "Edit", multi_replace_file_content: "Edit", sed_file: "Edit", edit: "Edit", write_to_file: "Write", write: "Write", run_command: "Run", bash: "Run" };
const friendlyToolName = (raw: string) => isWebSearchToolName(raw) ? WEB_SEARCH_TOOL_LABEL : (FRIENDLY_TOOLS[raw.toLowerCase()] ?? raw.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase()));
function webSearchDetail(rawQuery: unknown): string {
  if (typeof rawQuery !== "string") return webSearchSummary("");
  const cleaned = cleanLiveText(rawQuery).replace(/\s+/g, " ").trim();
  if (cleaned === "") return webSearchSummary("");
  return webSearchSummary(liveSecretHit(cleaned) ? HIDDEN_TARGET : cleaned);
}
function toolResultPlainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(part => objOrNull(part))
    .filter((part): part is Record<string, unknown> => part !== null && part["type"] === "text" && typeof part["text"] === "string")
    .map(part => String(part["text"]))
    .join("\n");
}
function summarizeToolInput(input: Record<string, unknown> | null | undefined, homeDir = homedir()): string {
  if (!input || typeof input !== "object") return "";
  for (const key of ["CommandLine", "command", "TargetFile", "AbsolutePath", "DirectoryPath", "SearchDirectory", "SearchPath", "Path", "file_path", "path", "Query", "Pattern", "pattern", "query", "Url", "url", "description"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim() !== "") {
      let c = val.split(homeDir).join("~");
      if (c.startsWith("~/") || c.startsWith("/")) { const parts = c.split("/").filter(Boolean); if (parts.length > 3) c = parts.slice(-2).join("/"); }
      return sanitizeLine(c.slice(0, 120));
    }
  }
  return "";
}
const finiteNonNeg = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
export const emptyUsage = (contextWindow: number | null = null): DirectChatUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, thinkingTokens: 0, contextTokens: 0, contextWindow, costUsd: null });
export function parseUsageJson(raw: unknown): DirectChatUsage | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const p = JSON.parse(raw) as Partial<DirectChatUsage> | null;
    if (!p || typeof p !== "object") return null;
    return {
      inputTokens: finiteNonNeg(p.inputTokens), outputTokens: finiteNonNeg(p.outputTokens), cacheReadTokens: finiteNonNeg(p.cacheReadTokens),
      cacheCreationTokens: finiteNonNeg(p.cacheCreationTokens), thinkingTokens: finiteNonNeg(p.thinkingTokens), contextTokens: finiteNonNeg(p.contextTokens),
      contextWindow: typeof p.contextWindow === "number" && Number.isFinite(p.contextWindow) && p.contextWindow > 0 ? Math.round(p.contextWindow) : null,
      costUsd: typeof p.costUsd === "number" && Number.isFinite(p.costUsd) && p.costUsd >= 0 ? p.costUsd : null,
    };
  } catch { return null; }
}
export function parseDirectChatLine(line: string, provider: DirectChatProvider): DirectChatStreamEvent[] {
  const trimmed = line.trim();
  if (trimmed === "" || Buffer.byteLength(trimmed, "utf8") > MAX_LINE_BYTES) return [];
  // The turn's own process (chat-turn.ts) says a note before the agent's answer, or why the agent didn't start, in the
  // ACP turn's line shape: only those two kinds for an agent that writes its own lines.
  if (!isAcpProvider(provider) && trimmed.startsWith('{"acpTurn":1')) {
    try { const own = JSON.parse(trimmed) as Record<string, unknown>; return own["kind"] === "notice" || own["kind"] === "failed" ? parseAcpTurnJson(own) : []; } catch { return []; }
  }
  if (provider === "pi") return parsePiJson(trimmed);
  let json: Record<string, unknown>;
  try { const p = JSON.parse(trimmed); if (p === null || typeof p !== "object" || Array.isArray(p)) return []; json = p as Record<string, unknown>; } catch { return []; }
  if (isAcpProvider(provider)) return parseAcpTurnJson(json);
  // An OpenRouter turn that fails says so plainly: OpenRouter's or Codex's own words follow.
  if (provider === "openrouter") return parseCodexJson(json).map(ev => ev.kind === "failed" ? { kind: "failed", message: `OpenRouter couldn't finish this turn: ${ev.message}` } : ev);
  return provider === "claude" ? parseClaudeJson(json) : provider === "codex" ? parseCodexJson(json) : parseGeminiJson(json);
}

const numOpt = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : null);
const nonNegNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const nonEmptyStr = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
const objOrNull = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
function parseClaudeJson(json: Record<string, unknown>): DirectChatStreamEvent[] {
  const events: DirectChatStreamEvent[] = [], sid = nonEmptyStr(json["session_id"]), type = typeof json["type"] === "string" ? json["type"] : "", msg = objOrNull(json["message"]);
  if (sid) events.push({ kind: "session_id", sessionId: sid });
  if (type === "system" && json["subtype"] === "background_tasks_changed") {
    const rawTasks = Array.isArray(json["tasks"]) ? json["tasks"].slice(0, 32) : [];
    const tasks: DirectChatBackgroundTask[] = [];
    for (const raw of rawTasks) {
      const t = objOrNull(raw);
      if (!t) continue;
      const id = sanitizeBackgroundDescription(typeof t["task_id"] === "string" ? t["task_id"] : typeof t["id"] === "string" ? t["id"] : "", 120);
      const taskType = sanitizeBackgroundDescription(typeof t["task_type"] === "string" ? t["task_type"] : typeof t["type"] === "string" ? t["type"] : "", 60);
      const description = sanitizeBackgroundDescription(typeof t["description"] === "string" ? t["description"] : "", 200);
      tasks.push({ id, type: taskType, description });
    }
    events.push({ kind: "background_tasks", tasks });
    return events;
  }
  if (type === "stream_event" && json["parent_tool_use_id"] == null) {
    const inner = objOrNull(json["event"]), it = typeof inner?.["type"] === "string" ? inner["type"] : "";
    if (it === "message_start") events.push({ kind: "message_start" });
    else if (it === "content_block_start") {
      const b = objOrNull(inner?.["content_block"]);
      if (b?.["type"] === "tool_use" || b?.["type"] === "server_tool_use") {
        const rawName = typeof b["name"] === "string" ? b["name"] : "Tool";
        const search = isWebSearchToolName(rawName);
        events.push({ kind: "tool", id: nonEmptyStr(b["id"]) ?? randomBytes(8).toString("hex"), name: search ? WEB_SEARCH_TOOL_LABEL : rawName, detail: search ? webSearchDetail("") : "", status: "running" });
      }
    }
    else if (it === "content_block_delta") { const d = objOrNull(inner?.["delta"]), txt = nonEmptyStr(d?.["text"]); if (d?.["type"] === "text_delta" && txt) events.push({ kind: "text_delta", delta: txt }); }
    return events;
  }
  if (type === "assistant" && msg) {
    const textParts: string[] = [];
    let textBeforeTool = false;
    let sawTool = false;
    const toolEvents: DirectChatStreamEvent[] = [];
    for (const rawBlock of Array.isArray(msg["content"]) ? msg["content"] : []) {
      const b = objOrNull(rawBlock); if (!b) continue;
      if (b["type"] === "text" && nonEmptyStr(b["text"])) {
        if (!sawTool) textBeforeTool = true;
        textParts.push(b["text"] as string);
      }
      if (b["type"] === "tool_use" && b["name"] === "TodoWrite" && json["parent_tool_use_id"] == null)
        toolEvents.push({ kind: "plan", steps: directPlan(objOrNull(b["input"])?.["todos"]) });
      if (b["type"] === "tool_use" || b["type"] === "server_tool_use") {
        sawTool = true;
        const rawName = typeof b["name"] === "string" ? b["name"] : "Tool";
        const input = objOrNull(b["input"]);
        const search = isWebSearchToolName(rawName);
        toolEvents.push({ kind: "tool", id: nonEmptyStr(b["id"]) ?? randomBytes(8).toString("hex"), name: search ? WEB_SEARCH_TOOL_LABEL : rawName, detail: search ? webSearchDetail(input?.["query"]) : summarizeToolInput(input), status: "running" });
      }
      if (b["type"] === "web_search_tool_result") {
        const id = nonEmptyStr(b["tool_use_id"]);
        if (id) toolEvents.push({ kind: "tool_status", id, status: objOrNull(b["content"])?.["type"] === "web_search_tool_result_error" ? "error" : "done" });
      }
    }
    const textEv: DirectChatStreamEvent | null = textParts.length > 0 ? { kind: "text_replace", text: sanitizeDisplay(textParts.join("\n")) } : null;
    if (textEv !== null && textBeforeTool) events.push(textEv);
    events.push(...toolEvents);
    if (textEv !== null && !textBeforeTool) events.push(textEv);
    const u = objOrNull(msg["usage"]);
    if (u) {
      const inputTokens = finiteNonNeg(u["input_tokens"]), cacheReadTokens = finiteNonNeg(u["cache_read_input_tokens"]), cacheCreationTokens = finiteNonNeg(u["cache_creation_input_tokens"]), outputTokens = finiteNonNeg(u["output_tokens"]);
      if (inputTokens + cacheReadTokens + cacheCreationTokens > 0 || outputTokens > 0) events.push({ kind: "usage", usage: { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, contextTokens: inputTokens + cacheReadTokens + cacheCreationTokens }, cumulative: false });
    }
  } else if (type === "user" && msg) {
    for (const rawBlock of Array.isArray(msg["content"]) ? msg["content"] : []) {
      const b = objOrNull(rawBlock), id = nonEmptyStr(b?.["tool_use_id"]);
      if (b?.["type"] === "tool_result" && id) {
        const isError = b["is_error"] === true;
        const blocked = isError && isEgressRefusalText(toolResultPlainText(b["content"]));
        events.push({ kind: "tool_status", id, status: isError ? "error" : "done", ...(blocked ? { blocked: true } : {}) });
      } else if (b?.["type"] === "web_search_tool_result" && id) {
        events.push({ kind: "tool_status", id, status: objOrNull(b["content"])?.["type"] === "web_search_tool_result_error" ? "error" : "done" });
      }
    }
  } else if (type === "result") {
    const rawUsage = objOrNull(json["usage"]), rawModelUsage = objOrNull(json["modelUsage"]);
    let contextWindow: number | null = null, thinkingTokens = 0, modelCost: number | null = null;
    if (rawModelUsage) for (const entry of Object.values(rawModelUsage)) {
      const m = objOrNull(entry); if (!m) continue;
      const cw = numOpt(m["contextWindow"]), mc = nonNegNum(m["costUSD"]);
      if (cw !== null) contextWindow = cw; thinkingTokens += finiteNonNeg(m["thinkingTokens"]); if (mc !== null) modelCost = (modelCost ?? 0) + mc;
    }
    const costUsd = nonNegNum(json["total_cost_usd"]) ?? modelCost;
    if (rawUsage) {
      const outDetails = objOrNull(rawUsage["output_tokens_details"]); if (thinkingTokens === 0 && outDetails) thinkingTokens = finiteNonNeg(outDetails["thinking_tokens"]);
      events.push({ kind: "usage", usage: { inputTokens: finiteNonNeg(rawUsage["input_tokens"]), outputTokens: finiteNonNeg(rawUsage["output_tokens"]), cacheReadTokens: finiteNonNeg(rawUsage["cache_read_input_tokens"]), cacheCreationTokens: finiteNonNeg(rawUsage["cache_creation_input_tokens"]), thinkingTokens, ...(contextWindow !== null ? { contextWindow } : {}), ...(costUsd !== null ? { costUsd } : {}) }, cumulative: true });
    } else if (contextWindow !== null || costUsd !== null) events.push({ kind: "usage", usage: { ...(contextWindow !== null ? { contextWindow } : {}), ...(costUsd !== null ? { costUsd } : {}) }, cumulative: true });
    const resultText = typeof json["result"] === "string" ? json["result"] : "", denials = Array.isArray(json["permission_denials"]) ? json["permission_denials"] : [];
    if (json["is_error"] === true) events.push({ kind: "failed", message: resultText || "Claude returned an error." });
    else if (resultText !== "") events.push({ kind: "text_replace", text: resultText, fromResult: true }, { kind: "completed" });
    else if (denials.length > 0) events.push({ kind: "failed", message: `Blocked by permission policy (${denials.map(d => nonEmptyStr(objOrNull(d)?.["tool_name"]) ?? "tool").join(", ")}).` });
    else events.push({ kind: "completed" });
  }
  return events;
}
function parseCodexJson(json: Record<string, unknown>): DirectChatStreamEvent[] {
  const events: DirectChatStreamEvent[] = [], type = typeof json["type"] === "string" ? json["type"] : "", item = objOrNull(json["item"]);
  if (type === "turn.started") events.push({ kind: "started" });
  if ((type === "item.started" || type === "item.updated" || type === "item.completed") && item?.["type"] === "todo_list")
    events.push({ kind: "plan", steps: directPlan(item["items"], true) });
  if (type === "thread.started" && nonEmptyStr(json["thread_id"])) events.push({ kind: "session_id", sessionId: json["thread_id"] as string });
  else if ((type === "item.completed" || type === "item.started" || type === "item.updated") && item) {
    const it = typeof item["type"] === "string" ? item["type"] : "", id = nonEmptyStr(item["id"]) ?? randomBytes(8).toString("hex");
    if (it === "web_search") {
      const query = item["query"] ?? objOrNull(item["action"])?.["query"];
      const status: DirectChatToolStatus = type === "item.completed" ? (item["status"] === "failed" ? "error" : "done") : "running";
      events.push({ kind: "tool", id, name: WEB_SEARCH_TOOL_LABEL, detail: webSearchDetail(query), status });
    } else if (type !== "item.updated") {
      if (it === "agent_message" && nonEmptyStr(item["text"])) events.push({ kind: "text_replace", text: item["text"] as string });
      else if (it === "command_execution") events.push({ kind: "tool", id, name: "Run", detail: sanitizeLine((typeof item["command"] === "string" ? item["command"] : "shell").slice(0, 120)), status: type === "item.completed" ? (typeof item["exit_code"] === "number" && item["exit_code"] !== 0 ? "error" : "done") : "running" });
      else if (it === "file_change") { const paths = (Array.isArray(item["changes"]) ? item["changes"] : []).map(c => typeof objOrNull(c)?.["path"] === "string" ? String(objOrNull(c)!["path"]) : "").filter(Boolean).slice(0, 3).join(", "); events.push({ kind: "tool", id, name: "Edit", detail: paths ? sanitizeLine(paths) : "Updated files", status: "done" }); }
      else if (it === "mcp_tool_call") events.push({ kind: "tool", id, name: typeof item["tool"] === "string" ? item["tool"] : "Tool", detail: sanitizeLine(typeof item["server"] === "string" ? item["server"] : ""), status: type === "item.completed" ? "done" : "running" });
    }
  }
  // Both harnesses normally report cumulative usage with turn.completed. Keep earlier totals when supplied too.
  const payload = type === "event_msg" ? objOrNull(json["payload"]) : json;
  const u = payload?.["type"] === "token_count" ? objOrNull(objOrNull(payload["info"])?.["total_token_usage"]) : objOrNull(json["usage"]);
  const turnCost = nonNegNum(u?.["cost"] ?? u?.["cost_usd"]);
  const costUsd = turnCost ?? nonNegNum(json["total_cost_usd"]);
  if (u || costUsd !== null) {
    const inputTokens = finiteNonNeg(u?.["input_tokens"]), outputTokens = finiteNonNeg(u?.["output_tokens"]);
    if (inputTokens || outputTokens || costUsd !== null) events.push({ kind: "usage", usage: {
      inputTokens, outputTokens, cacheReadTokens: finiteNonNeg(u?.["cached_input_tokens"]), contextTokens: inputTokens, costUsd,
    }, cumulative: true, sessionCost: type === "turn.completed" && turnCost === null && costUsd !== null });
  }
  if (type === "turn.completed") events.push({ kind: "completed" });
  else if (type === "turn.failed" || type === "error") events.push({ kind: "failed", message: nonEmptyStr(objOrNull(json["error"])?.["message"]) ?? nonEmptyStr(json["message"]) ?? "Codex turn failed." });
  return events;
}
function parseGeminiJson(json: Record<string, unknown>): DirectChatStreamEvent[] {
  const events: DirectChatStreamEvent[] = [], cid = nonEmptyStr(json["conversation_id"]);
  if (cid) events.push({ kind: "session_id", sessionId: cid });
  const event = typeof json["event"] === "string" ? json["event"] : "", step = objOrNull(json["step_update"]), result = objOrNull(json["result"]);
  if (event === "step_update" && step) {
    const st = typeof step["step_type"] === "string" ? step["step_type"] : "", state = (typeof step["state"] === "string" ? step["state"] : "").toUpperCase();
    if (st === "agent_response" && nonEmptyStr(step["text_delta"])) events.push({ kind: "text_delta", delta: step["text_delta"] as string });
    else if (st === "tool") {
      const ti = objOrNull(step["tool_info"]), rawName = nonEmptyStr(step["tool_name"]) ?? nonEmptyStr(ti?.["name"]) ?? "Tool";
      const params = objOrNull(ti?.["parameters"]);
      const search = isWebSearchToolName(rawName);
      events.push({ kind: "tool", id: `agy-${typeof step["step_index"] === "number" ? step["step_index"] : 0}`, name: search ? WEB_SEARCH_TOOL_LABEL : friendlyToolName(rawName), detail: search ? webSearchDetail(params?.["Query"] ?? params?.["query"] ?? params?.["search_query"] ?? params?.["q"]) : summarizeToolInput(params), status: state === "DONE" ? "done" : state === "ERROR" ? "error" : "running" });
    }
  } else if (event === "result" && result) {
    const stats = objOrNull(result["usage"]) ?? objOrNull(result["stats"]);
    if (stats) {
      const inputTokens = finiteNonNeg(stats["input_tokens"] ?? stats["prompt_tokens"] ?? stats["inputTokens"]), outputTokens = finiteNonNeg(stats["output_tokens"] ?? stats["completion_tokens"] ?? stats["outputTokens"]);
      const cacheReadTokens = finiteNonNeg(stats["cached_tokens"] ?? stats["cache_read_input_tokens"] ?? stats["cachedInputTokens"]), thinkingTokens = finiteNonNeg(stats["thinking_tokens"] ?? stats["thoughts_token_count"] ?? stats["thinkingTokens"]);
      if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0) events.push({ kind: "usage", usage: { inputTokens, outputTokens, cacheReadTokens, thinkingTokens, contextTokens: inputTokens + cacheReadTokens }, cumulative: true });
    }
    const rcid = nonEmptyStr(result["conversation_id"]); if (rcid) events.push({ kind: "session_id", sessionId: rcid });
    const status = (typeof result["status"] === "string" ? result["status"] : "").toUpperCase(), rawResponse = typeof result["response"] === "string" ? result["response"] : "", trimmed = rawResponse.trim();
    if (status === "SUCCESS" || status === "") {
      if (trimmed !== "") events.push({ kind: "text_replace", text: rawResponse, fromResult: true }, { kind: "completed" });
      else if (Array.isArray(result["denied_actions"]) && result["denied_actions"].length > 0) events.push({ kind: "failed", message: `Blocked by permission policy (${result["denied_actions"].map(d => { const o = objOrNull(d); return o ? String(o["display_name"] ?? o["action"] ?? "tool") : "tool"; }).join(", ")}).` });
      else events.push({ kind: "completed" });
    } else events.push({ kind: "failed", message: (typeof result["error"] === "string" ? result["error"] : null) ?? (trimmed !== "" ? rawResponse : null) ?? "Gemini run failed." });
  }
  return events;
}

/**
 * One line of an ACP turn's log (acp-turn.ts writes them, one normalized object per line, `acpTurn: 1`): text, a step,
 * a step's status, usage (the agent's own report: never priced), a note, the session, and how it ended. A stop writes
 * no ending of its own: the host settles a stopped turn when its process is gone.
 */
function parseAcpTurnJson(json: Record<string, unknown>): DirectChatStreamEvent[] {
  if (json["acpTurn"] !== 1) return [];
  const kind = json["kind"], status = (v: unknown): DirectChatToolStatus => (v === "done" || v === "error" ? v : "running");
  const id = nonEmptyStr(json["id"]);
  switch (kind) {
    case "plan": return [{ kind: "plan", steps: directPlan(json["entries"]) }];
    case "session": return id === null ? [] : [{ kind: "session_id", sessionId: id.slice(0, 256) }];
    case "message_start": return [{ kind: "message_start" }];
    case "text": return nonEmptyStr(json["delta"]) === null ? [] : [{ kind: "text_delta", delta: json["delta"] as string }];
    case "tool": return id === null ? [] : [{ kind: "tool", id: id.slice(0, 256), name: typeof json["name"] === "string" ? json["name"].slice(0, 80) : "Tool", detail: typeof json["detail"] === "string" ? sanitizeLine(json["detail"].slice(0, 200)) : "", status: status(json["status"]) }];
    case "tool_status": return id === null ? [] : [{ kind: "tool_status", id: id.slice(0, 256), status: status(json["status"]) }];
    case "notice": return nonEmptyStr(json["text"]) === null ? [] : [{ kind: "tool", id: nonEmptyStr(json["noticeId"]) ?? "notice", name: "Note", detail: sanitizeLine((json["text"] as string).slice(0, 300)), status: "done" }];
    case "usage": {
      const u = objOrNull(json["usage"]); if (u === null) return [];
      const usage: Partial<DirectChatUsage> = {};
      for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "thinkingTokens", "contextTokens"] as const) if (typeof u[key] === "number") usage[key] = finiteNonNeg(u[key]);
      const contextWindow = numOpt(u["contextWindow"]); if (contextWindow !== null) usage.contextWindow = contextWindow;
      return Object.keys(usage).length === 0 ? [] : [{ kind: "usage", usage, cumulative: true }];
    }
    case "done": return [{ kind: "completed" }];
    case "failed": return [{ kind: "failed", message: nonEmptyStr(json["message"]) ?? "The agent's turn failed." }];
    default: return [];
  }
}

function parsePiJson(line: string): DirectChatStreamEvent[] {
  const events: DirectChatStreamEvent[] = [];
  for (const ev of parsePiJsonlLine(line)) {
    switch (ev.kind) {
      case "session":
        events.push({ kind: "session_id", sessionId: ev.sessionId });
        break;
      case "text_delta":
        events.push({ kind: "text_delta", delta: ev.delta });
        break;
      case "tool_execution_start": {
        const search = isWebSearchToolName(ev.toolName);
        events.push({
          kind: "tool",
          id: ev.toolCallId,
          name: search ? WEB_SEARCH_TOOL_LABEL : friendlyToolName(ev.toolName),
          detail: search ? webSearchDetail(ev.detail) : ev.detail,
          status: "running",
        });
        break;
      }
      case "tool_execution_end":
        if (ev.toolCallId !== "") {
          events.push({ kind: "tool_status", id: ev.toolCallId, status: ev.isError ? "error" : "done" });
        }
        break;
      case "turn_end":
        if (ev.usage !== null) events.push({ kind: "usage", usage: ev.usage, cumulative: true });
        if (ev.stopReason === "error" || ev.errorMessage !== null) {
          events.push({ kind: "failed", message: ev.errorMessage ?? "Pi turn failed." });
        } else if (!ev.hasToolResults && ev.stopReason !== "toolUse") {
          if (ev.assistantText !== null && ev.assistantText !== "") {
            events.push({ kind: "text_replace", text: ev.assistantText, fromResult: true });
          }
          events.push({ kind: "completed" });
        }
        break;
      case "agent_end":
        if (ev.usage !== null) events.push({ kind: "usage", usage: ev.usage, cumulative: true });
        events.push({ kind: "completed" });
        break;
      case "error":
        events.push({ kind: "failed", message: ev.message });
        break;
      // Nothing a Direct Chat shows: Pi's own response frames, thinking, tool progress and its exit.
      case "response":
      case "thinking_delta":
      case "tool_execution_update":
      case "exit":
        break;
    }
  }
  return events;
}

/** `toolArgv`: the project's tools for this turn, as its agent takes them on its command line (chat-tools.ts): Claude's
 * `--mcp-config`, Codex's `-c mcp_servers.<tool>`, and Pi's `--extension` (its tools file is named in the turn's env).
 * `fenced`: the turn runs inside Toolroll's OS fence (chat-turn.ts), so Codex's own sandbox is off, as a Mac build's is
 * (macOS can't run one sandbox inside another); unfenced, Codex keeps its workspace-write sandbox. */
export function buildProviderCommand(input: { store?: Store; provider: DirectChatProvider; modelId: string; effort?: string | null; prompt: string; sessionId: string | null; toolArgv?: readonly string[]; fenced?: boolean; turbo?: boolean; stdinPrompt?: boolean }): string[] {
  const { provider, modelId, prompt, sessionId } = input, effort = normalizeDirectChatEffort(input.effort, provider), tools = input.toolArgv ?? [];
  // An ACP agent's turn is `toolroll internal acp-turn` from its checked launch (direct-host.ts), never a command built here.
  if (isAcpProvider(provider)) throw new Error(`${ACP_AGENTS[provider].name} chats through its checked ACP launch, not a command line.`);
  if (provider === "claude") {
    return [
      "-p",
      ...(input.stdinPrompt === true ? ["--input-format", "stream-json"] : []),
      "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", ...(input.turbo ? ["default", "--permission-prompt-tool", "stdio"] : ["auto"]),
      ...(modelId ? ["--model", modelId] : []),
      ...(effort ? ["--effort", effort] : []),
      ...(sessionId ? ["--resume", sessionId] : []),
      ...tools,
      ...(input.stdinPrompt === true ? [] : ["--", prompt]),
    ];
  }
  // OpenRouter is Codex with the builders' own OpenRouter settings (provider.ts openRouterCodexArgs), before the tools so
  // their shell_environment_policy stays the last word, as in a build. Its key rides the environment, never this line.
  if (provider === "codex" || provider === "openrouter") {
    const sandbox = input.fenced === true && process.platform !== "win32" ? ["--dangerously-bypass-approvals-and-sandbox"] : sessionId ? ["-c", 'sandbox_mode="workspace-write"', "-c", 'approval_policy="never"'] : ["--sandbox", "workspace-write", "-c", 'approval_policy="never"'];
    return ["exec", ...(sessionId ? ["resume", sessionId] : []), ...sandbox, "--json", "--skip-git-repo-check", ...(modelId ? ["-m", modelId] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []), ...(provider === "codex" ? ["-c", 'web_search="live"'] : openRouterCodexArgs()), ...tools, "--", prompt];
  }
  if (provider === "pi") {
    return ["--mode", "json", ...PI_CHAT_ISOLATION_ARGV, ...tools, "-p", prompt, ...(modelId && modelId !== "default" ? ["--model", modelId] : []), ...(effort ? ["--thinking", effort] : []), ...(sessionId ? ["--session", sessionId] : [])];
  }
  const effModel = modelId ? resolveAgyModelForEffort(modelId, effort, input.store) : "";
  return ["-p", prompt.startsWith("-") ? ` ${prompt}` : prompt, "--output-format", "stream-json", "--mode", "auto", ...input.fenced === true && process.platform !== "win32" ? [] : ["--sandbox"], ...(effModel ? ["--model", effModel] : []), ...(effort ? ["--effort", effort] : []), ...(sessionId ? ["--conversation", sessionId] : [])];
}
/** What a Pi chat turns off, as a Pi build does (pi-build.ts PI_BUILD_ISOLATION_ARGV) less `--no-session`, since a chat
 * resumes its session: a repository's own Pi extensions, MCP servers, approvals, skills and prompt templates never load,
 * so the sign-in billing judged (chat-spend.ts) is the one Pi uses. Toolroll's own tools extension still loads: it is
 * named with --extension, which Pi loads under --no-extensions. A test holds the two lists together. */
export const PI_CHAT_ISOLATION_ARGV: readonly string[] = ["--no-extensions", "--no-mcp", "--no-approve", "--no-skills", "--no-prompt-templates"];
export const locateDirectChatBinary = (p: DirectChatProvider): string | null => resolveExecutable(isAcpProvider(p) ? ACP_AGENTS[p].binary : ({ claude: "claude", codex: "codex", openrouter: "codex", gemini: "agy", pi: "pi" } as const)[p]);
const SIGN_IN_LOCATION_ENV: Readonly<Partial<Record<DirectChatProvider, readonly string[]>>> = { claude: ["CLAUDE_CONFIG_DIR"], codex: ["CODEX_HOME"], openrouter: [], gemini: [], pi: ["PI_CODING_AGENT_DIR"] };
export function buildSanitizedChildEnv(provider: DirectChatProvider, baseEnv: NodeJS.ProcessEnv = process.env, homeDir = homedir()): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...plainAgentEnv(baseEnv), HOME: baseEnv["HOME"] ?? homeDir };
  for (const name of ["TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", ...SIGN_IN_LOCATION_ENV[provider] ?? []]) { const v = baseEnv[name]; if (v) out[name] = v; }
  const extra = `${homeDir}/.local/bin:${homeDir}/.gemini/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  out["PATH"] = out["PATH"] ? `${extra}:${out["PATH"]}` : extra;
  out["GIT_TERMINAL_PROMPT"] = "0";
  return out;
}

// ---------------------------------------------------------------------------
// 4. Coding Provider Transport & Denylist Environment
// ---------------------------------------------------------------------------
export type CodingCustody = { pid: number | null; group: boolean; descendants: { pid: number; group: boolean }[]; observationUnknown: boolean; observationFailures?: ProcessObservationFailure[]; host: string; bootId: string | null; machineId?: string | null; container?: { backend: string; id: string; identity?: string } };
export type CodingProviderEvent = { kind: "notification"; method: string; params: Record<string, unknown> } | { kind: "request"; id: string | number; method: string; params: Record<string, unknown> } | { kind: "custody"; custody: CodingCustody } | { kind: "exit"; message: string };
export interface CodingProvider { request(method: string, params: Record<string, unknown>): Promise<unknown>; respond(id: string | number, result: unknown): void; reject(id: string | number, code: number, message: string): void; subscribe(listener: (event: CodingProviderEvent) => void): () => void; processId(): number | null; custody(): CodingCustody; close(): Promise<void> }
class CodingProviderRequestError extends Error { readonly outcomeUnknown = false; constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); this.name = "CodingProviderRequestError"; } }
class CodingProviderDisconnectedError extends Error { readonly outcomeUnknown = true; constructor(message = "Codex disconnected. The last request may have run; inspect the saved session before continuing.") { super(message); this.name = "CodingProviderDisconnectedError"; } }
class CodingProviderShutdownError extends Error { constructor() { super("Codex process cleanup could not be verified. Keep this session paused until its processes are confirmed stopped."); this.name = "CodingProviderShutdownError"; } }

const MAX_FRAME_BYTES = 16 * 1024 * 1024, MAX_PENDING_REQUESTS = 128, EXIT_GRACE_MS = 1_000;
const ownProp = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isReqId = (v: unknown): v is number | string => typeof v === "string" || (typeof v === "number" && Number.isSafeInteger(v));
const INVOKING_CODEX_ENV = new Set(["CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SHELL", "CODEX_CI", "CODEX_VERSION", "CODEX_SAGE_BACKFILL_TRACKER_TAB_REUSE"]);
export function codingEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (isOwnEnv(k) || isProtectedEnvName(k) || /^(?:LD_|DYLD_)/.test(k) || k.startsWith("CODEX_APP_TOOLS_") || INVOKING_CODEX_ENV.has(k) || k === "NODE_OPTIONS" || k === "NODE_PATH") delete env[k];
  return env;
}

export function createCodexCodingProvider(options: { guard?: GuardPaths; cwd?: string; command?: string; args?: string[] } = {}): CodingProvider {
  let child: ChildProcess | null = null, container: Container | null = null, initialization: Promise<void> | null = null, shutdown: Promise<void> | null = null;
  let disconnected: CodingProviderDisconnectedError | null = null, closing = false, exited = false, resolveExit: (() => void) | null = null, ancestryUnknown = false, nextId = 0, frameParts: Buffer[] = [], frameBytes = 0;
  const didExit = new Promise<void>(r => { resolveExit = r; }), listeners = new Set<(e: CodingProviderEvent) => void>();
  const pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>(), incoming = new Set<number | string>();
  const descendants = new Map<string, { pid: number; group: boolean }>(), observationFailures: ProcessObservationFailure[] = [];
  const host = hostname(), machineId = currentMachineId(), bootId = currentBootId(), decoder = new TextDecoder("utf-8", { fatal: true });

  const custody = (): CodingCustody => {
    const pid = child?.pid ?? null;
    return { pid, group: pid !== null && process.platform !== "win32", descendants: [...descendants.values()].map(o => ({ ...o })), observationUnknown: ancestryUnknown, host, bootId, machineId, ...(observationFailures.length === 0 ? {} : { observationFailures: observationFailures.map(o => ({ ...o })) }), ...(container === null ? {} : { container: { backend: container.backend, id: container.id, ...(container.identity === undefined ? {} : { identity: container.identity }) } }) };
  };
  const emit = (event: CodingProviderEvent) => { for (const l of [...listeners]) { try { l(event); } catch { if (event.kind !== "exit") fail("Codex updates could not be recorded. The session was disconnected; inspect its saved result."); } } };
  const disconnect = (message: string) => { if (disconnected !== null) return; disconnected = new CodingProviderDisconnectedError(message); for (const o of pending.values()) o.reject(disconnected); pending.clear(); incoming.clear(); frameParts = []; frameBytes = 0; emit({ kind: "exit", message }); };
  const fail = (message: string) => { disconnect(message); void detachedWork(close).catch(() => {}); };
  function write(message: Record<string, unknown>): void {
    if (disconnected !== null) throw disconnected; if (closing || child?.stdin == null || child.stdin.destroyed) throw new CodingProviderDisconnectedError();
    let line: string; try { line = `${JSON.stringify(message)}\n`; } catch { throw new CodingProviderRequestError(-32602, "Codex request must contain JSON-serializable values."); }
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) throw new CodingProviderRequestError(-32602, "Codex request exceeds the 16 MiB message limit.");
    if (child.stdin.writableLength + Buffer.byteLength(line) > MAX_FRAME_BYTES * 2) throw new CodingProviderRequestError(-32001, "Codex is still receiving earlier requests. Wait before sending more.");
    try { child.stdin.write(line, err => { if (err != null) fail("Codex could not receive a request. Its outcome is unknown; inspect the saved session."); }); }
    catch { fail("Codex could not receive a request. Its outcome is unknown; inspect the saved session."); throw disconnected!; }
  }
  const send = (method: string, params: Record<string, unknown>) => {
    if (pending.size >= MAX_PENDING_REQUESTS) return Promise.reject(new CodingProviderRequestError(-32001, "Too many pending Codex requests. Wait for a response."));
    const id = nextId++; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); try { write({ id, method, params }); } catch (e) { pending.delete(id); reject(e); } });
  };
  function receive(frame: Buffer): void {
    let message: unknown; try { message = JSON.parse(decoder.decode(frame)); } catch { fail("Codex sent an invalid protocol message. The session was disconnected; inspect its saved result."); return; }
    if (!isObj(message)) { fail("Codex sent an invalid protocol message."); return; }
    if (ownProp(message, "method")) {
      if (typeof message.method !== "string" || message.method.length === 0 || ownProp(message, "result") || ownProp(message, "error") || (ownProp(message, "params") && !isObj(message.params))) { fail("Codex sent an invalid request or update."); return; }
      const params = (message.params ?? {}) as Record<string, unknown>;
      if (!ownProp(message, "id")) { if (message.method === "serverRequest/resolved" && isReqId(params.requestId)) incoming.delete(params.requestId); emit({ kind: "notification", method: message.method, params }); return; }
      if (!isReqId(message.id) || incoming.has(message.id)) { fail("Codex sent an invalid or duplicate request identifier."); return; }
      if (incoming.size >= MAX_PENDING_REQUESTS) { fail("Codex sent too many unanswered requests. Inspect the saved session before continuing."); return; }
      if (listeners.size === 0) { write({ id: message.id, error: { code: -32601, message: "No client is available to handle this request." } }); return; }
      incoming.add(message.id); emit({ kind: "request", id: message.id, method: message.method, params }); return;
    }
    if (!isReqId(message.id) || ownProp(message, "result") === ownProp(message, "error") || ownProp(message, "params")) { fail("Codex sent an invalid response."); return; }
    const request = pending.get(message.id); if (request === undefined) { fail("Codex sent a response for an unknown request."); return; }
    if (ownProp(message, "error")) {
      if (!isObj(message.error) || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== "string") { fail("Codex sent an invalid error response."); return; }
      pending.delete(message.id); request.reject(new CodingProviderRequestError(message.error.code as number, message.error.message, message.error.data));
    } else { pending.delete(message.id); request.resolve(message.result); }
  }
  function read(chunk: Buffer): void {
    for (let start = 0; start < chunk.length && disconnected === null;) {
      const nl = chunk.indexOf(10, start), end = nl === -1 ? chunk.length : nl, part = chunk.subarray(start, end);
      if (frameBytes + part.length > MAX_FRAME_BYTES) { fail("Codex sent a message exceeding the 16 MiB limit. The session was disconnected; no message was truncated."); return; }
      if (part.length) { frameParts.push(part); frameBytes += part.length; }
      if (nl === -1) return;
      const frame = Buffer.concat(frameParts, frameBytes); frameParts = []; frameBytes = 0;
      if (frame.length) { try { receive(frame); } catch { fail("Codex protocol handling failed. Inspect the saved session before continuing."); } }
      start = nl + 1;
    }
  }
  async function start(): Promise<void> {
    if (closing || disconnected !== null) throw disconnected ?? new CodingProviderDisconnectedError("This Codex connection is closed.");
    const file = options.command ?? "codex", argv = options.args ?? ["app-server", "--listen", "stdio://"];
    if (process.platform !== "win32" && !options.guard) throw new CodingProviderRequestError(-32000, GUARD_REFUSAL);
    const { file: command, args } = options.guard ? guardCommand(file, argv, options.guard) : { file, args: argv };
    const made = createContainer(currentContainment(), "coding-session"); if ("refused" in made) throw new CodingProviderRequestError(-32000, made.refused);
    container = made.container;
    let launch: ReturnType<Container["launch"]> | undefined;
    try { launch = container?.launch(command, args); child = spawn(launch?.file ?? command, launch?.args ?? args, { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), env: personEnv(codingEnvironment()), shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe", ...(launch?.extraStdio ?? [])] }); }
    catch { container?.release(); container = null; throw new CodingProviderRequestError(-32000, "Codex could not start. Check that the Codex CLI is installed and the project directory exists."); }
    const changed = () => emit({ kind: "custody", custody: custody() });
    if (container === null) {
      if (process.platform === "win32") ancestryUnknown = true;
      observeProcessTree(child, { onDescendant: (p, g) => { descendants.set(`${p}:${g}`, { pid: p, group: g }); changed(); }, onDescendantExit: (p, g) => { descendants.delete(`${p}:${g}`); changed(); }, onObservationFailure: f => { observationFailures.push({ ...f }); changed(); }, onUnknown: () => { if (!ancestryUnknown) { ancestryUnknown = true; changed(); } } });
    }
    child.stdout!.on("data", read);
    child.stdout!.once("end", () => { if (disconnected === null && !closing) fail(frameBytes ? "Codex disconnected with an incomplete protocol message. The request outcome is unknown." : "Codex closed its connection. Inspect the saved session before continuing."); });
    child.stderr!.resume(); child.stdin!.on("error", () => fail("Codex input disconnected. The last request may have run; inspect the saved session."));
    child.stdout!.on("error", () => fail("Codex updates disconnected. Inspect the saved session before continuing.")); child.stderr!.on("error", () => {});
    child.once("error", () => fail("Codex could not start or its process failed. Check the installed CLI and project directory."));
    child.once("exit", () => { exited = true; resolveExit!(); if (!closing) fail("Codex exited. The last request may have run; inspect the saved session before continuing."); });
    child.once("close", () => { exited = true; resolveExit!(); });
    changed();
    if (launch !== undefined && child.pid !== undefined && !(await launch.attach(child)).ok) throw new CodingProviderRequestError(-32000, "Codex could not enter the required process container.");
    await send("initialize", { clientInfo: { name: "toolroll", title: "Toolroll", version: "0.4.3" }, capabilities: { experimentalApi: true } });
    write({ method: "initialized", params: {} });
  }
  async function waitForExit(ms: number): Promise<boolean> {
    if (exited) return true; let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([didExit, new Promise<void>(r => { timer = setTimeout(r, ms); })]);
    if (timer !== undefined) clearTimeout(timer); return exited;
  }
  async function stop(): Promise<void> {
    closing = true; disconnect("Codex connection closed. Pending request outcomes must be checked in the saved session.");
    const owned = child; if (owned === null) return;
    sampleProcessTree(owned); owned.stdin?.end();
    if (!await waitForExit(EXIT_GRACE_MS)) { sampleProcessTree(owned); owned.kill("SIGTERM"); if (!await waitForExit(EXIT_GRACE_MS)) { if (container !== null) await container.kill(); else if (!stopProcessTree(owned)) owned.kill("SIGKILL"); await waitForExit(EXIT_GRACE_MS); } }
    let clean = exited;
    if (container !== null) { clean = await container.kill() && clean; if (clean) container.release(); }
    else {
      const absent = () => (owned.pid === undefined || !processMayBeAlive(owned.pid, process.platform !== "win32")) && [...descendants.values()].every(({ pid, group }) => !processMayBeAlive(pid, group));
      for (const until = Date.now() + EXIT_GRACE_MS; !ancestryUnknown && !absent() && Date.now() < until;) await sleep(25);
      clean = clean && !ancestryUnknown && absent();
    }
    if (!clean) throw new CodingProviderShutdownError();
    owned.stdout?.destroy(); owned.stderr?.destroy();
  }
  function close(): Promise<void> { return shutdown ??= (closing = true, Promise.resolve().then(stop)); }
  return {
    async request(method, params) {
      if (typeof method !== "string" || method.length === 0 || method === "initialize" || method === "initialized" || !isObj(params)) throw new CodingProviderRequestError(-32602, "Choose a valid Codex request method and parameters.");
      if (closing || disconnected !== null) throw disconnected ?? new CodingProviderDisconnectedError("This Codex connection is closed.");
      initialization ??= start().catch(e => { fail("Codex initialization failed. Check the installed CLI before opening another connection."); throw e; });
      await initialization; return send(method, params);
    },
    respond(id, result) { if (!incoming.has(id)) throw new CodingProviderRequestError(-32600, "This Codex request is no longer waiting for a response."); if (result === undefined) throw new CodingProviderRequestError(-32602, "A Codex response must contain a result."); write({ id, result }); incoming.delete(id); },
    reject(id, code, message) { if (!incoming.has(id)) throw new CodingProviderRequestError(-32600, "This Codex request is no longer waiting for a response."); if (!Number.isSafeInteger(code) || !message.trim()) throw new CodingProviderRequestError(-32602, "A Codex rejection must contain an error code and message."); write({ id, error: { code, message } }); incoming.delete(id); },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    processId() { return child?.pid ?? null; }, custody, close,
  };
}
