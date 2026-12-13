/**
 * Shared compact primitives & API helper for Roadmap views (Board/List, Detail, Overlays).
 * Strictly monochrome/semantic tokens (zero raw colors, zero warning tokens).
 */
import { ROADMAP_KEY_EVENT, type RoadmapShortcutAction, type Shortcut } from "../../keymap-global.js";
import { ROADMAP_SHORTCUTS } from "../../keymap-roadmap.js";
import type { RoadmapActor, RoadmapColumnRole, RoadmapPriority } from "../../roadmap-types.js";
import { createLazyStyleLoader } from "../lazy-style.js";
import { keyed } from "../mutation-key.js";
import { registerRoadmapShortcuts, type ShortcutDelegate } from "../shortcuts.js";

/** Injected by scripts/browser-build.mjs (`LAZY_STYLES.roadmap`); empty in SSR and tests. */
declare const __SO_ROADMAP_CSS__: string | undefined;

type Act = Shortcut["web"];

function buildLookup(list: readonly Shortcut[]) {
  const single = new Map<string, Act>();
  const afterG = new Map<string, Act>();
  const afterM = new Map<string, Act>();
  for (const one of list) {
    const parts = one.keys.split(" ");
    if (parts.length === 1) single.set(parts[0]!, one.web);
    else if (parts[0] === "g") afterG.set(parts[1]!, one.web);
    else if (parts[0] === "m") afterM.set(parts[1]!, one.web);
  }
  return { single, afterG, afterM };
}

function dispatchRoadmap(action: RoadmapShortcutAction): boolean {
  window.dispatchEvent(new CustomEvent(ROADMAP_KEY_EVENT, { detail: { action } }));
  return true;
}

function createRoadmapShortcutDelegate(): ShortcutDelegate {
  // Help follows the account binding. Leave bookmarking (Cmd+D) to the browser.
  const local = ROADMAP_SHORTCUTS.filter(one => one.web.kind !== "help" && one.keys !== "Cmd+D");
  const roadmapMap = buildLookup(local);
  let pending: "g" | "m" | null = null;
  let pendingTimer: number | null = null;
  const clearPending = () => {
    pending = null;
    if (pendingTimer !== null) { window.clearTimeout(pendingTimer); pendingTimer = null; }
  };
  const setPending = (chord: "g" | "m") => {
    clearPending();
    pending = chord;
    pendingTimer = window.setTimeout(clearPending, 800);
  };
  return {
    clearPending,
    helpRows: (bindings, installed) => ({
      title: "Roadmap keyboard shortcuts",
      rows: [
        ...local.filter(one => installed || !one.keys.startsWith("Cmd+") || one.keys === "Cmd+K")
          .map(one => [one.keys.split(" "), one.says, " then "] as const),
        ...bindings.filter(one => !local.some(row => row.keys === one.keys) && one.keys !== "m")
          .map(one => [one.keys.split(" "), one.says, " then "] as const),
      ],
    }),
    handleKey(event, ctx) {
      const run = (act: Act): boolean => act.kind === "roadmap" ? dispatchRoadmap(act.action) : ctx.runGlobal(act);
      const target = event.target instanceof Element ? event.target : null;
      const dialog = target?.closest("[role=dialog]:not(.kbd-help)") ?? null;
      // Allow item-scoped shortcuts while inspecting an item in the detail drawer (unless another overlay is on top).
      const inDetailDrawer = dialog !== null
        && dialog.querySelector("[data-roadmap-detail]") !== null
        && document.querySelector("[data-roadmap-quick-action], [data-roadmap-promote-sheet]") === null;
      const blockedByDialog = ctx.inDialog && !inDetailDrawer;
      const DETAIL_DRAWER_ACTIONS = new Set<RoadmapShortcutAction>([
        "toggle-inspector", "status", "priority", "label-add", "label-remove", "assign", "assign-me",
        "edit", "rename", "due", "project", "comment", "copy-id", "copy-url",
        "dep-relates", "dep-blocks", "dep-blocked-by", "promote",
      ]);
      const allowedInContext = (act: Act): boolean => {
        if (!inDetailDrawer) return true;
        if (act.kind === "help") return true;
        return act.kind === "roadmap" && DETAIL_DRAWER_ACTIONS.has(act.action);
      };
      // Option+Shift+F clears every filter; no browser claims it.
      if (event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey && (event.key.toLowerCase() === "f" || event.code === "KeyF")) {
        if (ctx.helpOpen() || ctx.inEditable || blockedByDialog) return true;
        const act = roadmapMap.single.get("Opt+Shift+F");
        if (act !== undefined && allowedInContext(act) && run(act)) event.preventDefault();
        return true;
      }
      if (event.metaKey || event.ctrlKey) {
        if (ctx.helpOpen() || ctx.inEditable || blockedByDialog) return true;
        // Shift+Cmd+, opens display options; other Command chords match only without Shift or Option.
        const comma = event.shiftKey && !event.altKey && (event.key === "," || event.key === "<" || event.code === "Comma");
        if (!comma && (event.shiftKey || event.altKey)) return true;
        const modKey = comma ? "Shift+Cmd+," : "Cmd+" + (event.key.length === 1 ? event.key.toUpperCase() : event.key);
        const act = roadmapMap.single.get(modKey);
        if (act !== undefined && allowedInContext(act) && run(act)) event.preventDefault();
        return true;
      }
      if (ctx.inEditable || blockedByDialog) return true;
      if (event.key === "Escape") {
        clearPending();
        if (ctx.helpOpen()) { ctx.toggleHelp(); event.preventDefault(); return true; }
        if (inDetailDrawer) return true;
        dispatchRoadmap("escape");
        event.preventDefault();
        return true;
      }
      if (ctx.helpOpen()) return true;
      if (event.repeat && event.key !== "j" && event.key !== "k" && event.key !== "ArrowDown" && event.key !== "ArrowUp") return true;
      if (pending === "g") {
        clearPending();
        const act = roadmapMap.afterG.get(event.key) ?? ctx.afterG.get(event.key);
        if (act !== undefined && allowedInContext(act) && run(act)) event.preventDefault();
        return true;
      }
      if (pending === "m") {
        clearPending();
        const act = roadmapMap.afterM.get(event.key);
        if (act !== undefined && allowedInContext(act) && run(act)) event.preventDefault();
        return true;
      }
      if (!inDetailDrawer && (event.key === "ArrowDown" || event.key === "j")) { dispatchRoadmap("move-down"); event.preventDefault(); return true; }
      if (!inDetailDrawer && (event.key === "ArrowUp" || event.key === "k")) { dispatchRoadmap("move-up"); event.preventDefault(); return true; }
      if (event.key === "g" && !inDetailDrawer) { setPending("g"); return true; }
      if (event.key === "m") { setPending("m"); return true; }
      const lookupKey = event.key === " " ? "Space"
        : event.key === "Enter" ? "Enter"
        : event.shiftKey && event.key === "L" ? "Shift+L"
        : event.shiftKey && event.key === "P" ? "Shift+P"
        : event.shiftKey && event.key === "F" ? "Shift+F"
        : event.key;
      const act = roadmapMap.single.get(lookupKey) ?? ctx.single.get(event.key);
      if (act !== undefined && allowedInContext(act) && run(act)) event.preventDefault();
      return true;
    },
  };
}

if (typeof document !== "undefined") {
  registerRoadmapShortcuts(createRoadmapShortcutDelegate());
}

const ROADMAP_STYLE_TIMEOUT_MS = 2_000;

/**
 * Ensure the lazy Roadmap stylesheet is attached and loaded before rendering (no-op outside a browser).
 *
 * Does not depend on catching a server-linked stylesheet's `error` event: if `<head>` already holds a matching
 * `<link rel="stylesheet">` with `sheet === null` (its `error` event may have fired before hydration began),
 * replaces it with a background retry `<link>` and resolves immediately so Roadmap hydration cannot block.
 */
export const ensureRoadmapStyles = createLazyStyleLoader(
  () => (typeof __SO_ROADMAP_CSS__ === "string" ? __SO_ROADMAP_CSS__ : ""),
  ROADMAP_STYLE_TIMEOUT_MS,
);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
export const PRIORITY_LABELS: Readonly<Record<RoadmapPriority, string>> = { 0: "None", 1: "Low", 2: "Medium", 3: "High" };

/** Hydration-safe UTC short date ("Dec 1") from an ISO timestamp. */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return "";
  const m = Number(match[2]) - 1;
  const d = Number(match[3]);
  return `${MONTHS[m] ?? ""} ${d}`;
}

export function isoDateInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return match ? match[1]! : "";
}

export function actorText(actor: RoadmapActor): string {
  return actor.agent ? `${actor.agent} via ${actor.person}` : actor.person;
}

export async function apiFetch<T>(
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  url: string,
  csrf: string,
  body?: unknown,
): Promise<{ ok: boolean; status: number; data: T | null; error: string }> {
  try {
    const headers = method === "GET"
      ? { accept: "application/json" }
      : keyed({ "content-type": "application/json", "x-csrf-token": csrf, accept: "application/json" });
    const res = await fetch(url, {
      method,
      credentials: "same-origin",
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => null)) as T | null;
    const errRecord = data as { message?: string | null; error?: string | null } | null;
    const error = errRecord?.message || errRecord?.error || (res.ok ? "" : `Request failed (${res.status}).`);
    return { ok: res.ok, status: res.status, data, error };
  } catch {
    return { ok: false, status: 0, data: null, error: "Could not reach Toolroll. Check your connection and try again." };
  }
}

/** Geometric column status icon (pure monochrome / semantic currentColor; no decorative fills). */
export function ColumnGlyph({ role }: { role: RoadmapColumnRole }) {
  return (
    <span className="rm-glyph" data-role={role} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        {role === "inbox" && <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.5 2" />}
        {role === "next_up" && <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />}
        {role === "in_progress" && (
          <>
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M8 2.5A5.5 5.5 0 0 1 8 13.5Z" fill="currentColor" />
          </>
        )}
        {role === "done" && (
          <>
            <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M5.5 8.1 7.2 9.8 10.6 6.2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </>
        )}
        {role === "custom" && <rect x="3" y="3" width="10" height="10" rx="2" stroke="currentColor" strokeWidth="1.4" />}
      </svg>
    </span>
  );
}

/** Three-bar hairline priority indicator (0 hides bars, 1-3 lights bars; High uses danger token, never warning). */
export function PriorityBars({ priority }: { priority: RoadmapPriority }) {
  if (priority === 0) return null;
  return (
    <span className="rm-prio" data-prio={priority} title={`Priority: ${PRIORITY_LABELS[priority]}`} aria-label={`Priority ${PRIORITY_LABELS[priority]}`}>
      <span className={priority >= 1 ? "rm-prio-bar on" : "rm-prio-bar"} style={{ height: 4 }} />
      <span className={priority >= 2 ? "rm-prio-bar on" : "rm-prio-bar"} style={{ height: 7 }} />
      <span className={priority >= 3 ? "rm-prio-bar on" : "rm-prio-bar"} style={{ height: 10 }} />
    </span>
  );
}
