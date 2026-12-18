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
import { ACT_TIMEOUT_MS, mintedNonce, mintRead, postInPlace, selectionRead, sentence, snapshotOf, taskViewOf } from "./act.js";
import { TOAST_EVENT } from "./toast.js";
import { FormToken } from "./ui/index.js";
import { bookmarkForDrag, DecideDeckView, executeDecideChoice, resolveSwipeIntent, SWIPE_COMMIT_X, SWIPE_COMMIT_Y, type DecideDeckActApi } from "./views/decide-deck.js";

const TEST_ACT: DecideDeckActApi = { ACT_TIMEOUT_MS, mintedNonce, mintRead, postInPlace, selectionRead, sentence, snapshotOf, taskViewOf };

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
    ...(over.agentQuote === undefined ? {} : { agentQuote: over.agentQuote }),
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
    (window as unknown as { happyDOM?: { setURL(url: string): void } }).happyDOM?.setURL("http://127.0.0.1:4180/?view=deck");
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

  test("question keys stage only the chosen answer, never the following approval", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(""));
    const question = makeCard({ id: "decision:4", kind: "question", title: "Which folder?",
      otherChoices: ["Archive", "Reports"].map(label => makeChoice({ id: label, label, actKind: "answer-decision", decisionId: 4, optionId: label })) });
    await act(async () => root.render(createElement(DecideDeckView, { project: null, projectName: "Demo", listHref: "/",
      initialDeck: makeDeck([question, samplePlanCard]), fetcher })));
    const key = (value: string, trusted = true) => act(async () => { window.dispatchEvent(trustedKey(value, trusted)); });
    await key("2");
    const selected = host.querySelector<HTMLInputElement>('input[value="Reports"]')!;
    expect(document.activeElement).toBe(selected);
    const arrow = trustedKey("ArrowRight");
    await act(async () => { selected.dispatchEvent(arrow); });
    expect(arrow.defaultPrevented).toBe(false);
    await key("ArrowRight");
    await key("Enter", false);
    await key(" ");
    expect(host.querySelector("[data-deck-undo]")).toBeNull();
    await act(async () => { selected.dispatchEvent(trustedKey("Enter")); });
    await key("1");
    await key("Enter");
    await act(async () => { vi.advanceTimersByTime(DECIDE_UNDO_WINDOW_MS + 50); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("/d/4/answer");
    expect(new URLSearchParams(String(init?.body)).get("choice")).toBe("Reports");
    expect(host.querySelector("[data-deck-card]")?.getAttribute("data-deck-card")).toBe(samplePlanCard.id);
  });

  test("leaving the deck preserves Undo on return and reports a refused answer off the deck", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 409 }));
    const question = makeCard({ id: "decision:7", kind: "question", title: "Where should reports go?",
      mainChoice: makeChoice({ id: "archive", label: "Archive", actKind: "answer-decision", decisionId: 7, optionId: "archive" }) });
    const view = createElement(DecideDeckView, { project: null, projectName: "Demo", listHref: "/", initialDeck: makeDeck([question]), fetcher });
    const key = (value: string) => act(async () => { window.dispatchEvent(trustedKey(value)); });
    const leave = () => act(async () => root.render(null));
    const canUnload = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    await act(async () => root.render(view));
    await key("1");
    await key("Enter");
    await leave();
    expect(canUnload()).toBe(false);
    await act(async () => root.render(view));
    await key("z");
    await act(async () => { vi.advanceTimersByTime(DECIDE_UNDO_WINDOW_MS); });
    expect(fetcher).not.toHaveBeenCalled();
    expect(canUnload()).toBe(true);
    const notify = vi.fn();
    window.addEventListener(TOAST_EVENT, notify, { once: true });
    await key("1");
    await key("Enter");
    await leave();
    await act(async () => { await vi.advanceTimersByTimeAsync(DECIDE_UNDO_WINDOW_MS); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]![0]).toBe("/d/7/answer");
    expect(notify.mock.calls[0]?.[0].detail).toMatchObject({ tone: "error", words: expect.stringContaining(question.title) });
    expect(canUnload()).toBe(true);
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
      Reflect.set(HTMLTextAreaElement.prototype, "value", "Also add a unit test for timeout", textarea);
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

  test("deck Send back on a result always submits approve=0 even when workspace reports buildNow=true", async () => {
    const reqToken = "a".repeat(32);
    const resultCard = makeCard({
      id: "task:t-res",
      kind: "result",
      title: "Fix retry jitter",
      href: "/t/t-res?tab=result&run=7",
      taskId: "t-res",
      mainChoice: makeChoice({ id: "accept", label: "Accept", actKind: "accept-result", taskId: "t-res", runId: 7, digest: "b".repeat(64) }),
      otherChoices: [
        makeChoice({ id: "send-back", label: "Send back", actKind: "send-back-result", opensPrompt: "note", taskId: "t-res", runId: 7 }),
      ],
    });
    const postedBodies: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const href = String(url);
      if (href.includes("format=workspace")) {
        return new Response(JSON.stringify({
          version: 1,
          path: "/t/t-res",
          title: "Fix retry jitter",
          user: "alex",
          csrf: "csrf-sb",
          refreshUrl: "/t/t-res",
          sensitive: false,
          crewTruncated: false,
          notices: [],
          navigation: [],
          projects: [],
          crew: [],
          focus: null,
          result: null,
          receipt: null,
          conversation: null,
          view: {
            kind: "task",
            id: "t-res",
            historical: null,
            result: {
              current: true,
              selected: {
                panel: {
                  sendBack: {
                    action: "/r/7/comment",
                    batch: "",
                    source: "rev-source",
                    request: reqToken,
                    buildNow: true,
                  },
                },
              },
            },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      postedBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ outcome: "done", words: "Sent back. The revision is filed." }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const outcome = await executeDecideChoice({
      card: resultCard,
      choice: resultCard.otherChoices[0]!,
      csrf: "csrf-sb",
      note: "Clamp backoff to 30 seconds",
      fetcher,
      act: TEST_ACT,
    });
    expect(outcome.ok).toBe(true);
    expect(postedBodies).toHaveLength(1);
    const params = new URLSearchParams(postedBodies[0]!);
    expect(params.get("approve")).toBe("0");
    expect(params.get("intent")).toBe("revise");
    expect(params.get("note")).toBe("Clamp backoff to 30 seconds");
  });

  test("consecutive swipes queue independent 4s Undo windows without prematurely sending earlier acts", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
    const cardA = { ...sampleRoadmapCard, id: "roadmap:RM-1", title: "First inbox item", mainChoice: { ...sampleRoadmapCard.mainChoice!, roadmapItemId: "RM-1" } };
    const cardB = { ...sampleRoadmapCard, id: "roadmap:RM-2", title: "Second inbox item", mainChoice: { ...sampleRoadmapCard.mainChoice!, roadmapItemId: "RM-2" } };
    const deck = makeDeck([cardA, cardB]);

    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-q" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: deck, fetcher, act: TEST_ACT }),
      ));
    });

    // Swipe card A, wait 1.5s, swipe card B: neither may be sent yet!
    await act(async () => { window.dispatchEvent(trustedKey("ArrowRight", true)); });
    await act(async () => { vi.advanceTimersByTime(1500); });
    await act(async () => { window.dispatchEvent(trustedKey("ArrowRight", true)); });

    expect(fetcher).not.toHaveBeenCalled();
    expect(host.querySelector("[data-deck-undo-queue]")?.getAttribute("data-deck-undo-queue")).toBe("2");
    expect(host.querySelector('[data-deck-undo="roadmap:RM-1"]')).not.toBeNull();
    expect(host.querySelector('[data-deck-undo="roadmap:RM-2"]')).not.toBeNull();

    // Advance 2.6s (total 4.1s for A, 2.6s for B): ONLY A commits; B stays undoable!
    await act(async () => { vi.advanceTimersByTime(2600); });
    await act(async () => { await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]![0])).toContain("RM-1");
    expect(host.querySelector('[data-deck-undo="roadmap:RM-2"]')).not.toBeNull();

    // Press z before B's 4s expires -> cancels B cleanly; B is never sent.
    await act(async () => { window.dispatchEvent(trustedKey("z", true)); });
    await act(async () => { vi.advanceTimersByTime(5000); });
    await act(async () => { await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-deck-card]")?.getAttribute("data-deck-card")).toBe("roadmap:RM-2");
  });

  test("a busy Work read (503, Retry-After) is tried again before the deck says it couldn't load", async () => {
    const busy = () => new Response(JSON.stringify({ error: "Work is unavailable. Try again shortly." }), { status: 503, headers: { "content-type": "application/json", "retry-after": "1" } });
    const ready = () => new Response(JSON.stringify(makeDeck([samplePlanCard])), { status: 200, headers: { "content-type": "application/json" } });
    let answers = [busy(), busy(), ready()];
    const fetcher = vi.fn<typeof fetch>(async () => answers.shift()!);
    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-p" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", fetcher, act: TEST_ACT }),
      ));
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(host.textContent).not.toContain("Couldn't load the decision deck");
    expect(host.textContent).toContain("Add health check endpoint");

    // Busy three times in a row: said plainly, with no fourth read.
    act(() => root.unmount());
    root = createRoot(host);
    answers = [busy(), busy(), busy(), ready()];
    fetcher.mockClear();
    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-p" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", fetcher, act: TEST_ACT }),
      ));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain("Couldn't load the decision deck");
  });

  test("truncated deck displays 'N of total' and continues paging via cursor", async () => {
    const page1Cards = [
      { ...sampleRoadmapCard, id: "task:t-1", title: "Card 1" },
      { ...sampleRoadmapCard, id: "task:t-2", title: "Card 2" },
    ];
    const page2Cards = [
      { ...sampleRoadmapCard, id: "task:t-3", title: "Card 3" },
    ];
    const initial: DecideDeckRead = {
      ...makeDeck(page1Cards),
      totalCount: 3,
      needsYouCount: 3,
      hasMore: true,
      nextCursor: "cursor-page-2",
    };
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      expect(String(url)).toBe("/engine/decide/deck?cursor=cursor-page-2");
      return new Response(JSON.stringify({
        ...makeDeck(page2Cards),
        totalCount: 3,
        needsYouCount: 3,
        hasMore: false,
        nextCursor: null,
      }), { status: 200, headers: { "content-type": "application/json" } });
    });

    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-p" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: initial, fetcher, act: TEST_ACT }),
      ));
    });

    expect(host.querySelector("[data-deck-truncated]")?.textContent?.trim()).toBe("2 of 3");
    const loadMoreBtn = host.querySelector<HTMLButtonElement>("[data-deck-load-more]")!;
    expect(loadMoreBtn).not.toBeNull();

    await act(async () => { loadMoreBtn.click(); await Promise.resolve(); });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[data-deck-count]")?.textContent).toBe("1 / 3");
    expect(host.querySelector("[data-deck-truncated]")).toBeNull();
  });

  test("B1: harness problem card renders agent text only inside an attributed quote block, never as title or summary", async () => {
    const hpCard = makeCard({
      id: "harness-problem:9",
      kind: "unblock",
      source: "needs-you",
      title: "An agent reported a problem with a credential",
      summary: "Check the credential or sign-in in Settings -> Integrations or Tools, refresh it if expired, then retry.",
      chip: "Harness problem",
      chipTone: "failed",
      swipeAllowed: false,
      blockCode: "needs-review",
      agentQuote: {
        attribution: "Reported by builder in run #42 (task t-1):",
        text: "GitHub token returned 401 on gh api",
      },
    });
    await act(async () => {
      root.render(createElement(FormToken.Provider, { value: "csrf-q" },
        createElement(DecideDeckView, { project: null, projectName: "All projects", listHref: "/", initialDeck: makeDeck([hpCard]), act: TEST_ACT }),
      ));
    });

    expect(host.querySelector(".dd-title")?.textContent).toBe("An agent reported a problem with a credential");
    expect(host.querySelector(".dd-summary")?.textContent).not.toContain("GitHub token returned 401");
    const quoteFigure = host.querySelector("[data-agent-quote]");
    expect(quoteFigure).not.toBeNull();
    expect(quoteFigure!.querySelector("figcaption")?.textContent).toContain("Reported by builder in run #42 (task t-1):");
    expect(quoteFigure!.querySelector("blockquote")?.textContent).toBe("GitHub token returned 401 on gh api");
  });

  test("B3: executeDecideChoice dismisses a harness-problem card through POST /harness-problems/:id/dismiss", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ outcome: "done", words: "Dismissed." }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const choice = makeChoice({
      id: "dismiss",
      label: "Dismiss",
      actKind: "dismiss-harness-problem" as DecideChoice["actKind"],
      endpoint: "/harness-problems/9/dismiss",
      incidentId: 9,
      swipeAllowed: true,
    });
    const res = await executeDecideChoice({
      card: makeCard({ id: "harness-problem:9", kind: "unblock", title: "An agent reported a problem with a credential" }),
      choice,
      csrf: "csrf-d",
      fetcher,
      act: TEST_ACT,
    });
    expect(res).toEqual({ ok: true, words: "Dismissed." });
    expect(fetcher).toHaveBeenCalledWith(
      "/harness-problems/9/dismiss",
      expect.objectContaining({ method: "POST" }),
    );
  });
});
