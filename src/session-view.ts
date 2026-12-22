/**
 * One session, two views (Requirement 8): coordinates a Direct Chat thread and
 * a live interactive Claude terminal on the EXACT SAME session, clone, fence,
 * network rules, config, and permission mode.
 *
 * Guarantees:
 * 1. Never creates a second clone or worktree, never starts a second Claude on
 *    the same session, and never runs outside the chat's own OS fence.
 * 2. Exactly one driver at a time: while the terminal drives, Chat never starts
 *    `claude -p` and instead delivers messages via bracketed paste + Return
 *    only when the prompt is ready. Switching while `claude -p` runs waits for
 *    that turn and says so plainly. When the terminal ends, Chat returns to
 *    `claude -p` with the same provider session id.
 * 3. Live transcript reading turns Claude's JSONL transcript into the exact
 *    `direct_chat_turn`, `direct_chat_tool`, and diff cache rows Chat shows.
 * 4. Never types approvals, permission answers, or menu choices into the PTY;
 *    surfaces "Answer this in the terminal" whenever the terminal awaits one.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { linuxFenceAvailable, macosFenceAvailable } from "./agent-fence.js";
import { directChatCredentialHolds, directChatCredentialOf, type DirectChatCredential, type PlanLoginProof } from "./agent-thread/chat-credential.js";
import { chatContainment, chatTurnTools } from "./agent-thread/chat-tools.js";
import {
  DirectChatHost,
  directChatProviderLabel,
  type DirectChatQueuedFollowUp,
  type DirectChatSessionViewHook,
  type DirectChatThreadRow,
  type DirectChatTurnRow,
} from "./agent-thread/direct-host.js";
import { directChatFence, type DirectChatFenceFn, type DirectChatTurnFence } from "./agent-thread/fence.js";
import { assertManagedClonePath, assertTrustedCloneGit, cloneCommitIdentity } from "./agent-thread/git-workspace.js";
import { predecessorUnchangedByLaterTurns } from "./agent-thread/slash-commands.js";
import { buildSanitizedChildEnv, locateDirectChatBinary, sanitizeDisplay, sanitizeLine } from "./agent-thread/providers.js";
import type { SessionViewPendingPrompt, SessionViewState } from "./contracts/session-view.js";
import { confined } from "./exec.js";
import { identityEnv } from "./git-identity.js";
import { TerminalError, type TerminalHost } from "./live-terminal.js";
import { withoutLeadTokenEnv } from "./names.js";
import { livePlanLogin } from "./plan-login.js";
import { effectiveSkillsForRepo, materializeProjectSkills } from "./project-skills.js";
import type { ToolLaunchArgs } from "./project-tools.js";
import { withoutProtectedEnv } from "./protected-storage.js";
import { claudeConfigDir } from "./provider-home.js";
import { ANSWER_IN_TERMINAL_WORDS, TerminalPromptDriver } from "./session-view-pty.js";
import { ClaudeTranscriptFollower, listPersistedSessionViews, SAFE_SESSION_ID } from "./session-view-transcript.js";
import type { SkillsManifest } from "./skills-manifest.js";
import { turboProject } from "./turbo.js";
import type { Store } from "./store.js";

const HEX32 = /^[0-9a-f]{32}$/;
const WAITING_FOR_TURN_WORDS = "Waiting for the current reply to finish before opening the terminal.";
const DEFAULT_POLL_MS = 50;

/** Resolve the compiled in-sandbox PTY bridge helper (same pattern as sandboxLaunchHelper). */
function ptyBridgeHelper(): string {
  const beside = fileURLToPath(new URL("./session-view-pty-bridge.js", import.meta.url));
  return existsSync(beside) ? beside : fileURLToPath(new URL("../dist/session-view-pty-bridge.js", import.meta.url));
}

function writeResizeFile(sizeFile: string, cols: number, rows: number): void {
  const tmp = `${sizeFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ cols, rows }), { mode: 0o600 });
  renameSync(tmp, sizeFile);
}

export type SessionViewOwner = {
  name: string;
  generation: number;
  localGeneration: number | null;
};

export type OpenSessionTerminalInput = {
  owner: SessionViewOwner;
  threadId: string;
  admit: () => string | null;
  size?: { cols: number; rows: number };
  /** When true (default), waits for a running `claude -p` turn to finish before opening. */
  waitForTurn?: boolean;
  /** Optional ceiling while waiting for a running `claude -p` turn to finish. */
  waitTimeoutMs?: number;
  /** Optional abort signal cancelling a waiting switch or in-flight launch before spawn. */
  signal?: AbortSignal;
};

export type OpenSessionTerminalResult =
  | { ok: true; terminalId: string; threadId: string; sessionId: string; alreadyOpen: boolean; waited: boolean; state: SessionViewState }
  | { ok: false; status: number; error: string; waiting?: boolean; state?: SessionViewState };

export type SessionViewCoordinatorOptions = {
  store: Store;
  directHost: DirectChatHost;
  terminalHost: TerminalHost | null;
  evidenceRoot?: string | null;
  now?: () => Date;
  env?: () => NodeJS.ProcessEnv;
  homeDir?: () => string;
  locateClaude?: () => string | null;
  fenceTurn?: DirectChatFenceFn;
  /** Live plan proof (defaults to livePlanLogin; tests with a fake claude pass null). */
  planLogin?: PlanLoginProof;
  /** Test seam for credential resolution. */
  credentialOf?: (thread: DirectChatThreadRow, binary: string, env: NodeJS.ProcessEnv) => Promise<Awaited<ReturnType<typeof directChatCredentialOf>>>;
  /** Test seam for tool broker preparation. */
  prepareTools?: (thread: DirectChatThreadRow, turnId: string) => Promise<ToolLaunchArgs | { refused: string } | null>;
  /** @internal Test-only launch wrapper (only allowed when NODE_ENV === "test"). Production always uses `confined()`. */
  testOnlyWrapCommand?: (binary: string, args: string[], fence: DirectChatTurnFence, cwd: string) => { file: string; args: string[]; env: Record<string, string> };
  /** Check whether an OS fence exists here (defaults to macosFenceAvailable() || linuxFenceAvailable()). */
  osFenceAvailable?: () => boolean;
  pollIntervalMs?: number;
  returnDelayMs?: number;
  onChanged?: (threadId: string) => void;
};

type ActiveSessionView = {
  threadId: string;
  owner: SessionViewOwner;
  terminalId: string;
  sessionId: string;
  follower: ClaudeTranscriptFollower;
  driver: TerminalPromptDriver;
  pollTimer: ReturnType<typeof setInterval>;
  ended: boolean;
};

type PendingSwitch = {
  owner: string;
  reason: string;
  waiters: Set<() => void>;
  cancelled: boolean;
};

export class SessionViewCoordinator {
  private readonly store: Store;
  private readonly directHost: DirectChatHost;
  private readonly terminalHost: TerminalHost | null;
  private readonly now: () => Date;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly homeDir: () => string;
  private readonly locateClaude: () => string | null;
  private readonly fenceTurn: DirectChatFenceFn;
  private readonly planLogin: PlanLoginProof;
  private readonly credentialOfFn: NonNullable<SessionViewCoordinatorOptions["credentialOf"]> | null;
  private readonly prepareToolsFn: NonNullable<SessionViewCoordinatorOptions["prepareTools"]> | null;
  private readonly wrapCommandFn: NonNullable<SessionViewCoordinatorOptions["testOnlyWrapCommand"]> | null;
  private readonly osFenceAvailable: () => boolean;
  private readonly pollIntervalMs: number;
  private readonly returnDelayMs: number;
  private readonly onChanged: (threadId: string) => void;

  private readonly active = new Map<string, ActiveSessionView>();
  private readonly pendingSwitches = new Map<string, PendingSwitch>();
  private readonly inFlightOpens = new Map<string, { owner: SessionViewOwner; promise: Promise<OpenSessionTerminalResult> }>();
  private closed = false;

  constructor(options: SessionViewCoordinatorOptions) {
    if (options.testOnlyWrapCommand !== undefined && process.env["NODE_ENV"] !== "test") {
      throw new Error("The test-only command wrapper is only available in tests.");
    }
    this.store = options.store;
    this.directHost = options.directHost;
    this.terminalHost = options.terminalHost;
    this.now = options.now ?? (() => new Date());
    this.env = options.env ?? (() => process.env);
    this.homeDir = options.homeDir ?? homedir;
    this.locateClaude = options.locateClaude ?? (() => locateDirectChatBinary("claude"));
    this.fenceTurn = options.fenceTurn ?? directChatFence(options.store, options.evidenceRoot ?? null);
    this.planLogin = options.planLogin !== undefined ? options.planLogin : livePlanLogin;
    this.credentialOfFn = options.credentialOf ?? null;
    this.prepareToolsFn = options.prepareTools ?? null;
    this.wrapCommandFn = options.testOnlyWrapCommand ?? null;
    this.osFenceAvailable = options.osFenceAvailable ?? (() => macosFenceAvailable() || linuxFenceAvailable());
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.returnDelayMs = options.returnDelayMs ?? 60;
    this.onChanged = options.onChanged ?? (() => {});

    const hook: DirectChatSessionViewHook = {
      isTerminalDriving: threadId => this.isTerminalDriving(threadId),
      isSwitchingToTerminal: threadId => this.pendingSwitches.has(threadId),
      queuedFollowUp: threadId => this.queuedFollowUpFor(threadId),
      sendMessage: input => this.sendFromChat(input),
      stopThread: (owner, threadId) => this.stopFromChat(owner, threadId),
      onTurnSettled: threadId => this.handleChatTurnSettled(threadId),
      onThreadDeleted: threadId => this.handleThreadDelete(threadId),
      onClose: () => this.close(),
    };
    this.directHost.setSessionViewHook(hook);
  }

  /** Whether a live terminal currently drives this Direct Chat thread. */
  isTerminalDriving(threadId: string): boolean {
    const entry = this.active.get(threadId);
    return entry !== undefined && !entry.ended;
  }

  /** Active terminal id for a thread (null when Chat drives). */
  terminalIdFor(threadId: string): string | null {
    const entry = this.active.get(threadId);
    return entry !== undefined && !entry.ended ? entry.terminalId : null;
  }

  /** Queued chat follow-ups waiting for the live terminal prompt, in the same shape as DirectChatHost. */
  queuedFollowUpFor(threadId: string): DirectChatQueuedFollowUp | null {
    const entry = this.active.get(threadId);
    if (entry === undefined || entry.ended) return null;
    const queued = entry.driver.queuedMessages().filter(item => item.turnId === null);
    if (queued.length === 0) return null;
    const first = queued[0]!;
    return {
      owner: entry.owner.name,
      requestId: first.requestId,
      requestIds: queued.map(item => item.requestId),
      prompt: queued.map(item => item.prompt).join("\n\n"),
      queuedAt: first.queuedAt,
      held: null,
    };
  }

  /**
   * Describe the session-view API state for one owned Direct Chat thread:
   * which views it offers, who is driving, why the terminal isn't available,
   * whether it is open, the terminal id to attach to, and any pending prompt.
   */
  describe(owner: string, threadId: string, opts?: { terminalProblem?: string | null }): SessionViewState | null {
    if (!HEX32.test(threadId)) return null;
    const thread = this.directHost.getThreadRecord(owner, threadId);
    if (thread === null) return null;

    const entry = this.active.get(thread.id);
    const open = entry !== undefined && !entry.ended;
    const pending = this.pendingSwitches.get(thread.id);
    const unavailable = open ? null : this.unavailableReason(thread, opts?.terminalProblem ?? null);
    const pendingPrompt = open ? this.pendingPromptOf(entry) : null;

    return {
      views: unavailable === null ? ["chat", "terminal"] : ["chat"],
      driver: open ? "terminal" : "chat",
      open,
      terminalId: open ? entry.terminalId : null,
      terminalUnavailableReason: unavailable,
      ...(pending !== undefined ? { switchingToTerminal: true, switchingReason: pending.reason } : {}),
      ...(pendingPrompt !== null ? { pendingPrompt } : {}),
    };
  }

  /**
   * Open an existing Direct Chat as a live Claude terminal on ITS OWN session,
   * clone, fence, network rules, config, and permission mode.
   */
  async openTerminal(input: OpenSessionTerminalInput): Promise<OpenSessionTerminalResult> {
    if (this.closed) return { ok: false, status: 503, error: "The console is stopping." };
    if (input.signal?.aborted) return { ok: false, status: 409, error: "Opening the terminal was cancelled." };
    if (!HEX32.test(input.threadId)) return { ok: false, status: 400, error: "Invalid chat thread id." };
    const thread = this.directHost.getThreadRecord(input.owner.name, input.threadId);
    if (thread === null) return { ok: false, status: 404, error: "Chat thread not found." };

    // Already open: return the same terminal to its matching owner/session, never a second copy.
    const existing = this.active.get(thread.id);
    if (existing !== undefined && !existing.ended) {
      if (!sameOwnerSession(existing.owner, input.owner)) {
        return { ok: false, status: 404, error: "Chat thread not found." };
      }
      const state = this.describe(input.owner.name, thread.id)!;
      return { ok: true, terminalId: existing.terminalId, threadId: thread.id, sessionId: existing.sessionId, alreadyOpen: true, waited: false, state };
    }

    // Coalesce concurrent open requests from the same owner session.
    const inFlight = this.inFlightOpens.get(thread.id);
    if (inFlight !== undefined) {
      if (!sameOwnerSession(inFlight.owner, input.owner)) {
        return { ok: false, status: 404, error: "Chat thread not found." };
      }
      if (input.signal === undefined) return inFlight.promise;
      return new Promise<OpenSessionTerminalResult>(resolve => {
        let done = false;
        const finish = (result: OpenSessionTerminalResult) => {
          if (done) return;
          done = true;
          input.signal?.removeEventListener("abort", onAbort);
          resolve(result);
        };
        const onAbort = () => finish({ ok: false, status: 409, error: "Opening the terminal was cancelled." });
        if (input.signal!.aborted) return onAbort();
        input.signal!.addEventListener("abort", onAbort, { once: true });
        void inFlight.promise.then(finish);
      });
    }

    const work = this.openTerminalImpl(input, thread);
    this.inFlightOpens.set(thread.id, { owner: input.owner, promise: work });
    try {
      return await work;
    } finally {
      this.inFlightOpens.delete(thread.id);
    }
  }

  /** Cancel an in-flight "wait for the reply, then open the terminal" switch for an owned thread. */
  cancelSwitch(owner: string, threadId: string): { ok: true; cancelled: boolean } | { ok: false; status: number; error: string } {
    if (!HEX32.test(threadId)) return { ok: false, status: 400, error: "Invalid chat thread id." };
    const thread = this.directHost.getThreadRecord(owner, threadId);
    if (thread === null) return { ok: false, status: 404, error: "Chat thread not found." };
    const pending = this.pendingSwitches.get(thread.id);
    if (pending === undefined) return { ok: true, cancelled: false };
    if (pending.owner !== owner) return { ok: false, status: 404, error: "Chat thread not found." };
    pending.cancelled = true;
    this.pendingSwitches.delete(thread.id);
    for (const wake of [...pending.waiters]) wake();
    pending.waiters.clear();
    this.onChanged(thread.id);
    return { ok: true, cancelled: true };
  }

  /** Close an open terminal for an owned thread and return the chat to `claude -p`. */
  async closeTerminal(owner: string, threadId: string): Promise<{ ok: true; closed: boolean } | { ok: false; status: number; error: string }> {
    if (!HEX32.test(threadId)) return { ok: false, status: 400, error: "Invalid chat thread id." };
    const thread = this.directHost.getThreadRecord(owner, threadId);
    if (thread === null) return { ok: false, status: 404, error: "Chat thread not found." };
    const entry = this.active.get(thread.id);
    if (entry === undefined || entry.ended || this.terminalHost === null) {
      return { ok: true, closed: false };
    }
    await this.terminalHost.close(entry.terminalId, "owner");
    return { ok: true, closed: true };
  }

  /**
   * Explicit Requirement 4 guard: Toolroll NEVER types an approval, permission
   * answer, or menu choice into a terminal. When a prompt is terminal-only,
   * any chat-side attempt to answer it is refused with plain words.
   */
  answerPrompt(owner: string, threadId: string): { ok: false; status: number; error: string } {
    if (!HEX32.test(threadId) || this.directHost.getThreadRecord(owner, threadId) === null) {
      return { ok: false, status: 404, error: "Chat thread not found." };
    }
    return { ok: false, status: 409, error: ANSWER_IN_TERMINAL_WORDS };
  }

  /**
   * Poll any persisted session-view transcripts after a Toolroll restart so
   * lines written right before shutdown/restart are caught up once, without
   * duplicating already-stored messages.
   */
  reconcileAfterRestart(threadId?: string): { checked: number; ingestedTurns: number; unsafe: string[] } {
    const states = listPersistedSessionViews(this.directHost.stateRoot);
    let checked = 0;
    let ingestedTurns = 0;
    const unsafe: string[] = [];
    for (const saved of states) {
      if (threadId !== undefined && saved.threadId !== threadId) continue;
      if (this.isTerminalDriving(saved.threadId)) continue;
      checked += 1;
      const follower = new ClaudeTranscriptFollower({
        store: this.store,
        stateRoot: this.directHost.stateRoot,
        threadId: saved.threadId,
        configDir: saved.configDir,
        realClone: saved.realClone,
        sessionId: saved.sessionId,
        now: this.now,
        onChanged: (turnId, event) => this.directHost.notifyThreadChanged(saved.threadId, turnId, event),
        onFilesMayHaveChanged: () => this.refreshThreadDiffById(saved.threadId),
      });
      const res = follower.poll();
      ingestedTurns += res.turnsTouched;
      if (res.unsafeDetail !== null) unsafe.push(res.unsafeDetail);
      // Settle any turn left running when Toolroll crashed/restarted mid-answer.
      follower.interruptActiveTurn("Toolroll restarted before the answer finished.");
    }
    return { checked, ingestedTurns, unsafe };
  }

  /** Trigger an immediate transcript poll on an active session-view terminal (useful in tests & live refreshes). */
  pollThread(threadId: string): boolean {
    const entry = this.active.get(threadId);
    if (entry === undefined || entry.ended) return false;
    const res = entry.follower.poll();
    if (res.removed) {
      this.closeRemovedThread(entry);
      return false;
    }
    if (res.turnsTouched > 0) entry.driver.tryInjectNext();
    return res.advanced;
  }

  /** Stop all timers and pending switches on console shutdown. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pendingSwitches.values()) {
      pending.cancelled = true;
      for (const wake of pending.waiters) wake();
      pending.waiters.clear();
    }
    this.pendingSwitches.clear();
    for (const entry of this.active.values()) {
      clearInterval(entry.pollTimer);
      entry.driver.close();
    }
    this.active.clear();
  }

  private unavailableReason(thread: DirectChatThreadRow, terminalProblem: string | null): string | null {
    if (this.terminalHost === null) return terminalProblem ?? "Terminals aren't available on this computer.";
    if (thread.isLegacy) return "Imported chats are read-only history.";
    if (thread.provider !== "claude") {
      return `Live terminal view isn't available for ${directChatProviderLabel(thread.provider)} chats yet.`;
    }
    if (thread.gitDir === null || thread.configSha256 === null) {
      return "This chat has no isolated Git folder, so its terminal can't be fenced.";
    }
    const managed = assertManagedClonePath(this.directHost.stateRoot, thread.clonePath);
    if (!managed.ok) return managed.error;
    if (!this.osFenceAvailable()) {
      return "This computer can't confine the chat's terminal, so it can't open.";
    }
    const policyRefusal = this.store.sessionPolicyRefusal("claude", null, "live terminals");
    if (policyRefusal !== null) return policyRefusal;
    if (this.locateClaude() === null) {
      return "Claude Code isn't installed on this computer (`claude` is not on PATH).";
    }
    return null;
  }

  private pendingPromptOf(entry: ActiveSessionView): SessionViewPendingPrompt | null {
    return entry.driver.pendingTerminalPrompt() ?? entry.follower.pendingQuestionPrompt();
  }

  private async openTerminalImpl(input: OpenSessionTerminalInput, initialThread: DirectChatThreadRow): Promise<OpenSessionTerminalResult> {
    const initialUnavailable = this.unavailableReason(initialThread, null);
    if (initialUnavailable !== null) {
      const described = this.describe(input.owner.name, initialThread.id);
      return { ok: false, status: 409, error: initialUnavailable, ...(described === null ? {} : { state: described }) };
    }
    const refusedEarly = input.admit();
    if (refusedEarly !== null) return { ok: false, status: 403, error: refusedEarly };

    // Wait cleanly if a `claude -p` turn is currently running on this chat.
    let waited = false;
    if (this.directHost.isTurnRunning(initialThread.id)) {
      if (input.waitForTurn === false) {
        return {
          ok: false,
          status: 409,
          waiting: true,
          error: WAITING_FOR_TURN_WORDS,
          state: {
            ...(this.describe(input.owner.name, initialThread.id)!),
            switchingToTerminal: true,
            switchingReason: WAITING_FOR_TURN_WORDS,
          },
        };
      }
      waited = true;
      const waitOutcome = await this.waitForChatTurn(initialThread.id, input.owner.name, input.waitTimeoutMs, input.signal);
      if (!waitOutcome.ok) {
        return {
          ok: false,
          status: waitOutcome.status,
          error: waitOutcome.error,
          ...(waitOutcome.waiting ? { waiting: true } : {}),
        };
      }
    }

    // Re-read thread and re-check authority right after waiting (check at moment of use).
    if (this.closed) return { ok: false, status: 503, error: "The console is stopping." };
    if (input.signal?.aborted) return { ok: false, status: 409, error: "Opening the terminal was cancelled." };
    const refusedNow = input.admit();
    if (refusedNow !== null) return { ok: false, status: 403, error: refusedNow };
    const thread = this.directHost.getThreadRecord(input.owner.name, input.threadId);
    if (thread === null) return { ok: false, status: 404, error: "Chat thread not found." };
    if (this.directHost.isTurnRunning(thread.id)) {
      return { ok: false, status: 409, waiting: true, error: WAITING_FOR_TURN_WORDS };
    }
    const unavailableNow = this.unavailableReason(thread, null);
    if (unavailableNow !== null) return { ok: false, status: 409, error: unavailableNow };

    const managed = assertManagedClonePath(this.directHost.stateRoot, thread.clonePath);
    if (!managed.ok) return { ok: false, status: 409, error: managed.error };
    const binding = this.directHost.bindingOf(thread);
    if (binding === null) return { ok: false, status: 409, error: "This chat has no isolated Git folder, so its terminal can't be fenced." };
    const trustedGit = assertTrustedCloneGit(binding);
    if (!trustedGit.ok) return { ok: false, status: 409, error: trustedGit.error };

    const binary = this.locateClaude();
    if (binary === null) return { ok: false, status: 409, error: "Claude Code isn't installed on this computer (`claude` is not on PATH)." };

    // Determine session id: --resume <existing> or --session-id <fresh uuid> for a new chat.
    let sessionId = thread.providerSessionId;
    let resuming = false;
    if (sessionId !== null && sessionId !== "") {
      if (!SAFE_SESSION_ID.test(sessionId)) {
        return { ok: false, status: 409, error: "This chat's Claude session id isn't valid to resume." };
      }
      resuming = true;
    } else {
      sessionId = randomUUID();
      resuming = false;
    }

    const rawBaseEnv = this.env();
    const home = this.homeDir();
    const sanitizedEnv = buildSanitizedChildEnv("claude", rawBaseEnv, home);

    // Establish Claude credential (subscription vs API key), matching DirectChatHost.
    const credRes = this.credentialOfFn !== null
      ? await this.credentialOfFn(thread, binary, sanitizedEnv)
      : await directChatCredentialOf("claude", { binary, env: sanitizedEnv, cwd: managed.realClone, planLogin: this.planLogin });
    if (!credRes.ok) return { ok: false, status: 409, error: credRes.problem };
    const credential: DirectChatCredential = credRes.credential;

    const refusedAfterCred = input.admit();
    if (refusedAfterCred !== null) return { ok: false, status: 403, error: refusedAfterCred };

    // Prepare project tools (brokered) and materialized project skills.
    const launchId = randomBytes(16).toString("hex");
    const tools = this.prepareToolsFn !== null
      ? await this.prepareToolsFn(thread, launchId)
      : await this.prepareDefaultTools(thread, launchId);
    if (tools !== null && "refused" in tools) return { ok: false, status: 409, error: tools.refused };

    const skills = this.prepareSkills(thread.repo, `sv-${launchId.slice(0, 12)}`);
    const cleanupResources = async (fence: DirectChatTurnFence | null) => {
      try { tools?.cleanup(); } catch { /* best effort */ }
      try { await fence?.close(); } catch { /* best effort */ }
      if (skills.dir !== null) {
        try { rmSync(skills.dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    };

    // Build the chat's own fence (never run unfenced!).
    const fenceRes = await this.fenceTurn({
      stateRoot: this.directHost.stateRoot,
      repo: thread.repo,
      clone: managed.realClone,
      gitDir: thread.gitDir!,
      skills: skills.manifest,
      tools,
    });
    if ("problem" in fenceRes) {
      await cleanupResources(null);
      return { ok: false, status: 409, error: fenceRes.problem };
    }
    if ("unfenced" in fenceRes) {
      await cleanupResources(null);
      return { ok: false, status: 409, error: "This computer can't confine the chat's terminal, so nothing was started." };
    }
    const fence = fenceRes;

    // Re-check credential hasn't changed right before launch.
    if (this.credentialOfFn === null) {
      const changed = directChatCredentialHolds("claude", credential, { env: sanitizedEnv, cwd: managed.realClone });
      if (changed !== null) {
        await cleanupResources(fence);
        return { ok: false, status: 409, error: changed };
      }
    }

    // Interactive prompts belong to Claude's terminal, outside the chat decision channel.
    const turbo = turboProject(this.store, thread.repo).enabled;
    const ask = [".env*", "*.pem", "*.key", "**/.ssh/**", "**/.aws/**", "**/*credential*", "**/*secret*", "**/id_rsa*", "**/id_ed25519*"]
      .flatMap(pattern => ["Read", "Edit"].map(tool => `${tool}(${pattern.includes("/") ? pattern : "**/" + pattern})`));
    const claudeArgs: string[] = [
      "--permission-mode", ...(turbo ? ["default", "--settings", JSON.stringify({ permissions: { ask } })] : ["auto"]),
      ...(thread.modelId ? ["--model", thread.modelId] : []),
      ...(thread.effort ? ["--effort", thread.effort] : []),
      ...(resuming ? ["--resume", sessionId] : ["--session-id", sessionId]),
      ...(tools?.argv ?? []),
    ];

    // Wrap interactive Claude through the chat's real OS fence (`confined`).
    // On macOS Seatbelt, `SEATBELT_PTY` grants `file-ioctl` (`setRawMode` / `tcsetattr`) only on a
    // pseudo-terminal created INSIDE the sandbox (`com.apple.sandbox.pty`), so we put the outer
    // PTY in raw pass-through mode before `exec`ing `sandbox-exec` and run `session-view-pty-bridge`
    // inside the unmodified Seatbelt fence to allocate Claude's own inner PTY.
    const initialCols = input.size?.cols ?? 100;
    const initialRows = input.size?.rows ?? 30;
    const useMacBridge = this.wrapCommandFn === null && process.platform === "darwin";
    const sizeFile = useMacBridge ? join(fence.temp, "pty-size.json") : null;
    if (sizeFile !== null) {
      try { writeResizeFile(sizeFile, initialCols, initialRows); } catch { /* best effort */ }
    }
    let wrapped: { file: string; args: string[]; env: Record<string, string> };
    try {
      if (this.wrapCommandFn !== null) {
        wrapped = this.wrapCommandFn(binary, claudeArgs, fence, managed.realClone);
      } else if (useMacBridge) {
        const helper = ptyBridgeHelper();
        if (!existsSync(helper)) {
          await cleanupResources(fence);
          return { ok: false, status: 409, error: "Toolroll's sandbox terminal bridge isn't built yet, so nothing was started." };
        }
        const fenced = confined(process.execPath, [helper, binary, ...claudeArgs], {
          fence: fence.launch.fence,
          fenceGrants: fence.launch.fenceGrants,
          confinement: "required",
          cwd: managed.realClone,
          temp: fence.temp,
        });
        wrapped = {
          file: "/bin/sh",
          args: ["-c", '/bin/stty raw -echo 2>/dev/null; exec "$@"', "toolroll-pty-raw", fenced.file, ...fenced.args],
          env: {
            ...fenced.env,
            TOOLROLL_PTY_COLS: String(initialCols),
            TOOLROLL_PTY_ROWS: String(initialRows),
            ...(sizeFile === null ? {} : { TOOLROLL_PTY_SIZE_FILE: sizeFile }),
          },
        };
      } else {
        wrapped = confined(binary, claudeArgs, {
          fence: fence.launch.fence,
          fenceGrants: fence.launch.fenceGrants,
          confinement: "required",
          cwd: managed.realClone,
          temp: fence.temp,
        });
      }
    } catch (error) {
      await cleanupResources(fence);
      return { ok: false, status: 409, error: error instanceof Error ? error.message : "The chat's sandbox couldn't start the terminal." };
    }

    const launchEnv: NodeJS.ProcessEnv = withoutProtectedEnv(
      withoutLeadTokenEnv({
        ...sanitizedEnv,
        ...identityEnv(cloneCommitIdentity(binding)),
        ...tools?.env,
        ...(skills.dir !== null ? { TOOLROLL_SKILLS_DIR: skills.dir } : {}),
        ...(credential.source === "api-key" ? { [credential.envName]: credential.key } : {}),
        ...fence.env,
        ...wrapped.env,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
      }),
    );

    const configDir = claudeConfigDir(sanitizedEnv, home);
    let entryRef: ActiveSessionView | null = null;
    const follower = new ClaudeTranscriptFollower({
      store: this.store,
      stateRoot: this.directHost.stateRoot,
      threadId: thread.id,
      configDir,
      realClone: managed.realClone,
      sessionId,
      now: this.now,
      matchOutboundChat: (rawText, sanitizedText) => entryRef?.driver.matchTranscriptUserMessage(rawText, sanitizedText) ?? null,
      onChanged: (turnId, event) => {
        this.directHost.notifyThreadChanged(thread.id, turnId, event);
        this.onChanged(thread.id);
      },
      onFilesMayHaveChanged: () => this.refreshThreadDiffById(thread.id),
      onTurnSettled: () => entryRef?.driver.onTranscriptSettled(),
    });

    // Check if there are non-terminal (`claude -p`) turns already recorded so we don't duplicate them.
    const latestTurn = this.store.handle
      .prepare("SELECT log_path FROM direct_chat_turn WHERE thread_id = ? ORDER BY seq DESC LIMIT 1")
      .get(thread.id) as { log_path?: string } | undefined;
    const hasUnseededChatTurns = latestTurn !== undefined && !String(latestTurn.log_path ?? "").startsWith("tx:");
    const synced = follower.syncBeforeTerminalAttach(hasUnseededChatTurns);
    if (!synced.ok) {
      await cleanupResources(fence);
      return { ok: false, status: 409, error: synced.unsafeDetail ?? "Transcript folder failed safety verification." };
    }

    // Persist fresh sessionId before spawn so Chat and Terminal share the exact id from byte 0.
    if (!resuming) {
      this.store.handle
        .prepare("UPDATE direct_chat_thread SET provider_session_id = COALESCE(provider_session_id, ?), updated_at = ? WHERE id = ?")
        .run(sessionId, this.now().toISOString(), thread.id);
    }

    let terminalId = "";
    const driver = new TerminalPromptDriver({
      writeToPty: data => {
        if (terminalId === "" || this.terminalHost === null) return false;
        return this.terminalHost.input(terminalId, data, "driver");
      },
      isTranscriptBusy: () => follower.isBusy(),
      readScreen: () => (terminalId === "" || this.terminalHost === null ? null : this.terminalHost.screenText(terminalId)),
      isMirrorSynced: () => (terminalId === "" || this.terminalHost === null ? true : this.terminalHost.mirrorPending(terminalId) === 0),
      returnDelayMs: this.returnDelayMs,
      onInjected: turnId => {
        if (this.store.isClosed) return;
        this.store.handle
          .prepare("UPDATE direct_chat_turn SET log_path = 'session-view:injected' WHERE id = ? AND log_path = 'session-view:pending'")
          .run(turnId);
      },
      onStateChange: () => this.onChanged(thread.id),
    });

    try {
      const started = await this.terminalHost!.startDirectChat({
        owner: input.owner,
        threadId: thread.id,
        repo: thread.repo,
        branch: thread.branch,
        cwd: managed.realClone,
        program: "claude",
        command: { file: wrapped.file, args: wrapped.args, env: launchEnv },
        ...(input.size === undefined ? {} : { size: input.size }),
        admit: () => {
          if (this.closed) return "The console is stopping.";
          if (input.signal?.aborted) return "Opening the terminal was cancelled.";
          const current = this.directHost.getThreadRecord(input.owner.name, thread.id);
          if (current === null) return "This chat was removed.";
          if (current.provider !== "claude" || current.clonePath !== thread.clonePath || current.gitDir !== thread.gitDir) {
            return "This chat changed before its terminal started.";
          }
          if (this.directHost.isTurnRunning(thread.id)) return WAITING_FOR_TURN_WORDS;
          return input.admit();
        },
        onOutput: chunk => {
          if (entryRef !== null && !entryRef.ended) {
            const polled = follower.poll();
            if (polled.removed) {
              this.closeRemovedThread(entryRef);
              return;
            }
          }
          driver.onPtyOutput(chunk);
        },
        onHumanInput: data => driver.interceptHumanInput(data),
        ...(sizeFile === null ? {} : {
          onResize: (cols: number, rows: number) => {
            try { writeResizeFile(sizeFile, cols, rows); } catch { /* best effort */ }
          },
        }),
        onEnded: () => {
          if (entryRef === null || entryRef.ended) return;
          entryRef.ended = true;
          clearInterval(entryRef.pollTimer);
          driver.close();
          // Final transcript drain, then interrupt any turn that was mid-answer when the terminal exited.
          follower.poll();
          follower.interruptActiveTurn("The terminal closed before the answer finished.");
          this.refreshThreadDiffById(thread.id);
          if (this.active.get(thread.id) === entryRef) {
            this.active.delete(thread.id);
          }
          this.directHost.notifyThreadChanged(thread.id, null, "change");
          this.onChanged(thread.id);
        },
        cleanupExtra: async () => {
          await cleanupResources(fence);
        },
      });
      terminalId = started.id;
    } catch (error) {
      driver.close();
      await cleanupResources(fence);
      const message = error instanceof TerminalError ? error.message : error instanceof Error ? error.message : "The terminal didn't start.";
      return { ok: false, status: 409, error: message };
    }

    const pollTimer = setInterval(() => {
      if (this.closed || this.store.isClosed || entryRef === null || entryRef.ended) return;
      const res = follower.poll();
      if (res.removed) {
        this.closeRemovedThread(entryRef);
        return;
      }
      driver.tryInjectNext();
    }, this.pollIntervalMs);
    pollTimer.unref?.();

    const activeEntry: ActiveSessionView = {
      threadId: thread.id,
      owner: input.owner,
      terminalId,
      sessionId,
      follower,
      driver,
      pollTimer,
      ended: false,
    };
    entryRef = activeEntry;
    this.active.set(thread.id, activeEntry);
    this.directHost.notifyThreadChanged(thread.id, null, "change");
    this.onChanged(thread.id);

    const state = this.describe(input.owner.name, thread.id)!;
    return { ok: true, terminalId, threadId: thread.id, sessionId, alreadyOpen: false, waited, state };
  }

  private waitForChatTurn(threadId: string, owner: string, timeoutMs?: number, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; status: number; error: string; waiting?: boolean }> {
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, status: 409, error: "Opening the terminal was cancelled." });
    }
    let pending = this.pendingSwitches.get(threadId);
    if (pending === undefined) {
      pending = { owner, reason: WAITING_FOR_TURN_WORDS, waiters: new Set(), cancelled: false };
      this.pendingSwitches.set(threadId, pending);
      this.onChanged(threadId);
    }
    return new Promise(resolve => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (result: { ok: true } | { ok: false; status: number; error: string; waiting?: boolean }) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        pending!.waiters.delete(onWake);
        if (pending!.waiters.size === 0 && this.pendingSwitches.get(threadId) === pending) {
          this.pendingSwitches.delete(threadId);
          this.onChanged(threadId);
        }
        resolve(result);
      };
      const onAbort = () => {
        done({ ok: false, status: 409, error: "Opening the terminal was cancelled." });
      };
      const onWake = () => {
        if (pending!.cancelled || this.closed || signal?.aborted) {
          done({ ok: false, status: 409, error: "Opening the terminal was cancelled." });
          return;
        }
        if (this.directHost.getThreadRecord(owner, threadId) === null) {
          done({ ok: false, status: 404, error: "Chat thread not found." });
          return;
        }
        if (!this.directHost.isTurnRunning(threadId)) {
          done({ ok: true });
        }
      };
      pending!.waiters.add(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          done({ ok: false, status: 409, waiting: true, error: WAITING_FOR_TURN_WORDS });
        }, timeoutMs);
        timer.unref?.();
      }
      // Re-check immediately in case the turn finished between isTurnRunning and registering the waiter.
      onWake();
    });
  }

  private handleChatTurnSettled(threadId: string): void {
    const pending = this.pendingSwitches.get(threadId);
    if (pending === undefined) return;
    for (const wake of [...pending.waiters]) wake();
  }

  private handleThreadDelete(threadId: string): { ok: true } | { ok: false; status: number; code?: string; error: string } {
    const pending = this.pendingSwitches.get(threadId);
    if (pending !== undefined) {
      pending.cancelled = true;
      for (const wake of [...pending.waiters]) wake();
      this.pendingSwitches.delete(threadId);
    }
    const entry = this.active.get(threadId);
    if (entry !== undefined && !entry.ended) {
      if (this.terminalHost !== null) {
        void this.terminalHost.close(entry.terminalId, "owner");
      }
      return {
        ok: false,
        status: 409,
        code: "turn_stopping",
        error: "This chat's terminal is closing. Wait a moment for it to exit, then delete.",
      };
    }
    return { ok: true };
  }

  private closeRemovedThread(entry: ActiveSessionView): void {
    if (entry.ended) return;
    entry.ended = true;
    clearInterval(entry.pollTimer);
    entry.driver.close();
    if (this.active.get(entry.threadId) === entry) {
      this.active.delete(entry.threadId);
    }
    if (this.terminalHost !== null) {
      void this.terminalHost.close(entry.terminalId, "console");
    }
    this.onChanged(entry.threadId);
  }

  private async sendFromChat(input: {
    owner: string;
    threadId: string;
    requestId: string;
    prompt: string;
    queueIfRunning?: boolean;
    expectedPredecessor?: string;
  }): Promise<
    | { ok: true; turn: DirectChatTurnRow; created: boolean; queued?: false }
    | { ok: true; queued: true; queuedFollowUp: DirectChatQueuedFollowUp }
    | { ok: false; status: number; error: string }
  > {
    if (!HEX32.test(input.threadId) || !HEX32.test(input.requestId)) {
      return { ok: false, status: 400, error: "Invalid thread or request id." };
    }
    const trimmed = input.prompt.trim();
    if (trimmed === "") return { ok: false, status: 400, error: "Write a message first." };
    const thread = this.directHost.getThreadRecord(input.owner, input.threadId);
    if (thread === null) return { ok: false, status: 404, error: "Chat thread not found." };
    if (thread.isLegacy) return { ok: false, status: 409, error: "Imported chats are read-only history. Start a new chat to continue." };
    const managed = assertManagedClonePath(this.directHost.stateRoot, thread.clonePath);
    if (!managed.ok) return { ok: false, status: 409, error: managed.error };

    const entry = this.active.get(thread.id);
    if (entry === undefined || entry.ended) {
      return { ok: false, status: 409, error: "The terminal is no longer driving this chat. Send the message again." };
    }
    // Enforce single-owner isolation on chat messages too.
    if (entry.owner.name !== input.owner) {
      return { ok: false, status: 404, error: "Chat thread not found." };
    }

    // Idempotency: existing DB turn with this requestId.
    const existingTurn = this.directHost.getThread(input.owner, thread.id)?.turns.find(t => t.requestId === input.requestId);
    if (existingTurn !== undefined) {
      return { ok: true, turn: existingTurn, created: false };
    }
    // Idempotency: already queued in the terminal prompt driver.
    const alreadyQueued = entry.driver.findByRequestId(input.requestId);
    if (alreadyQueued !== null) {
      if (alreadyQueued.turnId !== null) {
        const turn = this.directHost.getThread(input.owner, thread.id)?.turns.find(t => t.id === alreadyQueued.turnId);
        if (turn !== undefined) return { ok: true, turn, created: false };
      }
      return {
        ok: true,
        queued: true,
        queuedFollowUp: {
          owner: input.owner,
          requestId: alreadyQueued.requestId,
          prompt: alreadyQueued.prompt,
          queuedAt: alreadyQueued.queuedAt,
        },
      };
    }

    if (input.expectedPredecessor !== undefined) {
      const last = predecessorUnchangedByLaterTurns(this.store.handle, thread.id, input.expectedPredecessor);
      if (!last.found || !last.unchanged) {
        return { ok: false, status: 409, error: "A newer reply arrived before your message was sent." };
      }
    }

    // If queueIfRunning is set and the terminal prompt isn't ready yet, queue without creating a DB turn until injection.
    if (input.queueIfRunning === true && !entry.driver.isReadyForChat()) {
      const queuedAt = this.now().toISOString();
      entry.driver.enqueue({
        requestId: input.requestId,
        turnId: null,
        prompt: trimmed,
        queuedAt,
        onInject: () => {
          const turnId = this.insertChatDrivenTurn(thread.id, input.requestId, trimmed);
          this.directHost.notifyThreadChanged(thread.id, turnId, "turn");
          this.onChanged(thread.id);
          return turnId;
        },
      });
      this.directHost.notifyThreadChanged(thread.id, null, "change");
      this.onChanged(thread.id);
      return {
        ok: true,
        queued: true,
        queuedFollowUp: { owner: input.owner, requestId: input.requestId, prompt: trimmed, queuedAt },
      };
    }

    const turnId = this.insertChatDrivenTurn(thread.id, input.requestId, trimmed);
    entry.driver.enqueue({
      requestId: input.requestId,
      turnId,
      prompt: trimmed,
    });
    const turn = this.directHost.getThread(input.owner, thread.id)?.turns.find(t => t.id === turnId);
    if (turn === undefined) return { ok: false, status: 500, error: "Could not save message." };
    this.directHost.notifyThreadChanged(thread.id, turnId, "turn");
    return { ok: true, turn, created: true };
  }

  private stopFromChat(owner: string, threadId: string): { ok: true; stopped: boolean; stopping: boolean } | { ok: false; status: number; error: string } {
    const entry = this.active.get(threadId);
    if (entry === undefined || entry.ended || entry.owner.name !== owner || this.terminalHost === null) {
      return { ok: true, stopped: false, stopping: false };
    }
    if (!entry.follower.isBusy()) return { ok: true, stopped: false, stopping: false };
    // Send Ctrl+C to interrupt the running answer without closing the terminal itself.
    this.terminalHost.input(entry.terminalId, "\x03", "driver");
    return { ok: true, stopped: false, stopping: true };
  }

  private insertChatDrivenTurn(threadId: string, requestId: string, prompt: string): string {
    const turnId = randomBytes(16).toString("hex");
    const stamp = this.now().toISOString();
    const safePrompt = sanitizeDisplay(prompt);
    this.store.transact(() => {
      const seqRow = this.store.handle
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM direct_chat_turn WHERE thread_id = ?")
        .get(threadId) as { max_seq?: number } | undefined;
      const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
      this.store.handle
        .prepare(
          "INSERT INTO direct_chat_turn (id, thread_id, seq, request_id, user_prompt, switched_from_provider, log_path, stderr_path, byte_offset, pid, start_identity, pgid, boot_id, status, stop_requested_at, assistant_text, error_text, created_at, finished_at) VALUES (?, ?, ?, ?, ?, NULL, 'session-view:pending', '', 0, NULL, NULL, NULL, NULL, 'running', NULL, '', NULL, ?, NULL)",
        )
        .run(turnId, threadId, nextSeq, requestId, safePrompt, stamp);
      const threadRow = this.store.handle
        .prepare("SELECT title FROM direct_chat_thread WHERE id = ?")
        .get(threadId) as { title?: string } | undefined;
      const currentTitle = typeof threadRow?.title === "string" ? threadRow.title : "";
      if (currentTitle === "" || currentTitle === "New chat") {
        const nextTitle = sanitizeLine(safePrompt.split(/\r?\n/)[0]?.trim() ?? safePrompt).slice(0, 72) || "New chat";
        this.store.handle.prepare("UPDATE direct_chat_thread SET title = ?, updated_at = ? WHERE id = ?").run(nextTitle, stamp, threadId);
      } else {
        this.store.handle.prepare("UPDATE direct_chat_thread SET updated_at = ? WHERE id = ?").run(stamp, threadId);
      }
    });
    return turnId;
  }

  private refreshThreadDiffById(threadId: string): void {
    if (this.store.isClosed) return;
    const row = this.store.handle
      .prepare("SELECT owner FROM direct_chat_thread WHERE id = ? AND archived_at IS NULL")
      .get(threadId) as { owner?: string } | undefined;
    if (row?.owner === undefined) return;
    const thread = this.directHost.getThreadRecord(row.owner, threadId);
    if (thread !== null) this.directHost.refreshDiffCache(thread);
  }

  private async prepareDefaultTools(thread: DirectChatThreadRow, turnId: string): Promise<ToolLaunchArgs | { refused: string } | null> {
    const untrusted = [thread.clonePath, ...(thread.gitDir === null ? [] : [thread.gitDir])];
    const prepared = await chatTurnTools(
      this.store,
      { turnId, threadId: thread.id, person: thread.owner, repo: thread.repo, agent: "claude" },
      { untrusted, containment: chatContainment(true), now: this.now() },
    );
    if (prepared === null || "refused" in prepared) return prepared;
    if (prepared.brokerPort === undefined) {
      prepared.cleanup();
      return null;
    }
    return prepared;
  }

  private prepareSkills(repo: string, label: string): { dir: string | null; manifest: SkillsManifest | null } {
    try {
      const snap = effectiveSkillsForRepo(this.store, repo);
      if (snap.packages.length === 0) return { dir: null, manifest: null };
      const materialized = materializeProjectSkills(snap, join(this.directHost.stateRoot, "direct-chat", "skills"), label);
      return { dir: materialized.directory, manifest: materialized.manifest };
    } catch {
      return { dir: null, manifest: null };
    }
  }
}

function sameOwnerSession(a: SessionViewOwner, b: SessionViewOwner): boolean {
  return a.name === b.name && a.generation === b.generation && a.localGeneration === b.localGeneration;
}
