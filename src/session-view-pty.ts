/**
 * PTY prompt-readiness detection, permission/menu blocking, and bracketed-paste
 * chat message injection for a Direct Chat driven by a live terminal.
 *
 * Security invariant (Requirement 4): Toolroll NEVER types an approval,
 * permission answer, trust response, or menu choice into a terminal. The only
 * bytes written on behalf of Chat are a person's chat message wrapped in
 * bracketed paste (\x1b[200~...\x1b[201~) with all ESC/C0/C1 control codes
 * stripped, followed by Return (\r), and ONLY when the prompt is verified idle
 * and free of any trust/permission/menu prompt.
 */
import type { SessionViewPendingPrompt } from "./contracts/session-view.js";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";
export const ANSWER_IN_TERMINAL_WORDS = "Answer this in the terminal";

/** Maximum recent screen characters kept in the rolling detector buffer. */
const SCREEN_BUFFER_MAX = 32_768;
/** How long the person must have stopped typing before an empty prompt on the screen counts as an abandoned draft; a
 * sent line waits longer, so the turn it starts is in the transcript first. */
const DRAFT_QUIET_MS = 500;
const SUBMIT_QUIET_MS = 1_500;

/**
 * Sanitize a chat message before wrapping it in bracketed paste:
 * - normalize CRLF and bare CR to LF
 * - strip ESC (\x1b), all C0 controls except \n and \t, DEL (\x7f), and C1 controls (\x80-\x9f)
 * This makes bracketed-paste breakout (\x1b[201~...), Ctrl+C, CSI/OSC injection,
 * and raw menu keystroke injection impossible.
 */
export function sanitizeForBracketedPaste(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Wrap a sanitized chat message in bracketed paste framing (without Return). */
export function formatBracketedPaste(text: string): string {
  return `${BRACKETED_PASTE_START}${sanitizeForBracketedPaste(text)}${BRACKETED_PASTE_END}`;
}

/** Normalize message text for matching chat-injected prompts against Claude transcript lines. */
function normalizePromptMatch(text: string): string {
  return sanitizeForBracketedPaste(text).trim().replace(/\n{3,}/g, "\n\n");
}

/**
 * Strip ANSI/VT escape sequences and process bare carriage-return overwrites so
 * prompt and permission-dialog detectors inspect rendered terminal text.
 */
export function stripAnsiForDetection(raw: string): string {
  // Remove OSC, DCS/APC/PM/SOS, CSI, and two-byte ESC sequences.
  const withoutEscapes = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x9d[^\x07\x9c]*\x9c/g, "")
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x9c)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, " ")
    .replace(/\x1b[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");

  const lines = withoutEscapes.replace(/\r\n/g, "\n").split("\n");
  const rendered: string[] = [];
  for (const line of lines) {
    if (!line.includes("\r")) {
      rendered.push(line);
      continue;
    }
    const parts = line.split("\r");
    let chosen = "";
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i]!.trim() !== "") {
        chosen = parts[i]!;
        break;
      }
    }
    rendered.push(chosen);
  }
  return rendered.join("\n");
}

const TRUST_PROMPT_RE = /do you trust|trust this folder|trust the files in this folder|quick safety check|yes,\s*i trust this folder/i;
const PERMISSION_PROMPT_RE = /do you want to (?:proceed|allow|run|create|edit|make|use|overwrite|delete)|allow once|allow always|yes,\s*(?:allow|proceed)|don['’]t ask again|allow during this session|permission required/i;
const MENU_PROMPT_RE = /enter to confirm|esc to cancel|use arrow keys|select an option|press enter to select|↑\/↓|up\/down to navigate/i;
const NUMBERED_CHOICE_ONE_RE = /(?:^|\s)[❯>]?\s*1\.\s*(?:yes|allow|approve|proceed|trust)\b/i;
const NUMBERED_CHOICE_TWO_RE = /(?:^|\s)2\.\s*(?:no|deny|cancel|always|yes|allow)\b/i;
const QUESTION_PROMPT_RE = /select login method|paste code here|press enter to continue|type your answer/i;
const BUSY_TAIL_RE = /esc to interrupt|ctrl\+c to interrupt|ctrl-c to interrupt|interrupt to cancel|working…|thinking…|running…/i;

/** An empty idle Claude prompt line (plain `>` / `❯` or boxed `│ ❯ │`). */
const IDLE_PROMPT_LINE_RE = /^(?:│\s*)?[❯>]\s*(?:│)?$/;

/** A full-width rule, as above and below Claude's input box. */
const RULE_LINE_RE = /^[─━═]{8,}$/;

/** Footer lines Claude Code draws beneath its idle prompt (borders, mode bar, shortcuts). */
const FOOTER_LINE_RE = /^(?:[─━═╭╮╰╯┌┐└┘├┤┬┴┼│\s]+|\?\s*for shortcuts.*|.*(?:auto mode|shift\+tab|bypass permissions|accept edits|plan mode|ctrl\+o|for shortcuts).*)$/i;

/**
 * Inspect rendered terminal text for any trust prompt, permission dialog,
 * interactive menu, or question prompt. Returns non-null when Toolroll must
 * NOT inject chat messages and Chat should tell the person "Answer this in the terminal".
 */
export function detectBlockedTerminalPrompt(screenText: string): SessionViewPendingPrompt | null {
  const nonEmpty = screenText.split("\n").map(line => line.trim()).filter(Boolean);
  const windowText = nonEmpty.slice(-24).join("\n");
  if (windowText === "") return null;
  if (TRUST_PROMPT_RE.test(windowText)) {
    return { kind: "trust", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS };
  }
  if (PERMISSION_PROMPT_RE.test(windowText)) {
    return { kind: "permission", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS };
  }
  if (/type something else/i.test(windowText) && MENU_PROMPT_RE.test(windowText)) {
    return { kind: "question", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS };
  }
  if (MENU_PROMPT_RE.test(windowText) || (NUMBERED_CHOICE_ONE_RE.test(windowText) && NUMBERED_CHOICE_TWO_RE.test(windowText))) {
    return { kind: "menu", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS };
  }
  if (QUESTION_PROMPT_RE.test(windowText)) {
    return { kind: "question", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS };
  }
  return null;
}

/**
 * True only when the terminal shows an empty, idle input prompt with no
 * permission/trust/menu dialog and no active busy indicator after it.
 */
export function detectPromptReady(screenText: string): boolean {
  if (detectBlockedTerminalPrompt(screenText) !== null) return false;
  const nonEmpty = screenText.split("\n").map(line => line.trim()).filter(Boolean);
  if (nonEmpty.length === 0) return false;
  const tail = nonEmpty.slice(-8);
  if (BUSY_TAIL_RE.test(tail.slice(-6).join("\n"))) return false;
  // Claude's own input box: an empty prompt between two rules. What is under it is the person's status line, in any words.
  const boxed = nonEmpty.slice(-12);
  if (boxed.some((line, i) => IDLE_PROMPT_LINE_RE.test(line) && RULE_LINE_RE.test(boxed[i - 1] ?? "") && RULE_LINE_RE.test(boxed[i + 1] ?? ""))) return true;
  let promptIdx = -1;
  for (let i = tail.length - 1; i >= Math.max(0, tail.length - 6); i -= 1) {
    if (IDLE_PROMPT_LINE_RE.test(tail[i]!)) {
      promptIdx = i;
      break;
    }
  }
  if (promptIdx === -1) return false;
  const after = tail.slice(promptIdx + 1);
  if (after.length > 3) return false;
  return after.every(line => FOOTER_LINE_RE.test(line));
}

export type OutboundChatDelivery = {
  requestId: string;
  turnId: string | null;
  prompt: string;
  normalizedPrompt: string;
  queuedAt: string;
  state: "queued" | "injecting" | "injected" | "matched";
  onInject?: () => string | null;
};

export type TerminalPromptDriverOptions = {
  /** Write raw bytes to the live PTY. Returns false if the PTY input queue is full. */
  writeToPty: (data: string) => boolean;
  /** True while the transcript shows an unfinished turn or pending tool call. */
  isTranscriptBusy: () => boolean;
  /** Optional synchronous rendered screen snapshot (e.g. from ScreenMirror). */
  readScreen?: () => string | null;
  /** Optional check that ScreenMirror has caught up with all written PTY output. */
  isMirrorSynced?: () => boolean;
  /** Delay between bracketed-paste end and Return (\r) so Ink TUI flushes the paste first. */
  returnDelayMs?: number;
  now?: () => number;
  /** Called right as a queued/pending message is actually written to the PTY. */
  onInjected?: (turnId: string, requestId: string) => void;
  /** Called when blocked-prompt state changes (e.g., permission prompt appeared/cleared). */
  onStateChange?: () => void;
};

/**
 * Coordinates safe Chat -> Terminal bracketed-paste injection while respecting
 * prompt readiness, active human typing, transcript busy state, and never typing
 * into permission/trust/menu prompts.
 */
export class TerminalPromptDriver {
  private rawTail = "";
  private humanDraftActive = false;
  private awaitingTurnAfterSubmit = false;
  private awaitingFreshOutput = false;
  private lastHumanInputAt = 0;
  private drawnSinceHumanInput = true;
  private closed = false;
  private blockedPrompt: SessionViewPendingPrompt | null = null;
  private readonly queue: OutboundChatDelivery[] = [];
  private readonly deferredHumanInput: string[] = [];
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly returnDelayMs: number;
  private readonly now: () => number;

  constructor(private readonly options: TerminalPromptDriverOptions) {
    this.returnDelayMs = options.returnDelayMs ?? 60;
    this.now = options.now ?? Date.now;
  }

  /** Feed raw PTY output bytes from the running terminal. */
  onPtyOutput(chunk: string): void {
    if (this.closed) return;
    this.awaitingFreshOutput = false;
    this.drawnSinceHumanInput = true;
    // Clear-screen / alternate-screen redraw starts a fresh visible view for detection.
    if (chunk.includes("\x1b[2J") || chunk.includes("\x1b[3J") || chunk.includes("\x1b[?1049h")) {
      const idx = Math.max(chunk.lastIndexOf("\x1b[2J"), chunk.lastIndexOf("\x1b[3J"), chunk.lastIndexOf("\x1b[?1049h"));
      this.rawTail = chunk.slice(idx);
      this.humanDraftActive = false;
    } else {
      this.rawTail += chunk;
      if (this.rawTail.length > SCREEN_BUFFER_MAX) {
        this.rawTail = this.rawTail.slice(-SCREEN_BUFFER_MAX);
      }
    }
    this.refreshState();
    this.tryInjectNext();
  }

  /** True during the brief bracketed-paste -> Return gap so human input never collides mid-paste. */
  isInjecting(): boolean {
    return this.queue.some(item => item.state === "injecting");
  }

  /**
   * Observe human keystrokes sent over WebSocket/phone.
   * Returns `true` if a bracketed paste is mid-flight and the human's bytes were
   * buffered to flush immediately after Return (`\r`), preventing line corruption.
   */
  interceptHumanInput(data: string): boolean {
    if (this.closed || data === "") return false;
    if (this.isInjecting()) {
      this.deferredHumanInput.push(data);
      return true;
    }
    this.noteHumanInput(data);
    return false;
  }

  /** Observe human keystrokes sent over WebSocket/phone so chat never collides with an active draft. */
  noteHumanInput(data: string): void {
    if (this.closed || data === "") return;
    this.lastHumanInputAt = this.now();
    this.drawnSinceHumanInput = false;
    for (let i = 0; i < data.length; i += 1) {
      const ch = data[i]!;
      const code = ch.charCodeAt(0);
      if (ch === "\r" || ch === "\n") {
        this.humanDraftActive = false;
        this.awaitingTurnAfterSubmit = true;
        this.awaitingFreshOutput = true;
        // Clear stale ready prompt from rolling buffer until Claude draws the next prompt.
        this.rawTail = "";
      } else if (code === 0x03 || code === 0x15) {
        // Ctrl+C / Ctrl+U cancels the current line draft.
        this.humanDraftActive = false;
      } else if (code === 0x1b) {
        // Skip CSI / bracketed paste markers when scanning human input.
        if (data[i + 1] === "[") {
          let j = i + 2;
          while (j < data.length && data.charCodeAt(j) >= 0x20 && data.charCodeAt(j) <= 0x3f) j += 1;
          i = j;
        }
      } else if (code >= 0x20 && code !== 0x7f) {
        // Keystrokes while a permission/trust/menu dialog is visible answer that dialog (often single-key, no Return),
        // not a chat prompt draft.
        if (this.blockedPrompt === null) {
          this.humanDraftActive = true;
        }
      }
    }
  }

  /** Notify the driver that the transcript caught up or a turn completed. */
  onTranscriptSettled(): void {
    this.awaitingTurnAfterSubmit = false;
    this.refreshState();
    this.tryInjectNext();
  }

  /** The drawn screen when it has caught up with everything the program wrote, else null. A dialog is read from it:
   * Claude redraws only what changed, so the raw output rarely holds a whole dialog, and keeps ones long gone. */
  private drawnScreen(): string | null {
    if (this.options.isMirrorSynced?.() === false) return null;
    const screen = this.options.readScreen?.() ?? null;
    return screen === null || screen.trim() === "" ? null : screen;
  }

  /** Current screen text preferring synced ScreenMirror and falling back to fresh rolling output. */
  currentScreenText(): string {
    if (this.awaitingFreshOutput) return "";
    const tail = stripAnsiForDetection(this.rawTail);
    const mirrorSynced = this.options.isMirrorSynced?.() ?? true;
    const mirror = mirrorSynced && !this.awaitingTurnAfterSubmit ? this.options.readScreen?.() : null;
    if (mirror !== null && mirror !== undefined && mirror.trim() !== "") {
      // Fail closed if fresh tail already shows a blocked prompt not yet painted into mirror.
      if (detectBlockedTerminalPrompt(tail) !== null && detectBlockedTerminalPrompt(mirror) === null) {
        return `${mirror}\n${tail}`;
      }
      return mirror;
    }
    return tail;
  }

  /** Non-null when the terminal currently displays a trust/permission/menu/question prompt. */
  pendingTerminalPrompt(): SessionViewPendingPrompt | null {
    return this.blockedPrompt;
  }

  /** True when the terminal is ready to receive a bracketed-paste chat message right now. */
  isReadyForChat(): boolean {
    if (this.closed || this.awaitingFreshOutput || this.options.isTranscriptBusy()) return false;
    if (this.humanDraftActive || this.awaitingTurnAfterSubmit) this.forgetSettledInput();
    if (this.humanDraftActive) return false;
    if (this.awaitingTurnAfterSubmit) {
      // Wait until fresh output shows a new idle prompt after a human submitted a line.
      const tail = stripAnsiForDetection(this.rawTail);
      if (!detectPromptReady(tail)) return false;
      this.awaitingTurnAfterSubmit = false;
    }
    const screen = this.currentScreenText();
    if (detectBlockedTerminalPrompt(this.drawnScreen() ?? screen) !== null || detectBlockedTerminalPrompt(screen) !== null) return false;
    return detectPromptReady(screen);
  }

  /** A draft the person cleared, or a line that started no turn (`/model`, then Esc), is over once the drawn screen
   * shows an empty prompt and they have stopped typing. Keystrokes alone can't tell: the screen can. */
  private forgetSettledInput(): void {
    const quiet = this.now() - this.lastHumanInputAt;
    if (!this.drawnSinceHumanInput || quiet < (this.awaitingTurnAfterSubmit ? SUBMIT_QUIET_MS : DRAFT_QUIET_MS)) return;
    const screen = this.drawnScreen();
    if (screen === null || !detectPromptReady(screen)) return;
    this.humanDraftActive = false;
    this.awaitingTurnAfterSubmit = false;
  }

  /** Check if a requestId is already queued or in-flight. */
  findByRequestId(requestId: string): OutboundChatDelivery | null {
    return this.queue.find(item => item.requestId === requestId) ?? null;
  }

  /** Queued (not yet injected) messages waiting for the terminal prompt. */
  queuedMessages(): readonly OutboundChatDelivery[] {
    return this.queue.filter(item => item.state === "queued");
  }

  /**
   * Enqueue a chat message for bracketed-paste delivery into the terminal.
   * Injects immediately if the prompt is ready and nothing else is ahead of it;
   * otherwise waits cleanly until the prompt is ready.
   */
  enqueue(input: { requestId: string; turnId: string | null; prompt: string; queuedAt?: string; onInject?: () => string | null }): OutboundChatDelivery {
    const existing = this.findByRequestId(input.requestId);
    if (existing !== null) return existing;
    const item: OutboundChatDelivery = {
      requestId: input.requestId,
      turnId: input.turnId,
      prompt: input.prompt,
      normalizedPrompt: normalizePromptMatch(input.prompt),
      queuedAt: input.queuedAt ?? new Date(this.now()).toISOString(),
      state: "queued",
      ...(input.onInject === undefined ? {} : { onInject: input.onInject }),
    };
    this.queue.push(item);
    this.tryInjectNext();
    return item;
  }

  /**
   * Match an incoming `user` transcript line against an injected (or queued)
   * chat delivery so chat-originated messages are bound to their existing turn
   * instead of stored twice.
   */
  matchTranscriptUserMessage(rawText: string, sanitizedText: string): { turnId: string; requestId: string } | null {
    const rawNorm = normalizePromptMatch(rawText);
    const sanNorm = normalizePromptMatch(sanitizedText);
    // Prefer already-injected entries first; allow queued only if matched during injection race.
    const idx = this.queue.findIndex(item =>
      (item.state === "injected" || item.state === "injecting")
      && item.turnId !== null
      && (item.normalizedPrompt === rawNorm || item.normalizedPrompt === sanNorm || normalizePromptMatch(item.prompt) === sanNorm));
    if (idx === -1) return null;
    const matched = this.queue[idx]!;
    matched.state = "matched";
    this.queue.splice(idx, 1);
    return { turnId: matched.turnId!, requestId: matched.requestId };
  }

  /** Trigger an injection check (e.g. after a poll tick or turn completion). */
  tryInjectNext(): boolean {
    if (this.closed) return false;
    this.refreshState();
    // Never overlap two injected messages before the first has been picked up by the transcript.
    if (this.queue.some(item => item.state === "injecting" || item.state === "injected")) return false;
    const next = this.queue.find(item => item.state === "queued");
    if (next === undefined) return false;
    if (!this.isReadyForChat()) return false;

    next.state = "injecting";
    try {
      if (next.turnId === null && next.onInject !== undefined) {
        next.turnId = next.onInject();
      }
      if (next.turnId !== null) {
        this.options.onInjected?.(next.turnId, next.requestId);
      }
    } catch (error) {
      // Nothing is typed yet. What couldn't be saved (a busy database) waits its turn again.
      next.state = "queued";
      throw error;
    }
    const paste = formatBracketedPaste(next.prompt);
    const wrote = this.options.writeToPty(paste);
    if (!wrote) {
      next.state = "queued";
      return false;
    }
    // Consume the ready prompt marker so a second message never rides the same prompt.
    this.rawTail = "";
    this.awaitingFreshOutput = true;
    const sendReturn = () => {
      if (this.closed) return;
      // Re-check blocked prompt right before pressing Return: never confirm a dialog.
      if (this.blockedPrompt === null) {
        this.options.writeToPty("\r");
        if (next.state === "injecting") next.state = "injected";
      }
      if (this.deferredHumanInput.length > 0) {
        const pending = this.deferredHumanInput.splice(0, this.deferredHumanInput.length);
        for (const chunk of pending) {
          this.noteHumanInput(chunk);
          this.options.writeToPty(chunk);
        }
      }
    };
    if (this.returnDelayMs <= 0) {
      sendReturn();
    } else {
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        sendReturn();
      }, this.returnDelayMs);
      timer.unref?.();
      this.pendingTimers.add(timer);
    }
    return true;
  }

  /** Stop all timers and refuse further writes to the PTY. */
  close(): void {
    this.closed = true;
    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();
    this.deferredHumanInput.length = 0;
    this.queue.length = 0;
  }

  private refreshState(): void {
    const prevBlocked = this.blockedPrompt;
    const nextBlocked = detectBlockedTerminalPrompt(this.drawnScreen() ?? this.currentScreenText());
    const changed = (nextBlocked?.kind ?? null) !== (prevBlocked?.kind ?? null);
    this.blockedPrompt = nextBlocked;
    if (prevBlocked !== null && nextBlocked === null) {
      this.humanDraftActive = false;
    }
    if (changed) this.options.onStateChange?.();
  }
}
