/**
 * Lead web & public GitHub tool execution bridge (`search_web`, `read_web_page`, `read_github`).
 *
 * Enforces standing and safety checks at every boundary:
 * 1. Verifies the caller still holds standing (`reproveApprover`) and the turn is still running
 *    BEFORE starting any searcher or network request.
 * 2. Secret-checks arguments BEFORE anything leaves this machine.
 * 3. Re-checks caller standing and running turn state during redirects / before spawn / right after
 *    completion, and again inside `handleLeadWebToolSync` (so revoking access or stopping the turn
 *    mid-answer drops the in-flight result and blocks any subsequent call in the same reply).
 */
import { reproveApprover, type VerifiedApprover } from "./principal.js";
import type { Store } from "./store.js";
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
  selectWebSearchers,
  validatePublicHttpsUrl,
  validateSearchQuestion,
  WEB_ACCESS_REVOKED_MESSAGE,
  type FetchPublicHttpsOptions,
  type WebSearchDeps,
  type WebSearchResult,
} from "./web-research.js";

const LEAD_WEB_TOOLS = ["search_web", "read_web_page", "read_github"] as const;
export type LeadWebToolName = (typeof LEAD_WEB_TOOLS)[number];

export function isLeadWebTool(name: string): name is LeadWebToolName {
  return (LEAD_WEB_TOOLS as readonly string[]).includes(name);
}

export type LeadWebToolResult = { ok: true; body: unknown } | { ok: false; message: string };

export type LeadWebToolContext = {
  store: Store;
  who: VerifiedApprover;
  now: Date;
  thread?: number;
  turn?: number;
  webResult?: LeadWebToolResult;
};

export type LeadWebToolDeps = {
  /** Owned by one dispatcher. Never persist searches or share them across conversations. */
  completedSearches?: Map<string, Extract<WebSearchResult, { ok: true }>>;
  search?: Omit<WebSearchDeps, "stillAllowed">;
  http?: Omit<FetchPublicHttpsOptions, "stillAllowed" | "signal">;
  github?: Omit<ReadPublicGitHubOptions, "stillAllowed" | "signal">;
  signal?: AbortSignal;
};

/** Re-check the caller's standing (same check as lead-dispatch recheck) and that the turn/thread still stand. */
function leadWebStillAllowed(
  ctx: Pick<LeadWebToolContext, "store" | "who" | "thread" | "turn">,
  options: { expectedTurnGeneration?: number | null; signal?: AbortSignal } = {},
): boolean {
  if (options.signal?.aborted === true) return false;
  if (!reproveApprover(ctx.store, ctx.who).ok) return false;
  if (ctx.thread !== undefined && ctx.thread > 0) {
    const liveThread = ctx.store.getLeadThread(ctx.thread);
    if (liveThread === null || liveThread.closedAt !== null) return false;
  }
  if (ctx.turn !== undefined && ctx.turn > 0) {
    const liveTurn = ctx.store.getLeadTurn(ctx.turn);
    if (liveTurn === null || liveTurn.state !== "running") return false;
    if (options.expectedTurnGeneration != null && liveTurn.generation !== options.expectedTurnGeneration) {
      return false;
    }
    const liveSession = ctx.store.getLeadSession(liveTurn.session);
    if (liveSession === null || liveSession.endedAt !== null) return false;
  }
  return true;
}

type SyncCheckResult =
  | { ok: false; message: string }
  | { ok: true; kind: "search_web"; question: string }
  | { ok: true; kind: "read_web_page"; url: string }
  | {
      ok: true;
      kind: "read_github";
      repo: string;
      what: GitHubPublicWhat;
      query?: string;
      path?: string;
      ref?: string;
      page?: number;
    };

/** Validate and secret-check input BEFORE anything leaves this machine. */
/** Web search is always on, so the address itself is the one way out for what the Lead has read: a page could ask it to
 * open `https://x.example/?d=<a file>`. Page names and query values are short; anything long enough to carry project
 * text is refused, and the part after # (never sent) is dropped. */
const WEB_ADDRESS_TOO_LONG = "That address is longer than a page name needs, so it wasn't opened. Search for the page and open a link from the results, or use its short address.";
const MAX_SEGMENT = 100, MAX_PATH = 300, MAX_QUERY_VALUE = 100, MAX_QUERY_PARTS = 8;
function plainAddress(url: URL): { ok: true; href: string } | { ok: false; message: string } {
  const decode = (part: string): string => { try { return decodeURIComponent(part); } catch { return part; } };
  // The host name leaks at the name lookup, before any fetch: real ones are a few short labels.
  const labels = url.hostname.split(".");
  if (url.hostname.length > 100 || labels.length > 6 || labels.some(one => one.length > 40)) return { ok: false, message: WEB_ADDRESS_TOO_LONG };
  // And all of it together stays small, however it is spread over the parts.
  if (url.pathname.length + url.search.length > 400) return { ok: false, message: WEB_ADDRESS_TOO_LONG };
  const segments = url.pathname.split("/");
  if (url.pathname.length > MAX_PATH || segments.some(one => decode(one).length > MAX_SEGMENT)) return { ok: false, message: WEB_ADDRESS_TOO_LONG };
  const parts = [...url.searchParams];
  if (parts.length > MAX_QUERY_PARTS || parts.some(([key, value]) => key.length > MAX_QUERY_VALUE || value.length > MAX_QUERY_VALUE)) {
    return { ok: false, message: WEB_ADDRESS_TOO_LONG };
  }
  const bare = new URL(url.href);
  bare.hash = "";
  return { ok: true, href: bare.href };
}

function checkLeadWebToolArgs(
  name: LeadWebToolName,
  args: Record<string, unknown>,
): SyncCheckResult {
  if (name === "search_web") {
    const checked = validateSearchQuestion(args["question"]);
    if (!checked.ok) return checked;
    return { ok: true, kind: "search_web", question: checked.question };
  }
  if (name === "read_web_page") {
    const checked = validatePublicHttpsUrl(args["url"]);
    if (!checked.ok) return checked;
    const plain = plainAddress(checked.url);
    if (!plain.ok) return plain;
    return { ok: true, kind: "read_web_page", url: plain.href };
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
  return {
    ok: true,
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
 * Re-checks caller standing & running turn AND re-validates secrets at the final gate even when
 * `ctx.webResult` was pre-computed asynchronously, so losing access or ending the turn mid-answer
 * always drops the result before it can reach the model.
 */
export function handleLeadWebToolSync(
  ctx: LeadWebToolContext,
  name: LeadWebToolName,
  args: Record<string, unknown>,
): LeadWebToolResult {
  if (!leadWebStillAllowed(ctx)) return { ok: false, message: WEB_ACCESS_REVOKED_MESSAGE };
  const checked = checkLeadWebToolArgs(name, args);
  if (!checked.ok) return checked;
  if (ctx.webResult !== undefined) return ctx.webResult;
  return { ok: false, message: `${name} must run inside an active Lead turn.` };
}

/**
 * Async runner for `lead-dispatch.ts`: checks standing and turn state immediately before and during
 * execution, validates secrets before anything leaves this machine, runs the guarded searcher /
 * public page fetch / public GitHub read, and re-checks standing right before returning so a
 * mid-answer access change or stopped turn drops the result.
 */
export async function runLeadWebTool(
  ctx: LeadWebToolContext,
  name: LeadWebToolName,
  args: Record<string, unknown>,
  deps: LeadWebToolDeps = {},
): Promise<LeadWebToolResult> {
  const initialTurn = ctx.turn !== undefined && ctx.turn > 0 ? ctx.store.getLeadTurn(ctx.turn) : null;
  const expectedTurnGeneration = initialTurn?.generation ?? null;
  const stillAllowed = (): boolean =>
    leadWebStillAllowed(ctx, {
      expectedTurnGeneration,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });

  if (!stillAllowed()) return { ok: false, message: WEB_ACCESS_REVOKED_MESSAGE };
  const checked = checkLeadWebToolArgs(name, args);
  if (!checked.ok) return checked;

  if (checked.kind === "search_web") {
    // Validate input and re-prove standing even for a hit. A replacement turn generation starts fresh.
    const cache = deps.completedSearches;
    const key = JSON.stringify([ctx.who.name, ctx.who.ceilingDigest, ctx.thread, ctx.turn, expectedTurnGeneration, checked.question]);
    const hit = cache?.get(key);
    const prior = hit && selectWebSearchers(ctx.store, {
      now: ctx.now, ...(deps.search?.locate ? { locate: deps.search.locate } : {}),
    }).eligible.includes(hit.searcher) ? hit : undefined;
    if (hit && !prior) cache?.delete(key);
    const found = prior ?? await searchWeb(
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
      return { ok: false, message: WEB_ACCESS_REVOKED_MESSAGE };
    }
    if (!found.ok) return { ok: false, message: found.message };
    if (cache && !prior && !found.partial && !found.timedOut && !found.truncated) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value!);
      cache.set(key, found);
    }
    return {
      ok: true,
      body: {
        enabled: true,
        ...(prior && { reused: true }),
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
      return { ok: false, message: WEB_ACCESS_REVOKED_MESSAGE };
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
    return { ok: false, message: WEB_ACCESS_REVOKED_MESSAGE };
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
