/**
 * "Swipe to decide" web deck (lazy-loaded chunk, `scripts/browser-build.mjs`).
 *
 * Reads `GET /engine/decide/deck` and delegates every decision strictly to existing server act endpoints
 * (zero new server authority). Enforces fail-closed client guardrails mirroring the server projection:
 *  - Pointer drag with horizontal lean + bookmark sliding out from behind the card (outlined while dragging,
 *    solid when release will decide).
 *  - Top reason banner whenever a swipe can't decide.
 *  - 4-second local Undo hold (`z` or Undo button) before sending any request; server acts stay idempotent.
 *  - `←` / `→` (and `↑` for Roadmap Turn into task), `z` undo, `[` / `]` or arrows/count menu to move without answering.
 *  - `prefers-reduced-motion: reduce` disables drag transforms and presents explicit action buttons.
 */
import { useQuestionKeys } from "../shortcuts.js";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  DECIDE_UNDO_WINDOW_MS,
  type DecideCard,
  type DecideChoice,
  type DecideDeckRead,
} from "../../decide-deck-types.js";
import { approvalAsk } from "../../design/kit.js";
import type { mintedNonce, mintRead, postInPlace, selectionRead, snapshotOf, taskViewOf } from "../act.js";
import { WORKSPACE_NUDGE } from "../live-task.js";
import { createLazyStyleLoader } from "../lazy-style.js";
import { keyed } from "../mutation-key.js";
import { toast } from "../toast.js";
import { renderMatches } from "../render-env.js";
import { FormToken } from "../ui/index.js";
import { KButton, KChip, KEmpty, KField, KIcon, KLinkButton, KNote, KNotice, KOverlay, KRadios, KTextarea, pressedByPerson, useKMenu } from "../ui/kit/index.js";

/** Shared act helpers passed in from WorkView so decide-deck never splits `act.ts` into a separate critical chunk. */
export type DecideDeckActApi = {
  ACT_TIMEOUT_MS: number;
  mintedNonce: typeof mintedNonce;
  mintRead: typeof mintRead;
  postInPlace: typeof postInPlace;
  selectionRead: typeof selectionRead;
  sentence: (text: string) => string;
  snapshotOf: typeof snapshotOf;
  taskViewOf: typeof taskViewOf;
};

const DEFAULT_ACT_TIMEOUT_MS = 15_000;

function plainSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  const first = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
}

/** Injected by scripts/browser-build.mjs (`LAZY_STYLES.decideDeck`); empty in SSR and tests. */
declare const __SO_DECIDE_DECK_CSS__: string | undefined;

const DECK_STYLE_TIMEOUT_MS = 2_000;

/** Ensure the lazy deck stylesheet is attached before rendering (no-op in SSR/tests). */
export const ensureStyles = createLazyStyleLoader(
  () => (typeof __SO_DECIDE_DECK_CSS__ === "string" ? __SO_DECIDE_DECK_CSS__ : ""),
  DECK_STYLE_TIMEOUT_MS,
);

const SWIPE_SHOW_PX = 16;
export const SWIPE_COMMIT_X = 96;
export const SWIPE_COMMIT_Y = 84;

export type SwipeDirection = "right" | "left" | "up";

export type SwipeIntent =
  | { kind: "none" }
  | { kind: "commit"; choice: DecideChoice }
  | { kind: "note"; choice: DecideChoice }
  | { kind: "menu"; choices: DecideChoice[] }
  | { kind: "open-card"; href: string; fullLoad: boolean; reason: string }
  | { kind: "blocked"; reason: string; danger: boolean };

/** Pure fail-closed resolver: determines what releasing a swipe (or pressing a directional key) in `direction` does. */
export function resolveSwipeIntent(card: DecideCard, direction: SwipeDirection): SwipeIntent {
  if (direction === "right") {
    const choice = card.mainChoice;
    if (choice === null) {
      return { kind: "blocked", reason: card.reason ?? "Choose an option on the card to decide.", danger: false };
    }
    return evaluateChoiceForSwipe(card, choice);
  }
  if (direction === "left") {
    if (card.otherChoices.length === 0) return { kind: "none" };
    if (card.otherChoices.length > 1) return { kind: "menu", choices: card.otherChoices };
    return evaluateChoiceForSwipe(card, card.otherChoices[0]!);
  }
  if (card.upChoice === null) return { kind: "none" };
  return evaluateChoiceForSwipe(card, card.upChoice);
}

/** Fail-closed evaluation of a single choice against the "never by swipe alone" rules. */
function evaluateChoiceForSwipe(card: DecideCard, choice: DecideChoice): SwipeIntent {
  const danger = choice.destructive || choice.blockCode === "destructive" || choice.blockCode === "security-finding";
  if (choice.destructive) {
    return {
      kind: "blocked",
      reason: choice.reason ?? "Destructive actions can't be decided by swipe. Open the card.",
      danger: true,
    };
  }
  if (!choice.swipeAllowed) {
    // Password/passkey-gated choices open the card on release instead of deciding by swipe alone.
    if (choice.blockCode === "auth-required" && choice.opensPrompt === "card") {
      return {
        kind: "open-card",
        href: card.href,
        fullLoad: true,
        reason: choice.reason ?? "Needs your password — opening the card.",
      };
    }
    return {
      kind: "blocked",
      reason: choice.reason ?? card.reason ?? "This choice can't be decided by swipe. Open the card.",
      danger,
    };
  }
  if (choice.opensPrompt === "note") {
    return { kind: "note", choice };
  }
  if (choice.opensPrompt === "card" || choice.actKind === "open") {
    return {
      kind: "open-card",
      href: card.href,
      fullLoad: choice.requiresAuth !== "none",
      reason: choice.reason ?? "Open the card to finish this decision.",
    };
  }
  return { kind: "commit", choice };
}

export type DragBookmark = {
  direction: SwipeDirection;
  label: string;
  progress: number;
  solid: boolean;
  blocked: boolean;
  reason: string | null;
};

/** Computes the active bookmark sliding out from behind the card for a given drag vector `(dx, dy)`. */
export function bookmarkForDrag(card: DecideCard, dx: number, dy: number): DragBookmark | null {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  let direction: SwipeDirection | null = null;
  let distance = 0;
  let threshold = SWIPE_COMMIT_X;

  if (card.upChoice !== null && dy < -SWIPE_SHOW_PX && absY > absX * 1.15) {
    direction = "up";
    distance = -dy;
    threshold = SWIPE_COMMIT_Y;
  } else if (dx > SWIPE_SHOW_PX && absX >= absY * 0.75) {
    direction = "right";
    distance = dx;
    threshold = SWIPE_COMMIT_X;
  } else if (dx < -SWIPE_SHOW_PX && absX >= absY * 0.75) {
    direction = "left";
    distance = -dx;
    threshold = SWIPE_COMMIT_X;
  }
  if (direction === null) return null;

  const intent = resolveSwipeIntent(card, direction);
  if (intent.kind === "none") return null;

  const progress = Math.min(1, Math.max(0, (distance - SWIPE_SHOW_PX) / Math.max(1, threshold - SWIPE_SHOW_PX)));
  const reached = distance >= threshold;

  if (intent.kind === "blocked") {
    const label = direction === "right"
      ? (card.mainChoice?.label ?? "Can't swipe")
      : direction === "up"
        ? (card.upChoice?.label ?? "Can't swipe")
        : (card.otherChoices[0]?.label ?? "Can't swipe");
    return { direction, label, progress, solid: false, blocked: true, reason: intent.reason };
  }
  if (intent.kind === "open-card") {
    return { direction, label: "Open card", progress, solid: reached, blocked: false, reason: intent.reason };
  }
  if (intent.kind === "menu") {
    return { direction, label: "Choices…", progress, solid: reached, blocked: false, reason: null };
  }
  return { direction, label: intent.choice.label, progress, solid: reached, blocked: false, reason: null };
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => renderMatches("(prefers-reduced-motion: reduce)"));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const list = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(list.matches);
    sync();
    list.addEventListener?.("change", sync);
    return () => list.removeEventListener?.("change", sync);
  }, []);
  return reduced;
}

const RECEIPT = /^[0-9a-f]{16,128}$/;
const REQUEST = /^[0-9a-f]{32}$/;

type ActExecResult =
  | { ok: true; words: string; openHref?: string }
  | { ok: false; words: string; openHref?: string; fullLoad?: boolean };

async function refusalWords(response: Response, fallback: string, toSentence: (text: string) => string = plainSentence): Promise<string> {
  try {
    const ct = response.headers.get("content-type") ?? "";
    if (ct.includes("application/json")) {
      const data = (await response.json()) as { words?: unknown; message?: unknown; error?: unknown } | null;
      if (typeof data?.words === "string" && data.words.trim() !== "") return toSentence(data.words);
      if (typeof data?.message === "string" && data.message.trim() !== "") return toSentence(data.message);
      if (typeof data?.error === "string" && data.error.trim() !== "") return `${fallback} (${data.error}).`;
      return fallback;
    }
    const text = await response.text();
    const doc = new DOMParser().parseFromString(text, "text/html");
    const said = doc.querySelector(".problem")?.textContent?.trim();
    return said ? `${toSentence(said)} Nothing changed.` : fallback;
  } catch {
    return fallback;
  }
}

type RoadmapMutatedResp = { ok?: boolean; message?: string | null; error?: string | null };
type RoadmapPromotePreviewResp = {
  itemVersion: number;
  proposalDigest: string;
  repo: string | null;
  title: string;
  goal: string;
  acceptance: Array<{ id: string; statement: string; how?: string | null; evidence: string[] }>;
  planning: "auto" | "required" | "skip";
  deliverable: "branch" | "report";
  checks: "full" | "quick" | "off" | null;
  allowAdditionalTask: boolean;
  projects: Array<{ path: string; name: string }>;
};
type RoadmapPromotedResp = { ok?: boolean; taskId?: string | null; taskHref?: string | null; message?: string | null; error?: string | null };

/** Executes one deck decision strictly through its existing server act endpoint. Never sends a password. */
export async function executeDecideChoice(input: {
  card: DecideCard;
  choice: DecideChoice;
  csrf: string;
  note?: string;
  fetcher?: typeof fetch;
  act?: DecideDeckActApi;
}): Promise<ActExecResult> {
  const { card, choice, csrf, note, act } = input;
  const fetcher = input.fetcher ?? fetch;
  const timeoutMs = act?.ACT_TIMEOUT_MS ?? DEFAULT_ACT_TIMEOUT_MS;
  const toSentence = act?.sentence ?? plainSentence;

  if (choice.destructive) {
    return { ok: false, words: "Destructive actions can't be sent from the deck. Open the card." };
  }

  switch (choice.actKind) {
    case "approve-plan": {
      if (!choice.taskId || !choice.digest || act === undefined) {
        return { ok: false, words: "Missing pinned plan details. Open the card to approve.", openHref: card.href, fullLoad: true };
      }
      const minted = await act.mintRead(card.href, fetcher);
      if (minted === null) {
        return { ok: false, words: "Couldn't read the plan just now. Nothing changed." };
      }
      const latest = act.snapshotOf(minted);
      const nonce = act.mintedNonce(minted);
      const ask = latest === null ? "password" : approvalAsk(latest.kind, latest.facts);
      if (latest === null || nonce === null || latest.taskId !== choice.taskId || latest.digest !== choice.digest || (ask !== "click" && ask !== "automatic")) {
        return {
          ok: false,
          words: "This plan changed or now needs your password. Open the card to review.",
          openHref: card.href,
          fullLoad: true,
        };
      }
      const answer = await act.postInPlace(latest, csrf, nonce, fetcher);
      if (answer.kind === "elsewhere") {
        return { ok: false, words: "Needs review on the task page.", openHref: card.href, fullLoad: true };
      }
      if (answer.kind === "lost") {
        return { ok: false, words: "No answer came back. Refresh the deck to see where this task stands." };
      }
      if (answer.outcome === "refused") {
        return { ok: false, words: `${toSentence(answer.words)} Nothing changed.` };
      }
      return { ok: true, words: toSentence(answer.words) || "Approved." };
    }

    case "replan": {
      const trimmed = (note ?? "").trim();
      if (!choice.taskId || !choice.digest || trimmed === "") {
        return { ok: false, words: "Add a short note explaining what should change." };
      }
      const body = new URLSearchParams({ csrf, note: trimmed, digest: choice.digest });
      try {
        const res = await fetcher(`/t/${encodeURIComponent(choice.taskId)}/plan`, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
          headers: keyed({}),
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.type === "opaqueredirect" || (res.status >= 200 && res.status < 400)) {
          return { ok: true, words: "Sent back for a new plan." };
        }
        return { ok: false, words: await refusalWords(res, "Couldn't send back the plan. Nothing changed.", toSentence) };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "accept-result": {
      if (!choice.taskId || choice.runId === null || !choice.digest || !RECEIPT.test(choice.digest) || act === undefined) {
        return { ok: false, words: "Missing result receipt. Open the card to decide." };
      }
      const workspace = await act.selectionRead(card.href, fetcher);
      const view = act.taskViewOf(workspace);
      const loaded = view?.result ?? null;
      const selected = loaded?.current === true && view?.historical == null ? loaded.selected : null;
      const complete = selected?.complete ?? null;
      const openChecks = (selected?.panel?.youCheck?.items.length ?? 0) > 0;
      if (
        workspace === null ||
        workspace.sensitive ||
        view === null ||
        selected === null ||
        complete === null ||
        complete.action !== `/t/${encodeURIComponent(choice.taskId)}/complete` ||
        complete.run !== choice.runId ||
        complete.receipt !== choice.digest ||
        selected.acts.primary !== "accept" ||
        selected.decision?.ready !== true ||
        (complete.accept?.note ?? null) !== null ||
        openChecks
      ) {
        return { ok: false, words: "This result changed or needs review on its page. Nothing changed.", openHref: card.href };
      }
      const body = new URLSearchParams({ csrf, receipt: complete.receipt, run: String(complete.run) });
      if (complete.accept != null || choice.withAcceptance) body.set("accept", "1");
      try {
        const res = await fetcher(complete.action, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
          headers: keyed({ "x-toolroll-act": "in-place", accept: "application/json" }),
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.type === "opaqueredirect" || res.redirected || !(res.headers.get("content-type") ?? "").includes("application/json")) {
          return { ok: false, words: "Open the result page to accept.", openHref: card.href, fullLoad: true };
        }
        const data = (await res.json().catch(() => null)) as { outcome?: unknown; words?: unknown } | null;
        if (data?.outcome === "done" && res.status === 200) {
          return { ok: true, words: typeof data.words === "string" ? toSentence(data.words) : "Accepted." };
        }
        return {
          ok: false,
          words: typeof data?.words === "string" ? `${toSentence(data.words)} Nothing changed.` : "Couldn't accept this result. Nothing changed.",
        };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Check the task to see where it stands." };
      }
    }

    case "send-back-result": {
      const trimmed = (note ?? "").trim();
      if (choice.runId === null || trimmed === "") {
        return { ok: false, words: "Add a short note explaining what should change." };
      }
      if (act === undefined) {
        return { ok: false, words: "Open the result page to send it back.", openHref: card.href };
      }
      const workspace = await act.selectionRead(card.href, fetcher);
      const view = act.taskViewOf(workspace);
      const selected = view?.result?.current === true && view.historical == null ? view.result.selected : null;
      const back = selected?.panel?.sendBack ?? null;
      const notesWaiting = back === null || back.batch === "" ? 0 : back.batch.split(",").length;
      if (
        workspace === null ||
        workspace.sensitive ||
        back === null ||
        notesWaiting > 0 ||
        back.action !== `/r/${choice.runId}/comment` ||
        !REQUEST.test(back.request)
      ) {
        return { ok: false, words: "This result changed or has saved notes waiting. Open the result to send it back.", openHref: card.href };
      }
      // Deck Send back only requests changes; never silently approves another build without showing/binding execution terms.
      const body = new URLSearchParams({
        csrf,
        approve: "0",
        intent: "revise",
        batch: back.batch,
        source: back.source,
        request: back.request,
        note: trimmed,
      });
      try {
        const res = await fetcher(back.action, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
          headers: keyed({ "x-toolroll-act": "in-place", accept: "application/json" }),
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.type === "opaqueredirect" || res.redirected || !(res.headers.get("content-type") ?? "").includes("application/json")) {
          return { ok: false, words: "Open the result page to send it back.", openHref: card.href, fullLoad: true };
        }
        const data = (await res.json().catch(() => null)) as { outcome?: unknown; words?: unknown } | null;
        if (data?.outcome === "done" && res.status === 200) {
          return { ok: true, words: typeof data.words === "string" ? toSentence(data.words) : "Sent back for revision." };
        }
        return {
          ok: false,
          words: typeof data?.words === "string" ? `${toSentence(data.words)} Nothing changed.` : "Couldn't send back this result. Nothing changed.",
        };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "answer-decision": {
      if (choice.decisionId === null || !choice.optionId) {
        return { ok: false, words: "Missing decision option. Open the question." };
      }
      try {
        const res = await fetcher(`/d/${choice.decisionId}/answer`, {
          method: "POST",
          credentials: "same-origin",
          headers: keyed({}),
          body: new URLSearchParams({ csrf, choice: choice.optionId }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return { ok: false, words: await refusalWords(res, "Couldn't save your answer. Nothing changed.", toSentence) };
        return { ok: true, words: `Answered: ${choice.label}.` };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "unhold-task": {
      if (!choice.taskId) return { ok: false, words: "Missing task id." };
      const body = new URLSearchParams({ csrf });
      if (choice.holdId !== null) body.set("hold", String(choice.holdId));
      try {
        const res = await fetcher(`/t/${encodeURIComponent(choice.taskId)}/unhold`, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
          headers: keyed({}),
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.type === "opaqueredirect" || (res.status >= 200 && res.status < 400)) {
          return { ok: true, words: "Hold released." };
        }
        return { ok: false, words: await refusalWords(res, "Couldn't release the hold. Nothing changed.", toSentence) };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "retry-task": {
      if (!choice.taskId) return { ok: false, words: "Missing task id." };
      const body = new URLSearchParams({ csrf });
      if (choice.runId !== null) body.set("run", String(choice.runId));
      if (choice.digest) body.set("digest", choice.digest);
      try {
        const res = await fetcher(`/t/${encodeURIComponent(choice.taskId)}/requeue`, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
          headers: keyed({}),
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.type === "opaqueredirect" || (res.status >= 200 && res.status < 400)) {
          return { ok: true, words: "Queued for retry." };
        }
        return { ok: false, words: await refusalWords(res, "Couldn't retry the build. Nothing changed.", toSentence) };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "roadmap-move": {
      if (!choice.roadmapItemId || !choice.targetColumnId) {
        return { ok: false, words: "Missing target column. Open the item." };
      }
      try {
        const res = await fetcher(`/engine/roadmap/items/${encodeURIComponent(choice.roadmapItemId)}/move`, {
          method: "POST",
          credentials: "same-origin",
          headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" }),
          body: JSON.stringify({
            columnId: choice.targetColumnId,
            ...(choice.roadmapVersion !== null ? { version: choice.roadmapVersion } : {}),
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const data = (await res.json().catch(() => null)) as RoadmapMutatedResp | null;
        if (res.ok && data?.ok) return { ok: true, words: `Moved to ${choice.label}.` };
        return { ok: false, words: data?.message ? `${toSentence(data.message)} Nothing changed.` : "Couldn't move this item. Nothing changed." };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "roadmap-archive": {
      if (!choice.roadmapItemId) return { ok: false, words: "Missing Roadmap item id." };
      try {
        const res = await fetcher(`/engine/roadmap/items/${encodeURIComponent(choice.roadmapItemId)}`, {
          method: "PATCH",
          credentials: "same-origin",
          headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" }),
          body: JSON.stringify({
            archived: true,
            ...(choice.roadmapVersion !== null ? { version: choice.roadmapVersion } : {}),
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const data = (await res.json().catch(() => null)) as RoadmapMutatedResp | null;
        if (res.ok && data?.ok) return { ok: true, words: "Archived from Inbox." };
        return { ok: false, words: data?.message ? `${toSentence(data.message)} Nothing changed.` : "Couldn't archive this item. Nothing changed." };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "roadmap-promote": {
      if (!choice.roadmapItemId) return { ok: false, words: "Missing Roadmap item id." };
      const targetRepo = choice.digest || card.repo;
      if (!targetRepo) {
        return { ok: false, words: "Choose a project on the Roadmap item before turning it into a task.", openHref: card.href };
      }
      try {
        const prevRes = await fetcher(`/engine/roadmap/items/${encodeURIComponent(choice.roadmapItemId)}/promote-preview`, {
          method: "POST",
          credentials: "same-origin",
          headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" }),
          body: JSON.stringify({ repo: targetRepo }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!prevRes.ok) {
          return { ok: false, words: await refusalWords(prevRes, "Couldn't prepare a task proposal. Open the item.", toSentence) };
        }
        const preview = (await prevRes.json().catch(() => null)) as RoadmapPromotePreviewResp | null;
        if (preview === null || !preview.proposalDigest || !preview.repo) {
          return { ok: false, words: "Choose a project on the Roadmap item before turning it into a task.", openHref: card.href };
        }
        if (choice.roadmapVersion !== null && preview.itemVersion !== choice.roadmapVersion) {
          return { ok: false, words: "This Roadmap item changed while you were reviewing. Refresh the deck first." };
        }
        const commitRes = await fetcher(`/engine/roadmap/items/${encodeURIComponent(choice.roadmapItemId)}/promote`, {
          method: "POST",
          credentials: "same-origin",
          headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" }),
          body: JSON.stringify({
            itemVersion: preview.itemVersion,
            proposalDigest: preview.proposalDigest,
            repo: preview.repo,
            title: preview.title,
            goal: preview.goal,
            acceptance: preview.acceptance,
            planning: preview.planning,
            deliverable: preview.deliverable,
            checks: preview.checks,
            allowAdditionalTask: preview.allowAdditionalTask,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const promoted = (await commitRes.json().catch(() => null)) as RoadmapPromotedResp | null;
        if (commitRes.ok && promoted?.ok) {
          return {
            ok: true,
            words: promoted.taskId ? `Created unapproved task ${promoted.taskId}.` : "Created unapproved task.",
            ...(promoted.taskHref ? { openHref: promoted.taskHref } : {}),
          };
        }
        return { ok: false, words: promoted?.message ? `${toSentence(promoted.message)} Nothing changed.` : "Couldn't turn this item into a task." };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "dismiss-harness-problem": {
      const endpoint = choice.endpoint ?? (choice.incidentId !== null ? `/harness-problems/${choice.incidentId}/dismiss` : null);
      if (endpoint === null) {
        return { ok: false, words: "Missing harness problem details. Nothing changed." };
      }
      try {
        const res = await fetcher(endpoint, {
          method: "POST",
          credentials: "same-origin",
          redirect: "manual",
          headers: keyed({ "x-toolroll-act": "in-place", accept: "application/json" }),
          body: new URLSearchParams({ csrf }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const data = (await res.json().catch(() => null)) as { outcome?: unknown; words?: unknown } | null;
        if (res.ok && data?.outcome === "done") {
          return { ok: true, words: typeof data.words === "string" ? data.words : "Dismissed." };
        }
        return {
          ok: false,
          words: typeof data?.words === "string" ? data.words : "Couldn't dismiss this report. Nothing changed.",
        };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "plan-again":
    case "open":
      return { ok: false, words: "Open the card to finish this action.", openHref: card.href };
  }
}

type PendingUndo = {
  id: string;
  card: DecideCard;
  choice: DecideChoice;
  startedAt: number;
  deadlineAt: number;
  windowMs: number;
};

// The document owns the timers. A deck may unmount and return during either Undo or the POST.
type Held = PendingUndo & { timer: ReturnType<typeof setTimeout> | null };
const emptyQueue: Held[] = [];
let queue = emptyQueue;
const subscribers = new Set<() => void>();
const outcomes = new Set<(item: Held, result: ActExecResult) => void>();
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
function warnOnLeave(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}
function publish(next: Held[]) {
  if (!queue.length && next.length) window.addEventListener("beforeunload", warnOnLeave);
  if (!next.length) window.removeEventListener("beforeunload", warnOnLeave);
  queue = next;
  for (const update of subscribers) update();
}
function hold(item: PendingUndo, send: () => Promise<ActExecResult>) {
  const submit = async () => {
    const sending = { ...item, timer: null };
    publish(queue.map(one => one === held ? sending : one));
    const result = await send().catch(() => ({ ok: false as const, words: "Couldn’t confirm the change. Check the card before trying again." }));
    publish(queue.filter(one => one !== sending));
    for (const show of outcomes) show(sending, result);
    if (result.ok) window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
    else if (!outcomes.size) toast.error(item.card.title + " — " + result.words);
  };
  const held: Held = { ...item, timer: setTimeout(() => { void submit(); }, item.windowMs) };
  publish([...queue, held]);
}

type NotePrompt = {
  card: DecideCard;
  choice: DecideChoice;
  trigger: HTMLElement | null;
};

type ChoicesPrompt = {
  card: DecideCard;
  choices: DecideChoice[];
  trigger: HTMLElement | null;
};

export type DecideDeckViewProps = {
  project: string | null;
  projectName: string;
  listHref: string;
  /** Shared act helpers supplied by WorkView so decide-deck does not split `act.ts` into an extra critical chunk. */
  act?: DecideDeckActApi;
  /** Optional seeded deck for deterministic unit testing. */
  initialDeck?: DecideDeckRead;
  /** Optional fetcher override for deterministic unit testing. */
  fetcher?: typeof fetch;
  /** Optional navigation override for deterministic unit testing. */
  onNavigate?: (href: string, fullLoad: boolean) => void;
};

const isInteractiveTarget = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest("a, button, input, textarea, select, [role='dialog']") !== null;

const isEditableElement = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");

function DeckQuestion({ card, choose }: { card: DecideCard; choose: (option: DecideChoice) => void }) {
  const [selected, select] = useState("");
  const [closed, close] = useState(false);
  const options = [...(card.mainChoice ? [card.mainChoice] : []), ...card.otherChoices]
    .filter(option => option.actKind === "answer-decision");
  const choice = options.find(option => option.id === selected);
  const allowed = choice && choice.swipeAllowed && !choice.destructive && choice.requiresAuth === "none" && choice.opensPrompt === "none";
  const save = () => { if (allowed) choose(choice); };
  const group = useQuestionKeys(index => {
    const option = options[index];
    if (!option) return false;
    select(option.id);
    return true;
  }, save, () => close(true));
  return <>
    {!closed && <div ref={group} tabIndex={-1}>
      <KRadios name={card.id} legend="Choose one" current={selected} onChange={select}
        items={options.map((option, index) => ({ value: option.id, label: `${index + 1}. ${option.label}`,
          text: [option.consequence, option.destructive ? "Can’t be undone" : option.reason].filter(Boolean).join(" · "),
          tag: option === card.mainChoice ? "Recommended" : null }))} />
    </div>}
    <div className="k-acts">
      {closed ? <KButton variant="ghost" label="Show choices" onClick={() => close(false)} /> : (!choice || allowed) && <KButton variant="primary" label="Save & next" disabled={!allowed}
        onClick={event => { if (pressedByPerson(event)) save(); }} />}
      <KLinkButton variant="ghost" label="Open question" href={card.href} data-full-load="" />
    </div>
  </>;
}

export function DecideDeckView({ project, projectName, listHref, act, initialDeck, fetcher, onNavigate }: DecideDeckViewProps) {
  const csrf = useContext(FormToken);
  const openMenu = useKMenu();
  const reducedMotion = useReducedMotion();
  const fetchImpl = fetcher ?? fetch;
  const timeoutMs = act?.ACT_TIMEOUT_MS ?? DEFAULT_ACT_TIMEOUT_MS;

  const [deck, setDeck] = useState<DecideDeckRead | null>(initialDeck ?? null);
  const [loading, setLoading] = useState(initialDeck === undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(initialDeck?.cards[0]?.id ?? null);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  const outstanding = useSyncExternalStore(subscribe, () => queue, () => emptyQueue);
  const pendingQueue = outstanding.filter(one => one.timer !== null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const [blockedFlash, setBlockedFlash] = useState<{ reason: string; danger: boolean } | null>(null);
  const [notePrompt, setNotePrompt] = useState<NotePrompt | null>(null);
  const [noteText, setNoteText] = useState("");
  const [noteBusy, setNoteBusy] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [choicesPrompt, setChoicesPrompt] = useState<ChoicesPrompt | null>(null);

  const [drag, setDrag] = useState<{ pointerId: number; startX: number; startY: number; dx: number; dy: number } | null>(null);

  const aliveRef = useRef(true);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadingMoreRef = useRef(false);
  const cardRef = useRef<HTMLDivElement>(null);

  const navigateTo = useCallback((href: string, fullLoad: boolean) => {
    if (onNavigate) {
      onNavigate(href, fullLoad);
      return;
    }
    window.location.assign(href);
  }, [onNavigate]);

  const deckUrl = useCallback((cursor: string | null = null) => {
    const params = new URLSearchParams();
    if (project) params.set("project", project);
    if (cursor) params.set("cursor", cursor);
    const qs = params.toString();
    return qs === "" ? "/engine/decide/deck" : `/engine/decide/deck?${qs}`;
  }, [project]);

  const loadDeck = useCallback(async (quiet = false) => {
    if (!quiet) { setLoading(true); setLoadError(null); }
    try {
      const read = () => fetchImpl(deckUrl(null), {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      let res = await read();
      // Work busy (it changed while being read): the server says when to try again. Try twice more before saying so.
      for (let retry = 0; retry < 2 && res.status === 503 && aliveRef.current; retry++) {
        const after = Number(res.headers.get("retry-after"));
        await new Promise(done => setTimeout(done, Math.min(Number.isFinite(after) && after > 0 ? after * 1000 : 1000, 2000)));
        if (!aliveRef.current) return;
        res = await read();
      }
      if (!aliveRef.current) return;
      if (!res.ok) {
        if (!quiet) setLoadError("Couldn't load the decision deck. Reload to try again.");
        setLoading(false);
        return;
      }
      const data = (await res.json()) as DecideDeckRead;
      if (!aliveRef.current) return;
      setDeck(data);
      setLoadError(null);
      setLoading(false);
      // Clear dismissed ids that the server already removed from the deck.
      const stillPresent = new Set(data.cards.map(c => c.id));
      setDismissedIds(prev => {
        const next = new Set<string>();
        for (const id of prev) if (stillPresent.has(id)) next.add(id);
        return next;
      });
    } catch {
      if (!aliveRef.current) return;
      if (!quiet) setLoadError("Couldn't reach Toolroll. Check your connection and try again.");
      setLoading(false);
    }
  }, [deckUrl, fetchImpl, timeoutMs]);

  const loadMore = useCallback(async () => {
    const cursor = deck?.nextCursor ?? null;
    if (cursor === null || cursor === "" || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const res = await fetchImpl(deckUrl(cursor), {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!aliveRef.current) return;
      if (!res.ok) {
        setProblem("Couldn't load more decisions. Try again.");
        return;
      }
      const page = (await res.json()) as DecideDeckRead;
      if (!aliveRef.current) return;
      setDeck(prev => {
        if (prev === null) return page;
        const seen = new Set(prev.cards.map(c => c.id));
        const merged = [...prev.cards];
        for (const card of page.cards) {
          if (!seen.has(card.id)) {
            seen.add(card.id);
            merged.push(card);
          }
        }
        return {
          ...prev,
          generatedAt: page.generatedAt,
          totalCount: Math.max(page.totalCount, merged.length),
          needsYouCount: page.needsYouCount,
          roadmapInboxCount: Math.max(prev.roadmapInboxCount, page.roadmapInboxCount),
          hasMore: page.hasMore === true || (page.nextCursor ?? null) !== null,
          nextCursor: page.nextCursor ?? null,
          cards: merged,
        };
      });
    } catch {
      if (!aliveRef.current) return;
      setProblem("Couldn't reach Toolroll to load more decisions.");
    } finally {
      loadingMoreRef.current = false;
      if (aliveRef.current) setLoadingMore(false);
    }
  }, [deck?.nextCursor, deckUrl, fetchImpl, timeoutMs]);

  useEffect(() => {
    aliveRef.current = true;
    if (initialDeck === undefined) void loadDeck(false);
    const onNudge = () => { if (initialDeck === undefined) void loadDeck(true); };
    window.addEventListener(WORKSPACE_NUDGE, onNudge);
    return () => {
      aliveRef.current = false;
      window.removeEventListener(WORKSPACE_NUDGE, onNudge);
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    };
  }, [initialDeck, loadDeck]);

  const pendingIds = useMemo(() => new Set(outstanding.map(item => item.card.id)), [outstanding]);

  const visibleCards = useMemo(() => {
    const cards = deck?.cards ?? [];
    return cards.filter(c => !dismissedIds.has(c.id) && !pendingIds.has(c.id));
  }, [deck, dismissedIds, pendingIds]);

  const currentIndex = useMemo(() => {
    if (visibleCards.length === 0) return -1;
    if (activeId === null) return 0;
    const found = visibleCards.findIndex(c => c.id === activeId);
    return found === -1 ? 0 : found;
  }, [visibleCards, activeId]);

  const currentCard = currentIndex >= 0 ? visibleCards[currentIndex]! : null;

  // Continue paging seamlessly when the viewer finishes all currently loaded cards and more remain.
  useEffect(() => {
    if (visibleCards.length === 0 && (deck?.nextCursor ?? null) !== null && !loadingMore) {
      void loadMore();
    }
  }, [deck?.nextCursor, loadMore, loadingMore, visibleCards.length]);

  useEffect(() => {
    if (!pendingQueue.length) return;
    const timer = setInterval(() => setNowMs(Date.now()), 100);
    return () => clearInterval(timer);
  }, [pendingQueue.length]);

  const flashReason = useCallback((reason: string, danger: boolean) => {
    setBlockedFlash({ reason, danger });
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => {
      if (aliveRef.current) setBlockedFlash(null);
    }, 3_500);
  }, []);

  useEffect(() => {
    const show = (held: Held, result: ActExecResult) => {
      if (result.ok) {
        setDismissedIds(prev => new Set([...prev, held.card.id]));
        setStatusNote(result.words);
        return;
      }
      setActiveId(held.card.id);
      setProblem(held.card.title + " — " + result.words);
      if (result.openHref && result.fullLoad) navigateTo(result.openHref, true);
      else if (initialDeck === undefined) void loadDeck(true);
    };
    outcomes.add(show);
    return () => { outcomes.delete(show); };
  }, [initialDeck, loadDeck, navigateTo]);

  const enqueueUndo = useCallback((card: DecideCard, choice: DecideChoice) => {
    // Each swipe keeps its own independent 4-second Undo window; never prematurely flush earlier queued swipes.
    if (queue.some(item => item.card.id === card.id)) return;
    setProblem(null);
    setBlockedFlash(null);
    setStatusNote(null);

    const windowMs = deck?.undoWindowMs ?? DECIDE_UNDO_WINDOW_MS;
    const now = Date.now();
    const id = `${card.id}:${now}`;
    const held: PendingUndo = { id, card, choice, startedAt: now, deadlineAt: now + windowMs, windowMs };

    // Advance activeId to the next visible card immediately.
    const idx = visibleCards.findIndex(c => c.id === card.id);
    const remaining = visibleCards.filter(c => c.id !== card.id);
    const nextCard = remaining[Math.max(0, Math.min(idx, remaining.length - 1))] ?? null;
    setActiveId(nextCard?.id ?? null);

    setNowMs(now);
    hold(held, () => executeDecideChoice({ card, choice, csrf, fetcher: fetchImpl, ...(act === undefined ? {} : { act }) }));
  }, [act, csrf, fetchImpl, deck?.undoWindowMs, visibleCards]);

  const undoEntry = useCallback((entryId?: string) => {
    const held = [...queue].reverse().find(item => item.timer !== null && (entryId === undefined || item.id === entryId));
    if (!held || held.timer === null) return;
    clearTimeout(held.timer);
    publish(queue.filter(item => item !== held));
    setActiveId(held.card.id);
    setStatusNote(`Undid ${held.choice.label}. Nothing was sent.`);
  }, []);

  const applyIntent = useCallback((card: DecideCard, intent: SwipeIntent, trigger: HTMLElement | null) => {
    if (intent.kind === "none") return;
    if (intent.kind === "blocked") {
      flashReason(intent.reason, intent.danger);
      return;
    }
    if (intent.kind === "open-card") {
      flashReason(intent.reason, false);
      navigateTo(intent.href, intent.fullLoad);
      return;
    }
    if (intent.kind === "menu") {
      setChoicesPrompt({ card, choices: intent.choices, trigger });
      return;
    }
    if (intent.kind === "note") {
      setNoteText("");
      setNoteError(null);
      setNotePrompt({ card, choice: intent.choice, trigger });
      return;
    }
    enqueueUndo(card, intent.choice);
  }, [enqueueUndo, flashReason, navigateTo]);

  const triggerDirection = useCallback((direction: SwipeDirection, trigger: HTMLElement | null = null) => {
    if (currentCard === null) return;
    applyIntent(currentCard, resolveSwipeIntent(currentCard, direction), trigger);
  }, [applyIntent, currentCard]);

  const stepCard = useCallback((delta: number) => {
    if (visibleCards.length === 0 || currentIndex < 0) return;
    if (delta > 0 && currentIndex === visibleCards.length - 1 && (deck?.nextCursor ?? null) !== null) {
      void loadMore();
      return;
    }
    if (visibleCards.length <= 1) return;
    const nextIdx = (currentIndex + delta + visibleCards.length) % visibleCards.length;
    setBlockedFlash(null);
    setActiveId(visibleCards[nextIdx]!.id);
  }, [currentIndex, deck?.nextCursor, loadMore, visibleCards]);

  const submitNote = useCallback(async () => {
    if (notePrompt === null || noteBusy) return;
    const clean = noteText.trim();
    if (clean === "") { setNoteError("Write a short note explaining what should change."); return; }
    setNoteBusy(true);
    setNoteError(null);
    const result = await executeDecideChoice({
      card: notePrompt.card,
      choice: notePrompt.choice,
      csrf,
      note: clean,
      fetcher: fetchImpl,
      ...(act === undefined ? {} : { act }),
    });
    if (!aliveRef.current) return;
    setNoteBusy(false);
    if (!result.ok) {
      setNoteError(result.words);
      return;
    }
    const cardId = notePrompt.card.id;
    setNotePrompt(null);
    setNoteText("");
    setDismissedIds(prev => new Set([...prev, cardId]));
    setStatusNote(result.words);
    window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
  }, [act, csrf, fetchImpl, noteBusy, notePrompt, noteText]);

  // Global keyboard shortcuts for the deck (`←`, `→`, `↑`, `z`, `[`, `]`).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableElement(event.target) || notePrompt !== null || choicesPrompt !== null) return;
      if (document.querySelector('[role=dialog]:not([hidden]),dialog[open]') !== null) return;
      if (event.repeat) return;

      if (event.key === "z" || event.key === "Z") {
        if (queue.some(item => item.timer !== null)) {
          event.preventDefault();
          undoEntry();
        }
        return;
      }
      if (currentCard === null) return;
      if (event.key === "ArrowRight" || event.key === "ArrowLeft" || (event.key === "ArrowUp" && currentCard.upChoice !== null)) {
        if (currentCard.kind === "question" || event.isTrusted === false) return;
        event.preventDefault();
        triggerDirection(event.key === "ArrowRight" ? "right" : event.key === "ArrowLeft" ? "left" : "up");
      } else if (event.key === "[") {
        event.preventDefault();
        stepCard(-1);
      } else if (event.key === "]") {
        event.preventDefault();
        stepCard(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [choicesPrompt, currentCard, notePrompt, stepCard, triggerDirection, undoEntry]);

  // Pointer drag handlers (disabled when prefers-reduced-motion: reduce).
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (reducedMotion || currentCard === null || currentCard.kind === "question" || event.button !== 0 || !pressedByPerson(event) || isInteractiveTarget(event.target)) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({ pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, dx: 0, dy: 0 });
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag === null || drag.pointerId !== event.pointerId || currentCard === null) return;
    let dx = event.clientX - drag.startX;
    let dy = event.clientY - drag.startY;
    // Resist blocked directions so the card feels physically held back.
    const probe = bookmarkForDrag(currentCard, dx, dy);
    if (probe?.blocked) {
      if (Math.abs(dx) > 40) dx = Math.sign(dx) * (40 + (Math.abs(dx) - 40) * 0.35);
      if (Math.abs(dy) > 40) dy = Math.sign(dy) * (40 + (Math.abs(dy) - 40) * 0.35);
    }
    setDrag({ ...drag, dx, dy });
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    if (drag === null || drag.pointerId !== event.pointerId || currentCard === null) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const finalDx = drag.dx;
    const finalDy = drag.dy;
    setDrag(null);
    if (cancelled) return;
    const bookmark = bookmarkForDrag(currentCard, finalDx, finalDy);
    if (bookmark === null) return;
    if (bookmark.blocked && bookmark.progress >= 0.45) {
      triggerDirection(bookmark.direction, cardRef.current);
      return;
    }
    if (bookmark.solid) {
      triggerDirection(bookmark.direction, cardRef.current);
    }
  };

  const activeBookmark = drag !== null && currentCard !== null ? bookmarkForDrag(currentCard, drag.dx, drag.dy) : null;

  // Top reason banner: shows live drag block reason first, then flash reason, then card's resting block reason.
  const banner = useMemo<{ text: string; danger: boolean; flash: boolean } | null>(() => {
    if (activeBookmark?.reason) {
      return { text: activeBookmark.reason, danger: activeBookmark.blocked, flash: true };
    }
    if (blockedFlash !== null) {
      return { text: blockedFlash.reason, danger: blockedFlash.danger, flash: true };
    }
    if (currentCard !== null && !currentCard.swipeAllowed && currentCard.reason) {
      const danger = currentCard.blockCode === "destructive" || currentCard.blockCode === "security-finding";
      return { text: currentCard.reason, danger, flash: false };
    }
    return null;
  }, [activeBookmark, blockedFlash, currentCard]);

  const dragTransform = useMemo(() => {
    if (reducedMotion || drag === null) return undefined;
    const rot = Math.max(-12, Math.min(12, drag.dx / 18));
    const yOffset = currentCard?.upChoice !== null ? Math.min(24, Math.max(-140, drag.dy)) : Math.max(-18, Math.min(18, drag.dy * 0.15));
    return `translate3d(${drag.dx}px, ${yOffset}px, 0) rotate(${rot.toFixed(2)}deg)`;
  }, [currentCard?.upChoice, drag, reducedMotion]);

  const loadedCount = deck?.cards.length ?? 0;
  const totalDeckCount = Math.max(loadedCount, deck?.totalCount ?? 0);
  const hasMoreCursor = (deck?.nextCursor ?? null) !== null;
  const isTruncated = deck?.hasMore === true || hasMoreCursor || totalDeckCount > loadedCount;

  const openJumpMenu = (trigger: HTMLElement) => {
    if (visibleCards.length === 0) return;
    openMenu(
      trigger,
      "Jump to card",
      [
        ...visibleCards.map((card, idx) => ({
          label: `${idx + 1}. ${card.chip} · ${card.title}`,
          current: card.id === currentCard?.id,
          act: () => {
            setBlockedFlash(null);
            setActiveId(card.id);
          },
        })),
        ...(hasMoreCursor ? [{
          label: loadingMore ? "Loading more…" : `Load more (${loadedCount} of ${totalDeckCount})`,
          current: false,
          act: () => { void loadMore(); },
        }] : []),
      ],
    );
  };

  const sending = outstanding.find(item => item.timer === null);
  const sendingLabel = sending ? sending.choice.label + " · " + sending.card.title : null;

  if (loading && deck === null) {
    return (
      <section className="dd-shell" aria-label="Swipe to decide" data-decide-deck="loading">
        {problem && <KNotice>{problem}</KNotice>}
        <p className="dd-status">Loading decisions…</p>
      </section>
    );
  }

  if (loadError !== null && deck === null) {
    return (
      <section className="dd-shell" aria-label="Swipe to decide" data-decide-deck="error">
        {problem && <KNotice>{problem}</KNotice>}
        <KNotice>{loadError}</KNotice>
        <div>
          <KButton sm label="Try again" onClick={() => { void loadDeck(false); }} />
        </div>
      </section>
    );
  }

  const leftLabel = currentCard
    ? currentCard.otherChoices.length > 1
      ? "Choices…"
      : currentCard.otherChoices[0]?.label ?? null
    : null;
  const mainChoice = currentCard?.mainChoice ?? null;
  const meta = currentCard ? [currentCard.project, currentCard.age].filter(Boolean).join(" · ") : "";

  return (
    <section className="dd-shell" aria-label={`Swipe to decide — ${projectName}`} data-decide-deck={reducedMotion ? "reduced" : "ready"}>
      <TurboAutoApprovedFeed csrf={csrf} />
      {/* Compact navigation bar: move between cards without answering */}
      <div className="dd-bar">
        <div className="dd-nav" role="group" aria-label="Card navigation">
          <KButton
            variant="ghost"
            sm
            iconOnly="back"
            label="Previous card"
            disabled={visibleCards.length <= 1}
            data-deck-prev=""
            onClick={() => stepCard(-1)}
          />
          <KButton
            variant="ghost"
            sm
            label={visibleCards.length === 0 ? "0 / 0" : `${currentIndex + 1} / ${visibleCards.length}`}
            disabled={visibleCards.length === 0}
            aria-haspopup="menu"
            data-deck-count=""
            onClick={event => openJumpMenu(event.currentTarget)}
          />
          <KButton
            variant="ghost"
            sm
            iconOnly="back"
            label="Next card"
            disabled={visibleCards.length <= 1 && !hasMoreCursor}
            data-deck-next=""
            onClick={() => stepCard(1)}
          />
          {isTruncated && (
            <span className="dd-truncated" data-deck-truncated="">
              {loadedCount} of {totalDeckCount}
            </span>
          )}
          {hasMoreCursor && (
            <KButton
              variant="ghost"
              sm
              label={loadingMore ? "Loading…" : "Load more"}
              disabled={loadingMore}
              data-deck-load-more=""
              onClick={() => { void loadMore(); }}
            />
          )}
        </div>
        <div className="dd-bar-right">
          {currentCard && currentCard.kind !== "question" && (
            <KLinkButton
              variant="ghost"
              sm
              label="Open card"
              href={currentCard.href}
              data-deck-open=""
              {...(currentCard.requiresAuth !== "none" ? { "data-full-load": "" } : {})}
            />
          )}
        </div>
      </div>

      {/* Top reason banner whenever a swipe can't decide */}
      {banner !== null && (
        <p
          className={`dd-reason${banner.danger ? " is-danger" : ""}${banner.flash ? " is-flash" : ""}`}
          role="status"
          data-deck-reason=""
        >
          <KIcon name="alert" small />
          <span>{banner.text}</span>
        </p>
      )}

      {/* 4-second local Undo hold queue (each swipe keeps its own full window, unsent until timer expires) */}
      {pendingQueue.length > 0 && (
        <div className="dd-undo-stack" role="status" aria-live="polite" data-deck-undo-queue={String(pendingQueue.length)}>
          {[...pendingQueue].reverse().map((item, revIndex) => {
            const leftMs = Math.max(0, item.deadlineAt - nowMs);
            const secs = Math.max(1, Math.ceil(leftMs / 1000));
            const pct = Math.max(0, Math.min(100, (leftMs / item.windowMs) * 100));
            return (
              <div key={item.id} className="dd-undo" data-deck-undo={item.card.id}>
                <div className="dd-undo-row">
                  <p className="dd-undo-text">
                    <span className="dd-undo-label">{item.choice.label}</span>
                    {" · "}
                    {item.card.title}
                    {" · "}
                    <span className="dd-undo-meta">Sending in {secs}s</span>
                  </p>
                  <KButton
                    variant="tinted"
                    sm
                    label={revIndex === 0 ? "Undo (z)" : "Undo"}
                    data-deck-undo-btn=""
                    onClick={() => undoEntry(item.id)}
                  />
                </div>
                <div className="dd-undo-track" aria-hidden="true">
                  <div className="dd-undo-fill" style={{ width: `${pct}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      )}

      {problem && <KNotice>{problem}</KNotice>}
      {sendingLabel && <p className="dd-status" role="status" data-deck-sending="">Sending: {sendingLabel}…</p>}
      {!sendingLabel && statusNote && pendingQueue.length === 0 && <p className="dd-status" role="status" data-deck-status="">{statusNote}</p>}

      {currentCard === null ? (
        loadingMore ? (
          <p className="dd-status">Loading more decisions…</p>
        ) : (
          <KEmpty
            title="Nothing waiting to decide."
            text={pendingQueue.length > 0 ? "Waiting to finish your recent swipes." : "Needs-you tasks and Roadmap Inbox items appear here."}
            action={<KLinkButton sm label="Back to Work" href={listHref} />}
          />
        )
      ) : (
        <div className={`dd-stage${reducedMotion ? " is-reduced" : ""}`} data-deck-stage="">
          {visibleCards.length > 1 && !reducedMotion && <div className="dd-stack-back" aria-hidden="true" />}

          {/* Bookmarks sliding out from behind the card */}
          {!reducedMotion && currentCard.kind !== "question" && (
            <>
              <div
                className="dd-bookmark dd-bookmark-right"
                aria-hidden="true"
                data-deck-bookmark="right"
                data-visible={activeBookmark?.direction === "right" ? "true" : "false"}
                data-solid={activeBookmark?.direction === "right" && activeBookmark.solid ? "true" : "false"}
                data-blocked={activeBookmark?.direction === "right" && activeBookmark.blocked ? "true" : "false"}
                style={{
                  transform: `translateY(-50%) translateX(${activeBookmark?.direction === "right" ? Math.round(-12 + activeBookmark.progress * 12) : -12}px)`,
                }}
              >
                {activeBookmark?.direction === "right" ? activeBookmark.label : (mainChoice?.label ?? "")}
              </div>

              <div
                className="dd-bookmark dd-bookmark-left"
                aria-hidden="true"
                data-deck-bookmark="left"
                data-visible={activeBookmark?.direction === "left" ? "true" : "false"}
                data-solid={activeBookmark?.direction === "left" && activeBookmark.solid ? "true" : "false"}
                data-blocked={activeBookmark?.direction === "left" && activeBookmark.blocked ? "true" : "false"}
                style={{
                  transform: `translateY(-50%) translateX(${activeBookmark?.direction === "left" ? Math.round(12 - activeBookmark.progress * 12) : 12}px)`,
                }}
              >
                {activeBookmark?.direction === "left" ? activeBookmark.label : (leftLabel ?? "")}
              </div>

              {currentCard.upChoice !== null && (
                <div
                  className="dd-bookmark dd-bookmark-up"
                  aria-hidden="true"
                  data-deck-bookmark="up"
                  data-visible={activeBookmark?.direction === "up" ? "true" : "false"}
                  data-solid={activeBookmark?.direction === "up" && activeBookmark.solid ? "true" : "false"}
                  data-blocked={activeBookmark?.direction === "up" && activeBookmark.blocked ? "true" : "false"}
                  style={{
                    transform: `translateX(-50%) translateY(${activeBookmark?.direction === "up" ? Math.round(8 - activeBookmark.progress * 8) : 8}px)`,
                  }}
                >
                  {activeBookmark?.direction === "up" ? activeBookmark.label : currentCard.upChoice.label}
                </div>
              )}
            </>
          )}

          {/* Active card */}
          <div
            ref={cardRef}
            key={currentCard.id}
            className={`dd-card${drag !== null ? " is-dragging" : ""}${reducedMotion ? " is-reduced" : ""}`}
            tabIndex={0}
            data-deck-card={currentCard.id}
            data-card-kind={currentCard.kind}
            data-swipe-allowed={currentCard.swipeAllowed ? "true" : "false"}
            style={dragTransform ? { transform: dragTransform } : undefined}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={event => endDrag(event, false)}
            onPointerCancel={event => endDrag(event, true)}
          >
            <div className="dd-kicker">
              <KChip word={currentCard.chip} tone={currentCard.chipTone} dot={false} />
              {currentCard.source === "roadmap" && <KChip word="Roadmap" tone="" dot={false} />}
              {meta && <span className="dd-meta">{meta}</span>}
            </div>

            <h2 className="dd-title">{currentCard.title}</h2>
            {currentCard.summary && currentCard.summary !== currentCard.title && <p className="dd-summary">{currentCard.summary}</p>}
            {currentCard.agentQuote != null && (
              <figure className="dd-agent-quote" data-agent-quote="">
                <figcaption className="dd-agent-quote-by">
                  {currentCard.agentQuote.attribution}
                  {currentCard.agentQuote.count != null && currentCard.agentQuote.count > 1
                    ? ` (${currentCard.agentQuote.count} reports)`
                    : null}
                </figcaption>
                <blockquote className="dd-agent-quote-body">
                  <bdi>{currentCard.agentQuote.text}</bdi>
                </blockquote>
              </figure>
            )}

            {currentCard.facts.length > 0 && (
              <ul className="dd-facts" aria-label="Details">
                {currentCard.facts.map(fact => (
                  <li key={fact} className="dd-fact">{fact}</li>
                ))}
              </ul>
            )}

            {currentCard.caveats.length > 0 && (
              <div className="dd-caveats" data-deck-caveats="">
                {currentCard.caveats.map(caveat => (
                  <p key={caveat} className="dd-caveat">{caveat}</p>
                ))}
              </div>
            )}

            {/* Explicit action buttons: always keyboard-accessible and the primary controls under reduced motion */}
            {currentCard.kind === "question"
              ? <DeckQuestion card={currentCard} choose={option => applyIntent(currentCard, evaluateChoiceForSwipe(currentCard, option), null)} />
              : <div className="dd-actions" data-deck-actions="">
              {leftLabel !== null && (
                <KButton
                  variant="tinted"
                  label={leftLabel}
                  data-deck-act="left"
                  onClick={event => { if (pressedByPerson(event)) triggerDirection("left", event.currentTarget); }}
                />
              )}

              {currentCard.upChoice !== null && (
                <KButton
                  variant="tinted"
                  label={currentCard.upChoice.label}
                  data-deck-act="up"
                  onClick={event => { if (pressedByPerson(event)) triggerDirection("up", event.currentTarget); }}
                />
              )}

              <div className="dd-actions-end">
                {mainChoice !== null && mainChoice.swipeAllowed && !mainChoice.destructive ? (
                  <KButton
                    variant="primary"
                    label={mainChoice.label}
                    data-deck-act="main"
                    onClick={event => { if (pressedByPerson(event)) triggerDirection("right", event.currentTarget); }}
                  />
                ) : (
                  <KLinkButton
                    variant="tinted"
                    label="Open card"
                    href={currentCard.href}
                    data-deck-act="open-card"
                    {...(currentCard.requiresAuth !== "none" ? { "data-full-load": "" } : {})}
                  />
                )}
              </div>
            </div>}

          </div>
        </div>
      )}

      {!reducedMotion && currentCard !== null && currentCard.kind !== "question" && (
        <p className="dd-cues" aria-hidden="true">
          Drag or press ← / →{currentCard.upChoice !== null ? " / ↑" : ""} · z to undo
        </p>
      )}

      {/* Send back note sheet */}
      {notePrompt !== null && (
        <KOverlay
          kind="sheet"
          title={notePrompt.choice.label}
          sub={notePrompt.card.title}
          trigger={notePrompt.trigger}
          onClose={() => { if (!noteBusy) setNotePrompt(null); }}
        >
          <form
            className="dd-sheet-stack"
            data-deck-note-sheet=""
            onSubmit={event => { event.preventDefault(); void submitNote(); }}
            onKeyDown={(event: ReactKeyboardEvent<HTMLFormElement>) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); void submitNote(); }
            }}
          >
            <KField label="What should change?" error={noteError}>
              {ids => (
                <KTextarea
                  id={ids.id}
                  aria-describedby={ids.describedBy || undefined}
                  aria-invalid={ids.invalid || undefined}
                  rows={4}
                  value={noteText}
                  onChange={event => setNoteText(event.target.value)}
                  placeholder="Describe what to fix or change before trying again."
                  data-deck-note-input=""
                  autoFocus
                />
              )}
            </KField>
            <div className="dd-sheet-acts">
              <KButton variant="ghost" label="Cancel" disabled={noteBusy} onClick={() => setNotePrompt(null)} />
              <KButton
                variant="tinted"
                type="submit"
                label={notePrompt.choice.label}
                busy={noteBusy ? "Sending…" : false}
                disabled={noteBusy || noteText.trim() === ""}
                data-deck-note-submit=""
              />
            </div>
          </form>
        </KOverlay>
      )}

      {/* Multi-choice sheet when left swipe has >1 other option */}
      {choicesPrompt !== null && (
        <KOverlay
          kind="sheet"
          title="Other choices"
          sub={choicesPrompt.card.title}
          trigger={choicesPrompt.trigger}
          onClose={() => setChoicesPrompt(null)}
        >
          <div className="dd-sheet-stack" data-deck-choices-sheet="">
            {choicesPrompt.choices.map(choice => {
              const allowed = choice.swipeAllowed && !choice.destructive;
              return (
                <div key={choice.id} className="dd-choice-row" data-deck-choice={choice.id}>
                  <div className="dd-choice-info">
                    <span className="dd-choice-label">{choice.label}</span>
                    {choice.consequence && <p className="dd-choice-desc">{choice.consequence}</p>}
                    {!allowed && choice.reason && <p className="dd-choice-blocked">{choice.reason}</p>}
                  </div>
                  {allowed ? (
                    <KButton
                      variant="tinted"
                      sm
                      label={choice.label}
                      onClick={event => {
                        if (!pressedByPerson(event)) return;
                        const card = choicesPrompt.card;
                        setChoicesPrompt(null);
                        applyIntent(card, evaluateChoiceForSwipe(card, choice), event.currentTarget);
                      }}
                    />
                  ) : (
                    <KLinkButton variant="ghost" sm label="Open card" href={choicesPrompt.card.href} />
                  )}
                </div>
              );
            })}
            <KNote>Destructive or gated options open on the card.</KNote>
          </div>
        </KOverlay>
      )}
    </section>
  );
}

type TurboFeedRow = { id: number; at: string; summary: string; criterion: string; undone: boolean };
type TurboFeedState = { ok: boolean; mode: "manual" | "turbo"; canChange: boolean; feed: TurboFeedRow[] };

/** The compact "Auto-approved" audit feed under the deck: what Turbo Mode approved, when, by which criterion, with
 * one-tap Pause Turbo and Undo / Revert. */
export function TurboAutoApprovedFeed({ csrf }: { csrf: string }) {
  const [state, setState] = useState<TurboCriteriaState | null>(null);
  const send = useCallback(async (fields: Record<string, string>) => {
    const res = await fetch("/engine/turbo", {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
      body: new URLSearchParams({ csrf, ...fields }),
    });
    setState(await res.json() as TurboCriteriaState);
  }, [csrf]);
  useEffect(() => { send({ op: "read" }).catch(() => undefined); }, [send]);
  if (state === null) return null;
  const tap = { minHeight: 44, minWidth: 44 } as const;
  return <details className="k-note" data-turbo-auto-approved="">
    <summary style={tap}>Auto-approved ({state.feed.filter(row => !row.undone).length}) · {state.mode === "turbo" ? "⚡ Turbo" : "Manual"}</summary>
    {state.canChange && state.mode === "turbo" && <button type="button" style={tap} onClick={() => { void send({ op: "pause" }); }}>Pause Turbo</button>}
    {state.feed.length === 0 ? <p>Nothing has been auto-approved.</p> : <ul>
      {state.feed.map(row => <li key={row.id}>
        <span>{row.summary}{row.undone ? " (undone)" : ""} · <time dateTime={row.at}>{new Date(row.at).toLocaleString()}</time> · {row.criterion}</span>
        {state.canChange && !row.undone && <button type="button" style={tap} onClick={() => { void send({ op: "undo", approval: String(row.id) }); }}>Undo / Revert</button>}
      </li>)}
    </ul>}
    {state.canChange && <TurboCriteriaEditor csrf={csrf} state={state} reload={setState} />}
  </details>;
}

type TurboCriteriaState = TurboFeedState & { criteria: { id: string; repo: string; surface: string; label: string }[]; surfaces: { key: string; label: string }[]; projects: { path: string; name: string }[]; error?: string };

/** Criteria editor under the deck: a person saves the projects and surfaces Turbo Mode may approve, with their password. */
function TurboCriteriaEditor({ csrf, state, reload }: { csrf: string; state: TurboCriteriaState; reload: (next: TurboCriteriaState) => void }) {
  const [draft, setDraft] = useState(state.criteria);
  const [password, setPassword] = useState("");
  const tap = { minHeight: 44, minWidth: 44 } as const;
  const save = async () => {
    const res = await fetch("/engine/turbo", { method: "POST", credentials: "same-origin", cache: "no-store",
      headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
      body: new URLSearchParams({ csrf, op: "criteria", password, criteria: JSON.stringify(draft) }) });
    reload(await res.json() as TurboCriteriaState);
    setPassword("");
  };
  return <div data-turbo-criteria="">
    <p><strong>Turbo criteria</strong> · {state.mode === "turbo" ? "⚡ Turbo" : "Manual"}</p>
    {state.error !== undefined && <p role="alert">{state.error}</p>}
    {draft.map((one, at) => <p key={at}>
      <select aria-label="Project" style={tap} value={one.repo} onChange={e => setDraft(draft.map((c, i) => i === at ? { ...c, repo: e.target.value } : c))}>
        <option value="">Project…</option>{state.projects.map(p => <option key={p.path} value={p.path}>{p.name}</option>)}
      </select>
      <select aria-label="Surface" style={tap} value={one.surface} onChange={e => setDraft(draft.map((c, i) => i === at ? { ...c, surface: e.target.value } : c))}>
        {state.surfaces.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select>
      <input aria-label="Label" style={tap} value={one.label} onChange={e => setDraft(draft.map((c, i) => i === at ? { ...c, label: e.target.value } : c))} />
      <button type="button" style={tap} onClick={() => setDraft(draft.filter((_, i) => i !== at))}>Remove</button>
    </p>)}
    <button type="button" style={tap} onClick={() => setDraft([...draft, { id: "", repo: state.projects[0]?.path ?? "", surface: state.surfaces[0]?.key ?? "roadmap_triage", label: "" }])}>Add criterion</button>
    <input type="password" autoComplete="current-password" aria-label="Your Toolroll password to save criteria" placeholder="Password" style={tap} value={password} onChange={e => setPassword(e.target.value)} />
    <button type="button" style={tap} onClick={() => { void save(); }}>Save criteria</button>
  </div>;
}
