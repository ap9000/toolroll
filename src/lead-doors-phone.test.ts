/** ADR 0006 (F1, F9): what a paired iPhone may ever confirm — a positive allowlist, checked apart from the Slice 1 gate. */
import { describe, expect, test } from "vitest";
import { doorPerson, phoneConfirmable, phoneDoorRefusal, PHONE_TASK_ACTIONS, type DoorOptions } from "./lead-doors.js";
import { APPROVAL_ACTIONS, CHALLENGE_ACTIONS, CHAT_ACTIONS, PHONE_CARDS_LATER, PHONE_NOT_CONFIRMABLE, PHONE_SHARED_ACTIONS, phoneSharedActionAllowed, type ChatAction } from "./chat-actions.js";
import { CHAT_TASK_ACTIONS } from "./chat-task-actions.js";

const action = (operation: string) => ({ operation, repo: "/r", request: {}, state: {}, terms: [], title: "t", stamp: "s".repeat(64) });

describe("the iPhone app's cards", () => {
  test("a phone is never a person: the door's person inference excludes it, whatever its call says", () => {
    expect(doorPerson({ via: "phone" })).toBe(false);
    expect(doorPerson({ via: "phone", person: true })).toBe(false);
    expect(doorPerson({ via: "telegram" })).toBe(true);
    expect(doorPerson({ via: "web" })).toBe(false);
    expect(doorPerson({ via: "web", person: true })).toBe(true);
    expect(doorPerson({ via: "cli", person: true })).toBe(false);
  });

  test("only reversible, non-approval kinds and operations are on the allowlist", () => {
    for (const kind of ["task", "next", "reserve", "hold", "steer"] as const) expect(phoneConfirmable(kind, { task: "a" }), kind).toBe(true);
    for (const kind of ["unhold", "scope", "agents", "review", "repair", "cancel", "control"] as const) expect(phoneConfirmable(kind, { task: "a" }), kind).toBe(false);
    expect(phoneConfirmable("answer", { reversible: true })).toBe(true);
    expect(phoneConfirmable("answer", { reversible: false })).toBe(false);
    expect(phoneConfirmable("task_action", { operation: "resume" })).toBe(false);
    for (const op of Object.keys(CHAT_TASK_ACTIONS)) expect(phoneConfirmable("task_action", { operation: op }), op).toBe(op !== "resume");
    expect([...PHONE_TASK_ACTIONS].sort()).toEqual(Object.keys(CHAT_TASK_ACTIONS).filter(op => op !== "resume").sort());
    for (const op of ["task_resume", "scope_approve", "result_accept", "task_start", "tool_add", "flow_browser", "task_cancel", "revision_accept", "sweep_file"])
      expect(phoneConfirmable("action", action(op)), op).toBe(false);
    expect(phoneConfirmable("action", action("task_archive"))).toBe(true);
  });

  test("every shared action on the phone's list lowers authority: not protected, no password, no approval, challenge or credential", () => {
    for (const op of PHONE_SHARED_ACTIONS) {
      const config = CHAT_ACTIONS[op as ChatAction];
      expect(config.protected, op).toBe(false);
      expect(config.password, op).toBe(false);
      expect(APPROVAL_ACTIONS.has(op), op).toBe(false);
      expect(CHALLENGE_ACTIONS.has(op), op).toBe(false);
      expect(phoneSharedActionAllowed(action(op) as never), op).toBe(true);
    }
    for (const op of APPROVAL_ACTIONS) expect(phoneSharedActionAllowed(action(op) as never), op).toBe(false);
    for (const op of CHALLENGE_ACTIONS) expect(phoneSharedActionAllowed(action(op) as never), op).toBe(false);
  });

  test("a phone's call carrying a person's flags is refused outright, and until the cards ship every card waits for the Mac", () => {
    const refusal = (kind: Parameters<typeof phoneDoorRefusal>[0], payload: Record<string, unknown>, options: Pick<DoorOptions, "person" | "typedStart" | "confirm"> = {}) => phoneDoorRefusal(kind, payload, options);
    expect(refusal("task_action", { operation: "stop" })).toBe(PHONE_CARDS_LATER);
    expect(refusal("task_action", { operation: "stop" }, { person: true })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("task_action", { operation: "stop" }, { person: false })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("task_action", { operation: "stop" }, { confirm: true })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("action", action("task_start"), { typedStart: { provider: "telegram", event: "e" } })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("answer", { reversible: true }, { confirm: true })).toBe(PHONE_CARDS_LATER);
    expect(refusal("answer", { reversible: false }, { confirm: true })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("task_action", { operation: "resume" })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("unhold", { task: "a" })).toBe(PHONE_NOT_CONFIRMABLE);
  });
});
