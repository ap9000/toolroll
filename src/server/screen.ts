/**
 * Screen/Chrome types and pure navigation/wording helpers extracted from retired `src/server/chrome.ts`
 * and `src/server/kit.ts`.
 */
import type { ApprovalFacts } from "../design/kit.js";
import type { BrowserSignIn, BrowserUpdateNotice, BrowserWorkspace, PageWork } from "../browser-workspace.js";
import { html, type Html } from "../html.js";
import type { ProjectPeek } from "../task-projection.js";
import { when } from "./chrome-helpers.js";
import { requestContext } from "./request-context.js";

/** One breadcrumb: a link, or (the last) the page itself. */
export type Crumb = { label: string; href: string | null };

/** Everything the sidebar/shell needs to draw itself for one request. */
export type Chrome = {
  projectScoped?: boolean;
  active:
    | "code" | "inbox" | "board" | "queue" | "fleet" | "workbench" | "work" | "done"
    | "activity" | "review" | "system" | "tasks" | "runs" | "caps" | "recipes"
    | "projects" | "flows" | "settings" | "chat" | "people" | "ledger" | "spend"
    | "mode" | "menu" | "none";
  project: string | null;
  scope?: "all" | "project" | "board-all";
  inboxCount: number;
  inboxProject?: string | null;
  inboxLabel?: string;
  inboxSaturated: boolean;
  settings: boolean;
  demo?: boolean;
  modeBanner?: { words: string; name: string };
  signIn?: BrowserSignIn[];
  update?: BrowserUpdateNotice;
  updateWaiting?: { words: string };
  chat?: boolean;
  code?: boolean;
  projectPeek?: ProjectPeek | null;
  projects?: { path: string; name: string }[];
  csrf?: string;
  returnTo?: string;
  crumbs?: Crumb[];
};

export type Screen = {
  title: string;
  body?: Html;
  chrome?: Chrome;
  functional?: { script: string; fetches?: boolean; app?: readonly PageWork[] };
  refreshSeconds?: number;
  forceSensitive?: boolean;
  sensitive?: boolean;
  workspace?: Partial<
    Pick<
      BrowserWorkspace,
      "conversation" | "team" | "focus" | "result" | "catchUp" | "controls" | "notices" | "view" | "firstRun" | "phone" | "home"
    >
  >;
};

export function screen(title: string, body: Html, options: Omit<Screen, "title" | "body"> = {}): Screen {
  return { title, body, ...options };
}

/** A page that is one workspace view, drawn by the browser bundle (no server body). */
export function viewScreen(title: string, view: NonNullable<NonNullable<Screen["workspace"]>["view"]>, options: Omit<Screen, "title" | "body" | "workspace"> = {}): Screen {
  return { title, body: html``, ...options, workspace: { view } };
}

export function withScript(
  base: Screen["functional"],
  add: NonNullable<Screen["functional"]>,
): NonNullable<Screen["functional"]> {
  const app = base === undefined ? add.app : base.app !== undefined && add.app !== undefined ? [...base.app, ...add.app] : undefined;
  return {
    script: (base?.script ?? "") + add.script,
    fetches: (base?.fetches ?? false) || (add.fetches ?? false),
    ...(app === undefined ? {} : { app }),
  };
}

export const QUEUE_VIEW = "/?view=order";

export const sentenceCase = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

export function whenTime(iso: string | null): Html {
  return iso === null ? html`` : html`<time datetime="${iso}">${when(iso)}</time>`;
}

export type NavRow = { key: Chrome["active"]; href: string; label: string; hint: string };

export function workToolRows(scoped = false, _offersChat = false, offersCode = false, advanced = true): NavRow[] {
  const rows: NavRow[] = [
    ...(offersCode && advanced ? [{ key: "code" as const, href: "/term", label: "Live", hint: "your own terminals: Claude Code, Codex or a shell" }] : []),
    { key: "inbox", href: "/", label: "Home", hint: "what needs you, what runs, and what waits" },
    { key: "board", href: "/?view=board", label: "Board", hint: "lanes by state, with the order view" },
    { key: "tasks", href: "/", label: "Task list", hint: "everything, filterable by state" },
    { key: "recipes", href: "/recipes", label: "Recipes", hint: "choose, customize, and reuse a workflow" },
    { key: "workbench", href: "/", label: "Every project", hint: "every project's tasks in one list" },
    { key: "ledger", href: "/ledger", label: "Audit log", hint: "who acted, what happened, and the result" },
    { key: "spend", href: "/spend", label: "Spend", hint: "what agent work cost, and monthly budgets" },
  ];
  const shown = advanced ? rows : rows.filter(row => row.key !== "spend");
  return scoped ? shown.filter(row => row.key !== "workbench" && row.key !== "spend") : shown;
}

export function settingsRows(scoped = false, offersSettings = false, advanced = true): NavRow[] {
  const rows: NavRow[] = [
    ...(offersSettings ? [{ key: "settings" as const, href: "/settings", label: "Settings", hint: "agent defaults, alerts, credentials" }] : []),
    { key: "fleet", href: "/settings/computers", label: "Computers", hint: "the computers that build, and connecting one" },
    { key: "caps", href: "/caps", label: "Requirements", hint: "tools and credentials builds need" },
    { key: "people", href: "/people", label: "People", hint: "who can sign in, and what they have done" },
    { key: "mode", href: "/mode", label: "Operating mode", hint: "how much this project may do without asking" },
    { key: "system", href: "/system", label: "System", hint: "workers, providers, and grants" },
  ];
  const shown = advanced ? rows : rows.filter(row => row.key !== "mode");
  return scoped ? shown.filter(row => row.key === "people" || row.key === "settings") : shown;
}

/** This request's approval facts: Passwordless as the request sees it, plus what the page read for this act. */
export function approvalFactsNow(read: Omit<ApprovalFacts, "passwordless"> = { remembered: false }): ApprovalFacts {
  return { ...read, passwordless: requestContext.getStore()?.passwordless === true };
}
