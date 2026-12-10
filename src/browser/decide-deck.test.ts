// @vitest-environment happy-dom
/**
 * Unit tests for the lazy-loaded web "Swipe to decide" deck (`src/browser/views/decide-deck.tsx`).
 *
 * Covers:
 *  - Every "never by swipe alone" guardrail at the gesture/UI contract layer
 *  - Bookmark outline -> solid threshold transition & blocked resistance
 *  - 4-second local Undo hold (unsent while held; `z` / Undo restores card with 0 requests; sends on expiry)
 *  - Existing act delegation (`approve-plan`, `replan` note, `roadmap-move`, `roadmap-archive`, `roadmap-promote`)
 *  - Untrusted script-forged events (`isTrusted: false`) ignored
 *  - Arrows / `[` / `]` navigation without answering
 *  - `prefers-reduced-motion: reduce` button fallback
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DECIDE_UNDO_WINDOW_MS, type DecideCard, type DecideChoice, type DecideDeckRead } from "../decide-deck-types.js";
import { FormToken } from "./ui/index.js";
import { bookmarkForDrag, DecideDeckView, resolveSwipeIntent, SWIPE_COMMIT_X, SWIPE_COMMIT_Y } from "./views/decide-deck.js";

function makeChoice(over: Partial<DecideChoice> & Pick<DecideChoice, "id" | "label" | "actKind">): DecideChoice {
  return {
    id: over.id,
    label: over.label,
    consequence: over.consequence ?? null,
    tone: over.tone ?? "primary",
    destructive: over.destructive ?? false,
    swipeAllowed: over.swipeAllowed ?? true,
    blockCode: over.blockCode ?? null,
    reason: over.reason ?? null,
    requiresAuth: over.requiresAuth ?? "none",
    opensPrompt: over.opensPrompt ?? "none",
    actKind: over.actKind,
    endpoint: over.endpoint ?? null,
    taskId: over.taskId ?? null,
    runId: over.runId ?? null,
    decisionId: over.decisionId ?? null,
    optionId: over.optionId ?? null,
    holdId: over.holdId ?? null,
    incidentId: over.incidentId ?? null,
    roadmapItemId: over.roadmapItemId ?? null,
    roadmapVersion: over.roadmapVersion ?? null,
    targetColumnId: over.targetColumnId ?? null,
    digest: over.digest ?? null,
    batch: over.batch ?? null,
    source: over.source ?? null,
    withAcceptance: over.withAcceptance ?? false,
  };
}

function makeCard(over: Partial<DecideCard> & Pick<DecideCard, "id" | "kind" | "title">): DecideCard {
  return {
    id: over.id,
    kind: over.kind,
    source: over.source ?? "needs-you",
    title: over.title,
    summary: over.summary ?? "Short summary",
    project: over.project ?? "demo-app",
    repo: over.repo ?? "/work/demo-app",
    age: over.age ?? "2m",
    at: over.at ?? "2026-12-10T16:00:00.000Z",
    href: over.href ?? `/t/${over.id}`,
    chip: over.chip ?? "Plan",
    chipTone: over.chipTone ?? "ask",
    facts: over.facts ?? [],
    caveats: over.caveats ?? [],
    swipeAllowed: over.swipeAllowed ?? true,
    blockCode: over.blockCode ?? null,
    reason: over.reason ?? null,
    requiresAuth: over.requiresAuth ?? "none",
    mainChoice: over.mainChoice ?? null,
    otherChoices: over.otherChoices ?? [],
    upChoice: over.upChoice ?? null,
    taskId: over.taskId ?? null,
    roadmapItemId: over.roadmapItemId ?? null,
    roadmapBoardId: over.roadmapBoardId ?? null,
    roadmapVersion: over.roadmapVersion ?? null,
    isPaid: over.isPaid ?? false,
    hasSecurityFinding: over.hasSecurityFinding ?? false,
    alreadyAnswered: over.alreadyAnswered ?? false,
    hasUnansweredRequiredQuestion: over.hasUnansweredRequiredQuestion ?? false,
  };
}

function makeDeck(cards: DecideCard[]): DecideDeckRead {
  return {
    version: 1,
    generatedAt: "2026-12-10T16:00:00.000Z",
    project: null,
    projectName: "All projects",
    totalCount: cards.length,
    needsYouCount: cards.filter(c => c.source === "needs-you").length,
    roadmapInboxCount: cards.filter(c => c.source === "roadmap").length,
    canAct: true,
    undoWindowMs: DECIDE_UNDO_WINDOW_MS,
    room: "workspace",
    cards,
  };
}

const trustedKey = (key: string, trusted = true) =>
  Object.defineProperty(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }), "isTrusted", { value: trusted });

const trustedClick = (trusted = true) =>
  Object.defineProperty(new MouseEvent("click", { bubbles: true, cancelable: true }), "isTrusted", { value: trusted });

describe("decide-deck pure gesture & policy rules", () => {
  const roadmapCard = makeCard({
    id: "roadmap:RM-1",
    kind: "roadmap",
    source: "roadmap",
    title: "Add export button",
    href: "/roadmap/RM-1",
    chip: "Inbox",
    roadmapItemId: "RM-1",
    roadmapBoardId: "global",
    roadmapVersion: 1,
    mainChoice: makeChoice({ id: "roadmap:next_up", label: "Next up", actKind: "roadmap-move", roadmapItemId: "RM-1", roadmapVersion: 1, targetColumnId: "next_up" }),
    otherChoices: [makeChoice({ id: "roadmap:archive", label: "Archive", actKind: "roadmap-archive", tone: "neutral", roadmapItemId: "RM-1", roadmapVersion: 1 })],
    upChoice: makeChoice({ id: "roadmap:promote", label: "Turn into task", actKind: "roadmap-promote", roadmapItemId: "RM-1", roadmapVersion: 1, digest: "/work/demo-app" }),
  });

  test("bookmark slides out outlined before threshold and turns solid at commit threshold", () => {
    expect(bookmarkForDrag(roadmapCard, 8, 0)).toBeNull();

    const mid = bookmarkForDrag(roadmapCard, 50, 0);
    expect(mid).not.toBeNull();
    expect(mid!.direction).toBe("right");
    expect(mid!.label).toBe("Next up");
    expect(mid!.solid).toBe(false);
    expect(mid!.blocked).toBe(false);

    const ready = bookmarkForDrag(roadmapCard, SWIPE_COMMIT_X + 10, 0);
    expect(ready!.solid).toBe(true);
    expect(ready!.label).toBe("Next up");

    const upReady = bookmarkForDrag(roadmapCard, 0, -(SWIPE_COMMIT_Y + 10));
    expect(upReady!.direction).toBe("up");
    expect(upReady!.label).toBe("Turn into task");
    expect(upReady!.solid).toBe(true);
  });

  test("never by swipe alone: destructive, paid, security-finding, already-answered, unanswered-question, auth-required", () => {
    // 1. Destructive / red choice
    const destructiveCard = makeCard({
      id: "decision:1",
      kind: "question",
      title: "Drop production data?",
      swipeAllowed: false,
      blockCode: "destructive",
      reason: "Destructive choices can't be decided by swipe.",
      mainChoice: makeChoice({ id: "opt:drop", label: "Drop all", actKind: "answer-decision", tone: "danger", destructive: true, swipeAllowed: false, blockCode: "destructive", reason: "Destructive choices can't be decided by swipe." }),
    });
    expect(resolveSwipeIntent(destructiveCard, "right")).toMatchObject({ kind: "blocked", danger: true });
    expect(bookmarkForDrag(destructiveCard, 120, 0)).toMatchObject({ blocked: true, solid: false });

    // 2. Paid work
    const paidCard = makeCard({
      id: "task:paid",
      kind: "plan",
      title: "Paid plan",
      isPaid: true,
      swipeAllowed: false,
      blockCode: "paid",
      reason: "Paid work can't be approved by swipe alone.",
      mainChoice: makeChoice({ id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "paid", reason: "Paid work can't be approved by swipe alone.", opensPrompt: "card" }),
    });
    expect(resolveSwipeIntent(paidCard, "right")).toMatchObject({ kind: "blocked" });

    // 3. Closing a security / trust-boundary finding (Roadmap left-swipe archive blocked)
    const secRoadmap = makeCard({
      id: "roadmap:RM-SEC",
      kind: "roadmap",
      source: "roadmap",
      title: "Sandbox symlink escape",
      hasSecurityFinding: true,
      mainChoice: roadmapCard.mainChoice,
      otherChoices: [makeChoice({ id: "roadmap:archive", label: "Archive", actKind: "roadmap-archive", tone: "neutral", swipeAllowed: false, blockCode: "security-finding", reason: "Security findings can't be closed by swipe.", opensPrompt: "card" })],
    });
    expect(resolveSwipeIntent(secRoadmap, "left")).toMatchObject({ kind: "blocked", danger: true });
    expect(bookmarkForDrag(secRoadmap, -120, 0)).toMatchObject({ blocked: true, solid: false, reason: "Security findings can't be closed by swipe." });

    // 4. Already answered elsewhere
    const answeredCard = makeCard({
      id: "decision:2",
      kind: "question",
      title: "Already done",
      alreadyAnswered: true,
      swipeAllowed: false,
      blockCode: "already-answered",
      reason: "Already answered elsewhere.",
      mainChoice: makeChoice({ id: "opt:a", label: "Keep", actKind: "answer-decision", swipeAllowed: false, blockCode: "already-answered", reason: "Already answered elsewhere." }),
    });
    expect(resolveSwipeIntent(answeredCard, "right")).toMatchObject({ kind: "blocked" });

    // 5. Unanswered required question (no recommended default)
    const unansweredCard = makeCard({
      id: "decision:3",
      kind: "question",
      title: "Pick region",
      hasUnansweredRequiredQuestion: true,
      swipeAllowed: false,
      blockCode: "unanswered-question",
      reason: "No recommended default — choose an option before deciding.",
      mainChoice: null,
      otherChoices: [
        makeChoice({ id: "opt:us", label: "US", actKind: "answer-decision" }),
        makeChoice({ id: "opt:eu", label: "EU", actKind: "answer-decision" }),
      ],
    });
    expect(resolveSwipeIntent(unansweredCard, "right")).toMatchObject({ kind: "blocked" });
    expect(resolveSwipeIntent(unansweredCard, "left")).toMatchObject({ kind: "menu" });

    // 6. Password-gated card -> opens card instead of deciding silently
    const gatedCard = makeCard({
      id: "task:gated",
      kind: "plan",
      title: "Protected deploy",
      href: "/t/task-gated",
      swipeAllowed: false,
      blockCode: "auth-required",
      requiresAuth: "password",
      reason: "Needs your password — swipe opens the card instead.",
      mainChoice: makeChoice({ id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "auth-required", requiresAuth: "password", opensPrompt: "card", reason: "Needs your password — swipe opens the card instead." }),
    });
    expect(resolveSwipeIntent(gatedCard, "right")).toEqual({
      kind: "open-card",
      href: "/t/task-gated",
      fullLoad: true,
      reason: "Needs your password — swipe opens the card instead.",
    });
  });
});

describe("DecideDeckView component", () => {
  let root: Root;
  let host: HTMLElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const sampleRoadmapCard = makeCard({
    id: "roadmap:RM-10",
    kind: "roadmap",
    source: "roadmap",
    title: "Speed up initial Work paint",
    href: "/roadmap/RM-10",
    chip: "Inbox",
    roadmapItemId: "RM-10",
    roadmapBoardId: "global",
    roadmapVersion: 2,
    mainChoice: makeChoice({ id: "roadmap:next_up", label: "Next up", actKind: "roadmap-move", roadmapItemId: "RM-10", roadmapVersion: 2, targetColumnId: "next_up" }),
    otherChoices: [makeChoice({ id: "roadmap:archive", label: "Archive", actKind: "roadmap-archive", tone: "neutral", roadmapItemId: "RM-10", roadmapVersion: 2 })],
    upChoice: makeChoice({ id: "roadmap:promote", label: "Turn into task", actKind: "roadmap-promote", roadmapItemId: "RM-10", roadmapVersion: 2, digest: "/work/demo-app" }),
  });

  const samplePlanCard = makeCard({
    id: "task:t-1",
    kind: "plan",
    title: "Add health check endpoint",
    href: "/t/t-1",
    taskId: "t-1",
    mainChoice: makeChoice({ id: "approve", label: "Approve", actKind: "approve-plan", taskId: "t-1", digest: "a".repeat(64) }),
    otherChoices: [makeChoice({ id: "replan", label: "Send back", actKind: "replan", tone: "neutral", opensPrompt: "note", taskId: "t-1", digest: "a".repeat(64) })],
  });

  test("4s undo window holds act unsent; z restores card with zero requests; expiry sends exact existing endpoint", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const deck = makeDeck([sampleRoadmapCard, samplePlanCard]);

    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-1" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: deck, fetcher }),
      ));
    });

    expect(host.querySelector("[data-deck-card]")?.getAttribute("data-deck-card")).toBe("roadmap:RM-10");

    // Swipe right via trusted ArrowRight -> enters 4s undo hold, advances to next card, sends NOTHING yet.
    await act(async () => { window.dispatchEvent(trustedKey("ArrowRight", true)); });
    expect(host.querySelector("[data-deck-undo]")?.getAttribute("data-deck-undo")).toBe("roadmap:RM-10");
    expect(host.querySelector("[data-deck-card]")?.getAttribute("data-deck-card")).toBe("task:t-1");

    await act(async () => { vi.advanceTimersByTime(2_500); });
    expect(fetcher).not.toHaveBeenCalled();

    // Press `z` to undo -> restores card, still ZERO requests ever sent!
    await act(async () => { window.dispatchEvent(trustedKey("z", true)); });
    expect(host.querySelector("[data-deck-undo]")).toBeNull();
    expect(host.querySelector("[data-deck-card]")?.getAttribute("data-deck-card")).toBe("roadmap:RM-10");
    await act(async () => { vi.advanceTimersByTime(5_000); });
    expect(fetcher).not.toHaveBeenCalled();

    // Swipe right again and let full 4s undo window expire -> sends POST /engine/roadmap/items/RM-10/move!
    await act(async () => { window.dispatchEvent(trustedKey("ArrowRight", true)); });
    await act(async () => { vi.advanceTimersByTime(DECIDE_UNDO_WINDOW_MS + 50); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("/engine/roadmap/items/RM-10/move");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ columnId: "next_up", version: 2 });
  });

  test("untrusted script-forged key and click events never trigger a decision", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const deck = makeDeck([sampleRoadmapCard]);

    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-1" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: deck, fetcher }),
      ));
    });

    await act(async () => { window.dispatchEvent(trustedKey("ArrowRight", false)); });
    expect(host.querySelector("[data-deck-undo]")).toBeNull();

    const mainBtn = host.querySelector<HTMLButtonElement>('[data-deck-act="main"]')!;
    await act(async () => { mainBtn.dispatchEvent(trustedClick(false)); });
    expect(host.querySelector("[data-deck-undo]")).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("send back opens note sheet and submits note to /t/:id/plan with pinned digest", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 303 }));
    const deck = makeDeck([samplePlanCard]);

    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-2" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: deck, fetcher }),
      ));
    });

    await act(async () => { window.dispatchEvent(trustedKey("ArrowLeft", true)); });
    const textarea = document.querySelector<HTMLTextAreaElement>("[data-deck-note-input]")!;
    expect(textarea).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, "Also add a unit test for timeout");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = document.querySelector<HTMLFormElement>("[data-deck-note-sheet]")!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("/t/t-1/plan");
    expect(String(init?.body)).toContain("note=Also+add+a+unit+test+for+timeout");
    expect(String(init?.body)).toContain(`digest=${"a".repeat(64)}`);
  });

  test("password-gated card shows top reason banner and navigates to card on right swipe without sending", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const onNavigate = vi.fn();
    const gatedCard = makeCard({
      id: "task:gated",
      kind: "plan",
      title: "Protected schema change",
      href: "/t/gated",
      swipeAllowed: false,
      blockCode: "auth-required",
      requiresAuth: "password",
      reason: "Protected work needs your password on the task page.",
      mainChoice: makeChoice({ id: "approve", label: "Approve", actKind: "approve-plan", swipeAllowed: false, blockCode: "auth-required", requiresAuth: "password", opensPrompt: "card", reason: "Protected work needs your password on the task page." }),
    });

    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-3" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: makeDeck([gatedCard]), fetcher, onNavigate }),
      ));
    });

    expect(host.querySelector("[data-deck-reason]")?.textContent).toContain("Protected work needs your password");
    await act(async () => { window.dispatchEvent(trustedKey("ArrowRight", true)); });
    expect(onNavigate).toHaveBeenCalledWith("/t/gated", true);
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("arrows and [ / ] move between cards without answering, and prefers-reduced-motion disables drag mode", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as MediaQueryList);

    const fetcher = vi.fn<typeof fetch>();
    const deck = makeDeck([sampleRoadmapCard, samplePlanCard]);
    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-4" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: deck, fetcher }),
      ));
    });

    expect(host.querySelector("[data-decide-deck]")?.getAttribute("data-decide-deck")).toBe("reduced");
    expect(host.querySelector("[data-deck-bookmark]")).toBeNull();
    expect(host.querySelector("[data-deck-count]")?.textContent).toBe("1 / 2");

    await act(async () => {
      host.querySelector<HTMLButtonElement>("[data-deck-next]")!.click();
    });
    expect(host.querySelector("[data-deck-card]")?.getAttribute("data-deck-card")).toBe("task:t-1");
    expect(host.querySelector("[data-deck-count]")?.textContent).toBe("2 / 2");

    await act(async () => { window.dispatchEvent(trustedKey("[", true)); });
    expect(host.querySelector("[data-deck-card]")?.getAttribute("data-deck-card")).toBe("roadmap:RM-10");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
