import { APPROVE_AGAIN, promisedLimit } from "../launch-access.js";
/**
 * `toolroll internal acp-turn --spec <file>`: one Direct Chat turn with an ACP agent, as its own detached process
 * (docs/every-agent-plan.md step 3). The host (direct-host.ts) admits the agent, makes the turn's fence and writes the
 * spec; this process owns everything the turn holds from then on — its temp and skills folders, and
 * its project tools (their broker, launch folder and sign-ins, prepared here: chat-tools.ts) — so the host can restart
 * under it, and it removes them when it ends.
 *
 * The conversation is the builders' runner, unchanged (exec.ts runAcpSession over acp-client.ts): the same contained
 * spawn inside the OS fence, `allow_once` for a well-formed permission request and nothing after a cancel, malformed
 * requests rejected, the shutdown ladder and the agent's process group settled at its exit. It writes the turn log the
 * host tails, one normalized line per event (`acpTurn: 1`, providers.ts parseAcpTurnJson); a stop (SIGTERM from the
 * host) cancels the prompt, gives the agent a moment to answer, then kills it, and writes no ending of its own.
 */
import { readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { ACP_AGENTS } from "../acp-agents.js";
import { verifyLaunch } from "../acp-attest.js";
import { acpParse } from "../acp-client.js";
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS, runAcpSession, type AcpControl, type ExecResult } from "../exec.js";
import { agentRefusal } from "../policy.js";
import { acpIsWebSearch, acpWebSearchQuery, cleanLiveText, HIDDEN_TARGET, liveSecretHit } from "../live-records.js";
import { WEB_SEARCH_TOOL_LABEL, webSearchSummary } from "./direct-progress.js";
import { parseAcpAvailableCommands } from "./provider-capabilities.js";
import { startToolSecrets, type ToolLaunchArgs } from "../project-tools.js";
import { openStoreNoMigrate, openStoreReadOnly } from "../store.js";
import { acpTurnSpecFrom, removeAcpTurnOwned, type AcpTurnSpec } from "./acp-chat.js";
import { chatContainment, chatTurnTools } from "./chat-tools.js";
import { GUARD_REFUSAL } from "../toolroll-guard.js";
import { withChatTools } from "./fence.js";
import { defaultCustodyIO, lookupProcessSpawn } from "./custody.js";
import { normalizeDirectChatEffort, type DirectChatProvider } from "./providers.js";
import { geminiToolModel } from "./gemini-chat.js";

/** How long a stopped agent has to answer its cancel and leave before it is killed (the host's own grace is longer). */
const STOP_GRACE_MS = 2_500;
/** Idle watchdog for interactive Direct Chat ACP turns: no wall-clock cap; resets on any output from the agent. */
export const ACP_TURN_IDLE_TIMEOUT_MS = DEFAULT_STREAM_IDLE_TIMEOUT_MS;

type Line = Record<string, unknown>;
const TOOL_NAMES: Readonly<Record<string, string>> = { read: "Read", edit: "Edit", delete: "Delete", move: "Move", search: "Search", execute: "Run", think: "Think", fetch: "Fetch", switch_mode: "Mode" };
const toolStatus = (status: unknown): "running" | "done" | "error" => status === "completed" ? "done" : status === "failed" ? "error" : "running";
const short = (text: unknown, cap = 160): string => typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, cap) : "";

function acpWebSearchDetail(update: Record<string, unknown>, fallback?: string): string {
  const query = acpWebSearchQuery(update);
  if (query !== null) {
    const cleaned = cleanLiveText(query).replace(/\s+/g, " ").trim();
    if (cleaned !== "") return webSearchSummary(liveSecretHit(cleaned) ? HIDDEN_TARGET : cleaned);
  }
  return fallback && fallback.startsWith("Searched the web") ? fallback : webSearchSummary("");
}

/** The turn log's lines for one live session update (acp-client's `{acp: update}`), keeping each step's name. */
export function acpTurnLines(update: Record<string, unknown>, steps: Map<string, { name: string; detail: string; webSearch?: boolean }>): Line[] {
  const kind = update["sessionUpdate"], id = typeof update["toolCallId"] === "string" ? update["toolCallId"] : null;
  if (kind === "plan") return [{ kind: "plan", entries: update["entries"] }];
  if (kind === "agent_message_chunk") {
    const content = update["content"];
    const text = content !== null && typeof content === "object" && (content as Line)["type"] === "text" ? (content as Line)["text"] : null;
    return typeof text === "string" && text !== "" ? [{ kind: "text", delta: text }] : [];
  }
  if (kind === "tool_call" && id !== null) {
    const webSearch = acpIsWebSearch(update);
    const step = webSearch
      ? { name: WEB_SEARCH_TOOL_LABEL, detail: acpWebSearchDetail(update), webSearch: true }
      : { name: TOOL_NAMES[String(update["kind"])] ?? "Tool", detail: short(update["title"]) };
    steps.set(id, step);
    // What the agent says after a step is its new message (acp-client keeps the words since the last tool call).
    return [{ kind: "message_start" }, { kind: "tool", id, name: step.name, detail: step.detail, status: toolStatus(update["status"]) }];
  }
  if (kind === "tool_call_update" && id !== null) {
    const known = steps.has(id), was = steps.get(id) ?? { name: "Tool", detail: "" };
    const webSearch = was.webSearch === true || acpIsWebSearch(update);
    const now = webSearch
      ? { name: WEB_SEARCH_TOOL_LABEL, detail: acpWebSearchDetail(update, was.detail), webSearch: true }
      : { name: typeof update["kind"] === "string" ? TOOL_NAMES[update["kind"]] ?? was.name : was.name, detail: typeof update["title"] === "string" ? short(update["title"]) : was.detail };
    steps.set(id, now);
    if (!known || now.name !== was.name || now.detail !== was.detail) return [{ kind: "tool", id, name: now.name, detail: now.detail, status: toolStatus(update["status"]) }];
    return update["status"] === undefined || update["status"] === null ? [] : [{ kind: "tool_status", id, status: toolStatus(update["status"]) }];
  }
  if (kind === "permission") {
    const granted = update["granted"] === true, what = short(update["title"]) || short(update["kind"]) || "a step";
    return [{ kind: "tool", id: `permission-${steps.size}-${id ?? "none"}-${granted ? "yes" : "no"}`, name: "Permission", detail: granted ? `Allowed once: ${what}` : `Refused: ${what}`, status: granted ? "done" : "error" }];
  }
  if (kind === "available_commands_update") {
    // Keep only display fields. Provider metadata doesn't belong in the log.
    const commands = parseAcpAvailableCommands(update)?.commands;
    return commands ? [{ kind: "available_commands", availableCommands: commands.map(({ name, description, argsHint }) =>
      ({ name, description, ...(argsHint ? { input: { hint: argsHint } } : {}) })) }] : [];
  }
  if (kind === "usage_update") {
    const used = Number(update["used"]), size = Number(update["size"]);
    return Number.isFinite(used) && used >= 0 ? [{ kind: "usage", usage: { contextTokens: used, ...(Number.isFinite(size) && size > 0 ? { contextWindow: size } : {}) } }] : [];
  }
  return [];
}

/** The agent's own usage report (acp.reported: the prompt answer's `usage`), as the chat shows it: never priced. */
function reportedUsage(raw: string | null): Line | null {
  if (raw === null) return null;
  try {
    const prompt = (JSON.parse(raw) as { prompt?: unknown }).prompt;
    if (prompt === null || typeof prompt !== "object") return null;
    const u = prompt as Record<string, unknown>, n = (k: string) => (typeof u[k] === "number" && Number.isFinite(u[k]) && (u[k] as number) >= 0 ? u[k] as number : undefined);
    const usage = { inputTokens: n("inputTokens"), outputTokens: n("outputTokens"), cacheReadTokens: n("cachedReadTokens"), cacheCreationTokens: n("cachedWriteTokens"), thinkingTokens: n("thoughtTokens") };
    const kept = Object.fromEntries(Object.entries(usage).filter(([, v]) => v !== undefined));
    return Object.keys(kept).length === 0 ? null : { kind: "usage", usage: kept };
  } catch { return null; }
}

/** How a turn that didn't end with `end_turn` ended, in plain words. */
export function acpTurnFailure(
  spec: Pick<AcpTurnSpec, "provider" | "model">,
  result: Pick<ExecResult, "code" | "stderr" | "notFound" | "timedOut">,
  stdout: string,
  idleTimeoutMs = ACP_TURN_IDLE_TIMEOUT_MS,
): string {
  const agent = ACP_AGENTS[spec.provider], env = acpParse(stdout), why = env.diagnostic ?? "";
  if (result.notFound) return `${agent.name} isn't where it was checked any more. Check it again: run \`toolroll agents check ${spec.provider} --model ${spec.model}\`.`;
  if (result.timedOut) {
    const minutes = Math.round(idleTimeoutMs / 60_000);
    const seconds = Math.max(1, Math.round(idleTimeoutMs / 1_000));
    const window = idleTimeoutMs >= 60_000 ? `${minutes} minute${minutes === 1 ? "" : "s"}` : `${seconds} second${seconds === 1 ? "" : "s"}`;
    return `${agent.name} made no progress for ${window} and was stopped. Send your message again to retry.`;
  }
  const ended: Readonly<Record<string, string>> = {
    "auth-required": `${agent.name} wants you to sign in: run \`${agent.signIn}\`, then send your message again.`,
    identity: `${agent.name} isn't the one that was checked (${why}). Check it again: run \`toolroll agents check ${spec.provider} --model ${spec.model}\`.`,
    "model-unavailable": `${agent.name} couldn't use ${spec.model} (${why}). Choose another of its models, or check it again.`,
    protocol: `${agent.name} sent something Toolroll couldn't read (${why}), so the turn stopped.`,
    max_tokens: `${agent.name} hit its output limit before it finished.`,
    max_turn_requests: `${agent.name} hit its step limit before it finished.`,
    refusal: `${agent.name} declined to answer.`,
    cancelled: `${agent.name} stopped the turn on its own.`,
  };
  const code = env.terminal?.code;
  if (code !== undefined && Object.hasOwn(ended, code)) return ended[code]!;
  if (env.terminal !== null) return `${agent.name} answered with an error${why === "" ? "" : `: ${why}`}.`;
  if (result.code === 126) return `Toolroll couldn’t start ${agent.name}${result.stderr.trim() === "" ? "" : `: ${short(result.stderr, 240)}`}.`;
  const tail = short(result.stderr.trim().split("\n").slice(-2).join(" "), 240);
  return `${agent.name} ended before it answered${tail === "" ? "" : `: ${tail}`}.`;
}

/**
 * A turn's project tools (docs/every-agent-plan.md step 4), prepared by the turn's own process (this one, or chat-turn.ts
 * for Claude, Codex, OpenRouter, Pi and Gemini), which holds them for as long as the turn lives: the builders' path (chat-tools.ts) for the chat's project and person, as Toolroll's store says now,
 * recorded there. Null: none (a turn with nothing to hand, or a store this process can't open); `refused`: its sign-ins
 * couldn't be kept, and it doesn't start.
 */
export async function turnToolsOf(turn: Pick<AcpTurnSpec, "tools" | "databaseFile" | "untrusted" | "disableCheckpointer">, agent: DirectChatProvider, fenced: boolean, onSecretRequest?: () => void, requestedName?: string): Promise<ToolLaunchArgs | { refused: string } | null> {
  if (turn.tools === null) return null;
  const opened = openStoreNoMigrate(turn.databaseFile, turn.disableCheckpointer === true ? { walCheckpoint: { disabled: true } } : undefined);
  if (!opened.ok) return null;
  const store = opened.store;
  let retained = false;
  try {
    // Whose and which project, pinned to the chat's own record at the moment of use: a spec that names another person or
    // project than its thread does gets nothing.
    const thread = store.handle.prepare("SELECT owner, repo FROM direct_chat_thread WHERE id = ? AND archived_at IS NULL").get(turn.tools.threadId) as { owner?: unknown; repo?: unknown } | undefined;
    if (thread === undefined || thread.owner !== turn.tools.person || thread.repo !== turn.tools.repo) return null;
    // Toolroll's folder for tool secrets, as the database recorded it: read only if a tool needs one.
    try { startToolSecrets(store, turn.databaseFile, () => new Date(), { eager: false }); } catch { /* a tool with secrets is left out, saying why */ }
    const prepared = await chatTurnTools(store, { ...turn.tools, agent, ...(onSecretRequest ? { onSecretRequest } : {}), ...(requestedName ? { requestedName } : {}) }, { untrusted: turn.untrusted, containment: chatContainment(fenced), now: new Date() });
    if (prepared === null || "refused" in prepared) return prepared;
    if (prepared.brokerPort === undefined) { prepared.cleanup(); return null; }
    if (!prepared.computerUse && !onSecretRequest) return prepared;
    retained = true;
    return { ...prepared, cleanup: () => { try { prepared.cleanup(); } finally { store.close(); } } };
  } finally { if (!retained) store.close(); }
}

// The process is still behind its start gate. A failed wrapper, a revoked check or a refused spawn must leave
// Gemini's resumable conversation intact, even if the host restarted while preparing this turn.
export function recordAcpAgentSpawn(turn: AcpTurnSpec, identity: ReturnType<typeof lookupProcessSpawn>): void {
  const owner = turn.tools;
  if (owner === null) throw new Error("the agent has no process record");
  if (identity.startIdentity === null || identity.pgid !== identity.pid) throw new Error("the agent's process couldn't be identified");
  const opened = openStoreNoMigrate(turn.databaseFile, turn.disableCheckpointer ? { walCheckpoint: { disabled: true } } : undefined);
  if (!opened.ok) throw new Error("the agent's process record couldn't be opened");
  const { store } = opened;
  try {
    store.transact(() => {
      const wrote = store.handle.prepare("UPDATE direct_chat_custody SET agent_pid = ?, agent_pgid = ?, agent_start = ? WHERE turn_id = ? AND agent_pid IS NULL AND settled_at IS NULL")
        .run(identity.pid, identity.pgid, identity.startIdentity, owner.turnId);
      if (Number(wrote.changes) !== 1) throw new Error("the agent's process record changed");
      if (turn.provider !== "antigravity") return;
      const row = store.handle.prepare(`SELECT h.provider, h.model_id, h.effort FROM direct_chat_thread h
        JOIN direct_chat_turn t ON t.thread_id = h.id WHERE t.id = ? AND t.status = 'running' AND t.stop_requested_at IS NULL
        AND h.id = ? AND h.owner = ? AND h.repo = ? AND h.archived_at IS NULL`)
        .get(owner.turnId, owner.threadId, owner.person, owner.repo);
      if (row?.["provider"] === turn.provider && row["model_id"] === turn.model) return;
      if (row?.["provider"] !== "gemini") throw new Error("This chat changed before the agent started.");
      const effort = normalizeDirectChatEffort(String(row["effort"]), "gemini");
      if (store.acpAttestationFor(turn.provider, turn.runner)?.id !== turn.attestationId ||
          geminiToolModel(store, owner.repo, String(row["model_id"]), effort) !== turn.model) {
        throw new Error("Gemini’s settings changed. Send your message again.");
      }
      store.handle.prepare("UPDATE direct_chat_thread SET provider = ?, model_id = ?, effort = '', provider_session_id = NULL WHERE id = ?")
        .run(turn.provider, turn.model, owner.threadId);
      store.handle.prepare("UPDATE direct_chat_turn SET switched_from_provider = COALESCE(switched_from_provider, 'gemini') WHERE id = ?")
        .run(owner.turnId);
    });
  } finally { store.close(); }
}

/** The turn itself: from the spec to the log's last line. Returns the process's exit code. */
export async function runAcpTurn(
  specPath: string,
  out: (line: Line) => void = line => { writeSync(1, `${JSON.stringify({ acpTurn: 1, ...line })}\n`); },
  options: { idleTimeoutMs?: number } = {},
): Promise<number> {
  const idleTimeoutMs = options.idleTimeoutMs ?? ACP_TURN_IDLE_TIMEOUT_MS;
  let spec: AcpTurnSpec | null = null;
  try { spec = acpTurnSpecFrom(JSON.parse(readFileSync(specPath, "utf8")) as unknown); } catch { spec = null; }
  // Read once: the spec carries the prompt, and nothing reads it again.
  try { rmSync(specPath, { force: true }); } catch {}
  if (spec === null) { out({ kind: "failed", message: "Toolroll couldn't read this turn's setup, so the agent didn't start." }); return 1; }
  const turn = spec, agent = ACP_AGENTS[turn.provider];
  const storeOpenOpts = turn.disableCheckpointer === true ? { walCheckpoint: { disabled: true } } : undefined;
  // If the host died between spawning this wrapper and saving its pid, save it ourselves before starting anything.
  // Recovery keeps a reserved turn with no process identity occupied until this handoff is resolved.
  if (turn.tools !== null) {
    const opened = openStoreNoMigrate(turn.databaseFile, storeOpenOpts);
    if (!opened.ok) { out({ kind: "failed", message: "Toolroll couldn't open this turn's process record. Nothing was started." }); return 1; }
    try {
      opened.store.transact(() => {
        const row = opened.store.handle.prepare("SELECT t.pid FROM direct_chat_turn t JOIN direct_chat_custody c ON c.turn_id = t.id WHERE t.id = ? AND c.settled_at IS NULL").get(turn.tools!.turnId);
        if (row === undefined) throw new Error("This turn's process record is no longer open. Nothing was started.");
        if (row["pid"] === null) {
          const identity = lookupProcessSpawn(defaultCustodyIO(), process.pid);
          if (identity.startIdentity === null || identity.pgid !== identity.pid) throw new Error("Toolroll couldn't identify this turn's process. Nothing was started.");
          opened.store.handle.prepare("UPDATE direct_chat_turn SET pid = ?, pgid = ?, start_identity = ? WHERE id = ? AND pid IS NULL").run(identity.pid, identity.pgid, identity.startIdentity, turn.tools!.turnId);
        }
      });
    } catch (error) { out({ kind: "failed", message: error instanceof Error ? error.message : String(error) }); return 1; }
    finally { opened.store.close(); }
  }
  const stateRoot = turn.stateRoot;
  let stopping = false, control: AcpControl | null = null, tools: ToolLaunchArgs | null = null;
  const ownedPath = `${specPath.replace(/\.acp\.json$/, "")}.owned.json`;
  const onStop = () => {
    if (stopping) return;
    stopping = true;
    control?.stop(STOP_GRACE_MS);
  };
  const end = async (line: Line | null, code: number): Promise<number> => {
    process.removeListener("SIGTERM", onStop);
    process.removeListener("SIGINT", onStop);
    // Its tools first: the broker closes and the turn's own sign-ins are revoked before anything else goes.
    try { tools?.cleanup(); } catch {}
    removeAcpTurnOwned(turn.owned, stateRoot);
    // The ownership note goes last: once it is gone, nothing of this turn is left for the host to remove.
    try { rmSync(ownedPath, { force: true }); } catch {}
    if (line !== null) out(line);
    return code;
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  if (turn.network && promisedLimit(turn.network) || turn.fence && promisedLimit({ grants: turn.fence.fenceGrants })) {
    return end({ kind: "failed", message: APPROVE_AGAIN }, 1);
  }
  if (turn.fence.fenceGrants.guard?.databaseFile !== turn.databaseFile) return end({ kind: "failed", message: GUARD_REFUSAL }, 1);
  if (turn.notice !== null) out({ kind: "notice", text: turn.notice });
  if (stopping) return end(null, 0);
  const prepared = await turnToolsOf(turn, turn.provider, true);
  if (prepared !== null && "refused" in prepared) return end({ kind: "failed", message: prepared.refused }, 1);
  tools = prepared;
  // Noted beside what the host already knows it owns, so a turn killed from here on leaves nothing behind it.
  if (tools?.privateDir !== undefined) {
    try { writeFileSync(ownedPath, JSON.stringify({ ...turn.owned, tools: tools.privateDir }), { mode: 0o600 }); } catch {}
  }
  const fenceGrants = withChatTools(turn.fence.fenceGrants, tools);
  const steps = new Map<string, { name: string; detail: string }>();
  if (stopping) return end(null, 0);
  // The check, once more, after the last await and right before the agent starts (the spawn below is synchronous): still
  // the live one that admitted this turn, its model still one it offered, and every file of its launch still the one
  // that passed.
  const store = openStoreReadOnly(turn.databaseFile);
  const live = store?.acpAttestationFor(turn.provider, turn.runner) ?? null;
  const livePolicy = store?.orgPolicy() ?? null;
  store?.close();
  if (live === null || live.id !== turn.attestationId || !live.models.includes(turn.model)) {
    return end({ kind: "failed", message: `${agent.name}'s check was revoked or replaced before this turn started, so nothing was started. Check it again: run \`toolroll agents check ${turn.provider} --model ${turn.model}\`.` }, 1);
  }
  const policyRefusal = livePolicy === null ? null : agentRefusal(livePolicy, turn.provider, turn.model);
  if (policyRefusal !== null) return end({ kind: "failed", message: policyRefusal }, 1);
  const verified = verifyLaunch(turn.launch);
  if (!verified.ok) return end({ kind: "failed", message: `${agent.name} changed since it was checked, so nothing was started. Check it again: run \`toolroll agents check ${turn.provider} --model ${turn.model}\`.` }, 1);
  const result = await runAcpSession(turn.launch.file, [...turn.launch.prefix, ...turn.argv], {
    cwd: turn.cwd,
    idleTimeoutMs,
    envAllowlist: [], env: { ...turn.env },
    fence: turn.fence.fence, fenceGrants, confinement: "required", processGroup: true,
    onSpawn: pid => recordAcpAgentSpawn(turn, lookupProcessSpawn(defaultCustodyIO(), pid)),
    onSessionId: id => out({ kind: "session", id }),
    onStreamEvent: event => {
      const update = event["acp"];
      if (update !== null && typeof update === "object") for (const line of acpTurnLines(update as Record<string, unknown>, steps)) out(line);
    },
    acp: {
      startGate: true, prompt: turn.prompt, model: turn.model, ...(livePolicy?.models == null ? {} : { allowedModels: livePolicy.models }), expect: turn.expect, authMethod: turn.authMethod,
      ...(tools?.acpMcpOffer === undefined ? {} : { mcpOffer: tools.acpMcpOffer }),
      onControl: given => { control = given; if (stopping) given.stop(STOP_GRACE_MS); },
    },
  });
  // A person's stop ends the turn with no words of its own: the host settles it as stopped.
  if (stopping) return end(null, 0);
  const envelope = acpParse(result.stdout), usage = reportedUsage(envelope.reportedUsage);
  if (usage !== null) out(usage);
  return envelope.promptConsumed && result.code === 0 ? end({ kind: "done" }, 0) : end({ kind: "failed", message: acpTurnFailure(turn, result, result.stdout, idleTimeoutMs) }, 1);
}

/** The command: `toolroll internal acp-turn --spec <file>`. */
export async function runAcpTurnCommand(args: readonly string[]): Promise<number> {
  const at = args.indexOf("--spec"), spec = at >= 0 ? args[at + 1] : undefined;
  if (spec === undefined || spec === "" || args.length !== 2) {
    writeSync(2, "usage: toolroll internal acp-turn --spec <file> (started by Direct Chat, not by hand)\n");
    return 2;
  }
  return runAcpTurn(spec);
}
