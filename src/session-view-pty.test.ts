/**
 * PTY prompt-readiness detection, permission/trust/menu blocking, and
 * bracketed-paste chat delivery tests (Requirement 8 items 2 & 4).
 */
import { describe, expect, test } from "vitest";
import { until } from "./session-view.test-kit.js";
import {
  ANSWER_IN_TERMINAL_WORDS,
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  detectBlockedTerminalPrompt,
  detectPromptReady,
  formatBracketedPaste,
  sanitizeForBracketedPaste,
  stripAnsiForDetection,
  TerminalPromptDriver,
} from "./session-view-pty.js";

describe("session-view PTY sanitization and prompt detection", () => {
  test("sanitizeForBracketedPaste strips ESC, C0/C1 controls, and bracketed-paste breakout attempts", () => {
    const attack = `hello\x1b[201~1\r\x03\x1b]0;pwn\x07\x9b201~world\r\nline2\tok`;
    const clean = sanitizeForBracketedPaste(attack);
    expect(clean).not.toContain("\x1b");
    expect(clean).not.toContain("\x03");
    expect(clean).not.toContain("\x07");
    expect(clean).not.toContain("\x9b");
    expect(clean).not.toContain("\r");
    expect(clean).toContain("hello");
    expect(clean).toContain("line2\tok");

    const paste = formatBracketedPaste(attack);
    expect(paste.startsWith(BRACKETED_PASTE_START)).toBe(true);
    expect(paste.endsWith(BRACKETED_PASTE_END)).toBe(true);
    // Exactly one start and one end marker — no embedded breakout sequence possible.
    expect(paste.split(BRACKETED_PASTE_END)).toHaveLength(2);
  });

  test("detectPromptReady recognizes idle Claude prompts with footers and rejects busy or partial prompts", () => {
    expect(detectPromptReady("Claude Code\n────────────────\n❯ \n────────────────\n? for shortcuts · auto mode")).toBe(true);
    expect(detectPromptReady("│ ❯ │\n╰───╯")).toBe(true);
    expect(detectPromptReady("> ")).toBe(true);

    // Busy indicator or partial draft on prompt line must NOT be treated as ready.
    expect(detectPromptReady("Working… (esc to interrupt)\n❯ ")).toBe(false);
    expect(detectPromptReady("❯ half typed text")).toBe(false);
    expect(detectPromptReady("Thinking…\nCtrl+C to interrupt")).toBe(false);
    expect(detectPromptReady("")).toBe(false);
  });

  test("detectBlockedTerminalPrompt catches trust, permission, menu, and question prompts", () => {
    const trust = detectBlockedTerminalPrompt("Quick safety check\nDo you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit");
    expect(trust).toEqual({ kind: "trust", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS });
    expect(detectPromptReady("Do you trust the files in this folder?\n❯ ")).toBe(false);

    const perm = detectBlockedTerminalPrompt("Bash(rm -rf foo)\nDo you want to proceed?\n❯ 1. Yes, allow once\n  2. No");
    expect(perm).toEqual({ kind: "permission", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS });

    const menu = detectBlockedTerminalPrompt("Choose an option\n1. Approve\n2. Cancel\nEnter to confirm · Esc to cancel");
    expect(menu).toEqual({ kind: "menu", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS });

    const question = detectBlockedTerminalPrompt("Select login method\nPress Enter to continue");
    expect(question).toEqual({ kind: "question", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS });

    expect(detectBlockedTerminalPrompt("────────────────\n❯ \n? for shortcuts")).toBeNull();
  });

  test("stripAnsiForDetection removes ANSI/OSC/CSI and applies carriage-return overwrites", () => {
    const raw = "\x1b]0;Claude\x07\x1b[32mWorking...\r❯ \x1b[0m\n\x1b[90m? for shortcuts\x1b[0m";
    const text = stripAnsiForDetection(raw);
    expect(detectPromptReady(text)).toBe(true);
  });
});

describe("TerminalPromptDriver", () => {
  test("waits until prompt is ready, injects bracketed paste + Return once, and never writes into permission prompts", () => {
    const writes: string[] = [];
    let busy = false;
    const stateChanges: number[] = [];
    const driver = new TerminalPromptDriver({
      writeToPty: data => { writes.push(data); return true; },
      isTranscriptBusy: () => busy,
      returnDelayMs: 0,
      onStateChange: () => stateChanges.push(writes.length),
    });

    // Queue a chat message while terminal shows a permission prompt -> MUST NOT write anything!
    driver.onPtyOutput("Permission required\r\nDo you want to proceed?\r\n❯ 1. Yes, allow once\r\n  2. No\r\n");
    expect(driver.pendingTerminalPrompt()).toEqual({ kind: "permission", answerIn: "terminal", message: ANSWER_IN_TERMINAL_WORDS });
    expect(driver.isReadyForChat()).toBe(false);

    driver.enqueue({ requestId: "1".repeat(32), turnId: "t1", prompt: "Fix the bug" });
    expect(writes).toEqual([]);
    expect(driver.queuedMessages()).toHaveLength(1);

    // Even if another output tick arrives while still blocked, nothing is written.
    driver.onPtyOutput("Enter to confirm · Esc to cancel\r\n");
    expect(writes).toEqual([]);

    // Human resolves permission with a single keystroke (no Return), Claude clears screen and draws idle prompt.
    expect(driver.interceptHumanInput("1")).toBe(false);
    driver.onPtyOutput("\x1b[2J\x1b[HAllowed.\r\n❯ \r\n? for shortcuts");
    expect(driver.pendingTerminalPrompt()).toBeNull();
    expect(writes).toEqual([`${BRACKETED_PASTE_START}Fix the bug${BRACKETED_PASTE_END}`, "\r"]);
    expect(stateChanges.length).toBeGreaterThanOrEqual(2);

    // Second message queued while first hasn't matched transcript yet MUST wait.
    busy = true;
    driver.enqueue({ requestId: "2".repeat(32), turnId: "t2", prompt: "Second message" });
    expect(writes).toHaveLength(2);

    // Transcript matches first message, completes, and Claude draws a fresh prompt.
    expect(driver.matchTranscriptUserMessage("Fix the bug", "Fix the bug")).toEqual({ turnId: "t1", requestId: "1".repeat(32) });
    busy = false;
    driver.onTranscriptSettled();
    driver.onPtyOutput("\r\nDone.\r\n❯ \r\n");
    expect(writes).toEqual([
      `${BRACKETED_PASTE_START}Fix the bug${BRACKETED_PASTE_END}`,
      "\r",
      `${BRACKETED_PASTE_START}Second message${BRACKETED_PASTE_END}`,
      "\r",
    ]);

    driver.close();
  });

  test("defers simultaneous human keystrokes during the brief paste->Return gap so lines never collide", async () => {
    const writes: string[] = [];
    const driver = new TerminalPromptDriver({
      writeToPty: data => { writes.push(data); return true; },
      isTranscriptBusy: () => false,
      returnDelayMs: 30,
    });
    driver.onPtyOutput("❯ ");
    driver.enqueue({ requestId: "a".repeat(32), turnId: "ta", prompt: "from chat" });
    // Paste has been written; Return is scheduled in 30ms.
    expect(driver.isInjecting()).toBe(true);
    expect(writes).toEqual([`${BRACKETED_PASTE_START}from chat${BRACKETED_PASTE_END}`]);

    // Human starts typing at the exact same moment -> intercepted & deferred until after \r!
    expect(driver.interceptHumanInput("from human\r")).toBe(true);
    expect(writes).toEqual([`${BRACKETED_PASTE_START}from chat${BRACKETED_PASTE_END}`]);

    await until(() => writes.length === 3, 2_000, "deferred human input flush");
    expect(writes).toEqual([
      `${BRACKETED_PASTE_START}from chat${BRACKETED_PASTE_END}`,
      "\r",
      "from human\r",
    ]);
    driver.close();
  });

  test("holds queued chat messages while human has an active draft in the terminal", () => {
    const writes: string[] = [];
    const driver = new TerminalPromptDriver({
      writeToPty: data => { writes.push(data); return true; },
      isTranscriptBusy: () => false,
      returnDelayMs: 0,
    });
    driver.onPtyOutput("❯ ");
    // Human starts typing without pressing Return.
    expect(driver.interceptHumanInput("draft in progress")).toBe(false);
    expect(driver.isReadyForChat()).toBe(false);

    driver.enqueue({ requestId: "c".repeat(32), turnId: "tc", prompt: "chat waits" });
    expect(writes).toEqual([]);

    // Human clears draft with Ctrl+U -> prompt becomes ready again.
    driver.noteHumanInput("\x15");
    driver.tryInjectNext();
    expect(writes).toEqual([`${BRACKETED_PASTE_START}chat waits${BRACKETED_PASTE_END}`, "\r"]);
    driver.close();
  });
});
