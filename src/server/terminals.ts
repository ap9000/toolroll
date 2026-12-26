import { themeAttribute, themeHead } from "./bare-document.js";
/**
 * Live terminals over the console (docs/plans/live-terminal.md): the Live page, its state, start/close/remove, and the
 * WebSocket a page attaches with.
 *
 * A terminal is shell-equivalent on this computer, so every road is the coding workspace's: a browser sign-in of an
 * installation-wide operator (codingActorAllowed), a project the coding workspace admits, and a fresh password to
 * start one. The socket is not a route-table row (an upgrade never reaches the request handler); it re-checks
 * everything the console's request path checks, and more, BEFORE the upgrade is accepted:
 *
 *   host allowlisted → HTTPS or a private path (this computer, the tailnet) → Origin exactly this page's own origin →
 *   no token or Authorization → cookie session, re-proved against the database → operator of the same generation →
 *   the terminal is theirs and its project still admitted → a viewer slot free.
 *
 * While open, the same proof runs before every input frame, before output once it is a second old, every 5 s, and at
 * once on every database change (the live bus); a failure closes the socket with 4401.
 *
 * Solo-workbench T4 (take over): a local owner's session — the terminal workbench's, or the laptop owner's browser —
 * is an operator here only while the install is solo and its local sign-in still stands (local mode on at the session's
 * generation, its owner and account unchanged, its saved session held), read again at every proof above. It reaches
 * only terminals a local owner's session of the same local generation started, never a full session's. Its start is the
 * route table's `take-over` act, proved by the local owner's own prover (scope.ts); right before the program starts,
 * solo and the local sign-in are read again. A take-over names a task and a build, never a project or a folder: the
 * project and the commit come from Toolroll's own record of that build.
 */
import { randomBytes } from "node:crypto";
import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { KEY_PROTOCOL, TERMINAL_EPOCH } from "./mutation-key.js";
import { WebSocketServer, type WebSocket } from "ws";
import { readForm, CONSOLE_FORMS } from "../contracts/console-api.js";
import { browserAssetPath } from "../browser-shell.js";
import { html, htmlString } from "../html.js";
import { openTerminalLedger } from "../terminal-catalog.js";
import { loadPtySpawn, MAX_FRAME_BYTES, TerminalHost, MAX_VIEWERS, parseTerminalFrame, TERMINAL_PROGRAMS, TerminalError, type TerminalProgram, type TerminalSummary, type TerminalViewer } from "../live-terminal.js";
import type { LiveBus } from "../live-bus.js";
import { logEvent } from "../log.js";
import { sessionStandsIn } from "../install-mode.js";
import { fastOwnerMay, ownerMode } from "../owner-mode.js";
import { localOwnerStandsNow } from "../local-owner.js";
import { terminalAdmission } from "./terminal-admission.js";
import { failedAttemptSentence } from "../needs-you.js";
import { checkEngineResponse, type EngineResponseName } from "../contracts/engine-api.js";
import { projectName } from "../project.js";
import { effectiveSkillsForRepo } from "../project-skills.js";
import { transportOf, type Transport } from "../public-access.js";
import { agentSaidOf, type Run, type Store, type TaskFamily } from "../store.js";
import { agentSetupOf } from "../agent-detect.js";
import { givenRepos } from "../status-probe.js";
import { startAgentPty } from "../agent-pty.js";
import type { ServeOptions } from "./http.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";
import type { Who } from "./session.js";
import { remoteAllows, reproveRemote, type Principal } from "../operate-remote.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest } from "../terminal-connection.js";
import type { DirectChatHost } from "../agent-thread/direct-host.js";
import type { PlanLoginProof } from "../agent-thread/chat-credential.js";
import { SessionViewCoordinator } from "../session-view.js";

const TERMINAL_ID = /^\/term\/([a-f0-9]{32})(?:\/(socket|close|remove))?$/;
const HEX32 = /^[0-9a-f]{32}$/;
/** A viewer this far behind is dropped; its page reconnects and replays the scrollback. */
const BEHIND_BYTES = 4 * 1024 * 1024;
/** Typed input per socket: a burst of this many bytes, refilled at this many a second. */
const INPUT_BURST = 256 * 1024;
const INPUT_PER_SECOND = 256 * 1024;
const REPROVE_MS = 1_000;
const SWEEP_MS = 5_000;

export type TerminalDeps = {
  host: TerminalHost | null;
  /** Why there is no host (no pty library on this install), in words. */
  problem: string | null;
  bus: LiveBus;
  allowedHost: (host: string | undefined) => boolean;
  /** serve.ts's: the source a loopback proxy forwarded for (`fwd:<hop>`), else the peer. */
  forwardedSourceOf: (request: IncomingMessage) => string;
  publicOrigin: URL | null;
  /** The console's server: its upgrade event is answered here. */
  server: Server;
  /** The environment an agent's own sign-in or install is resolved and started from (default this process's). */
  agentEnv?: () => NodeJS.ProcessEnv;
  /** Optional Direct Chat host getter for one-session two-view terminals (`POST /term/start` with `thread`, `GET /term/state?thread=`). */
  directChatHost?: () => DirectChatHost | null;
  /** Optional pre-wired SessionViewCoordinator (otherwise created lazily when directChatHost is supplied). */
  sessionViews?: SessionViewCoordinator;
  /** Test seam: stand-in Claude binary locator (from directChatSeams.locateBinary). */
  locateClaude?: () => string | null;
  /** Test seam: plan-login proof override (from directChatSeams.planLogin). */
  planLogin?: PlanLoginProof;
};

/** The console's terminal host: on a machine that runs agents, when this install has a pty library; else why not. */
export function terminalHostFor(store: Store, options: Pick<ServeOptions, "terminalHost" | "localRunner">): { host: TerminalHost | null; problem: string | null } {
  if (options.terminalHost !== undefined) return { host: options.terminalHost, problem: options.terminalHost === null ? "Terminals are off on this console." : null };
  const database = store.isDemo() ? null : store.databaseFile();
  if (options.localRunner === undefined || database === null || database === "") return { host: null, problem: "Terminals run on the computer that runs your agents. Open Toolroll there." };
  const spawn = loadPtySpawn();
  if (spawn === null) return { host: null, problem: "This install has no terminal support (the optional @lydell/node-pty package didn't load). Reinstall Toolroll to add it." };
  const ledger = openTerminalLedger(store.raw());
  // A take-over's PATH leaves out every folder a build may write: the projects Toolroll knows and its own state folder
  // (build worktrees, live copies, evidence); the console's own projects are added once its runtime exists
  // (createTerminalHandlers).
  const buildWritable = () => [dirname(database), ...store.knownRepos()];
  const skillsForRepo = (repo: string) => effectiveSkillsForRepo(store, repo);
  return { host: new TerminalHost({ spawn, databaseFile: database, worktreeRoot: join(dirname(database), "live-worktrees"), buildWritable, skillsForRepo, ...(ledger === null ? {} : { ledger }) }), problem: null };
}

type Operator = Who & { via: "cookie" };

export function createTerminalHandlers(runtime: ServerRuntime, deps: TerminalDeps) {
  const { store, codingActorAllowed } = runtime;
  const { startProof, fastStart, operatorAllowed, projectAllowed, ownedBy, takeOverOf } = terminalAdmission(runtime);
  let ownedSessionViews: SessionViewCoordinator | null = null;
  const sessionViewsOf = (): SessionViewCoordinator | null => {
    if (deps.sessionViews !== undefined) return deps.sessionViews;
    if (ownedSessionViews !== null) return ownedSessionViews;
    const directHost = deps.directChatHost?.() ?? null;
    if (directHost === null) return null;
    ownedSessionViews = new SessionViewCoordinator({
      store,
      directHost,
      terminalHost: deps.host,
      evidenceRoot: runtime.evidenceRoot ?? null,
      now: runtime.clock,
      ...(deps.agentEnv === undefined ? {} : { env: deps.agentEnv }),
      ...(deps.locateClaude === undefined ? {} : { locateClaude: deps.locateClaude }),
      ...(deps.planLogin === undefined ? {} : { planLogin: deps.planLogin }),
      onChanged: threadId => deps.bus.publish({ revision: `dc:${threadId}:sv:${Date.now()}` }),
    });
    return ownedSessionViews;
  };
  /** True only when this Direct Chat thread still exists, is owned by `owner`, and is not archived. */
  const chatThreadAlive = (owner: string, threadId: string): boolean => {
    if (!HEX32.test(threadId) || store.isClosed) return false;
    try {
      return store.handle
        .prepare("SELECT id FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL")
        .get(threadId, owner) !== undefined;
    } catch { return false; }
  };
  const transportOfRequest = (request: IncomingMessage): Transport => transportOf({ peer: request.socket.remoteAddress, joinSource: deps.forwardedSourceOf(request),
    forwardedProto: request.headers["x-forwarded-proto"], forwarded: request.headers["forwarded"] });
  const sockets = new Set<WebSocket>();
  // Easy-start C2: a page offers `toolroll` and, on a protected loopback install, `toolroll.key.<key>`; only `toolroll` is
  // ever selected, so the key is never echoed.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false,
    handleProtocols: protocols => protocols.has(KEY_PROTOCOL) ? KEY_PROTOCOL : false });

  /** A local owner's session that still stands now (local mode on at its generation, its owner and account unchanged,
   * its saved session held) on an install that is solo now; both read at every call. */
  const localOwnerNow = (who: Operator): boolean => {
    const hash = runtime.sessions.hashOf(who.session);
    return who.session.localGeneration !== null && hash !== null && ownerMode(store, runtime.clock()) === "fast"
      && localOwnerStandsNow(store, { account: who.name, localGeneration: who.session.localGeneration, accountGeneration: who.session.generation,
        transport: "browser", act: "take-over", sessionHash: hash, request: null });
  };
  /** An operator signed in with a browser, of the generation they signed in with; else null. Easy-start C1 kept a local
   * owner's session out entirely; T4 admits one only while the install is solo and its local sign-in stands. */
  const operatorOf = (who: Who | null): Operator | null => {
    if (who?.via !== "cookie" || who.role !== "approver" || !operatorAllowed(who.name, who.session.generation)) return null;
    if (who.authority === "full") return who;
    return who.authority === "local-owner" && localOwnerNow(who) ? who : null;
  };
  /** The terminal is this session's kind of owner's: the same account and generation, and the same local generation (a
   * full session's terminal has none), so a local owner and a full session never reach each other's. */
  const owned = (who: Operator, terminal: TerminalSummary | null): terminal is TerminalSummary =>
    ownedBy(who.name, who.session.generation, who.authority === "full" ? null : who.session.localGeneration, terminal);
  /** A terminal this person may reach now: theirs, and its project still admitted (an agent's own sign-in or install
   * has no project: being theirs is the whole rule; a Direct Chat terminal also requires its thread to still stand). */
  const reachable = (who: Operator, terminal: TerminalSummary | null, request: IncomingMessage): terminal is TerminalSummary =>
    owned(who, terminal)
    && (terminal.agent !== null ? workbenchNow(request, who) : projectAllowed(who.name, terminal.repo))
    && (terminal.threadId === null || chatThreadAlive(who.name, terminal.threadId));
  /**
   * An agent's own sign-in or install is the terminal workbench's alone (the person at this computer in their own
   * terminal): the session the workbench redeemed (its key epoch `terminal:<this console start>`, written only by the
   * terminal link's redemption, mutation-key.ts issueForClient), a local owner's, on a solo install, over a direct
   * loopback request with no proxy header. Every fact is the server's own; no header a client sends decides it. Read at
   * the start, right before the spawn, at the socket's upgrade and at every re-proof.
   */
  /** The terminal workbench's own session, on this console start: its cached copy AND its saved row carry this start's
   * terminal epoch (the saved row read now, so a session another process re-keyed or ended stops here too). */
  const workbenchNow = (request: IncomingMessage, who: Who | null): boolean => {
    if (who?.via !== "cookie") return false;
    // Plan-v2 §Slice B #3: in fast mode, the owner's full session over loopback or Tailscale is admitted to agent setup
    // panes too. Secure mode keeps the loopback-only terminal-workbench rule below.
    if (who.authority === "full") {
      const fastOk = fastOwnerMay("take-over", runtime.fastPrincipalOf(who, request), runtime.clock());
      if (fastOk && operatorOf(who) !== null) return true;
      return false;
    }
    if (who.authority !== "local-owner") return false;
    const epoch = `${TERMINAL_EPOCH}${runtime.keyEpoch}`;
    if (who.session.keyEpoch !== epoch) return false;
    const hash = runtime.sessions.hashOf(who.session);
    if (hash === null || store.webSession(hash)?.keyEpoch !== epoch) return false;
    return ownerMode(store, runtime.clock()) === "fast" && runtime.fromThisComputer(request) && operatorOf(who) !== null;
  };
  const record = (event: string, who: string, terminal: { id: string; repo: string; program: TerminalProgram }) =>
    logEvent("info", `terminal.${event}`, { actor: who, terminal: terminal.id, repo: terminal.repo, program: terminal.program });

  const json = (ctx: HandlerContext, status: number, value: unknown) => respond(ctx.response, status, "application/json", JSON.stringify(value));
  /** The answers a terminal client reads (engine-api.ts termState, termStarted, refusal), checked as they are sent. */
  const checked = (ctx: HandlerContext, status: number, name: EngineResponseName, value: unknown) => json(ctx, status, checkEngineResponse(name, value));
  /** Said to anything but the terminal workbench's own session asking for an agent's sign-in or install pane. */
  const WORKBENCH_ONLY = "Sign in to agents from your own terminal: run toolroll there";
  /** Said to a local owner's session on an install that isn't solo (or whose local sign-in lapsed). */
  const LOCAL_TEAM = "Taking over works while you're the only person using this Toolroll. Set a password (run `toolroll password set`) and sign in with it.";
  const refusal = (ctx: HandlerContext): string | null => {
    if (operatorOf(ctx.who) === null) return ctx.who?.via === "cookie" && ctx.who.authority === "local-owner" ? LOCAL_TEAM : "Terminals are for installation-wide operators signed in with a browser.";
    if (deps.host === null) return deps.problem ?? "Terminals aren't available on this install.";
    return null;
  };

  /** The Live page: its own small document and bundle. */
  async function page(ctx: HandlerContext): Promise<void> {
    const { who, url, response, request } = ctx;
    if (operatorOf(who) === null) return respond(response, 403, "text/plain; charset=utf-8", "Terminals are for installation-wide operators signed in with a browser.");
    const id = TERMINAL_ID.exec(url.pathname)?.[1] ?? "";
    const nonce = randomBytes(16).toString("base64");
    const host = request.headers.host ?? "";
    const document = html`<!doctype html><html lang="en"${themeAttribute()}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content"><meta name="theme-color" content="#0C0E12"><meta name="apple-mobile-web-app-capable" content="yes"><title>Terminals — Toolroll</title><link rel="icon" href="/icon.svg"><link rel="manifest" href="/manifest.webmanifest"><link rel="stylesheet" href="${browserAssetPath("terminal.css")}">${themeHead()}</head><body><div id="so-term"></div><div id="so-term-boot" hidden data-csrf="${(who as Operator).session.csrf}" data-session="${id}" data-passwordless="${sessionStandsIn(store) || (who as Operator).authority === "local-owner" ? "1" : ""}"></div><script type="module" src="${browserAssetPath("terminal.js")}" nonce="${nonce}"></script></body></html>`;
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
      // The socket is this page's own host: named outright, since older WebKit doesn't read 'self' as ws:/wss:.
      "Content-Security-Policy": `default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self'; manifest-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self' ws://${host} wss://${host}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    });
    response.end(htmlString(document));
  }

  async function state(ctx: HandlerContext): Promise<void> {
    const who = operatorOf(ctx.who);
    if (who === null) return checked(ctx, 403, "refusal", { error: "operator" });
    const threadParam = ctx.url.searchParams.get("thread");
    let sessionView: ReturnType<SessionViewCoordinator["describe"]> | undefined;
    if (threadParam !== null) {
      if (!HEX32.test(threadParam)) return checked(ctx, 400, "refusal", { error: "Invalid chat thread id." });
      const views = sessionViewsOf();
      if (views === null) return checked(ctx, 404, "refusal", { error: "Chat thread not found." });
      const threadRow = store.handle
        .prepare("SELECT repo FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL")
        .get(threadParam, who.name) as { repo?: string } | undefined;
      if (threadRow?.repo === undefined || !projectAllowed(who.name, threadRow.repo)) {
        return checked(ctx, 404, "refusal", { error: "Chat thread not found." });
      }
      const described = views.describe(who.name, threadParam, { terminalProblem: deps.problem });
      if (described === null) return checked(ctx, 404, "refusal", { error: "Chat thread not found." });
      sessionView = described;
    }
    const sessions = deps.host === null ? [] : deps.host.listAll().filter(one => {
      if (one.agent !== null || !projectAllowed(who.name, one.repo)) return false;
      // Direct Chat terminals are strictly owner-private and vanish once their chat is removed.
      if (one.threadId !== null) return owned(who, one) && chatThreadAlive(who.name, one.threadId);
      return (who.authority === "full" && one.localGeneration === null) || owned(who, one);
    });
    return checked(ctx, 200, "termState", {
      available: deps.host !== null, problem: deps.host === null ? deps.problem ?? "Terminals aren't available on this install." : null,
      programs: [...TERMINAL_PROGRAMS],
      projects: runtime.consoleProjects().filter(repo => projectAllowed(who.name, repo)).map(path => ({ path, name: projectName(path) })),
      sessions: sessions.map(one => ({ id: one.id, repo: one.repo, project: projectName(one.repo), program: one.program, branch: one.branch, startedAt: one.startedAt, endedAt: one.endedAt,
        exit: one.exit, cleanup: one.cleanup, task: one.task, run: one.run, ...(one.threadId === null ? {} : { threadId: one.threadId }) })),
      ...(sessionView === undefined ? {} : { sessionView }),
    });
  }

  async function start(ctx: HandlerContext): Promise<void> {
    const answer = (status: number, value: { ok: true; id: string; threadId?: string; sessionView?: ReturnType<SessionViewCoordinator["describe"]> } | { ok: false; error: string; waiting?: boolean }) =>
      checked(ctx, status, "termStarted", value);
    const refused = refusal(ctx);
    if (refused !== null) return answer(403, { ok: false, error: refused });
    const who = ctx.who as Operator;
    const body = readForm(ctx.posted, CONSOLE_FORMS.term);
    if ([...new Set(body.keys())].some(key => body.sent.getAll(key).length !== 1)) return answer(400, { ok: false, error: "Submit one value for each field." });
    const threadField = body.get("thread");
    const taskField = body.get("task"), runField = body.get("run");
    if (threadField !== null) {
      if (body.get("repo") !== null || taskField !== null || runField !== null || !HEX32.test(threadField)) {
        return answer(400, { ok: false, error: "Name only the chat thread to open its terminal." });
      }
      const requestedProgram = body.get("program");
      if (requestedProgram !== null && requestedProgram !== "" && requestedProgram !== "claude") {
        return answer(400, { ok: false, error: "Live terminal view currently supports Claude chats only." });
      }
      const views = sessionViewsOf();
      if (views === null) return answer(409, { ok: false, error: "Direct Chat session views aren't enabled on this console." });
      const threadRow = store.handle
        .prepare("SELECT repo, provider FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL")
        .get(threadField, who.name) as { repo?: string; provider?: string } | undefined;
      if (threadRow?.repo === undefined) return answer(404, { ok: false, error: "Chat thread not found." });
      const repo = threadRow.repo;
      if (!runtime.consoleProjects().includes(repo) || !projectAllowed(who.name, repo)) {
        return answer(403, { ok: false, error: "Choose a project available to your account." });
      }
      const stopped = store.sessionPolicyRefusal("claude", null, "live terminals");
      if (stopped !== null) return answer(403, { ok: false, error: stopped });
      const admission = startProof({ kind: "browser", who, request: ctx.request });
      if (!admission.ok && admission.error !== "password") return answer(403, { ok: false, error: "Start this shell on Mac" });
      const proved = admission.ok ? admission : runtime.authenticateApprover(who, body.get("password") ?? "");
      if (!proved.ok) return answer(403, { ok: false, error: "Enter your Toolroll password to start a terminal." });
      if ((proved.method === "local-owner") !== (who.authority !== "full")) return answer(403, { ok: false, error: "Your access changed. Sign in again." });
      const stillAllowed = (): string | null => {
        const again = rereadBrowser(runtime, ctx.request, who);
        if (again === null || operatorOf(again) === null) return "Your access changed. Sign in again.";
        if (proved.method === "session" && (!sessionStandsIn(store) || !fastStart(again, ctx.request))) return "This install's sign-in rules changed. Enter your Toolroll password to start a terminal.";
        if (proved.method === "local-owner" && (again.authority !== "local-owner" || again.session.localGeneration !== who.session.localGeneration)) return "Your access changed. Sign in again.";
        if (!projectAllowed(who.name, repo) || !runtime.consoleProjects().includes(repo)) return "That project is no longer available to your account.";
        if (!chatThreadAlive(who.name, threadField)) return "This chat was removed.";
        return null;
      };
      const owner = { name: who.name, generation: who.session.generation, localGeneration: who.authority === "full" ? null : who.session.localGeneration };
      const waitForTurn = body.get("wait") !== "0";
      const disconnect = new AbortController();
      const onClose = () => { if (!ctx.response.writableEnded) disconnect.abort(); };
      ctx.response.once("close", onClose);
      const opened = await views.openTerminal({ owner, threadId: threadField, admit: stillAllowed, waitForTurn, signal: disconnect.signal })
        .finally(() => ctx.response.off("close", onClose));
      if (!opened.ok) {
        return answer(opened.status, { ok: false, error: opened.error, ...(opened.waiting ? { waiting: true } : {}) });
      }
      const after = stillAllowed();
      if (after !== null) {
        await deps.host!.close(opened.terminalId);
        await deps.host!.remove(opened.terminalId).catch(() => {});
        return answer(403, { ok: false, error: after });
      }
      if (!opened.alreadyOpen) record("start", who.name, { id: opened.terminalId, repo, program: "claude" });
      return answer(200, { ok: true, id: opened.terminalId, threadId: threadField, sessionView: opened.state });
    }
    const program = body.get("program") ?? "";
    if (!(TERMINAL_PROGRAMS as readonly string[]).includes(program)) return answer(400, { ok: false, error: "Choose Claude Code, Codex, Gemini or a shell." });
    // A take-over names its task and build, and nothing else: no project, no folder. Either both, or neither.
    if ((taskField === null) !== (runField === null)) return answer(400, { ok: false, error: "Name the task and its build." });
    let from: { revision: string; task: string; run: number; prompt?: string } | null = null, repo: string;
    if (taskField !== null && runField !== null) {
      if (body.get("repo") !== null || !/^[1-9][0-9]{0,14}$/.test(runField) || taskField === "" || taskField.length > 200) return answer(400, { ok: false, error: "Name the task and its build." });
      const found = takeOverOf(taskField, Number(runField));
      if (typeof found === "string") return answer(404, { ok: false, error: found });
      from = {
        revision: found.revision,
        task: taskField,
        run: Number(runField),
        ...(program === "shell" ? {} : { prompt: takeOverPromptOf(store, found.family, found.run) }),
      };
      repo = found.repo;
    } else repo = body.get("repo") ?? "";
    if (!runtime.consoleProjects().includes(repo) || !projectAllowed(who.name, repo)) return answer(403, { ok: false, error: "Choose a project available to your account." });
    // The organisation's policy decides whether this provider may run in a person's own session.
    if (program !== "shell") {
      const stopped = store.sessionPolicyRefusal(program, null, "live terminals");
      if (stopped !== null) return answer(403, { ok: false, error: stopped });
    }
    const admission = startProof({ kind: "browser", who, request: ctx.request });
    if (!admission.ok && admission.error !== "password") return answer(403, { ok: false, error: "Start this shell on Mac" });
    const proved = admission.ok ? admission : runtime.authenticateApprover(who, body.get("password") ?? "");
    if (!proved.ok) return answer(403, { ok: false, error: "Enter your Toolroll password to start a terminal." });
    if ((proved.method === "local-owner") !== (who.authority !== "full")) return answer(403, { ok: false, error: "Your access changed. Sign in again." });
    // The same session, still an operator of the same generation, and the project still theirs: asked right before the
    // program starts (after the slow worktree work) and again once it has. A start the session alone proved (solo or
    // Passwordless, install-mode.ts) also needs the session to stand in still: a person who joined, or Passwordless
    // turned off, during the preparation refuses it.
    const stillAllowed = (): string | null => {
      const again = rereadBrowser(runtime, ctx.request, who);
      if (again === null || operatorOf(again) === null) return "Your access changed. Sign in again.";
      if (proved.method === "session" && (!sessionStandsIn(store) || !fastStart(again, ctx.request))) return "This install's sign-in rules changed. Enter your Toolroll password to start a terminal.";
      // A local owner's (operatorOf above read solo and the local sign-in again): its own proof, still standing.
      if (proved.method === "local-owner" && (again.authority !== "local-owner" || again.session.localGeneration !== who.session.localGeneration)) return "Your access changed. Sign in again.";
      if (!projectAllowed(who.name, repo) || !runtime.consoleProjects().includes(repo)) return "That project is no longer available to your account.";
      // A take-over's build: still a result of the task, in view, at the same commit, in the same project.
      if (from !== null) {
        const now = takeOverOf(from.task, from.run);
        if (typeof now === "string" || now.repo !== repo || now.revision !== from.revision) return "This build changed. Look again.";
      }
      return null;
    };
    try {
      const owner = { name: who.name, generation: who.session.generation, localGeneration: who.authority === "full" ? null : who.session.localGeneration };
      const terminal = await deps.host!.start(owner, repo, program as TerminalProgram, undefined, stillAllowed, from);
      const after = stillAllowed();
      if (after !== null) {
        // Nothing of it stays: the program is swept, then its worktree removed (a sweep that can't prove itself keeps it).
        await deps.host!.close(terminal.id);
        await deps.host!.remove(terminal.id).catch(() => {});
        return answer(403, { ok: false, error: after });
      }
      record("start", who.name, terminal);
      return answer(200, { ok: true, id: terminal.id });
    } catch (error) {
      return answer(409, { ok: false, error: error instanceof TerminalError ? error.message : "The terminal didn't start." });
    }
  }

  /**
   * POST /term/agent/sign-in, /term/agent/install (the Agents screen): an agent's OWN sign-in (or install) for the
   * person at this computer, in a pane. Admitted as a terminal is (an installation-wide operator's browser session, or
   * a local owner's on a solo install, proved by its own `agent-sign-in` / `agent-install` act; never a token, a chat
   * or another computer: the route takes cookies only and the socket re-proves all of it). What runs is Toolroll's own:
   * the agent's command from AGENT_SETUP (never text from the request beyond the agent's id), started by the real path
   * of a trusted install found on PATH exactly as the sign-in checks find it (status-probe.ts resolveStatusBinary: an
   * untrusted first match runs nothing, a later one is never tried), with an environment built from nothing (the
   * person's real HOME, so the agent keeps its own login; trusted PATH folders; no Toolroll credential, no token), from
   * a fresh empty folder outside every project. An install runs only when the form carries exactly the command shown
   * (`confirm`). When the program ends, this computer's agents are looked for again.
   */
  const agentStart = (kind: "sign-in" | "install") => async (ctx: HandlerContext): Promise<void> => {
    const answer = (status: number, value: { ok: true; id: string } | { ok: false; error: string }) => checked(ctx, status, "termStarted", value);
    const refused = refusal(ctx);
    if (refused !== null) return answer(403, { ok: false, error: refused });
    const who = ctx.who as Operator;
    if (!workbenchNow(ctx.request, who)) return answer(403, { ok: false, error: WORKBENCH_ONLY });
    const body = readForm(ctx.posted, CONSOLE_FORMS.termAgent);
    if ([...new Set(body.keys())].some(key => body.sent.getAll(key).length !== 1)) return answer(400, { ok: false, error: "Submit one value for each field." });
    const agentId = body.get("agent") ?? "";
    const setup = agentSetupOf(agentId);
    if (setup === null) return answer(400, { ok: false, error: "Choose an agent Toolroll supports." });
    const run = kind === "sign-in" ? setup.signInRun : setup.installRun;
    const shown = kind === "sign-in" ? setup.signIn : setup.install;
    if (run === null || shown === null) return answer(409, { ok: false, error: kind === "sign-in" ? "This agent signs in another way: its screen says how." : "Toolroll doesn't run this agent's installer: run the command shown in your own terminal." });
    // Downloading software is the person's act: their yes is to exactly the command they were shown.
    if (kind === "install" && body.get("confirm") !== shown) return answer(409, { ok: false, error: "Confirm the exact install command first." });
    // The organisation's policy on running Claude Code or Codex in a person's own session holds for their sign-in too.
    if (agentId === "claude" || agentId === "codex" || agentId === "antigravity") {
      const stopped = store.sessionPolicyRefusal(agentId, null, "live terminals");
      if (stopped !== null) return answer(403, { ok: false, error: stopped });
    }
    const fastOk = fastOwnerMay("take-over", runtime.fastPrincipalOf(who, ctx.request), runtime.clock());
    const proved = fastOk
      ? { ok: true as const, method: (who.authority === "full" ? "session" : "local-owner") as "session" | "local-owner", at: runtime.clock().getTime() }
      : runtime.authenticateApprover(who, body.get("password") ?? "");
    if (!proved.ok) return answer(403, { ok: false, error: "Enter your Toolroll password to start a terminal." });
    if ((proved.method === "local-owner") !== (who.authority !== "full")) return answer(403, { ok: false, error: "Your access changed. Sign in again." });
    // The program: a trusted install's real path, found as the sign-in checks find it, with their exclusions (every
    // project, worktree and Toolroll's own folder, from Toolroll's records now).
    const source = deps.agentEnv ?? (() => process.env);
    const stillAllowed = (): string | null => {
      const again = rereadBrowser(runtime, ctx.request, who);
      if (again === null || operatorOf(again) === null) return "Your access changed. Sign in again.";
      if (proved.method === "session" && (!sessionStandsIn(store) || !fastOwnerMay("take-over", runtime.fastPrincipalOf(again, ctx.request), runtime.clock()))) return "This install's sign-in rules changed. Enter your Toolroll password to start a terminal.";
      if (proved.method === "local-owner" && (again.authority !== "local-owner" || again.session.localGeneration !== who.session.localGeneration)) return "Your access changed. Sign in again.";
      if (!workbenchNow(ctx.request, again)) return WORKBENCH_ONLY;
      if (!deps.host!.admitting) return "The console is stopping.";
      if (agentId === "claude" || agentId === "codex" || agentId === "antigravity") return store.sessionPolicyRefusal(agentId, null, "live terminals");
      return null;
    };
    try {
      const owner = { name: who.name, generation: who.session.generation, localGeneration: who.authority === "full" ? null : who.session.localGeneration };
      const terminal = await deps.host!.startCommand(owner, { id: agentId, kind },
        (pane, standIn) => startAgentPty(store, givenRepos(runtime.options), source, run, pane, standIn, stillAllowed),
        () => { void runtime.checkLocalAgents(true); });
      record(`agent-${kind}`, who.name, terminal);
      return answer(200, { ok: true, id: terminal.id });
    } catch (error) {
      return answer(409, { ok: false, error: error instanceof TerminalError ? error.message : "The terminal didn't start." });
    }
  };

  async function cancelSwitch(ctx: HandlerContext): Promise<void> {
    const who = operatorOf(ctx.who);
    if (who === null) {
      return json(ctx, 403, {
        ok: false,
        error: ctx.who?.via === "cookie" && ctx.who.authority === "local-owner"
          ? LOCAL_TEAM
          : "Terminals are for installation-wide operators signed in with a browser.",
      });
    }
    const body = readForm(ctx.posted, CONSOLE_FORMS.term);
    if ([...new Set(body.keys())].some(key => body.sent.getAll(key).length !== 1)) {
      return json(ctx, 400, { ok: false, error: "Submit one value for each field." });
    }
    const threadField = body.get("thread");
    if (
      threadField === null
      || body.get("repo") !== null
      || body.get("task") !== null
      || body.get("run") !== null
      || body.get("program") !== null
      || !HEX32.test(threadField)
    ) {
      return json(ctx, 400, { ok: false, error: "Name only the chat thread to cancel opening its terminal." });
    }
    const views = sessionViewsOf();
    if (views === null) return json(ctx, 409, { ok: false, error: "Direct Chat session views aren't enabled on this console." });
    const threadRow = store.handle
      .prepare("SELECT repo FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL")
      .get(threadField, who.name) as { repo?: string } | undefined;
    if (threadRow?.repo === undefined || !runtime.consoleProjects().includes(threadRow.repo) || !projectAllowed(who.name, threadRow.repo)) {
      return json(ctx, 404, { ok: false, error: "Chat thread not found." });
    }
    const cancelled = views.cancelSwitch(who.name, threadField);
    if (!cancelled.ok) return json(ctx, cancelled.status, { ok: false, error: cancelled.error });
    return json(ctx, 200, { ok: true, cancelled: cancelled.cancelled });
  }

  const act = (verb: "close" | "remove") => async (ctx: HandlerContext): Promise<void> => {
    const refused = refusal(ctx);
    if (refused !== null) return json(ctx, 403, { ok: false, error: refused });
    const who = ctx.who as Operator;
    const terminal = deps.host!.get(TERMINAL_ID.exec(ctx.url.pathname)?.[1] ?? "");
    if (!reachable(who, terminal, ctx.request)) return json(ctx, 404, { ok: false, error: "No such terminal." });
    try {
      if (verb === "close") await deps.host!.close(terminal.id);
      else await deps.host!.remove(terminal.id);
      record(verb, who.name, terminal);
      return json(ctx, 200, { ok: true });
    } catch (error) {
      return json(ctx, 409, { ok: false, error: error instanceof TerminalError ? error.message : `The terminal couldn't be ${verb === "close" ? "closed" : "removed"}.` });
    }
  };

  /** A plain GET of the socket address: it only answers an upgrade. */
  async function socketWithoutUpgrade(ctx: HandlerContext): Promise<void> {
    ctx.response.setHeader("Upgrade", "websocket");
    return respond(ctx.response, 426, "text/plain; charset=utf-8", "This address answers a WebSocket upgrade only.");
  }

  // ---- the socket ------------------------------------------------------------------------------------------------

  const reprovers = new Set<() => void>();
  const unsubscribe = deps.bus.subscribe(() => { for (const reprove of [...reprovers]) reprove(); });
  const sweep = setInterval(() => { for (const reprove of [...reprovers]) reprove(); }, SWEEP_MS);
  sweep.unref?.();

  /** Answer a refused upgrade in plain HTTP and drop the connection. */
  const refuseUpgrade = (socket: Duplex, status: number, words: string): void => {
    const body = `${words}\n`;
    try {
      socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\n\r\n${body}`);
    } catch { /* already gone */ }
    socket.destroy();
  };

  /** True when this browser operator may attach (observe or take control) to `terminal`:
   *  their own terminal, OR (for full-session operators) a teammate's non-sensitive, non-local-owner,
   *  non-Direct-Chat terminal in a project this operator can access. Direct Chat terminals are strictly owner-only. */
  const attachable = (who: Operator, terminal: TerminalSummary | null, request: IncomingMessage): terminal is TerminalSummary => {
    if (terminal === null) return false;
    if (terminal.threadId !== null) return reachable(who, terminal, request);
    return (who.authority === "full" && terminal.agent === null && terminal.localGeneration === null && projectAllowed(who.name, terminal.repo))
      || reachable(who, terminal, request);
  };

  /** True when this request was an upgrade for a terminal (answered or refused here); false leaves it to others. */
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    let url: URL;
    try { url = new URL(request.url ?? "/", "http://placeholder"); } catch { return false; }
    const match = TERMINAL_ID.exec(url.pathname);
    if (match === null || match[2] !== "socket") return false;
    socket.on("error", () => socket.destroy());
    const id = match[1]!;
    if (request.method !== "GET") { refuseUpgrade(socket, 405, "Only GET upgrades."); return true; }
    if (url.search !== "") { refuseUpgrade(socket, 400, "This address takes no query; credentials never travel in URLs."); return true; }
    const host = request.headers.host;
    if (!deps.allowedHost(host)) { refuseUpgrade(socket, 421, "This console doesn't answer at that address."); return true; }
    const transport = transportOfRequest(request);
    if (!transport.https && !transport.privatePath) { refuseUpgrade(socket, 403, "Open the console over HTTPS to use a terminal from here."); return true; }
    // Remote TUI live terminal relay: pinned `terminal-remote` act-scoped approver API token (no cookies/origin).
    if (isRemoteTerminalRequest(request)) {
      const identified = runtime.identify(request, false, true);
      const principal = identified?.via === "bearer" ? identified.principal : undefined;
      const admitted = admitRemoteTerminalRequest(request, store, principal, runtime.clock);
      if (!admitted.ok) { refuseUpgrade(socket, admitted.status, `Remote terminal rejected (${admitted.error}).`); return true; }
      const account = store.accountOf(principal!.account);
      if (admitted.scope !== "act" || account === null || account.revokedAt !== null || account.role !== "approver"
        || store.isDemo() || !codingActorAllowed({ name: principal!.account, generation: principal!.generation })) {
        refuseUpgrade(socket, 403, "Attaching to a remote terminal requires an approver act API token."); return true;
      }
      const terminal = deps.host?.get(id) ?? null;
      if (terminal === null || terminal.agent !== null || terminal.localGeneration !== null || terminal.threadId !== null
        || !projectAllowed(principal!.account, terminal.repo) || !remoteAllows(store, principal!, terminal.repo)) {
        refuseUpgrade(socket, 404, "No such terminal."); return true;
      }
      if (deps.host!.viewerCount(id) >= MAX_VIEWERS) { refuseUpgrade(socket, 429, `This terminal is open in ${MAX_VIEWERS} places already.`); return true; }
      wss.handleUpgrade(request, socket, head, ws => attachRemote(ws, request, principal!, terminal));
      return true;
    }
    // Exactly the origin of a page served at this host, over this transport (the public https origin for its host).
    const expected = deps.publicOrigin !== null && host === deps.publicOrigin.host ? deps.publicOrigin.origin : `${transport.https ? "https" : "http"}://${host}`;
    if (request.headers.origin !== expected) { refuseUpgrade(socket, 403, "A terminal opens only from this console's own page."); return true; }
    if (request.headers.authorization !== undefined) { refuseUpgrade(socket, 403, "Terminals open with a browser sign-in only."); return true; }
    // Read without touching: a session ended elsewhere is never written back by being seen (round 2, finding 1).
    const who = operatorOf(runtime.identify(request, false));
    if (who === null || rereadBrowser(runtime, request, who) === null) { refuseUpgrade(socket, 401, "Sign in as an installation-wide operator."); return true; }
    // Easy-start C2: typing into a terminal is a mutation: on a protected loopback install the socket offers the session's
    // key (its protocol list), which a cookie holder on another port can't read.
    const keyed = runtime.browserKeys.check(who, request, null);
    if (keyed !== null) { refuseUpgrade(socket, keyed.status, keyed.message); return true; }
    const terminal = deps.host?.get(id) ?? null;
    if (!attachable(who, terminal, request)) { refuseUpgrade(socket, 404, "No such terminal."); return true; }
    if (deps.host!.viewerCount(id) >= MAX_VIEWERS) { refuseUpgrade(socket, 429, `This terminal is open in ${MAX_VIEWERS} places already.`); return true; }
    wss.handleUpgrade(request, socket, head, ws => attach(ws, request, who, terminal));
    return true;
  }

  function attach(ws: WebSocket, request: IncomingMessage, who: Operator, terminal: TerminalSummary): void {
    const host = deps.host!;
    sockets.add(ws);
    let provedAt = 0, closed = false, detach: (() => void) | null = null;
    let budget = INPUT_BURST, filledAt = Date.now();
    const shut = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      detach?.();
      reprovers.delete(reprove);
      try { ws.close(code, reason); } catch { ws.terminate(); }
      // A peer that never answers the close is dropped outright.
      setTimeout(() => ws.terminate(), 2_000).unref?.();
    };
    const prove = (): boolean => {
      const again = rereadBrowser(runtime, request, who);
      const ok = again !== null && operatorOf(again) !== null && attachable(again as Operator, host.get(terminal.id), request);
      if (ok) provedAt = Date.now();
      return ok;
    };
    const reprove = () => { if (!closed && !prove()) shut(4401, "signed out"); };
    const stillProved = (): boolean => Date.now() - provedAt < REPROVE_MS || prove();
    const viewer: TerminalViewer = {
      actor: who.name,
      output(data) {
        if (closed) return;
        if (!stillProved()) return shut(4401, "signed out");
        if (ws.bufferedAmount > BEHIND_BYTES) return shut(4008, "fell behind");
        ws.send(data, { binary: true });
      },
      control(message) {
        if (closed) return;
        if (!stillProved()) return shut(4401, "signed out");
        ws.send(JSON.stringify(message));
      },
      // T4 review: the host pauses the program while this socket is backed up, and closes it plainly (the same 4008
      // a client says as "Too much output") when it can't be kept whole.
      backlog: () => closed ? 0 : ws.bufferedAmount,
      overflow: () => shut(4008, "fell behind"),
    };
    ws.on("message", (data, isBinary) => {
      if (closed) return;
      if (isBinary) return shut(1003, "text frames only");
      if (!prove()) return shut(4401, "signed out");
      const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
      const frame = parseTerminalFrame(text);
      if (frame === null) return shut(1003, "not a terminal frame");
      if (frame.t === "take-control") {
        if (host.takeControl(terminal.id, viewer)) record("take-control", who.name, terminal);
        return;
      }
      if (frame.t === "release-control") {
        host.releaseControl(terminal.id, viewer);
        return;
      }
      // Single-controller lease: observers see live output, never inject keystrokes or resize the PTY.
      if (!host.isController(terminal.id, viewer)) return;
      if (frame.t === "resize") return host.resize(terminal.id, frame.cols, frame.rows);
      const now = Date.now();
      budget = Math.min(INPUT_BURST, budget + ((now - filledAt) / 1000) * INPUT_PER_SECOND);
      filledAt = now;
      const size = Buffer.byteLength(frame.d);
      if (size > budget) return shut(1008, "typing faster than a terminal reads");
      budget -= size;
      // The program isn't reading: nothing more is queued for it until it does (round 2, finding 5).
      if (!host.input(terminal.id, frame.d, "viewer")) ws.send(JSON.stringify({ t: "input-full" }));
    });
    ws.on("close", () => { closed = true; detach?.(); reprovers.delete(reprove); sockets.delete(ws); });
    ws.on("error", () => shut(1011, "socket error"));
    if (!prove()) return shut(4401, "signed out");
    try { detach = host.attach(terminal.id, viewer); }
    catch (error) { return shut(error instanceof TerminalError && /open in/.test(error.message) ? 4429 : 4404, "unavailable"); }
    reprovers.add(reprove);
    record("attach", who.name, terminal);
  }

  /** Attach a pinned `terminal-remote` act-scoped approver over WebSocket with continuous re-proof. */
  function attachRemote(ws: WebSocket, request: IncomingMessage, principal: Principal, terminal: TerminalSummary): void {
    const host = deps.host!;
    sockets.add(ws);
    let provedAt = 0, closed = false, detach: (() => void) | null = null;
    let budget = INPUT_BURST, filledAt = Date.now();
    const shut = (code: number, reason: string) => {
      if (closed) return;
      closed = true;
      detach?.();
      reprovers.delete(reprove);
      try { ws.close(code, reason); } catch { ws.terminate(); }
      setTimeout(() => ws.terminate(), 2_000).unref?.();
    };
    const prove = (): boolean => {
      const admitted = admitRemoteTerminalRequest(request, store, principal, runtime.clock);
      const live = reproveRemote(store, principal, runtime.clock());
      const account = store.accountOf(principal.account);
      const current = host.get(terminal.id);
      const ok = admitted.ok && admitted.scope === "act" && live.ok && live.scope === "act"
        && account !== null && account.revokedAt === null && account.role === "approver"
        && !store.isDemo() && codingActorAllowed({ name: principal.account, generation: principal.generation })
        && current !== null && current.agent === null && current.localGeneration === null && current.threadId === null
        && projectAllowed(principal.account, current.repo) && remoteAllows(store, principal, current.repo);
      if (ok) provedAt = Date.now();
      return ok;
    };
    const reprove = () => { if (!closed && !prove()) shut(4401, "signed out"); };
    const stillProved = (): boolean => Date.now() - provedAt < REPROVE_MS || prove();
    const viewer: TerminalViewer = {
      actor: principal.account,
      output(data) {
        if (closed) return;
        if (!stillProved()) return shut(4401, "signed out");
        if (ws.bufferedAmount > BEHIND_BYTES) return shut(4008, "fell behind");
        ws.send(data, { binary: true });
      },
      control(message) {
        if (closed) return;
        if (!stillProved()) return shut(4401, "signed out");
        ws.send(JSON.stringify(message));
      },
      backlog: () => closed ? 0 : ws.bufferedAmount,
      overflow: () => shut(4008, "fell behind"),
    };
    ws.on("message", (data, isBinary) => {
      if (closed) return;
      if (isBinary) return shut(1003, "text frames only");
      if (!prove()) return shut(4401, "signed out");
      const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
      const frame = parseTerminalFrame(text);
      if (frame === null) return shut(1003, "not a terminal frame");
      if (frame.t === "take-control") {
        if (host.takeControl(terminal.id, viewer)) record("take-control", principal.account, terminal);
        return;
      }
      if (frame.t === "release-control") {
        host.releaseControl(terminal.id, viewer);
        return;
      }
      if (!host.isController(terminal.id, viewer)) return;
      if (frame.t === "resize") return host.resize(terminal.id, frame.cols, frame.rows);
      const now = Date.now();
      budget = Math.min(INPUT_BURST, budget + ((now - filledAt) / 1000) * INPUT_PER_SECOND);
      filledAt = now;
      const size = Buffer.byteLength(frame.d);
      if (size > budget) return shut(1008, "typing faster than a terminal reads");
      budget -= size;
      if (!host.input(terminal.id, frame.d)) ws.send(JSON.stringify({ t: "input-full" }));
    });
    ws.on("close", () => { closed = true; detach?.(); reprovers.delete(reprove); sockets.delete(ws); });
    ws.on("error", () => shut(1011, "socket error"));
    if (!prove()) return shut(4401, "signed out");
    try { detach = host.attach(terminal.id, viewer); }
    catch (error) { return shut(error instanceof TerminalError && /open in/.test(error.message) ? 4429 : 4404, "unavailable"); }
    reprovers.add(reprove);
    record("attach-remote", principal.account, terminal);
  }

  // The console's projects are build-writable too: kept out of a take-over's PATH (live-terminal.ts trustedPath).
  // (A stand-in host in a test may not have it.)
  deps.host?.alsoBuildWritable?.(runtime.consoleProjects);
  deps.server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!upgrade(request, socket, head)) socket.destroy();
  });

  async function openTerminal(
    threadId: string,
    opts: {
      owner: { name: string; generation: number; localGeneration: null };
      admit: () => string | null;
      waitForTurn?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<
    | { ok: true; terminalId: string; threadId: string; alreadyOpen: boolean; state: NonNullable<ReturnType<SessionViewCoordinator["describe"]>> }
    | { ok: false; status: number; error: string; waiting?: boolean; state?: NonNullable<ReturnType<SessionViewCoordinator["describe"]>> }
  > {
    if (deps.host === null) return { ok: false, status: 409, error: deps.problem ?? "Terminals aren't available on this install." };
    if (!HEX32.test(threadId)) return { ok: false, status: 400, error: "Invalid chat thread id." };
    const views = sessionViewsOf();
    if (views === null) return { ok: false, status: 409, error: "Direct Chat session views aren't enabled on this console." };
    if (!operatorAllowed(opts.owner.name, opts.owner.generation)) {
      return { ok: false, status: 403, error: "Your access changed. Sign in again." };
    }
    const threadRow = store.handle
      .prepare("SELECT repo, provider FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL")
      .get(threadId, opts.owner.name) as { repo?: string; provider?: string } | undefined;
    if (threadRow?.repo === undefined) return { ok: false, status: 404, error: "Chat thread not found." };
    const repo = threadRow.repo;
    if (!runtime.consoleProjects().includes(repo) || !projectAllowed(opts.owner.name, repo)) {
      return { ok: false, status: 403, error: "Choose a project available to your account." };
    }
    const stopped = store.sessionPolicyRefusal("claude", null, "live terminals");
    if (stopped !== null) return { ok: false, status: 403, error: stopped };
    const stillAllowed = (): string | null => {
      if (!operatorAllowed(opts.owner.name, opts.owner.generation)) return "Your access changed. Sign in again.";
      if (!projectAllowed(opts.owner.name, repo) || !runtime.consoleProjects().includes(repo)) return "That project is no longer available to your account.";
      if (!chatThreadAlive(opts.owner.name, threadId)) return "This chat was removed.";
      const policy = store.sessionPolicyRefusal("claude", null, "live terminals");
      if (policy !== null) return policy;
      return opts.admit();
    };
    const opened = await views.openTerminal({
      owner: opts.owner,
      threadId,
      admit: stillAllowed,
      ...(opts.waitForTurn === undefined ? {} : { waitForTurn: opts.waitForTurn }),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    });
    if (!opened.ok) {
      return {
        ok: false,
        status: opened.status,
        error: opened.error,
        ...(opened.waiting ? { waiting: true } : {}),
        ...(opened.state === undefined ? {} : { state: opened.state }),
      };
    }
    const after = stillAllowed();
    if (after !== null) {
      if (!opened.alreadyOpen) {
        await deps.host.close(opened.terminalId);
        await deps.host.remove(opened.terminalId).catch(() => {});
      }
      return { ok: false, status: 403, error: after };
    }
    if (!opened.alreadyOpen) record("start", opts.owner.name, { id: opened.terminalId, repo, program: "claude" });
    return { ok: true, terminalId: opened.terminalId, threadId, alreadyOpen: opened.alreadyOpen, state: opened.state };
  }

  async function closeTerminal(
    threadId: string,
    owner: string,
  ): Promise<{ ok: true; closed: boolean } | { ok: false; status: number; error: string }> {
    if (deps.host === null) return { ok: false, status: 409, error: deps.problem ?? "Terminals aren't available on this install." };
    if (!HEX32.test(threadId)) return { ok: false, status: 400, error: "Invalid chat thread id." };
    const views = sessionViewsOf();
    if (views === null) return { ok: false, status: 409, error: "Direct Chat session views aren't enabled on this console." };
    const threadRow = store.handle
      .prepare("SELECT repo FROM direct_chat_thread WHERE id = ? AND owner = ? AND archived_at IS NULL")
      .get(threadId, owner) as { repo?: string } | undefined;
    if (threadRow?.repo === undefined || !runtime.consoleProjects().includes(threadRow.repo) || !projectAllowed(owner, threadRow.repo)) {
      return { ok: false, status: 404, error: "Chat thread not found." };
    }
    const account = store.accountOf(owner);
    if (account === null || !operatorAllowed(owner, account.generation)) {
      return { ok: false, status: 403, error: "Your access changed. Sign in again." };
    }
    const terminalId = views.terminalIdFor(threadId);
    if (terminalId !== null) {
      const terminal = deps.host.get(terminalId);
      if (terminal !== null && !ownedBy(owner, account.generation, null, terminal)) {
        return { ok: false, status: 404, error: "No such terminal." };
      }
    }
    const closed = await views.closeTerminal(owner, threadId);
    if (closed.ok && closed.closed && terminalId !== null) {
      record("close", owner, { id: terminalId, repo: threadRow.repo, program: "claude" });
    }
    return closed;
  }

  return {
    registrations: handlersOf("tasks", {
      "term.page": page,
      "term.session": async (ctx: HandlerContext) => page(ctx),
      "term.state": state,
      "term.start": start,
      "term.cancel-switch": cancelSwitch,
      "term.agent-sign-in": agentStart("sign-in"),
      "term.agent-install": agentStart("install"),
      "term.close": act("close"),
      "term.remove": act("remove"),
      "term.socket": socketWithoutUpgrade,
    }),
    upgrade,
    /** What a Direct Chat offers and who drives it now (the chat's own page and the apps read it with the chat). */
    sessionViewOf: (owner: string, threadId: string) => sessionViewsOf()?.describe(owner, threadId, { terminalProblem: deps.problem }) ?? null,
    /** Passkey-verified companion open/close for a Direct Chat's terminal, keeping /term/start's limits and fence. */
    openTerminal,
    closeTerminal,
    /** Once at startup: what a chat's terminal wrote before Toolroll stopped is read into the chat. A chat whose
     * transcript can't be read safely is named in the log and left alone; it never stops the console starting. */
    reconcileSessionViews(): void {
      try {
        for (const problem of sessionViewsOf()?.reconcileAfterRestart().unsafe ?? []) console.error(`a chat's terminal transcript wasn't read: ${problem}`);
      } catch (error) {
        console.error(`chat terminals: couldn't catch up: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /** Shutdown: no more attaches, every socket dropped, every program ended (bounded by the host's grace). The problem,
     * when a terminal's processes couldn't be proved stopped. */
    async close(): Promise<Error | null> {
      ownedSessionViews?.close();
      ownedSessionViews = null;
      unsubscribe();
      clearInterval(sweep);
      for (const ws of sockets) ws.terminate();
      sockets.clear();
      wss.close();
      const stopped = await deps.host?.stop();
      if (stopped !== undefined && !stopped.clean) {
        logEvent("error", "terminal.shutdown-uncertain", {});
        // Reported, never thrown: the server still closes, and its close callback carries this (serve.ts).
        return new Error("A live terminal's processes could not be proved stopped. Check for them before replacing Toolroll.");
      }
      return null;
    },
  };
}

/** Plain task context for an interactive agent (`claude` / `codex` / `antigravity`) opened on a task build. */
function takeOverPromptOf(store: Store, family: TaskFamily, run: Run): string {
  const lines = [`Task: ${family.root.title}`];
  const goal = store.getScope(family.current.id)?.goal?.trim() ?? "";
  if (goal !== "" && goal !== family.root.title.trim()) lines.push(`Goal: ${goal.slice(0, 400)}`);
  if (run.finishedAt === null) {
    lines.push("Status: background build is still running; you are on an isolated copy of its commit.");
  } else if (run.outcome === "failed" || run.outcome === "refused") {
    lines.push(`Last build failed: ${failedAttemptSentence(run.reason)}`);
    const said = agentSaidOf(store, run.id);
    if (said !== null && said.length > 0) lines.push(`Last output:\n${said.slice(-4).join("\n")}`);
  } else if (run.headRevision !== null) {
    lines.push("Status: inspecting saved build changes on an isolated copy of its commit.");
  }
  lines.push("Help inspect what happened and take it from here.");
  return lines.join("\n").slice(0, 1200);
}
