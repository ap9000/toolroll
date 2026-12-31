import { moveDigest, MoveError } from "../agent-thread/chat-move.js";
import { openedSince } from "../thread-alerts.js";
import { directSessionInfo } from "./session-info.js";
import { directOpening } from "../thread-opening.js";
import { answerSecret, localItemFor, secretChoices, secretFallback, secretView } from "../agent-thread/secret-answer.js";
import type { Refused } from "../agent-thread/secret-entry.js";
import { plainLines } from "../secret-shapes.js";
import { changeTurbo, decideStep, guardrails, stepHistory } from "../turbo.js";
import { CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { randomBytes } from "node:crypto";
import type { SessionViewState } from "../contracts/session-view.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { toolActivity, WEB_SEARCH_TOOL_LABEL } from "../agent-thread/direct-progress.js";
import { imageContentHeaders, type DirectChatArtifactRow } from "../agent-thread/artifacts.js";
import { chatModels } from "../agent-thread/chat-models.js";
import { acpChatModels } from "../agent-thread/acp-chat.js";
import { agentUsesOf, type AgentDetection, type AgentUseFacts } from "../agent-detect.js";
import { DIRECT_CHAT_PROVIDERS, DirectChatHost, directChatPostureOf, directChatProviderLabel, importLegacyDirectChatJson, isDirectChatProvider, type DirectChatHostSeams, type DirectChatProvider, type DirectChatThreadRow } from "../agent-thread/direct-host.js";
import { capabilityDirectory, providerCapabilities } from "../agent-thread/provider-capabilities.js";
import { buildDirectChatSlashCatalog } from "../agent-thread/slash-commands.js";
import { readPiConfiguredModels } from "../agent-thread/providers.js";
import { openRouterChatModels } from "../agent-thread/openrouter-chat.js";
import { directChatPickerProvider, geminiChatAllowed } from "../agent-thread/gemini-chat.js";
import { readOpenRouterKey } from "../openrouter-key.js";
import { cancelDirectChatShip, executeDirectChatShip, listDirectChatShips, previewDirectChatShip, type DirectChatShipMode, type DirectChatShipRow } from "../agent-thread/ship.js";
import { checkEngineResponse, ENGINE_API_VERSION, type DirectChatAttached, type DirectChatMutated, type DirectChatQueueChanged, type DirectChatShipped, type DirectChatShipPreviewRead, type DirectChatStarted, type EngineResponseName } from "../contracts/engine-api.js";
import { html } from "../html.js";
import { fastOwnerMay, liveInstallOwner, ownerMode } from "../owner-mode.js";
import { backgroundInstalled } from "../laptop-background.js";
import type { LiveBus } from "../live-bus.js";
import { gitCommand, UNSAFE_FOLDER } from "../local-landing.js";
import { localOwnerStandsNow, type LocalOwnerAct } from "../local-owner.js";
import { projectName, rowVisible } from "../project.js";
import { inRehearsal } from "../rehearsal.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { redirect, respond, whileOpen } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";
import { sessionWithinLifetime, type Who } from "./session.js";

const THREAD_PATH = /^\/engine\/direct-chats\/([a-f0-9]{32})(?:\/(messages|stop|model|delete|attachments|apply-main-edits|repair|ship-preview|ship|ship-cancel|handoff))?$/;
const DIRECT_CHAT_HANDOFF_PATH = /^\/(?:api|engine)\/direct-chats\/([a-f0-9]{32})\/handoff$/;
const DIRECT_CHAT_REWIND_PATH = /^\/(?:api|engine)\/direct-chats\/([a-f0-9]{32})\/(rewind|fork)$/;
const ARTIFACT_PATH = /^\/engine\/direct-chats\/([a-f0-9]{32})\/artifacts\/([a-f0-9]{32})$/;
const CHOICES_PATH = /^\/engine\/direct-chats\/([a-f0-9]{32})\/secret-choices$/;
const QUEUE_PATH = /^\/engine\/direct-chats\/([a-f0-9]{32})\/queue$/;
const PAGE_PATH = /^\/direct-chats\/([a-f0-9]{32})(?:\/(ship-review|ship|reply))?$/;
const HEX32 = /^[0-9a-f]{32}$/;
const STATUS_WORDS: Record<string, string> = { completed: "Finished", failed: "Failed", interrupted: "Stopped", stopped: "Stopped", running: "Working", queued: "Waiting" };
const DIFF_SHOWN = 200_000;

type CookieWho = Extract<Who, { via: "cookie" }>;

/** One agent a Direct Chat picker offers: ready, or marked with why not and the fix (agent-detect.ts agentUsesOf). */
type DirectChatAgentChoice = { id: string; label: string; ready: boolean; mark: string | null; reason: string | null; fix: string | null };

/**
 * The agents a Direct Chat picker offers, read from the agent inventory (GET /engine/agents `chat`): every agent Toolroll
 * can chat with, in the inventory's order, ready or marked. Before the console's first look, Direct Chat's own agents,
 * unmarked (a turn still says plainly when its agent can't run).
 */
function directChatAgentsOf(detection: AgentDetection | null, facts: AgentUseFacts): DirectChatAgentChoice[] {
  const all = detection?.agents ?? [];
  const label = (id: string, name: string): string => isDirectChatProvider(id) ? directChatProviderLabel(id) : name;
  if (all.length === 0) return DIRECT_CHAT_PROVIDERS.map(id => ({ id, label: label(id, id), ready: true, mark: null, reason: null, fix: null }));
  return all.flatMap(one => {
    const { chat } = agentUsesOf(one, all, facts);
    return chat.supported ? [{ id: one.id, label: label(one.id, one.name), ready: chat.ready, mark: chat.mark, reason: chat.reason, fix: chat.fix }] : [];
  });
}

/** A refused agent choice, in words: why that agent can't chat when the inventory says, then the ones it can. */
function directChatChoiceWords(detection: AgentDetection | null, asked: string, facts: AgentUseFacts): string {
  const labels = directChatAgentsOf(detection, facts).map(one => one.label);
  const choose = `Choose ${labels.length > 1 ? `${labels.slice(0, -1).join(", ")}, or ${labels.at(-1)}` : labels[0] ?? "an agent"}.`;
  const all = detection?.agents ?? [];
  const known = all.find(one => one.id === asked);
  const chat = known === undefined ? null : agentUsesOf(known, all, facts).chat;
  return chat !== null && !chat.supported && chat.reason !== null ? `${chat.reason} ${choose}` : choose;
}
export type DirectChatServerDeps = { bus: LiveBus; seams?: Partial<DirectChatHostSeams>; disableLegacyImport?: boolean;
  /** The chat's terminal side (server/terminals.ts), once it exists: what the chat offers and who drives it. */
  sessionViewOf?: (owner: string, threadId: string) => SessionViewState | null };

export function createDirectChatHandlers(runtime: ServerRuntime, deps: DirectChatServerDeps) {
  const { store, liveCeiling, managedRepos } = runtime;
  // An ACP agent chats on a check standing on this computer (agent-thread/acp-chat.ts), read at each request.
  const chatFacts = (repo: string | null = null): AgentUseFacts => ({ ...(repo === null ? {} : { geminiLocalServices: geminiChatAllowed(store, repo) }), acpChatModels: acpChatModels(store), piChatModels: () => readPiConfiguredModels(), openRouterChatModels: () => openRouterChatModels(store) });
  const dbFile = store.databaseFile();
  const stateRoot = deps.seams?.stateRoot ?? (dbFile && dbFile !== ":memory:" ? dirname(dbFile) : join(tmpdir(), "toolroll-direct-chat"));
  const host = new DirectChatHost(store, {
    stateRoot, managedRepos, evidenceRoot: runtime.evidenceRoot ?? null,
    // The one OpenRouter key (openrouter-key.ts), under this console's configured home.
    openRouterKey: () => readOpenRouterKey({ home: runtime.providerHome })?.key ?? null,
    ...deps.seams,
    onNotify: note => { deps.seams?.onNotify?.(note); deps.bus.publish({ revision: `dc:${note.threadId}:${runtime.clock().getTime()}` }); },
  });
  const rehearsing = inRehearsal();
  if (!rehearsing && !deps.disableLegacyImport && !store.isDemo() && dbFile && dbFile !== ":memory:" && ownerMode(store) === "fast") {
    try {
      const owners = store.handle.prepare("SELECT name, generation FROM approver WHERE revoked_at IS NULL").all() as Array<{ name: string; generation: number }>;
      if (owners.length === 1 && owners[0]) importLegacyDirectChatJson({ store, owner: owners[0].name, accountGeneration: owners[0].generation });
    } catch { /* best-effort */ }
  }
  if (!rehearsing) host.startPolling();

  const checked = (ctx: HandlerContext, status: number, name: EngineResponseName, value: unknown): void =>
    respond(ctx.response, status, "application/json", JSON.stringify(checkEngineResponse(name, value)));
  const pageRefusal = (ctx: HandlerContext, status: number, words: string, unsent?: { thread: string; text: string; request: string; sendAnyway: string }): void =>
    runtime.sendScreen(ctx.response, status, {
      title: "Direct Chats",
      body: html``,
      chrome: runtime.chromeFor(null, "tasks"),
      ...(unsent ? { sensitive: true } : {}),
      workspace: { view: { kind: "direct-chats-list", problem: words, threads: [], ...(unsent ? { unsent } : {}) } },
    });

  function admit(ctx: HandlerContext, act: LocalOwnerAct | null): { ok: true; who: CookieWho } | { ok: false; status: number; error: string } {
    if (store.isDemo()) return { ok: false, status: 403, error: "Direct chat is unavailable in demo mode." };
    if (ctx.who.via !== "cookie") return { ok: false, status: 403, error: "Direct chat requires a local browser or desktop session." };
    const current = rereadBrowser(runtime, ctx.request, ctx.who);
    if (current === null || current.role !== "approver") return { ok: false, status: 403, error: "Your sign-in changed. Sign in again." };
    const hash = runtime.sessions.hashOf(current.session);
    const fastOk = fastOwnerMay("direct-chat", runtime.fastPrincipalOf(current, ctx.request), runtime.clock());
    const fromHere = runtime.fromThisComputer(ctx.request);
    // Plan-v2 §Slice B #3: in fast mode, fastOwnerMay verifies owner identity and loopback/Tailscale transport.
    // Secure mode keeps loopback-only on a single-owner install.
    if (!fromHere && !(fastOk && current.authority === "full")) return { ok: false, status: 403, error: "Direct chat is only available from this computer over loopback." };
    if (!fastOk && !liveInstallOwner(store, runtime.clock()).ok) return { ok: false, status: 403, error: "Direct chat is only available on solo local installs." };
    if (current.authority === "local-owner" && act !== null) {
      if (current.session.localGeneration === null || hash === null || !localOwnerStandsNow(store, {
        account: current.name, localGeneration: current.session.localGeneration, accountGeneration: current.session.generation,
        transport: "browser", act, sessionHash: hash, request: null,
      })) return { ok: false, status: 403, error: "Local session no longer stands." };
    }
    return { ok: true, who: current };
  }

  function resolveAdmittedRepo(owner: string, projectOrPath: string): string | null {
    const trimmed = projectOrPath.trim();
    if (trimmed === "") return null;
    const ceiling = liveCeiling();
    for (const repo of managedRepos()) {
      if (!rowVisible(ceiling, repo) || !store.accountCanAccess(owner, repo)) continue;
      if (repo === trimmed || projectName(repo).toLowerCase() === trimmed.toLowerCase()) return repo;
    }
    return null;
  }

  const canReachThread = (owner: string, thread: Pick<DirectChatThreadRow, "owner" | "repo">): boolean =>
    thread.owner === owner && rowVisible(liveCeiling(), thread.repo) && store.accountCanAccess(owner, thread.repo);

  function admitJsonThread(ctx: HandlerContext, act: LocalOwnerAct | null, schema: EngineResponseName, opts?: { notFoundError?: string; pattern?: RegExp }):
    { ok: true; who: CookieWho; threadId: string; match: RegExpExecArray | null; thread: DirectChatThreadRow } | null {
    const gate = admit(ctx, act);
    if (!gate.ok) { checked(ctx, gate.status, schema, schema === "refusal" ? { error: gate.error } : { ok: false, error: gate.error }); return null; }
    const match = (opts?.pattern ?? THREAD_PATH).exec(ctx.url.pathname), threadId = match?.[1] ?? "";
    const thread = host.getThreadRecord(gate.who.name, threadId);
    if (thread === null || !canReachThread(gate.who.name, thread)) {
      const err = opts?.notFoundError ?? "Chat thread not found.";
      checked(ctx, 404, schema, schema === "refusal" ? { error: err } : { ok: false, error: err });
      return null;
    }
    return { ok: true, who: gate.who, threadId, match, thread };
  }

  function admitPageThread(ctx: HandlerContext, act: LocalOwnerAct | null): { who: CookieWho; threadId: string; thread: DirectChatThreadRow } | null {
    const gate = admit(ctx, act);
    if (!gate.ok) { pageRefusal(ctx, gate.status, gate.error); return null; }
    const threadId = PAGE_PATH.exec(ctx.url.pathname)?.[1] ?? "", thread = host.getThreadRecord(gate.who.name, threadId);
    if (thread === null || !canReachThread(gate.who.name, thread)) { pageRefusal(ctx, 404, "That Direct Chat isn't here."); return null; }
    return { who: gate.who, threadId, thread };
  }

  /** Re-checks durable session/account/repo standing after an async wait or queued-follow-up dispatch (no live socket needed). */
  function makeStillAllowed(ctx: HandlerContext, who: CookieWho, act: LocalOwnerAct, target: { threadId?: string; repo?: string }): () => boolean {
    const hash = runtime.sessions.hashOf(who.session);
    const fromHere = runtime.fromThisComputer(ctx.request);
    const fastPrincipal = runtime.fastPrincipalOf(who, ctx.request);
    return () => {
      if (store.isDemo() || hash === null) return false;
      const saved = store.webSession(hash);
      const account = store.accountOf(who.name);
      if (saved === null || !sessionWithinLifetime(saved, runtime.clock().getTime()) || saved.account !== who.name || saved.csrf !== who.session.csrf
        || saved.authority !== who.authority || saved.localGeneration !== who.session.localGeneration
        || account === null || account.revokedAt !== null || account.generation !== who.session.generation
        || saved.generation !== account.generation || saved.role !== account.role || account.role !== "approver") return false;
      const fastOk = fastOwnerMay("direct-chat", fastPrincipal, runtime.clock());
      if (!fromHere && !(fastOk && who.authority === "full")) return false;
      if (!fastOk && !liveInstallOwner(store, runtime.clock()).ok) return false;
      if (who.authority === "local-owner") {
        if (who.session.localGeneration === null || !localOwnerStandsNow(store, {
          account: who.name, localGeneration: who.session.localGeneration, accountGeneration: who.session.generation,
          transport: "browser", act, sessionHash: hash, request: null,
        })) return false;
      }
      if (target.threadId !== undefined) {
        const reloaded = host.getThreadRecord(who.name, target.threadId);
        return reloaded !== null && canReachThread(who.name, reloaded);
      }
      if (target.repo !== undefined) return rowVisible(liveCeiling(), target.repo) && store.accountCanAccess(who.name, target.repo);
      return true;
    };
  }

  async function mutateJsonThreadAfterCustodyWait(ctx: HandlerContext, act: LocalOwnerAct, runAction: (admitted: { who: CookieWho; threadId: string; thread: DirectChatThreadRow }) => { ok: true; said: string } | { ok: false; status: number; error: string; code?: string }): Promise<void> {
    const first = admitJsonThread(ctx, act, "directChatMutated");
    if (!first) return;
    let admitted = first;
    if (host.isOnlyCustodyOpen(first.threadId)) {
      await host.waitForSettlingCustody(first.threadId);
      const rechecked = admitJsonThread(ctx, act, "directChatMutated");
      if (!rechecked) return;
      admitted = rechecked;
    }
    const res = runAction(admitted);
    if (!res.ok) { checked(ctx, res.status, "directChatMutated", { ok: false, error: res.error, ...(res.code ? { code: res.code } : {}) } satisfies DirectChatMutated); return; }
    checked(ctx, 200, "directChatMutated", { ok: true, said: res.said } satisfies DirectChatMutated);
  }

  function mutateJsonThread(ctx: HandlerContext, act: LocalOwnerAct, runAction: (admitted: { who: CookieWho; threadId: string; thread: DirectChatThreadRow }) => { ok: true; said: string } | { ok: false; status: number; error: string; code?: string }): void {
    const a = admitJsonThread(ctx, act, "directChatMutated");
    if (!a) return;
    const res = runAction(a);
    if (!res.ok) { checked(ctx, res.status, "directChatMutated", { ok: false, error: res.error, ...(res.code ? { code: res.code } : {}) } satisfies DirectChatMutated); return; }
    checked(ctx, 200, "directChatMutated", { ok: true, said: res.said } satisfies DirectChatMutated);
  }

  const turboPath = /^\/engine\/direct-chats\/([a-f0-9]{32})\/(?:turbo|steps(?:\/(\d+))?)$/;
  async function steps(ctx: HandlerContext) {
    const a = admitJsonThread(ctx, null, "refusal", { pattern: turboPath });
    if (!a) return;
    const before = Number(ctx.url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before) || before <= 0) return checked(ctx,400,"refusal",{ error:"Invalid step cursor." });
    return checked(ctx,200,"directChatSteps",stepHistory(store,a.threadId,before));
  }
  async function turboMutation(ctx: HandlerContext) {
    const result = store.transact(() => {
      const a = admitJsonThread(ctx, "direct-chat-send", "directChatMutated", { pattern: turboPath });
      if (!a) return null;
      const id = a.match?.[2];
      if (["action","digest","decision"].some(k => ctx.posted.getAll(k).length > 1)) return { ok:false as const,status:400,error:"Send one answer." };
      if (id) {
        const answer = readForm(ctx.posted, CONSOLE_FORMS.directChatStep);
        return decideStep(store, a.threadId, a.who.name, Number(id), answer.get("digest") ?? "", answer.get("decision") ?? "", runtime.clock());
      }
      const action = readForm(ctx.posted, CONSOLE_FORMS.directChatTurbo).get("action");
      if (action !== "pause" && action !== "resume") return { ok:false as const,status:400,error:"Choose pause or resume." };
      return changeTurbo(store,a.thread.repo,a.who.name,runtime.clock(),{ action });
    });
    if (!result) return;
    if (result.ok) host.notifyThreadChanged(turboPath.exec(ctx.url.pathname)![1]!);
    return result.ok ? checked(ctx,200,"directChatMutated",result) : checked(ctx,result.status,"directChatMutated",{ ok:false,error:result.error });
  }

  function isBackgroundOn(): boolean {
    if (!dbFile || dbFile === ":memory:") return false;
    try { return backgroundInstalled(); } catch { return false; }
  }

  const toSummary = (row: DirectChatThreadRow & { running: boolean; lastStatus: string | null; changedFilesCount: number }, sessionView?: SessionViewState | null) => ({
    ...(row.isLegacy && store.handle.prepare("SELECT 1 FROM direct_chat_thread WHERE id=? AND json_extract(diff_cache_json, '$.move') IS NOT NULL").get(row.id) ? { moveSaved: true } : {}),
    ...((from => from === null ? {} : { moveHeld: from })(host.heldMoveFrom(row.id))),
    seen: openedSince(store, row.owner, "direct:" + row.id, row.updatedAt),
    id: row.id, title: row.title, project: row.project, branch: row.branch, provider: row.provider, modelId: row.modelId, effort: row.effort,
    providerLabel: directChatProviderLabel(row.provider), pickerProvider: directChatPickerProvider(row.provider),
    posture: directChatPostureOf(row.provider), running: row.running, lastStatus: row.lastStatus, changedFilesCount: row.changedFilesCount,
    mainDirtyFiles: row.mainDirtyFiles, usage: row.usage, createdAt: row.createdAt, updatedAt: row.updatedAt,
    ...(sessionView === undefined || sessionView === null ? {} : { sessionView }),
  });

  const toArtifactView = (row: DirectChatArtifactRow) => ({
    id: row.id, kind: row.kind, filename: row.filename, mimeType: row.mimeType, byteSize: row.byteSize,
    url: `/engine/direct-chats/${row.threadId}/artifacts/${row.id}`, sourcePath: row.sourcePath, createdAt: row.createdAt,
  });

  const toShipSummary = (row: DirectChatShipRow) => ({
    id: row.id, seq: row.seq, mode: row.mode, branch: row.branch, candidateSha: row.candidateSha, state: row.state,
    taskId: row.taskId, prUrl: row.prUrl, detail: row.detail, createdAt: row.createdAt, stateAt: row.stateAt,
  });

  async function list(ctx: HandlerContext): Promise<void> {
    const gate = admit(ctx, null);
    if (!gate.ok) return respond(ctx.response, gate.status, "application/json", JSON.stringify({ version: ENGINE_API_VERSION, available: false, problem: gate.error, backgroundOn: false, models: [], threads: [] }));
    const projectFilter = ctx.url.searchParams.get("project");
    return respond(ctx.response, 200, "application/json", JSON.stringify({
      version: ENGINE_API_VERSION, available: true, problem: null, backgroundOn: isBackgroundOn(),
      models: chatModels(store, projectFilter === null ? null : resolveAdmittedRepo(gate.who.name, projectFilter)),
      threads: host.listThreads(gate.who.name, projectFilter)
        .filter(t => canReachThread(gate.who.name, t))
        .map(t => toSummary(t, deps.sessionViewOf?.(gate.who.name, t.id) ?? null)),
    }));
  }

  function commandsFor(thread: DirectChatThreadRow) {
    const caps = providerCapabilities(capabilityDirectory(stateRoot, thread.id), thread.provider, { commands: [] });
    const slashCommands = buildDirectChatSlashCatalog({
      provider: thread.provider, skills: host.listRepoSkills(thread.repo),
      providerCommands: [...(caps.commands ?? []), ...(caps.skills ?? [])],
    });
    return { slashCommands, providerCapabilities: caps };
  }

  async function detail(ctx: HandlerContext): Promise<void> {
    const gate = admit(ctx, null);
    if (!gate.ok) return checked(ctx, gate.status, "refusal", { error: gate.error });
    if (ctx.url.searchParams.has("session")) {
      if (ctx.url.searchParams.size !== 1 || ctx.url.searchParams.get("session") !== "1") return checked(ctx, 400, "refusal", { error: "request" });
      const threadId = THREAD_PATH.exec(ctx.url.pathname)?.[1] ?? "";
      const owner = gate.who.name;
      const allowed = () => {
        const repo = store.handle.prepare("SELECT repo FROM direct_chat_thread WHERE id=? AND owner=? AND archived_at IS NULL").get(threadId, owner)?.["repo"];
        return typeof repo === "string" && canReachThread(owner, { owner, repo }) ? repo : null;
      };
      const repo = allowed();
      const info = repo === null ? null : directSessionInfo(store, threadId, owner, repo, runtime.clock(), runtime.fromThisComputer(ctx.request));
      if (!info || allowed() !== repo) return checked(ctx, 404, "refusal", { error: "Chat thread not found." });
      if (!admit(ctx, null).ok) return checked(ctx, 403, "refusal", { error: "Your sign-in changed. Sign in again." });
      return checked(ctx, 200, "sessionInfo", info);
    }
    const found = host.getThread(gate.who.name, THREAD_PATH.exec(ctx.url.pathname)?.[1] ?? "");
    if (found === null || !canReachThread(gate.who.name, found.thread)) return checked(ctx, 404, "refusal", { error: "Chat thread not found." });
    const receipt = directOpening(store, gate.who.name, ctx.now, found.thread.id);
    const localItem = await localItemFor(store, found.thread, found.turns.at(-1)?.id, runtime.clock(), stateRoot);
    if (!canReachThread(gate.who.name, found.thread)) return checked(ctx, 404, "refusal", { error: "Chat thread not found." });
    if (!admit(ctx, null).ok) return checked(ctx, 403, "refusal", { error: "Your sign-in changed. Sign in again." });
    const reply = (id: string, text: string) => ctx.url.searchParams.has("inline") ? text
      : [text, secretFallback(store, found.thread, id, runtime.clock())].filter(Boolean).join("\n\n");
    const diffScope = ctx.url.searchParams.get("scope"), turnParam = ctx.url.searchParams.get("turn");
    const responseDiff = diffScope === "turn" || (turnParam !== null && HEX32.test(turnParam))
      ? (host.readTurnDiff(gate.who.name, found.thread.id, turnParam) ?? { changedFiles: [], diffText: "", dirty: false }) : found.diff;
    const sessionView = deps.sessionViewOf?.(gate.who.name, found.thread.id) ?? null;
    return respond(ctx.response, 200, "application/json", JSON.stringify({
      ...receipt, version: ENGINE_API_VERSION, room: `direct-chat:${found.thread.id}`,
      guardrails: guardrails(store, found.thread, directChatProviderLabel(found.thread.provider)),
      thread: toSummary({ ...found.thread, running: found.running, lastStatus: found.turns.at(-1)?.status ?? null, changedFilesCount: found.diff.changedFiles.length }),
      turns: found.turns.map(t => ({ ...secretView(store, found.thread, t.id, runtime.clock(), localItem), id: t.id, seq: t.seq, userPrompt: t.userPrompt, switchedFromProvider: t.switchedFromProvider, status: t.status, assistantText: reply(t.id, t.assistantText), errorText: t.errorText, failedPatch: t.failedPatch, createdAt: t.createdAt, finishedAt: t.finishedAt, usage: t.usage, tools: t.tools, artifacts: t.artifacts.map(toArtifactView), ...(t.timeline !== undefined ? { timeline: t.timeline } : {}) })),
      attachments: found.attachments.map(toArtifactView),
      ships: listDirectChatShips(store, found.thread.id).map(toShipSummary),
      diff: { changedFiles: responseDiff.changedFiles, diffText: responseDiff.diffText, dirty: responseDiff.dirty, ...(responseDiff.unread === true ? { unread: true as const } : {}) },
      queuedSwitch: found.queuedSwitch,
      queuedFollowUp: found.queuedFollowUp ? { requestId: found.queuedFollowUp.requestId, prompt: found.queuedFollowUp.prompt, queuedAt: found.queuedFollowUp.queuedAt, held: found.queuedFollowUp.held ?? null } : null,
      ...(ctx.url.searchParams.get("queue") === "1" ? { queue: host.queueOf(found.thread), arrived: host.arrived(found.thread.id) } : {}),
      ...(sessionView === null ? {} : { sessionView }),
      ...commandsFor(found.thread),
    }));
  }

  /** A signed-in person's own words. `askSecrets` says their client can show the choice about a key in them. */
  const typedBy = (ctx: HandlerContext) => ({ asks: ctx.posted.get("askSecrets") === "1", anyway: ctx.posted.get("sendAnyway") ?? undefined });

  const notStarted = (ctx: HandlerContext, { status, error, pastedSecret }: Refused): void =>
    checked(ctx, status, "directChatStarted", { ok: false, error, ...(pastedSecret ? { pastedSecret } : {}) } satisfies DirectChatStarted);

  async function start(ctx: HandlerContext): Promise<void> {
    const gate = admit(ctx, "direct-chat-start");
    if (!gate.ok) return checked(ctx, gate.status, "directChatStarted", { ok: false, error: gate.error } satisfies DirectChatStarted);
    const providerRaw = ctx.posted.get("provider") ?? "claude", requestId = ctx.posted.get("request") ?? "", effort = ctx.posted.get("effort") ?? "";
    if (!isDirectChatProvider(providerRaw)) return checked(ctx, 400, "directChatStarted", { ok: false, error: directChatChoiceWords(runtime.localAgents, providerRaw, chatFacts()) } satisfies DirectChatStarted);
    if (!HEX32.test(requestId)) return checked(ctx, 400, "directChatStarted", { ok: false, error: "Missing 32-hex request id." } satisfies DirectChatStarted);
    const repo = resolveAdmittedRepo(gate.who.name, ctx.posted.get("project") ?? "");
    if (repo === null) return checked(ctx, 404, "directChatStarted", { ok: false, error: "Choose a connected project first." } satisfies DirectChatStarted);
    const res = await host.createThread({ owner: gate.who.name, localGeneration: gate.who.authority === "local-owner" ? gate.who.session.localGeneration : null,
      accountGeneration: gate.who.session.generation, requestId, repo, provider: providerRaw as DirectChatProvider, modelId: ctx.posted.get("model") ?? "", ...(effort !== "" ? { effort } : {}), prompt: ctx.posted.get("prompt") ?? "", typed: typedBy(ctx),
      stillAllowed: makeStillAllowed(ctx, gate.who, "direct-chat-start", { repo }) });
    if (!res.ok) return notStarted(ctx, res);
    return checked(ctx, 200, "directChatStarted", { ok: true, threadId: res.thread.id, turnId: res.turn.id, room: `direct-chat:${res.thread.id}`, ...(res.slashCommand ? { slashCommand: res.slashCommand } : {}) } satisfies DirectChatStarted);
  }

  /** A card is answered from this console's own page or app, never by a link or another site. */
  function fromCard(ctx: HandlerContext): boolean {
    const origin = runtime.consoleOrigin(ctx.request.headers.host);
    return !!origin && ctx.request.headers.origin === origin && !ctx.url.search && ctx.request.method === "POST";
  }
  const cardOf = (ctx: HandlerContext, a: { who: CookieWho; threadId: string; thread: DirectChatThreadRow }) => ({
    thread: a.thread, turn: ctx.posted.get("turn") ?? "", clock: runtime.clock,
    allowed: makeStillAllowed(ctx, a.who, "direct-chat-send", { threadId: a.threadId }),
  });
  /** `work`, told when the person's request goes away. */
  async function choices(ctx: HandlerContext): Promise<void> {
    const a = admitJsonThread(ctx, "direct-chat-send", "directChatSecretChoices", { pattern: CHOICES_PATH });
    if (!a) return;
    if (!fromCard(ctx)) return checked(ctx, 400, "directChatSecretChoices", { ok: false, error: "Use the card in this chat." });
    const result = await whileOpen(ctx.response, signal => secretChoices({ store, root: stateRoot, ...cardOf(ctx, a), signal }, ctx.posted));
    return checked(ctx, result.ok ? 200 : 409, "directChatSecretChoices", result);
  }

  async function send(ctx: HandlerContext): Promise<void> {
    const a = admitJsonThread(ctx, "direct-chat-send", "directChatStarted");
    if (!a) return;
    if (["secretCard", "secretName", "secretValue", "secretRef"].some(field => ctx.posted.has(field))) {
      if (!fromCard(ctx)) return checked(ctx, 400, "directChatStarted", { ok: false, error: "Use the card in this chat." });
      const result = await whileOpen(ctx.response, signal => answerSecret({ store, host, ...cardOf(ctx, a), signal }, ctx.posted));
      return result.ok ? checked(ctx, 200, "directChatStarted", { ...result, threadId: a.threadId, room: "direct-chat:" + a.threadId })
        : checked(ctx, 409, "directChatStarted", result);
    }
    const queueIfRunning = ctx.posted.get("queueIfRunning") === "1" || ctx.posted.get("queueIfRunning") === "true";
    const expected = ctx.posted.getAll("expectedPredecessor");
    if (expected.length > 1) return checked(ctx, 400, "directChatStarted", { ok: false, error: "Check the latest reply before sending your message." } satisfies DirectChatStarted);
    const res = await host.sendMessage({ owner: a.who.name, threadId: a.threadId, requestId: ctx.posted.get("request") ?? "", prompt: ctx.posted.get("prompt") ?? "", queueIfRunning, by: "person", typed: typedBy(ctx),
      stillAllowed: makeStillAllowed(ctx, a.who, "direct-chat-send", { threadId: a.threadId }),
      ...(expected[0] === undefined ? {} : { expectedPredecessor: expected[0] }) });
    if (!res.ok) return notStarted(ctx, res);
    if ("queued" in res && res.queued) {
      return checked(ctx, 200, "directChatStarted", {
        ok: true,
        threadId: a.threadId,
        turnId: null,
        queued: true,
        queuedFollowUp: {
          requestId: res.queuedFollowUp.requestId,
          prompt: res.queuedFollowUp.prompt,
          queuedAt: res.queuedFollowUp.queuedAt,
          ...(res.queuedFollowUp.held !== undefined ? { held: res.queuedFollowUp.held } : {}),
        },
        room: `direct-chat:${a.threadId}`,
      } satisfies DirectChatStarted);
    }
    return checked(ctx, 200, "directChatStarted", { ok: true, threadId: a.threadId, turnId: res.turn.id, room: `direct-chat:${a.threadId}`, ...(res.slashCommand ? { slashCommand: res.slashCommand } : {}) } satisfies DirectChatStarted);
  }

  /** Same rights as a send: the chat's owner, checked again when an edited message goes out. */
  async function queue(ctx: HandlerContext): Promise<void> {
    const a = admitJsonThread(ctx, "direct-chat-send", "directChatQueueChanged", { pattern: QUEUE_PATH });
    if (!a) return;
    const of = (name: string) => ctx.posted.get(name) ?? "", order = of("order");
    const res = host.changeQueue({ owner: a.who.name, threadId: a.threadId, act: of("act"), revision: of("revision"), id: of("id"), text: of("text"),
      order: order ? order.split(",", 200) : [], typed: typedBy(ctx), stillAllowed: makeStillAllowed(ctx, a.who, "direct-chat-send", { threadId: a.threadId }) });
    if (res.ok) return checked(ctx, 200, "directChatQueueChanged", res satisfies DirectChatQueueChanged);
    const { status, ...refused } = res;
    return checked(ctx, status, "directChatQueueChanged", refused satisfies DirectChatQueueChanged);
  }

  async function stop(ctx: HandlerContext): Promise<void> {
    mutateJsonThread(ctx, "direct-chat-stop", a => {
      const res = host.stopThread(a.who.name, a.threadId);
      return res.ok ? { ok: true, said: res.stopped ? "Stopped." : res.stopping ? "Stopping…" : "Nothing was running." } : res;
    });
  }

  async function switchModel(ctx: HandlerContext): Promise<void> {
    const first = admitJsonThread(ctx, "direct-chat-manage", "directChatMutated");
    if (!first) return;
    const providerRaw = ctx.posted.get("provider") ?? "", effortParam = ctx.posted.has("effort") ? (ctx.posted.get("effort") ?? "") : undefined;
    if (!isDirectChatProvider(providerRaw)) {
      return checked(ctx, 400, "directChatMutated", { ok: false, error: directChatChoiceWords(runtime.localAgents, providerRaw, chatFacts(first.thread.repo)) } satisfies DirectChatMutated);
    }
    let a = first;
    if (host.isOnlyCustodyOpen(first.threadId)) {
      await host.waitForSettlingCustody(first.threadId);
      const rechecked = admitJsonThread(ctx, "direct-chat-manage", "directChatMutated");
      if (!rechecked) return;
      a = rechecked;
    }
    const res = host.switchModel({ owner: a.who.name, threadId: a.threadId, provider: providerRaw, modelId: ctx.posted.get("model") ?? "", ...(effortParam !== undefined ? { effort: effortParam } : {}) });
    if (!res.ok) return checked(ctx, res.status, "directChatMutated", { ok: false, error: res.error } satisfies DirectChatMutated);
    const said = res.queued && res.queuedSwitch
      ? `Switching to ${directChatProviderLabel(res.queuedSwitch.provider)} after this turn…`
      : "Model updated.";
    return respond(ctx.response, 200, "application/json", JSON.stringify({
      ok: true,
      said,
      thread: toSummary({
        ...res.thread,
        running: res.queued,
        lastStatus: res.queued ? "running" : null,
        changedFilesCount: res.thread.diffCache.changedFiles.length,
      }),
      queued: res.queued,
      queuedSwitch: res.queuedSwitch === null ? null : { ...res.queuedSwitch, providerLabel: directChatProviderLabel(res.queuedSwitch.provider) },
    }));
  }

  async function handoff(ctx: HandlerContext): Promise<void> {
    let gate = admit(ctx, "direct-chat-manage");
    if (!gate.ok) return respond(ctx.response, gate.status, "application/json", JSON.stringify({ ok: false, error: gate.error }));
    const threadId = DIRECT_CHAT_HANDOFF_PATH.exec(ctx.url.pathname)?.[1] ?? "";
    let thread = host.getThreadRecord(gate.who.name, threadId);
    if (thread === null || !canReachThread(gate.who.name, thread)) {
      return respond(ctx.response, 404, "application/json", JSON.stringify({ ok: false, error: "Chat thread not found." }));
    }
    const move = ctx.posted.get("macMove");
    if (move === "held" || move === "start") {
      // Only in the app on the Mac the files arrived at: not from another computer, a phone or the paired Mac.
      const owner = gate.who.name, repo = thread.repo;
      const here = () => {
        const access = admit(ctx, "direct-chat-manage"), current = host.getThreadRecord(owner, threadId);
        return access.ok && access.who.name === owner && runtime.fromThisComputer(ctx.request) && ctx.url.pathname.startsWith("/engine/")
          && current !== null && current.repo === repo && canReachThread(owner, current) && managedRepos().includes(repo);
      };
      ctx.response.setHeader("Cache-Control", "no-store");
      try {
        if (!here()) throw new MoveError("Review these files in Toolroll on the Mac this chat was moved to.");
        if (move === "held") return respond(ctx.response, 200, "application/json", JSON.stringify(host.reviewHeldMove(owner, threadId)));
        const started = await host.startHeldMove({ owner, threadId, digest: ctx.posted.get("digest") ?? "", stillAllowed: here });
        if (!started.ok) throw new MoveError(started.error);
        return respond(ctx.response, 200, "application/json", JSON.stringify({ started: true }));
      } catch (error) {
        return respond(ctx.response, 409, "application/json", JSON.stringify({ error: error instanceof MoveError ? error.message : "Couldn’t read the files that arrived with this chat." }));
      }
    }
    if (move !== null) {
      const owner = gate.who.name, repo = thread.repo, destination = ctx.posted.get("destination") ?? "";
      const validate = () => {
        const access = admit(ctx, "direct-chat-manage"), current = host.getThreadRecord(owner, threadId);
        if (!access.ok || access.who.name !== owner || !runtime.fromThisComputer(ctx.request) ||
            !ctx.posted.get("receiver") || ctx.posted.get("receiver") === store.workspaceIdentity().id ||
            !ctx.url.pathname.startsWith("/engine/") || !/^[0-9a-f]{64}$/.test(destination) ||
            !current || current.repo !== repo || !canReachThread(owner, current) || !managedRepos().includes(repo))
          throw new MoveError("Reopen this chat on the sending Mac.");
        const terminal = deps.sessionViewOf?.(owner, threadId);
        if (terminal?.open || terminal?.switchingToTerminal || terminal?.pendingPrompt)
          throw new MoveError("Close the terminal and answer any waiting question first.");
      };
      ctx.response.setHeader("Cache-Control", "no-store");
      try {
        validate();
        if (move === "preview") {
          const { move: packet, digest, files, sealed } = host.previewMove(owner, threadId, destination);
          return respond(ctx.response, 200, "application/json", JSON.stringify({ digest, snapshot: moveDigest(JSON.stringify(packet)), files, sealed, base: packet.base,
            project: packet.project, provider: packet.provider, model: packet.model, commits: packet.commits.length, turns: packet.turns.length }));
        }
        if (move !== "seal") throw new MoveError("Choose a move action.");
        const data = host.sealMove(owner, threadId, destination, ctx.posted.get("digest") ?? "", validate);
        return respond(ctx.response, 200, "application/json", JSON.stringify({ data }));
      } catch (error) {
        return respond(ctx.response, 409, "application/json", JSON.stringify({ error: error instanceof MoveError ? error.message : "Couldn’t verify the chat and Git changes." }));
      }
    }
    const toAgentRaw = (ctx.posted.get("toAgent") ?? ctx.posted.get("provider") ?? "").trim().toLowerCase();
    if (!isDirectChatProvider(toAgentRaw)) {
      return respond(ctx.response, 400, "application/json", JSON.stringify({ ok: false, error: directChatChoiceWords(runtime.localAgents, toAgentRaw, chatFacts(thread.repo)) }));
    }
    if (host.isOnlyCustodyOpen(threadId)) {
      await host.waitForSettlingCustody(threadId);
      gate = admit(ctx, "direct-chat-manage");
      if (!gate.ok) return respond(ctx.response, gate.status, "application/json", JSON.stringify({ ok: false, error: gate.error }));
      thread = host.getThreadRecord(gate.who.name, threadId);
      if (thread === null || !canReachThread(gate.who.name, thread)) {
        return respond(ctx.response, 404, "application/json", JSON.stringify({ ok: false, error: "Chat thread not found." }));
      }
    }
    const toModel = ctx.posted.get("toModel") ?? ctx.posted.get("model") ?? undefined;
    const effort = ctx.posted.has("effort") ? (ctx.posted.get("effort") ?? "") : undefined;
    const note = ctx.posted.get("note") ?? undefined;
    const res = host.handoffThread({
      owner: gate.who.name,
      threadId,
      toAgent: toAgentRaw,
      ...(toModel !== undefined ? { toModel } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(note !== undefined ? { note } : {}),
    });
    if (!res.ok) return respond(ctx.response, res.status, "application/json", JSON.stringify({ ok: false, error: res.error }));
    return respond(ctx.response, 200, "application/json", JSON.stringify({
      ok: true,
      threadId,
      fromAgent: res.fromAgent,
      toAgent: res.toAgent,
      toModel: res.toModel,
      branch: res.thread.branch,
      relayChain: res.relayChain,
      brief: res.brief,
      briefSummary: res.briefSummary,
    }));
  }

  /** POST /api|engine/direct-chats/:id/{rewind,fork}: the handoff route's admission (owner cookie session, admit, thread owner). */
  async function rewindOrFork(ctx: HandlerContext): Promise<void> {
    const json = (status: number, body: unknown) => respond(ctx.response, status, "application/json", JSON.stringify(body));
    const gate = admit(ctx, "direct-chat-manage");
    if (!gate.ok) return json(gate.status, { ok: false, error: gate.error });
    const match = DIRECT_CHAT_REWIND_PATH.exec(ctx.url.pathname), threadId = match?.[1] ?? "", action = match?.[2];
    const thread = host.getThreadRecord(gate.who.name, threadId);
    if (thread === null || !canReachThread(gate.who.name, thread)) return json(404, { ok: false, error: "Chat thread not found." });
    const turnId = (ctx.posted.get("turnId") ?? ctx.posted.get("turn") ?? "").trim().toLowerCase();
    if (action === "fork") {
      const res = await host.forkThread({ owner: gate.who.name, threadId, turnId });
      return res.ok ? json(200, { ok: true, threadId: res.thread.id, said: res.said }) : json(res.status, { ok: false, error: res.error });
    }
    const res = host.rewindThread({ owner: gate.who.name, threadId, turnId, mode: (ctx.posted.get("mode") ?? "").trim() });
    return res.ok ? json(200, { ok: true, said: res.said, removedTurns: res.removedTurns, restoredFiles: res.restoredFiles }) : json(res.status, { ok: false, error: res.error });
  }

  async function remove(ctx: HandlerContext): Promise<void> {
    mutateJsonThread(ctx, "direct-chat-manage", a => {
      const res = host.deleteThread({ owner: a.who.name, threadId: a.threadId, discardChanges: ctx.posted.get("discard") === "1" || ctx.posted.get("discard") === "true", keepClone: ctx.posted.get("keepBranch") === "1" || ctx.posted.get("keepBranch") === "true" });
      return res.ok ? { ok: true, said: "Chat removed." } : res;
    });
  }

  async function artifact(ctx: HandlerContext): Promise<void> {
    const a = admitJsonThread(ctx, null, "refusal", { notFoundError: "Artifact not found.", pattern: ARTIFACT_PATH });
    if (!a) return;
    const loaded = host.getArtifact(a.who.name, a.threadId, a.match?.[2] ?? "");
    if (loaded === null) return checked(ctx, 404, "refusal", { error: "Artifact not found." });
    ctx.response.writeHead(200, { ...imageContentHeaders(loaded.row), "content-length": String(loaded.bytes.length) });
    ctx.response.end(loaded.bytes);
  }

  async function attach(ctx: HandlerContext): Promise<void> {
    const a = admitJsonThread(ctx, "direct-chat-send", "directChatAttached");
    if (!a) return;
    const dataBase64 = ctx.posted.get("dataBase64") ?? "";
    if (dataBase64.trim() === "") return checked(ctx, 400, "directChatAttached", { ok: false, error: "Missing attachment payload." } satisfies DirectChatAttached);
    let bytes: Buffer;
    try { bytes = Buffer.from(dataBase64, "base64"); } catch { return checked(ctx, 400, "directChatAttached", { ok: false, error: "Invalid base64 attachment payload." } satisfies DirectChatAttached); }
    const saved = host.attachFile({ owner: a.who.name, threadId: a.threadId, filename: ctx.posted.get("filename") ?? "attachment", mimeType: ctx.posted.get("mimeType") ?? undefined, bytes });
    if (!saved.ok) return checked(ctx, saved.status, "directChatAttached", { ok: false, error: saved.error } satisfies DirectChatAttached);
    return checked(ctx, 200, "directChatAttached", { ok: true, artifact: toArtifactView(saved.artifact), cloneRelativePath: saved.cloneRelativePath } satisfies DirectChatAttached);
  }

  async function applyMain(ctx: HandlerContext): Promise<void> { await mutateJsonThreadAfterCustodyWait(ctx, "direct-chat-manage", a => host.applyMainEdits(a.who.name, a.threadId)); }
  async function repair(ctx: HandlerContext): Promise<void> { await mutateJsonThreadAfterCustodyWait(ctx, "direct-chat-manage", a => host.repairCloneGit(a.who.name, a.threadId)); }

  async function shipPreview(ctx: HandlerContext): Promise<void> {
    const a = admitJsonThread(ctx, "read", "refusal");
    if (!a) return;
    const modeParam = ctx.posted.get("mode") ?? ctx.url.searchParams.get("mode");
    const mode: DirectChatShipMode | undefined = modeParam === "ship" || modeParam === "keep-branch" ? modeParam : undefined;
    const res = previewDirectChatShip(store, { stateRoot: host.stateRoot, owner: a.who.name, threadId: a.threadId, mode, title: ctx.posted.get("title") ?? ctx.url.searchParams.get("title") ?? undefined, goal: ctx.posted.get("goal") ?? ctx.url.searchParams.get("goal") ?? undefined });
    if (!res.ok) return checked(ctx, res.status, "refusal", { error: res.error });
    const { preview: p } = res;
    return checked(ctx, 200, "directChatShipPreview", {
      version: ENGINE_API_VERSION, threadId: p.threadId, mode: p.mode, canAutoMerge: p.canAutoMerge, autoMergeReason: p.autoMergeReason,
      termsDigest: p.termsDigest, title: p.title, goal: p.goal, baseSha: p.baseSha, branch: p.branch, changedFiles: p.changedFiles,
      checkCommand: p.checkCommand, githubRepo: p.githubRepo, githubBase: p.githubBase, mergeSummary: p.mergeSummary,
    } satisfies DirectChatShipPreviewRead);
  }

  async function ship(ctx: HandlerContext): Promise<void> {
    const a = admitJsonThread(ctx, "direct-chat-ship", "directChatShipped");
    if (!a) return;
    const modeRaw = ctx.posted.get("mode") ?? "keep-branch", termsDigest = ctx.posted.get("termsDigest") ?? "";
    if (modeRaw !== "ship" && modeRaw !== "keep-branch") return checked(ctx, 400, "directChatShipped", { ok: false, error: "Choose ship or keep-branch." } satisfies DirectChatShipped);
    if (!HEX32.test(termsDigest)) return checked(ctx, 400, "directChatShipped", { ok: false, error: "Missing Ship terms digest." } satisfies DirectChatShipped);
    const localOwner = a.who.authority === "local-owner" && a.who.session.localGeneration !== null ? { localGeneration: a.who.session.localGeneration } : null;
    const res = executeDirectChatShip(store, { stateRoot: host.stateRoot, owner: a.who.name, threadId: a.threadId, mode: modeRaw, termsDigest, title: ctx.posted.get("title") ?? undefined, goal: ctx.posted.get("goal") ?? undefined, password: ctx.posted.get("password") ?? undefined, localOwner });
    if (!res.ok) return checked(ctx, res.status, "directChatShipped", { ok: false, error: res.error, ...(res.code ? { code: res.code } : {}) } satisfies DirectChatShipped);
    host.refreshDiffCache(a.thread);
    deps.bus.publish({ revision: `dc:${a.threadId}:ship:${Date.now()}` });
    const said = res.ship.mode === "keep-branch" ? `Saved branch ${res.ship.branch} (${res.ship.candidateSha.slice(0, 8)}).` : `Shipped snapshot ${res.ship.candidateSha.slice(0, 8)} — verifying checks before auto-merge.`;
    return checked(ctx, 200, "directChatShipped", { ok: true, ship: toShipSummary(res.ship), said } satisfies DirectChatShipped);
  }

  async function shipCancel(ctx: HandlerContext): Promise<void> {
    mutateJsonThread(ctx, "direct-chat-manage", a => {
      const res = cancelDirectChatShip(store, { owner: a.who.name, threadId: a.threadId, shipId: ctx.posted.get("shipId") ?? "" });
      if (!res.ok) return res;
      deps.bus.publish({ revision: `dc:${a.threadId}:ship-cancel:${Date.now()}` });
      return { ok: true, said: "Auto-merge cancelled." };
    });
  }

  async function pageList(ctx: HandlerContext): Promise<void> {
    const gate = admit(ctx, null);
    if (!gate.ok) return pageRefusal(ctx, gate.status, gate.error);
    const threads = host.listThreads(gate.who.name, null).filter(t => canReachThread(gate.who.name, t));
    const ceiling = liveCeiling();
    const projects = managedRepos()
      .filter(repo => rowVisible(ceiling, repo) && store.accountCanAccess(gate.who.name, repo))
      .map(repo => ({ path: repo, name: projectName(repo) }));
    const project = ctx.url.searchParams.get("project");
    const repo = project === null ? projects[0]?.path ?? null : resolveAdmittedRepo(gate.who.name, project);
    projects.sort((a, b) => a.path === repo ? -1 : b.path === repo ? 1 : 0);
    const models = chatModels(store, repo).map(m => ({
      provider: m.provider,
      id: m.id,
      label: m.label,
      efforts: m.efforts,
      defaultEffort: m.defaultEffort,
    }));
    return runtime.sendScreen(ctx.response, 200, {
      title: "Direct Chats",
      body: html``,
      chrome: runtime.chromeFor(null, "tasks"),
      workspace: {
        view: {
          kind: "direct-chats-list",
          problem: null,
          projects,
          models,
          agents: directChatAgentsOf(runtime.localAgents, chatFacts(repo)),
          requestId: randomBytes(16).toString("hex"),
          threads: threads.map(t => {
            const sessionView = deps.sessionViewOf?.(gate.who.name, t.id) ?? null;
            return {
              id: t.id,
              title: t.title || "Direct Chat",
              project: t.project,
              provider: t.provider,
              providerLabel: directChatProviderLabel(t.provider),
              running: t.running,
              statusLabel: t.lastStatus === null ? null : STATUS_WORDS[t.lastStatus] ?? t.lastStatus,
              changedFilesCount: t.changedFilesCount,
              ...(sessionView === null ? {} : { sessionView }),
            };
          }),
        },
      },
    });
  }

  async function pageDetail(ctx: HandlerContext): Promise<void> {
    const gate = admit(ctx, null);
    if (!gate.ok) return pageRefusal(ctx, gate.status, gate.error);
    const found = host.getThread(gate.who.name, PAGE_PATH.exec(ctx.url.pathname)?.[1] ?? "");
    if (found === null || !canReachThread(gate.who.name, found.thread)) return pageRefusal(ctx, 404, "That Direct Chat isn't here.");
    const { thread, turns, attachments, diff, running, queuedSwitch, queuedFollowUp } = found;
    const localItem = await localItemFor(store, thread, turns.at(-1)?.id, runtime.clock(), stateRoot);
    if (!admit(ctx, null).ok || !canReachThread(gate.who.name, thread)) return pageRefusal(ctx, 403, "Your access changed. Sign in again.");
    const timelineOf = (turn: unknown): Array<{ kind: "text"; text: string } | { kind: "tool"; id: string }> | undefined => {
      if (turn === null || typeof turn !== "object" || !("timeline" in turn)) return undefined;
      const raw = (turn as { timeline?: unknown }).timeline;
      if (!Array.isArray(raw)) return undefined;
      const out: Array<{ kind: "text"; text: string } | { kind: "tool"; id: string }> = [];
      for (const item of raw) {
        if (item === null || typeof item !== "object") continue;
        const entry = item as Record<string, unknown>;
        if (entry["kind"] === "text" && typeof entry["text"] === "string") out.push({ kind: "text", text: entry["text"] });
        else if (entry["kind"] === "tool" && typeof entry["id"] === "string") out.push({ kind: "tool", id: entry["id"] });
      }
      return out.length > 0 ? out : undefined;
    };
    const providerLabel = directChatProviderLabel(thread.provider);
    const turnProviders: DirectChatProvider[] = Array.from({ length: turns.length }, () => thread.provider);
    let cursorProvider: DirectChatProvider = thread.provider;
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      turnProviders[i] = cursorProvider;
      const from = turns[i]?.switchedFromProvider ?? null;
      if (from !== null) cursorProvider = from;
    }
    const models = chatModels(store, thread.repo).map(m => ({
      provider: m.provider,
      id: m.id,
      label: m.label,
      efforts: m.efforts,
      defaultEffort: m.defaultEffort,
    }));
    const truncated = diff.diffText.length > DIFF_SHOWN;
    const diffText = truncated ? diff.diffText.slice(0, DIFF_SHOWN) : diff.diffText;
    const ships = listDirectChatShips(store, thread.id).map(one => {
      let mergeCommand: string | null = null;
      let unsafeFolderNote: string | null = null;
      if (one.mode === "keep-branch" && one.state === "kept" && /^[0-9a-f]{40}$/.test(one.candidateSha)) {
        const cmd = gitCommand(one.repo, ["merge", "--ff-only", one.candidateSha]);
        if (cmd === null) unsafeFolderNote = UNSAFE_FOLDER(`git merge --ff-only ${one.candidateSha}`);
        else mergeCommand = cmd;
      }
      return { mode: one.mode, branch: one.branch, state: one.state, taskId: one.taskId, mergeCommand, unsafeFolderNote };
    });
    return runtime.sendScreen(ctx.response, 200, {
      title: thread.title || "Direct Chat",
      body: html``,
      chrome: runtime.chromeFor(thread.repo, "tasks"),
      workspace: {
        view: {
          kind: "direct-chat-detail",
          guardrails: guardrails(store, thread, providerLabel),
          usage: thread.usage,
          id: thread.id,
          title: thread.title || "Direct Chat",
          project: thread.project,
          provider: thread.provider,
          pickerProvider: directChatPickerProvider(thread.provider),
          providerLabel,
          modelId: thread.modelId ?? "",
          effort: thread.effort,
          models,
          agents: directChatAgentsOf(runtime.localAgents, chatFacts(thread.repo)),
          attachments: attachments.map(toArtifactView),
          slashCommands: commandsFor(thread).slashCommands,
          queuedSwitch: queuedSwitch ? { provider: queuedSwitch.provider, pickerProvider: directChatPickerProvider(queuedSwitch.provider), providerLabel: directChatProviderLabel(queuedSwitch.provider), modelId: queuedSwitch.modelId, effort: queuedSwitch.effort, ...(queuedSwitch.held ? { held: queuedSwitch.held } : {}) } : null,
          queuedFollowUp: queuedFollowUp ? { requestId: queuedFollowUp.requestId, prompt: queuedFollowUp.prompt, queuedAt: queuedFollowUp.queuedAt, held: queuedFollowUp.held ?? null } : null,
          sessionView: deps.sessionViewOf?.(gate.who.name, thread.id) ?? null,
          arrived: host.arrived(thread.id),
          running,
          isLegacy: thread.isLegacy,
          turns: turns.map((t, i) => {
            const timeline = timelineOf(t);
            const turnProvider = turnProviders[i] ?? thread.provider;
            return {
              ...secretView(store, thread, t.id, runtime.clock(), localItem),
              id: t.id,
              status: t.status,
              statusLabel: STATUS_WORDS[t.status] ?? t.status,
              requestId: t.requestId,
              userPrompt: t.userPrompt,
              assistantText: t.assistantText,
              searches: t.tools.filter(one => one.name === WEB_SEARCH_TOOL_LABEL).map(one => toolActivity(one.name, one.detail)).slice(0, 20),
              tools: t.tools,
              ...(timeline !== undefined ? { timeline } : {}),
              artifacts: t.artifacts.map(toArtifactView),
              liveActivity: t.status === "running" ? (host.progressOf(t.id)?.activity ?? null) : null,
              createdAt: t.createdAt,
              finishedAt: t.finishedAt,
              errorText: t.errorText,
              ...(t.failedPatch ? { failedPatch: t.failedPatch } : {}),
              provider: turnProvider,
              providerLabel: directChatProviderLabel(turnProvider),
              switchedFromProvider: t.switchedFromProvider,
              switchedFromLabel: t.switchedFromProvider ? directChatProviderLabel(t.switchedFromProvider) : null,
            };
          }),
          diff: { unread: diff.unread === true, changedFiles: diff.changedFiles, diffText, truncated },
          ships,
          reviewAgain: ctx.url.searchParams.get("review") === "again" && !running && diff.changedFiles.length > 0,
          requestId: randomBytes(16).toString("hex"),
        },
      },
    });
  }

  async function pageReply(ctx: HandlerContext): Promise<void> {
    const a = admitPageThread(ctx, "direct-chat-send");
    if (!a) return;
    // Given back in a text field, an empty first line stays only when it ends with LF.
    const prompt = plainLines(ctx.posted.get("prompt") ?? ""), request = ctx.posted.get("request") ?? "";
    if (prompt.trim() === "") return pageRefusal(ctx, 400, "Write a reply first. Nothing was sent.");
    const res = await host.sendMessage({ owner: a.who.name, threadId: a.threadId, requestId: request, prompt, by: "person", typed: { ...typedBy(ctx), asks: true } });
    // This form works without the page's script, so the choice comes on a page of its own. The words go back to the person who sent them, and nowhere else.
    if (!res.ok && res.pastedSecret) return pageRefusal(ctx, res.status, res.error.replace(/\.$/, "") + ", so it wasn’t sent. Take it out to send the rest, or open the chat and type /secret to add it.", { thread: a.threadId, text: prompt, request, sendAnyway: res.pastedSecret.sendAnyway });
    if (!res.ok) return pageRefusal(ctx, res.status, res.error);
    return redirect(ctx.response, res.slashCommand?.reviewPath ?? `/direct-chats/${a.threadId}`);
  }

  async function pageShipReview(ctx: HandlerContext): Promise<void> {
    const a = admitPageThread(ctx, "read");
    if (!a) return;
    const modeParam = ctx.posted.get("mode");
    const mode: DirectChatShipMode | undefined = modeParam === "ship" || modeParam === "keep-branch" ? modeParam : undefined;
    const res = previewDirectChatShip(store, { stateRoot: host.stateRoot, owner: a.who.name, threadId: a.threadId, mode, title: undefined, goal: undefined });
    if (!res.ok) return pageRefusal(ctx, res.status, res.error);
    const p = res.preview, local = a.who.authority === "local-owner";
    return runtime.sendScreen(ctx.response, 200, {
      title: "Ship",
      body: html``,
      chrome: runtime.chromeFor(a.thread.repo, "tasks"),
      sensitive: !local,
      workspace: {
        view: {
          kind: "direct-chat-ship",
          threadId: a.threadId,
          title: p.title,
          mode: p.mode,
          branch: p.branch,
          changedFiles: p.changedFiles,
          checkCommand: p.checkCommand,
          mergeSummary: p.mergeSummary,
          autoMergeReason: p.autoMergeReason,
          termsDigest: p.termsDigest,
          goal: p.goal,
          localOwner: local,
        },
      },
    });
  }

  async function pageShipReviewAgain(ctx: HandlerContext): Promise<void> {
    const gate = admit(ctx, null);
    if (!gate.ok) return pageRefusal(ctx, gate.status, gate.error);
    return redirect(ctx.response, `/direct-chats/${PAGE_PATH.exec(ctx.url.pathname)?.[1] ?? ""}?review=again`);
  }
  async function pageShipDone(ctx: HandlerContext): Promise<void> {
    const gate = admit(ctx, null);
    if (!gate.ok) return pageRefusal(ctx, gate.status, gate.error);
    return redirect(ctx.response, `/direct-chats/${PAGE_PATH.exec(ctx.url.pathname)?.[1] ?? ""}`);
  }

  async function pageShip(ctx: HandlerContext): Promise<void> {
    const a = admitPageThread(ctx, "direct-chat-ship");
    if (!a) return;
    const mode = ctx.posted.get("mode") ?? "", termsDigest = ctx.posted.get("termsDigest") ?? "";
    if ((mode !== "ship" && mode !== "keep-branch") || !HEX32.test(termsDigest)) return pageRefusal(ctx, 400, "That Ship isn't the one on screen. Review it again.");
    const localOwner = a.who.authority === "local-owner" && a.who.session.localGeneration !== null ? { localGeneration: a.who.session.localGeneration } : null;
    const res = executeDirectChatShip(store, { stateRoot: host.stateRoot, owner: a.who.name, threadId: a.threadId, mode, termsDigest,
      title: ctx.posted.get("title") ?? undefined, goal: ctx.posted.get("goal") ?? undefined, password: ctx.posted.get("password") ?? undefined, localOwner });
    if (!res.ok) return pageRefusal(ctx, res.status, res.error);
    host.refreshDiffCache(a.thread);
    deps.bus.publish({ revision: `dc:${a.threadId}:ship:${Date.now()}` });
    return redirect(ctx.response, `/direct-chats/${a.threadId}`);
  }

  /** Search ("/search"): may this request read this person's Direct Chats, and which repos? The same admission as the
   * Direct Chat pages, and the same ceiling and account checks per chat. Null when Direct Chat refuses it. */
  function searchScope(ctx: HandlerContext): { owner: string; reachable: (repo: string) => boolean } | null {
    const gate = admit(ctx, null);
    if (!gate.ok) return null;
    const owner = gate.who.name, ceiling = liveCeiling();
    return { owner, reachable: repo => rowVisible(ceiling, repo) && store.accountCanAccess(owner, repo) };
  }

  return {
    host,
    searchScope,
    registrations: handlersOf("tasks", {
      "direct-chat.page-list": pageList, "direct-chat.page": pageDetail, "direct-chat.page-ship-review": pageShipReview,
      "direct-chat.page-ship": pageShip, "direct-chat.page-ship-review-again": pageShipReviewAgain, "direct-chat.page-ship-done": pageShipDone,
      "direct-chat.page-reply": pageReply, "direct-chat.list": list, "direct-chat.detail": detail, "direct-chat.start": start,
      "direct-chat.steps": steps, "direct-chat.step": ctx => turboMutation(ctx), "direct-chat.turbo": ctx => turboMutation(ctx),
      "direct-chat.send": send, "direct-chat.secret-choices": choices, "direct-chat.queue": queue, "direct-chat.stop": stop, "direct-chat.model": switchModel, "direct-chat.delete": remove,
      "direct-chat.artifact": artifact, "direct-chat.attach": attach, "direct-chat.apply-main": applyMain,
      "direct-chat.repair": repair, "direct-chat.ship-preview": shipPreview, "direct-chat.ship": ship, "direct-chat.ship-cancel": shipCancel,
      "api.direct-chats.handoff": ctx => handoff(ctx), "engine.direct-chats.handoff": ctx => handoff(ctx),
      "api.direct-chats.rewind": ctx => rewindOrFork(ctx), "engine.direct-chats.rewind": ctx => rewindOrFork(ctx),
      "api.direct-chats.fork": ctx => rewindOrFork(ctx), "engine.direct-chats.fork": ctx => rewindOrFork(ctx),
    }),
    close(): void { host.close(); },
  };
}
