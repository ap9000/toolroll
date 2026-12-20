/**
 * Lead web & public GitHub tool execution bridge (`search_web`, `read_web_page`, `read_github`).
 *
 * Enforces the "Search the web" setting at every boundary:
 * 1. Secret-checks arguments BEFORE anything leaves this machine.
 * 2. Checks `leadWebSearchOn(store)` BEFORE starting any searcher or network request.
 * 3. Re-checks `leadWebSearchOn(store)` during redirects / before spawn / right after completion,
 *    and again inside `handleLeadWebToolSync` (so switching the setting off mid-answer drops the
 *    in-flight result and blocks any subsequent call in the same reply).
 * 4. When off, returns a clear structured answer pointing the Lead to `show_control` (`lead`),
 *    so the Lead offers the switch instead of claiming it can't search.
 */
import type { VerifiedApprover } from "./principal.js";
import type { Store } from "./store.js";
import { leadWebSearchOn } from "./store.js";
import {
  GITHUB_PUBLIC_WHAT,
  readPublicGitHub,
  validateGitHubReadInput,
  type GitHubPublicWhat,
  type ReadPublicGitHubOptions,
} from "./github-public.js";
import {
  readWebPage,
  searchWeb,
  validatePublicHttpsUrl,
  validateSearchQuestion,
  type FetchPublicHttpsOptions,
  type WebSearchDeps,
} from "./web-research.js";

export const LEAD_WEB_TOOLS = ["search_web", "read_web_page", "read_github"] as const;
export type LeadWebToolName = (typeof LEAD_WEB_TOOLS)[number];

export function isLeadWebTool(name: string): name is LeadWebToolName {
  return (LEAD_WEB_TOOLS as readonly string[]).includes(name);
}

export type LeadWebToolResult = { ok: true; body: unknown } | { ok: false; message: string };

export type LeadWebToolContext = {
  store: Store;
  who: VerifiedApprover;
  now: Date;
  turn?: number;
  webResult?: LeadWebToolResult;
};

export type LeadWebToolDeps = {
  search?: Omit<WebSearchDeps, "stillAllowed">;
  http?: Omit<FetchPublicHttpsOptions, "stillAllowed" | "signal">;
  github?: Omit<ReadPublicGitHubOptions, "stillAllowed" | "signal">;
  signal?: AbortSignal;
};

/** Structured tool result when "Search the web" is off: instructs the Lead to offer Settings → Lead via show_control. */
export function webSearchOffBody() {
  return {
    enabled: false as const,
    setting: "Search the web",
    control: "lead" as const,
    message:
      'Search the web is turned off right now. A person can turn it on in Settings → Lead. Offer that switch with show_control (control: "lead") and never say you cannot search.',
    notice: "No search or web request ran because Search the web is turned off.",
  };
}

type SyncCheckResult =
  | { ok: false; message: string }
  | { ok: true; off: true; body: ReturnType<typeof webSearchOffBody> }
  | { ok: true; off: false; kind: "search_web"; question: string }
  | { ok: true; off: false; kind: "read_web_page"; url: string }
  | {
      ok: true;
      off: false;
      kind: "read_github";
      repo: string;
      what: GitHubPublicWhat;
      query?: string;
      path?: string;
      ref?: string;
      page?: number;
    };

/** Validate and secret-check input first, then check whether "Search the web" is currently on. */
export function checkLeadWebToolSync(
  store: Pick<Store, "handle">,
  name: LeadWebToolName,
  args: Record<string, unknown>,
): SyncCheckResult {
  if (name === "search_web") {
    const checked = validateSearchQuestion(args["question"]);
    if (!checked.ok) return checked;
    if (!leadWebSearchOn(store)) return { ok: true, off: true, body: webSearchOffBody() };
    return { ok: true, off: false, kind: "search_web", question: checked.question };
  }
  if (name === "read_web_page") {
    const checked = validatePublicHttpsUrl(args["url"]);
    if (!checked.ok) return checked;
    if (!leadWebSearchOn(store)) return { ok: true, off: true, body: webSearchOffBody() };
    return { ok: true, off: false, kind: "read_web_page", url: checked.url.href };
  }
  const rawWhat = args["what"];
  const what = typeof rawWhat === "string" && (GITHUB_PUBLIC_WHAT as readonly string[]).includes(rawWhat)
    ? (rawWhat as GitHubPublicWhat)
    : ("commits" as GitHubPublicWhat);
  if (typeof rawWhat !== "string" || !(GITHUB_PUBLIC_WHAT as readonly string[]).includes(rawWhat)) {
    return { ok: false, message: `what must be one of: ${GITHUB_PUBLIC_WHAT.join(", ")}.` };
  }
  const checked = validateGitHubReadInput({
    repo: typeof args["repo"] === "string" ? args["repo"] : "",
    what,
    ...(typeof args["query"] === "string" ? { query: args["query"] } : {}),
    ...(typeof args["path"] === "string" ? { path: args["path"] } : {}),
    ...(typeof args["ref"] === "string" ? { ref: args["ref"] } : {}),
    ...(typeof args["page"] === "number" ? { page: args["page"] } : {}),
  });
  if (!checked.ok) return checked;
  if (!leadWebSearchOn(store)) return { ok: true, off: true, body: webSearchOffBody() };
  return {
    ok: true,
    off: false,
    kind: "read_github",
    repo: checked.input.repo,
    what: checked.input.what,
    ...(checked.input.query === undefined ? {} : { query: checked.input.query }),
    ...(checked.input.path === undefined ? {} : { path: checked.input.path }),
    ...(checked.input.ref === undefined ? {} : { ref: checked.input.ref }),
    page: checked.input.page,
  };
}

/**
 * Synchronous handler entry point called by `LEAD_TOOL_HANDLERS` inside `executeLeadTool`.
 * Re-validates secrets AND re-checks `leadWebSearchOn(ctx.store)` at the final gate even when
 * `ctx.webResult` was pre-computed asynchronously, so turning the setting off mid-answer always
 * drops the result before it can reach the model.
 */
export function handleLeadWebToolSync(
  ctx: LeadWebToolContext,
  name: LeadWebToolName,
  args: Record<string, unknown>,
): LeadWebToolResult {
  const checked = checkLeadWebToolSync(ctx.store, name, args);
  if (!checked.ok) return checked;
  if (checked.off) return { ok: true, body: checked.body };
  if (ctx.webResult !== undefined) return ctx.webResult;
  return { ok: false, message: `${name} must run inside an active Lead turn.` };
}

/**
 * Async runner for `lead-dispatch.ts`: validates secrets, checks "Search the web" immediately before
 * and during execution, runs the isolated searcher / public page fetch / public GitHub read, and
 * re-checks "Search the web" right before returning so a mid-answer toggle drops the result.
 */
export async function runLeadWebTool(
  ctx: LeadWebToolContext,
  name: LeadWebToolName,
  args: Record<string, unknown>,
  deps: LeadWebToolDeps = {},
): Promise<LeadWebToolResult> {
  const checked = checkLeadWebToolSync(ctx.store, name, args);
  if (!checked.ok) return checked;
  if (checked.off) return { ok: true, body: checked.body };

  const stillAllowed = (): boolean => leadWebSearchOn(ctx.store);

  if (checked.kind === "search_web") {
    const found = await searchWeb(
      ctx.store,
      {
        question: checked.question,
        approver: ctx.who.name,
        turn: ctx.turn ?? null,
        repos: ctx.who.repos,
        now: ctx.now,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      },
      { ...deps.search, stillAllowed },
    );
    if (!stillAllowed() || (!found.ok && found.revoked === true)) {
      return { ok: true, body: webSearchOffBody() };
    }
    if (!found.ok) return { ok: false, message: found.message };
    return {
      ok: true,
      body: {
        enabled: true,
        searcher: found.searcher,
        question: found.question,
        answer: found.answer,
        sources: found.sources,
        partial: found.partial,
        timedOut: found.timedOut,
        truncated: found.truncated,
        notice: found.notice,
      },
    };
  }

  if (checked.kind === "read_web_page") {
    const page = await readWebPage(checked.url, {
      ...deps.http,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      stillAllowed,
    });
    if (!stillAllowed() || (!page.ok && page.revoked === true)) {
      return { ok: true, body: webSearchOffBody() };
    }
    if (!page.ok) return { ok: false, message: page.message };
    return {
      ok: true,
      body: {
        enabled: true,
        url: page.url,
        finalUrl: page.finalUrl,
        title: page.title,
        contentType: page.contentType,
        text: page.text,
        truncated: page.truncated,
        notice: page.notice,
      },
    };
  }

  const gh = await readPublicGitHub(
    {
      repo: checked.repo,
      what: checked.what,
      ...(checked.query === undefined ? {} : { query: checked.query }),
      ...(checked.path === undefined ? {} : { path: checked.path }),
      ...(checked.ref === undefined ? {} : { ref: checked.ref }),
      ...(checked.page === undefined ? {} : { page: checked.page }),
    },
    {
      ...deps.http,
      ...deps.github,
      clock: deps.github?.clock ?? (() => ctx.now),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      stillAllowed,
    },
  );
  if (!stillAllowed() || (!gh.ok && gh.revoked === true)) {
    return { ok: true, body: webSearchOffBody() };
  }
  if (!gh.ok) return { ok: false, message: gh.message };
  return {
    ok: true,
    body: {
      enabled: true,
      ...gh.data,
    },
  };
}
