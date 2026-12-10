/**
 * Shared compact primitives & API helper for Roadmap views (Board/List, Detail, Overlays).
 * Strictly monochrome/semantic tokens (zero raw colors, zero warning tokens).
 */
import type { RoadmapActor, RoadmapColumnRole, RoadmapPriority } from "../../roadmap-types.js";
import { keyed } from "../mutation-key.js";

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
