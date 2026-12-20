/**
 * Additive session-view contracts (Requirement 8):
 * - Validates SessionViewState and additive extension schemas.
 * - Verifies CONSOLE_FORMS.term admits `thread` and `wait` cleanly.
 * - Verifies `engineContractDigest()` stays untouched (no client-model drift).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CONSOLE_FORMS, readForm } from "./console-api.js";
import {
  checkEngineResponse,
  directChatSessionViewExtensionSchema,
  engineContractDigest,
  sessionViewSchema,
  termSessionThreadExtensionSchema,
  termStartedSessionViewExtensionSchema,
  termStateSessionViewExtensionSchema,
} from "./engine-api.js";

const HEX = "a".repeat(32);
const TERM_ID = "b".repeat(32);

describe("session-view contracts", () => {
  test("sessionViewSchema validates chat-driven, terminal-driven, switching, unavailable, and pending-prompt states", () => {
    const chatDriven = sessionViewSchema.parse({
      views: ["chat", "terminal"],
      driver: "chat",
      open: false,
      terminalId: null,
      terminalUnavailableReason: null,
    });
    expect(chatDriven.driver).toBe("chat");

    const terminalDriven = sessionViewSchema.parse({
      views: ["chat", "terminal"],
      driver: "terminal",
      open: true,
      terminalId: TERM_ID,
      terminalUnavailableReason: null,
      pendingPrompt: {
        kind: "permission",
        answerIn: "terminal",
        message: "Answer this in the terminal",
      },
    });
    expect(terminalDriven.pendingPrompt?.message).toBe("Answer this in the terminal");

    const switching = sessionViewSchema.parse({
      views: ["chat", "terminal"],
      driver: "chat",
      open: false,
      terminalId: null,
      terminalUnavailableReason: null,
      switchingToTerminal: true,
      switchingReason: "Waiting for the current reply to finish before opening the terminal.",
    });
    expect(switching.switchingToTerminal).toBe(true);

    const unavailable = sessionViewSchema.parse({
      views: ["chat"],
      driver: "chat",
      open: false,
      terminalId: null,
      terminalUnavailableReason: "Live terminal view isn't available for Codex chats yet.",
    });
    expect(unavailable.views).toEqual(["chat"]);

    expect(() => sessionViewSchema.parse({
      views: ["chat"],
      driver: "terminal",
      open: true,
      terminalId: "not-32-hex",
      terminalUnavailableReason: null,
    })).toThrow();
  });

  test("additive fields pass checkEngineResponse unchanged without altering engineContractDigest", () => {
    const reports: string[] = [];
    const payload = {
      available: true,
      problem: null,
      programs: ["claude", "codex", "antigravity", "shell"] as const,
      projects: [{ path: "/tmp/p", name: "p" }],
      sessions: [{
        id: TERM_ID,
        repo: "/tmp/p",
        project: "p",
        program: "claude" as const,
        branch: "dc-1",
        startedAt: "2026-12-20T00:00:00.000Z",
        endedAt: null,
        exit: null,
        cleanup: null,
        task: null,
        run: null,
        threadId: HEX,
      }],
      sessionView: {
        views: ["chat", "terminal"] as const,
        driver: "terminal" as const,
        open: true,
        terminalId: TERM_ID,
        terminalUnavailableReason: null,
      },
    };
    const checked = checkEngineResponse("termState", payload, route => reports.push(route));
    expect(reports).toEqual([]);
    expect(checked.sessionView?.terminalId).toBe(TERM_ID);
    expect(checked.sessions[0]?.threadId).toBe(HEX);

    expect(termStateSessionViewExtensionSchema.parse(checked).sessionView?.driver).toBe("terminal");
    expect(termSessionThreadExtensionSchema.parse(checked.sessions[0]).threadId).toBe(HEX);
    expect(directChatSessionViewExtensionSchema.parse({ sessionView: payload.sessionView }).sessionView?.open).toBe(true);
    expect(termStartedSessionViewExtensionSchema.parse({ threadId: HEX, waiting: false, sessionView: payload.sessionView }).threadId).toBe(HEX);

    // Rust generated digest must still match exactly (no client model regeneration).
    const rustDigest = readFileSync(join(process.cwd(), "tui/crates/toolroll-api/src/contract-digest.txt"), "utf8").trim();
    expect(engineContractDigest()).toBe(rustDigest);
  });

  test("CONSOLE_FORMS.term reads additive thread and wait fields without warnings", () => {
    const reports: unknown[] = [];
    const form = readForm(new URLSearchParams({ thread: HEX, wait: "0", password: "secret" }), CONSOLE_FORMS.term, (_r, issues) => reports.push(issues));
    expect(reports).toEqual([]);
    expect(form.get("thread")).toBe(HEX);
    expect(form.get("wait")).toBe("0");
    expect(form.get("password")).toBe("secret");
  });
});
