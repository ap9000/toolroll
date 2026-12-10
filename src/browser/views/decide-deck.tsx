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
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  DECIDE_UNDO_WINDOW_MS,
  type DecideCard,
  type DecideChoice,
  type DecideDeckRead,
} from "../../decide-deck-types.js";
import { ACT_TIMEOUT_MS, mintedNonce, mintRead, offersApprove, postInPlace, selectionRead, sentence, snapshotOf, taskViewOf } from "../act.js";
import { WORKSPACE_NUDGE } from "../live-task.js";
import { keyed } from "../mutation-key.js";
import { renderMatches } from "../render-env.js";
import { FormToken } from "../ui/index.js";
import { KButton, KChip, KEmpty, KField, KIcon, KLinkButton, KNote, KNotice, KOverlay, KTextarea, pressedByPerson, useKMenu } from "../ui/kit/index.js";

/** Injected by scripts/browser-build.mjs (`LAZY_STYLES.decideDeck`); empty in SSR and tests. */
declare const __SO_DECIDE_DECK_CSS__: string | undefined;

let deckStyleReady: Promise<void> | null = null;
const DECK_STYLE_TIMEOUT_MS = 2_000;

/** Ensure the lazy deck stylesheet is attached before rendering (no-op in SSR/tests). */
export function ensureStyles(): Promise<void> {
  const href = typeof __SO_DECIDE_DECK_CSS__ === "string" ? __SO_DECIDE_DECK_CSS__ : "";
  if (href === "" || typeof document === "undefined") return Promise.resolve();
  if (deckStyleReady !== null) return deckStyleReady;
  const existing = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).find(one => one.getAttribute("href") === href) ?? null;
  if (existing !== null) {
    if (existing.sheet != null || existing.dataset.soStyleState === "loaded" || existing.dataset.soStyleState === "retry") {
      return Promise.resolve();
    }
    existing.remove();
    const retry = document.createElement("link");
    retry.rel = "stylesheet";
    retry.dataset.soStyleState = "retry";
    const onLoad = () => { retry.dataset.soStyleState = "loaded"; retry.removeEventListener("error", onError); };
    const onError = () => { retry.removeEventListener("load", onLoad); retry.remove(); };
    retry.addEventListener("load", onLoad, { once: true });
    retry.addEventListener("error", onError, { once: true });
    retry.href = href;
    document.head.append(retry);
    return Promise.resolve();
  }
  deckStyleReady = new Promise<void>(resolve => {
    const link = document.createElement("link");
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (outcome: "loaded" | "error" | "timeout") => {
      if (settled) return;
      settled = true;
      if (timer !== null) { clearTimeout(timer); timer = null; }
      deckStyleReady = null;
      if (outcome === "loaded") {
        link.dataset.soStyleState = "loaded";
        link.removeEventListener("error", onError);
      } else if (outcome === "error") {
        link.removeEventListener("load", onLoad);
        link.remove();
      } else {
        link.dataset.soStyleState = "retry";
      }
      resolve();
    };
    const onLoad = () => { if (settled) { link.dataset.soStyleState = "loaded"; link.removeEventListener("error", onError); return; } finish("loaded"); };
    const onError = () => { if (settled) { link.removeEventListener("load", onLoad); link.remove(); return; } finish("error"); };
    link.addEventListener("load", onLoad, { once: true });
    link.addEventListener("error", onError, { once: true });
    link.rel = "stylesheet";
    link.href = href;
    document.head.append(link);
    if (link.sheet != null) { finish("loaded"); return; }
    timer = setTimeout(() => finish("timeout"), DECK_STYLE_TIMEOUT_MS);
  });
  return deckStyleReady;
}

export const SWIPE_SHOW_PX = 16;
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
export function evaluateChoiceForSwipe(card: DecideCard, choice: DecideChoice): SwipeIntent {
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

async function refusalWords(response: Response, fallback: string): Promise<string> {
  try {
    const ct = response.headers.get("content-type") ?? "";
    if (ct.includes("application/json")) {
      const data = (await response.json()) as { words?: unknown; message?: unknown; error?: unknown } | null;
      if (typeof data?.words === "string" && data.words.trim() !== "") return sentence(data.words);
      if (typeof data?.message === "string" && data.message.trim() !== "") return sentence(data.message);
      if (typeof data?.error === "string" && data.error.trim() !== "") return `${fallback} (${data.error}).`;
      return fallback;
    }
    const text = await response.text();
    const doc = new DOMParser().parseFromString(text, "text/html");
    const said = doc.querySelector(".problem")?.textContent?.trim();
    return said ? `${sentence(said)} Nothing changed.` : fallback;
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
  acceptance: Array<{ id: string; statement: string; how?: string | null; evidence: "command" | "artifact" | "review" }>;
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
}): Promise<ActExecResult> {
  const { card, choice, csrf, note } = input;
  const fetcher = input.fetcher ?? fetch;

  if (choice.destructive) {
    return { ok: false, words: "Destructive actions can't be sent from the deck. Open the card." };
  }

  switch (choice.actKind) {
    case "approve-plan": {
      if (!choice.taskId || !choice.digest) {
        return { ok: false, words: "Missing pinned plan details. Open the card to approve.", openHref: card.href, fullLoad: true };
      }
      const minted = await mintRead(card.href, fetcher);
      if (minted === null) {
        return { ok: false, words: "Couldn't read the plan just now. Nothing changed." };
      }
      const latest = snapshotOf(minted);
      const nonce = mintedNonce(minted);
      if (latest === null || nonce === null || latest.taskId !== choice.taskId || latest.digest !== choice.digest || !offersApprove(latest, minted.sensitive)) {
        return {
          ok: false,
          words: "This plan changed or now needs your password. Open the card to review.",
          openHref: card.href,
          fullLoad: true,
        };
      }
      const answer = await postInPlace(latest, csrf, nonce, fetcher);
      if (answer.kind === "elsewhere") {
        return { ok: false, words: "Needs review on the task page.", openHref: card.href, fullLoad: true };
      }
      if (answer.kind === "lost") {
        return { ok: false, words: "No answer came back. Refresh the deck to see where this task stands." };
      }
      if (answer.outcome === "refused") {
        return { ok: false, words: `${sentence(answer.words)} Nothing changed.` };
      }
      return { ok: true, words: sentence(answer.words) || "Approved." };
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        if (res.type === "opaqueredirect" || (res.status >= 200 && res.status < 400)) {
          return { ok: true, words: "Sent back for a new plan." };
        }
        return { ok: false, words: await refusalWords(res, "Couldn't send back the plan. Nothing changed.") };
      } catch {
        return { ok: false, words: "Couldn't reach Toolroll. Nothing changed." };
      }
    }

    case "accept-result": {
      if (!choice.taskId || choice.runId === null || !choice.digest || !RECEIPT.test(choice.digest)) {
        return { ok: false, words: "Missing result receipt. Open the card to decide." };
      }
      const workspace = await selectionRead(card.href, fetcher);
      const view = taskViewOf(workspace);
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        if (res.type === "opaqueredirect" || res.redirected || !(res.headers.get("content-type") ?? "").includes("application/json")) {
          return { ok: false, words: "Open the result page to accept.", openHref: card.href, fullLoad: true };
        }
        const data = (await res.json().catch(() => null)) as { outcome?: unknown; words?: unknown } | null;
        if (data?.outcome === "done" && res.status === 200) {
          return { ok: true, words: typeof data.words === "string" ? sentence(data.words) : "Accepted." };
        }
        return {
          ok: false,
          words: typeof data?.words === "string" ? `${sentence(data.words)} Nothing changed.` : "Couldn't accept this result. Nothing changed.",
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
      const workspace = await selectionRead(card.href, fetcher);
      const view = taskViewOf(workspace);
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
      const body = new URLSearchParams({
        csrf,
        approve: back.buildNow === true ? "1" : "0",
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        if (res.type === "opaqueredirect" || res.redirected || !(res.headers.get("content-type") ?? "").includes("application/json")) {
          return { ok: false, words: "Open the result page to send it back.", openHref: card.href, fullLoad: true };
        }
        const data = (await res.json().catch(() => null)) as { outcome?: unknown; words?: unknown } | null;
        if (data?.outcome === "done" && res.status === 200) {
          return { ok: true, words: typeof data.words === "string" ? sentence(data.words) : "Sent back for revision." };
        }
        return {
          ok: false,
          words: typeof data?.words === "string" ? `${sentence(data.words)} Nothing changed.` : "Couldn't send back this result. Nothing changed.",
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        if (!res.ok) return { ok: false, words: await refusalWords(res, "Couldn't save your answer. Nothing changed.") };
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        if (res.type === "opaqueredirect" || (res.status >= 200 && res.status < 400)) {
          return { ok: true, words: "Hold released." };
        }
        return { ok: false, words: await refusalWords(res, "Couldn't release the hold. Nothing changed.") };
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        if (res.type === "opaqueredirect" || (res.status >= 200 && res.status < 400)) {
          return { ok: true, words: "Queued for retry." };
        }
        return { ok: false, words: await refusalWords(res, "Couldn't retry the build. Nothing changed.") };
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        const data = (await res.json().catch(() => null)) as RoadmapMutatedResp | null;
        if (res.ok && data?.ok) return { ok: true, words: `Moved to ${choice.label}.` };
        return { ok: false, words: data?.message ? `${sentence(data.message)} Nothing changed.` : "Couldn't move this item. Nothing changed." };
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        const data = (await res.json().catch(() => null)) as RoadmapMutatedResp | null;
        if (res.ok && data?.ok) return { ok: true, words: "Archived from Inbox." };
        return { ok: false, words: data?.message ? `${sentence(data.message)} Nothing changed.` : "Couldn't archive this item. Nothing changed." };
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        if (!prevRes.ok) {
          return { ok: false, words: await refusalWords(prevRes, "Couldn't prepare a task proposal. Open the item.") };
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
          signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
        });
        const promoted = (await commitRes.json().catch(() => null)) as RoadmapPromotedResp | null;
        if (commitRes.ok && promoted?.ok) {
          return {
            ok: true,
            words: promoted.taskId ? `Created unapproved task ${promoted.taskId}.` : "Created unapproved task.",
            ...(promoted.taskHref ? { openHref: promoted.taskHref } : {}),
          };
        }
        return { ok: false, words: promoted?.message ? `${sentence(promoted.message)} Nothing changed.` : "Couldn't turn this item into a task." };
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
  card: DecideCard;
  choice: DecideChoice;
  startedAt: number;
  deadlineAt: number;
  windowMs: number;
};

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

export function DecideDeckView({ project, projectName, listHref, initialDeck, fetcher, onNavigate }: DecideDeckViewProps) {
  const csrf = useContext(FormToken);
  const openMenu = useKMenu();
  const reducedMotion = useReducedMotion();
  const fetchImpl = fetcher ?? fetch;

  const [deck, setDeck] = useState<DecideDeckRead | null>(initialDeck ?? null);
  const [loading, setLoading] = useState(initialDeck === undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(initialDeck?.cards[0]?.id ?? null);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());

  const [pendingUndo, setPendingUndo] = useState<PendingUndo | null>(null);
  const [remainingMs, setRemainingMs] = useState(0);
  const [sendingLabel, setSendingLabel] = useState<string | null>(null);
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
  const pendingRef = useRef<PendingUndo | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tickTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  pendingRef.current = pendingUndo;

  const navigateTo = useCallback((href: string, fullLoad: boolean) => {
    if (onNavigate) {
      onNavigate(href, fullLoad);
      return;
    }
    window.location.assign(href);
  }, [onNavigate]);

  const loadDeck = useCallback(async (quiet = false) => {
    if (!quiet) { setLoading(true); setLoadError(null); }
    const query = project ? `?project=${encodeURIComponent(project)}` : "";
    try {
      const res = await fetchImpl(`/engine/decide/deck${query}`, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
      });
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
  }, [fetchImpl, project]);

  useEffect(() => {
    aliveRef.current = true;
    if (initialDeck === undefined) void loadDeck(false);
    const onNudge = () => { if (initialDeck === undefined) void loadDeck(true); };
    window.addEventListener(WORKSPACE_NUDGE, onNudge);
    return () => {
      aliveRef.current = false;
      window.removeEventListener(WORKSPACE_NUDGE, onNudge);
      if (undoTimerRef.current !== null) clearTimeout(undoTimerRef.current);
      if (tickTimerRef.current !== null) clearInterval(tickTimerRef.current);
      if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    };
  }, [initialDeck, loadDeck]);

  const visibleCards = useMemo(() => {
    const cards = deck?.cards ?? [];
    return cards.filter(c => !dismissedIds.has(c.id) && pendingUndo?.card.id !== c.id);
  }, [deck, dismissedIds, pendingUndo]);

  const currentIndex = useMemo(() => {
    if (visibleCards.length === 0) return -1;
    if (activeId === null) return 0;
    const found = visibleCards.findIndex(c => c.id === activeId);
    return found === -1 ? 0 : found;
  }, [visibleCards, activeId]);

  const currentCard = currentIndex >= 0 ? visibleCards[currentIndex]! : null;

  const clearUndoTimers = useCallback(() => {
    if (undoTimerRef.current !== null) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
    if (tickTimerRef.current !== null) { clearInterval(tickTimerRef.current); tickTimerRef.current = null; }
  }, []);

  const flashReason = useCallback((reason: string, danger: boolean) => {
    setBlockedFlash({ reason, danger });
    if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => {
      if (aliveRef.current) setBlockedFlash(null);
    }, 3_500);
  }, []);

  const commitHeld = useCallback(async (held: PendingUndo) => {
    setSendingLabel(`${held.choice.label} · ${held.card.title}`);
    setProblem(null);
    const result = await executeDecideChoice({ card: held.card, choice: held.choice, csrf, fetcher: fetchImpl });
    if (!aliveRef.current) return;
    setSendingLabel(null);
    if (result.ok) {
      setStatusNote(`${held.choice.label}: ${result.words}`);
      window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
      return;
    }
    // Refused / stale / failed: restore card so nothing is silently lost.
    setDismissedIds(prev => {
      const next = new Set(prev);
      next.delete(held.card.id);
      return next;
    });
    setActiveId(held.card.id);
    setProblem(result.words);
    if (result.openHref && result.fullLoad) {
      navigateTo(result.openHref, true);
      return;
    }
    if (initialDeck === undefined) void loadDeck(true);
  }, [csrf, fetchImpl, initialDeck, loadDeck, navigateTo]);

  const flushPending = useCallback(() => {
    const held = pendingRef.current;
    if (held === null) return;
    clearUndoTimers();
    pendingRef.current = null;
    setPendingUndo(null);
    setRemainingMs(0);
    setDismissedIds(prev => new Set([...prev, held.card.id]));
    void commitHeld(held);
  }, [clearUndoTimers, commitHeld]);

  const enqueueUndo = useCallback((card: DecideCard, choice: DecideChoice) => {
    // If another swipe was waiting in the undo window, flush it immediately before starting this one.
    if (pendingRef.current !== null) flushPending();
    setProblem(null);
    setBlockedFlash(null);
    setStatusNote(null);

    const windowMs = deck?.undoWindowMs ?? DECIDE_UNDO_WINDOW_MS;
    const now = Date.now();
    const held: PendingUndo = { card, choice, startedAt: now, deadlineAt: now + windowMs, windowMs };

    // Advance activeId to the next card immediately.
    const idx = visibleCards.findIndex(c => c.id === card.id);
    const nextCard = visibleCards.filter(c => c.id !== card.id)[Math.max(0, Math.min(idx, visibleCards.length - 2))] ?? null;
    setActiveId(nextCard?.id ?? null);

    pendingRef.current = held;
    setPendingUndo(held);
    setRemainingMs(windowMs);

    clearUndoTimers();
    tickTimerRef.current = setInterval(() => {
      const current = pendingRef.current;
      if (current === null) return;
      setRemainingMs(Math.max(0, current.deadlineAt - Date.now()));
    }, 100);
    undoTimerRef.current = setTimeout(() => {
      const current = pendingRef.current;
      if (current === null || current !== held) return;
      clearUndoTimers();
      pendingRef.current = null;
      setPendingUndo(null);
      setRemainingMs(0);
      setDismissedIds(prev => new Set([...prev, held.card.id]));
      void commitHeld(held);
    }, windowMs);
  }, [clearUndoTimers, commitHeld, deck?.undoWindowMs, flushPending, visibleCards]);

  const undoPending = useCallback(() => {
    const held = pendingRef.current;
    if (held === null) return;
    clearUndoTimers();
    pendingRef.current = null;
    setPendingUndo(null);
    setRemainingMs(0);
    setActiveId(held.card.id);
    setStatusNote(`Undid ${held.choice.label}. Nothing was sent.`);
  }, [clearUndoTimers]);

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
    if (visibleCards.length <= 1 || currentIndex < 0) return;
    const nextIdx = (currentIndex + delta + visibleCards.length) % visibleCards.length;
    setBlockedFlash(null);
    setActiveId(visibleCards[nextIdx]!.id);
  }, [currentIndex, visibleCards]);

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
    });
    if (!aliveRef.current) return;
    setNoteBusy(false);
    if (!result.ok) {
      setNoteError(result.words);
      return;
    }
    const cardId = notePrompt.card.id;
    const label = notePrompt.choice.label;
    setNotePrompt(null);
    setNoteText("");
    setDismissedIds(prev => new Set([...prev, cardId]));
    setStatusNote(`${label}: ${result.words}`);
    window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
  }, [csrf, fetchImpl, noteBusy, notePrompt, noteText]);

  // Global keyboard shortcuts for the deck (`←`, `→`, `↑`, `z`, `[`, `]`).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableElement(event.target) || notePrompt !== null || choicesPrompt !== null) return;
      if (document.querySelector('[role="dialog"]') !== null) return;
      if (event.repeat) return;

      if (event.key === "z" || event.key === "Z") {
        if (pendingRef.current !== null) {
          event.preventDefault();
          undoPending();
        }
        return;
      }
      if (currentCard === null) return;
      if (event.key === "ArrowRight" || event.key === "ArrowLeft" || (event.key === "ArrowUp" && currentCard.upChoice !== null)) {
        if (event.isTrusted === false) return;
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
  }, [choicesPrompt, currentCard, notePrompt, stepCard, triggerDirection, undoPending]);

  // Pointer drag handlers (disabled when prefers-reduced-motion: reduce).
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (reducedMotion || currentCard === null || event.button !== 0 || !pressedByPerson(event) || isInteractiveTarget(event.target)) return;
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

  const openJumpMenu = (trigger: HTMLElement) => {
    if (visibleCards.length === 0) return;
    openMenu(
      trigger,
      "Jump to card",
      visibleCards.map((card, idx) => ({
        label: `${idx + 1}. ${card.chip} · ${card.title}`,
        current: card.id === currentCard?.id,
        act: () => {
          setBlockedFlash(null);
          setActiveId(card.id);
        },
      })),
    );
  };

  const undoSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const undoPct = pendingUndo ? Math.max(0, Math.min(100, (remainingMs / pendingUndo.windowMs) * 100)) : 0;

  if (loading && deck === null) {
    return (
      <section className="dd-shell" aria-label="Swipe to decide" data-decide-deck="loading">
        <p className="dd-status">Loading decisions…</p>
      </section>
    );
  }

  if (loadError !== null && deck === null) {
    return (
      <section className="dd-shell" aria-label="Swipe to decide" data-decide-deck="error">
        <KNotice>{loadError}</KNotice>
        <div>
          <KButton variant="outline" sm label="Try again" onClick={() => { void loadDeck(false); }} />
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
      {/* Compact navigation bar: move between cards without answering */}
      <div className="dd-bar">
        <div className="dd-nav" role="group" aria-label="Card navigation">
          <KButton
            variant="ghost"
            sm
            label="←"
            aria-label="Previous card"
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
            label="→"
            aria-label="Next card"
            disabled={visibleCards.length <= 1}
            data-deck-next=""
            onClick={() => stepCard(1)}
          />
        </div>
        <div className="dd-bar-right">
          {currentCard && (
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

      {/* 4-second local Undo hold bar (unsent until timer expires) */}
      {pendingUndo !== null && (
        <div className="dd-undo" role="status" aria-live="polite" data-deck-undo={pendingUndo.card.id}>
          <div className="dd-undo-row">
            <p className="dd-undo-text">
              <span className="dd-undo-label">{pendingUndo.choice.label}</span>
              {" · "}
              {pendingUndo.card.title}
              {" · "}
              <span className="dd-undo-meta">Sending in {undoSeconds}s</span>
            </p>
            <KButton variant="outline" sm label="Undo (z)" data-deck-undo-btn="" onClick={undoPending} />
          </div>
          <div className="dd-undo-track" aria-hidden="true">
            <div className="dd-undo-fill" style={{ width: `${undoPct}%` }} />
          </div>
        </div>
      )}

      {problem && <KNotice>{problem}</KNotice>}
      {sendingLabel && <p className="dd-status" role="status" data-deck-sending="">Sending: {sendingLabel}…</p>}
      {!sendingLabel && statusNote && pendingUndo === null && <p className="dd-status" role="status" data-deck-status="">{statusNote}</p>}

      {currentCard === null ? (
        <KEmpty
          title="Nothing waiting to decide."
          text={pendingUndo !== null ? "Waiting to finish your last swipe." : "Needs-you tasks and Roadmap Inbox items appear here."}
          action={<KLinkButton sm variant="outline" label="Back to Work" href={listHref} />}
        />
      ) : (
        <div className={`dd-stage${reducedMotion ? " is-reduced" : ""}`} data-deck-stage="">
          {visibleCards.length > 1 && !reducedMotion && <div className="dd-stack-back" aria-hidden="true" />}

          {/* Bookmarks sliding out from behind the card */}
          {!reducedMotion && (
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
              <KChip word={currentCard.chip} tone={currentCard.chipTone} />
              {currentCard.source === "roadmap" && <KChip word="Roadmap" tone="" dot={false} />}
              {meta && <span className="dd-meta">{meta}</span>}
            </div>

            <h2 className="dd-title">{currentCard.title}</h2>
            {currentCard.summary && <p className="dd-summary">{currentCard.summary}</p>}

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
            <div className="dd-actions" data-deck-actions="">
              {leftLabel !== null && (
                <KButton
                  variant="outline"
                  label={leftLabel}
                  data-deck-act="left"
                  onClick={event => { if (pressedByPerson(event)) triggerDirection("left", event.currentTarget); }}
                />
              )}

              {currentCard.upChoice !== null && (
                <KButton
                  variant="outline"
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
                    variant="outline"
                    label={mainChoice?.blockCode === "auth-required" ? "Review & sign in" : "Open card"}
                    href={currentCard.href}
                    data-deck-act="open-card"
                    {...(currentCard.requiresAuth !== "none" ? { "data-full-load": "" } : {})}
                  />
                )}
              </div>
            </div>

            {!reducedMotion && (
              <p className="dd-cues" aria-hidden="true">
                {leftLabel !== null && <span>← {leftLabel}</span>}
                {currentCard.upChoice !== null && <span>↑ {currentCard.upChoice.label}</span>}
                {mainChoice !== null && (
                  <span>→ {mainChoice.swipeAllowed && !mainChoice.destructive ? mainChoice.label : "Open card"}</span>
                )}
              </p>
            )}
          </div>
        </div>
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
                variant="outline"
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
                      variant="outline"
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
