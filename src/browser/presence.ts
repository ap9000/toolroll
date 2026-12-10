/**
 * Client-side live presence & task ownership hook (`GET /api/presence`).
 * Refreshes quietly on mount and whenever `WORKSPACE_NUDGE` fires; fails
 * silently in SSR, demo mode, or offline snapshots without disturbing the page.
 */
import { createContext, useContext, useEffect, useState } from "react";
import { WORKSPACE_NUDGE } from "./live-task.js";

export type TaskPresence = {
  viewers: string[];
  terminalController: string | null;
  terminalProgram: string | null;
  terminalViewers: number;
};

export type WorkspacePresence = {
  me: string;
  tasks: Record<string, TaskPresence>;
  owners: Record<string, string | null>;
  accounts: string[];
  /** From the page itself (BrowserWorkspace.presence) until the presence read answers: its owners are only the page's own. */
  seeded?: true;
};

/** The page's own word on who works here (BrowserWorkspace.presence), so the first render already shows what depends on
 * it (WorkspaceApp provides it). */
export const PresenceSeed = createContext<{ me: string; accounts: string[]; owners: Record<string, string | null> } | null>(null);

export type TeamFilter = "everyone" | "mine" | "team" | "unassigned";

const PROGRAM_LABEL: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Gemini",
  shell: "terminal",
};

export function presenceSummary(entry: TaskPresence | undefined): string | null {
  if (entry === undefined) return null;
  const parts: string[] = [];
  if (entry.terminalController !== null) {
    const prog = entry.terminalProgram ? (PROGRAM_LABEL[entry.terminalProgram] ?? entry.terminalProgram) : "terminal";
    parts.push(`${entry.terminalController} typing in ${prog}`);
  }
  if (entry.viewers.length === 1) {
    parts.push(`${entry.viewers[0]} viewing`);
  } else if (entry.viewers.length > 1) {
    parts.push(`${entry.viewers[0]} + ${entry.viewers.length - 1} viewing`);
  }
  return parts.length === 0 ? null : parts.join(" · ");
}

export function matchesTeamFilter(
  taskId: string,
  filter: TeamFilter,
  presence: WorkspacePresence | null,
): boolean {
  // Before the presence read answers, nothing is filtered out (the page knows only its own owners).
  if (filter === "everyone" || presence === null || presence.seeded === true) return true;
  const owner = presence.owners[taskId] ?? null;
  if (filter === "mine") return owner === presence.me;
  if (filter === "unassigned") return owner === null;
  if (filter === "team") return owner !== null && owner !== presence.me;
  return true;
}

/** Same state as what is shown (the seed with several accounts always refreshes), so a no-op poll skips a render. */
function samePresence(prev: WorkspacePresence | null, next: WorkspacePresence): boolean {
  const key = (one: WorkspacePresence) => JSON.stringify([one.me, one.accounts, one.tasks, one.owners]);
  return prev !== null && !(prev.seeded === true && next.accounts.length > 1) && key(prev) === key(next);
}

export function useWorkspacePresence(): WorkspacePresence | null {
  const seed = useContext(PresenceSeed);
  const [presence, setPresence] = useState<WorkspacePresence | null>(() => seed === null ? null : { ...seed, tasks: {}, seeded: true });
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined" || typeof fetch !== "function") return;
    if (!document.querySelector("[data-workspace-shell]")) return;
    let alive = true;
    const load = () => {
      const req = fetch("/api/presence", {
        credentials: "same-origin",
        headers: { accept: "application/json", "x-toolroll-read": "prefetch" },
      });
      if (!req || typeof req.then !== "function") return;
      void req
        .then(res => (res && res.ok ? res.json() : null))
        .then((data: unknown) => {
          if (!alive || data === null || typeof data !== "object") return;
          const obj = data as Partial<WorkspacePresence> & { ok?: boolean };
          if (obj.ok !== true || typeof obj.me !== "string") return;
          const next: WorkspacePresence = {
            me: obj.me,
            tasks: obj.tasks && typeof obj.tasks === "object" ? obj.tasks : {},
            owners: obj.owners && typeof obj.owners === "object" ? obj.owners : {},
            accounts: Array.isArray(obj.accounts) ? obj.accounts.filter((one): one is string => typeof one === "string") : [],
          };
          setPresence(prev => (samePresence(prev, next) ? prev : next));
        })
        .catch(() => { /* presence is observational only */ });
    };
    load();
    const onNudge = () => load();
    window.addEventListener(WORKSPACE_NUDGE, onNudge);
    return () => {
      alive = false;
      window.removeEventListener(WORKSPACE_NUDGE, onNudge);
    };
  }, []);
  return presence;
}
