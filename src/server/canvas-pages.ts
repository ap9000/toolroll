/**
 * Canvas Phase 1, slice 1: the Pages HTTP API. Pages live in a project's docs/pages/<slug>.md; the project is `repo` (a
 * canonical path) or, by default, the only project the reader can see. Reads need a signed-in reader; writes need an
 * approver (the route table decides both) and name a rationale, which is kept with the actor in the page's frontmatter.
 *
 * The same Pages answer at /api/pages, and inside Canvas at /api/canvas/pages and /engine/canvas/pages (the Engine API
 * the Mac and iPhone read), so Pages open in the existing Canvas rather than as a separate tool.
 *
 * Threads and tasks: a Page can be attached to Direct Chat threads (thread_ids) and tasks (task_ids). A list filtered by
 * ?thread= or ?task= is what a thread or task view shows as its inline Page cards, and a Page read returns `returns`,
 * the threads and tasks to go back to, each with its address.
 */
import {
  attachPage, createPage, linkPage, listPages, pageBacklinks, pageOptions, pageReturns, pageSlugProblem, readPage,
  resolvePageDataBinding, resolvePageLinks, roadmapItemBacklinks, updatePage,
  type PageDataBinding, type PageDataSource, type PageListFilter, type PageRecord, type PageWrite,
} from "../pages.js";
import type { RoadmapViewerAccess } from "../roadmap-reads.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { jsonBodyOf, respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";

type Reader = { person: string; repos: string[] | null; includeUnscoped: boolean; canEdit: boolean };

const PREFIXES = ["/api/canvas/pages", "/engine/canvas/pages", "/api/pages"];
const ACTIONS = ["list", "create", "data", "roadmap-backlinks", "read", "update", "backlinks", "embeds", "link", "attach"] as const;
type Action = (typeof ACTIONS)[number];

function actionOf(routeId: string): Action | null {
  const tail = routeId.split(".").pop() ?? "";
  return (ACTIONS as readonly string[]).includes(tail) ? tail as Action : null;
}

/** The path parts after whichever Pages prefix the address uses. */
function tailOf(pathname: string): string[] {
  const prefix = PREFIXES.find(one => pathname === one || pathname.startsWith(one + "/")) ?? "/api/pages";
  return pathname.slice(prefix.length).split("/").filter(part => part !== "").map(part => { try { return decodeURIComponent(part); } catch { return "\u0000"; } });
}

const strings = (value: unknown): string[] | undefined => Array.isArray(value) && value.every(one => typeof one === "string") ? value as string[] : undefined;

export function canvasPagesHandlers(runtime: ServerRuntime) {
  const { store } = runtime;

  function reader(ctx: HandlerContext): Reader | null {
    const { who } = ctx;
    const admitted = store.listProjects().map(p => p.path);
    const ceiling = runtime.admissionList();
    if (who.via === "cookie") {
      const current = rereadBrowser(runtime, ctx.request, who);
      if (current === null) return null;
      const repos = admitted.filter(repo => (ceiling === null || ceiling.includes(repo)) && store.accountCanAccess(who.name, repo));
      return { person: who.name, repos, includeUnscoped: !runtime.restricted(), canEdit: current.role === "approver" };
    }
    const account = store.accountOf(who.name);
    if (who.via !== "bearer" || account === null || account.revokedAt !== null || account.generation !== who.generation) return null;
    const repos = admitted.filter(repo => (ceiling === null || ceiling.includes(repo)) && store.accountCanAccess(who.name, repo));
    return { person: who.name, repos, includeUnscoped: !runtime.restricted(), canEdit: account.role === "approver" && who.principal?.scope !== "read" };
  }

  async function handle(ctx: HandlerContext): Promise<void> {
    const json = (status: number, body: unknown) => respond(ctx.response, status, "application/json", JSON.stringify(body));
    const who = reader(ctx);
    if (who === null) return json(403, { ok: false, error: "session", message: "Sign in to read Pages." });
    const write = ctx.route.method !== "GET";
    if (write && !who.canEdit) return json(403, { ok: false, error: "viewer-read-only", message: "Only an approver can change Pages." });
    if (write && store.isDemo()) return json(403, { ok: false, error: "demo", message: "Pages can't be changed in the demo." });

    let body: Record<string, unknown> = {};
    if (write) {
      const raw = jsonBodyOf(ctx.posted);
      if (raw === null) return json(415, { ok: false, error: "json-required", message: "Send an application/json request body." });
      if (!raw.ok) return json(400, { ok: false, error: "bad-json", message: "Request body must be a JSON object." });
      body = raw.data;
    }
    const parts = tailOf(ctx.url.pathname);
    const repoRaw = write ? body["repo"] : ctx.url.searchParams.get("repo") ?? undefined;
    const visible = who.repos ?? [];
    let project: string;
    if (repoRaw === undefined || repoRaw === null || repoRaw === "") {
      if (visible.length !== 1) return json(400, { ok: false, error: "repo-required", message: "Name the project as repo (a project path)." });
      project = visible[0]!;
    } else if (typeof repoRaw !== "string" || !visible.includes(repoRaw)) {
      return json(404, { ok: false, error: "not-found", message: "No such project." });
    } else project = repoRaw;

    const access: RoadmapViewerAccess = { person: who.person, repos: who.repos, includeUnscoped: who.includeUnscoped, canEdit: false };
    const detail = (page: PageRecord) => ({ options: pageOptions(page.body), returns: pageReturns(store, project, page, who.person) });
    const view = (slug: string) => {
      const read = readPage(project, slug);
      if (!read.ok) return json(read.status, read);
      return json(200, { ok: true, repo: project, page: read.page, links: resolvePageLinks(store, project, read.page, access, ctx.now),
        backlinks: pageBacklinks(project, slug), ...detail(read.page) });
    };
    const writeInput = (): PageWrite | { bad: string } => {
      const threadIds = body["threadIds"], taskIds = body["taskIds"], chosen = body["chosenOption"];
      if (threadIds !== undefined && strings(threadIds) === undefined) return { bad: "threadIds must be a list of thread ids." };
      if (taskIds !== undefined && strings(taskIds) === undefined) return { bad: "taskIds must be a list of task ids." };
      if (chosen !== undefined && chosen !== null && typeof chosen !== "string") return { bad: "chosenOption must be a letter or null." };
      return {
        ...(typeof body["title"] === "string" ? { title: body["title"] } : {}),
        ...(typeof body["genre"] === "string" ? { genre: body["genre"] } : {}),
        ...(typeof body["status"] === "string" ? { status: body["status"] } : {}),
        ...(typeof body["body"] === "string" ? { body: body["body"] } : {}),
        ...(Array.isArray(body["links"]) ? { links: body["links"] as string[] } : {}),
        ...(threadIds !== undefined ? { threadIds: strings(threadIds)! } : {}),
        ...(taskIds !== undefined ? { taskIds: strings(taskIds)! } : {}),
        ...(chosen !== undefined ? { chosenOption: chosen as string | null } : {}),
        ...(typeof body["expectedDigest"] === "string" ? { expectedDigest: body["expectedDigest"] } : {}),
        actor: who.person, rationale: typeof body["rationale"] === "string" ? body["rationale"] : "", now: ctx.now,
      };
    };
    const input = () => {
      const got = writeInput();
      return "bad" in got ? got : { input: got };
    };

    const action = actionOf(ctx.route.id);
    if (action === "list" || action === "create") {
      if (!write) {
        const filter: PageListFilter = {};
        const thread = ctx.url.searchParams.get("thread"), task = ctx.url.searchParams.get("task");
        if (thread !== null) {
          if (!/^[a-f0-9]{32}$/.test(thread)) return json(400, { ok: false, error: "bad-thread", message: "thread must be a Direct Chat thread id (32 hex characters)." });
          filter.threadId = thread;
        }
        if (task !== null) {
          if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(task)) return json(400, { ok: false, error: "bad-task", message: "task must be a task id." });
          filter.taskId = task;
        }
        return json(200, { ok: true, repo: project, ...listPages(project, filter) });
      }
      const got = input();
      if ("bad" in got) return json(400, { ok: false, error: "bad-request", message: got.bad });
      const made = createPage(project, body["slug"], got.input);
      return made.ok ? json(201, { ok: true, repo: project, page: made.page, ...detail(made.page) }) : json(made.status, made);
    }
    if (action === "data") {
      const binding: PageDataBinding = { source: (ctx.url.searchParams.get("source") ?? "") as PageDataSource, project,
        ...(ctx.url.searchParams.get("limit") ? { limit: Number(ctx.url.searchParams.get("limit")) } : {}),
        ...(ctx.url.searchParams.get("board") ? { filter: { board: ctx.url.searchParams.get("board")! } } : {}) };
      const result = resolvePageDataBinding(store, binding, { repos: who.repos, includeUnscoped: who.includeUnscoped, person: who.person, now: ctx.now });
      return "ok" in result ? json(result.status, result) : json(200, { ok: true, repo: project, ...result });
    }
    if (action === "roadmap-backlinks") {
      const item = parts[1] ?? "";
      return json(200, { ok: true, repo: project, item, pages: roadmapItemBacklinks(project, item) });
    }
    const slug = parts[0]!;
    const slugProblem = pageSlugProblem(slug);
    if (slugProblem) return json(400, { ok: false, error: "bad-slug", message: slugProblem });
    if (action === "read" || action === "update") {
      if (!write) return view(slug);
      const got = input();
      if ("bad" in got) return json(400, { ok: false, error: "bad-request", message: got.bad });
      const saved = updatePage(project, slug, got.input);
      return saved.ok ? json(200, { ok: true, repo: project, page: saved.page, ...detail(saved.page) }) : json(saved.status, saved);
    }
    if (action === "backlinks") return json(200, { ok: true, repo: project, slug, backlinks: pageBacklinks(project, slug) });
    if (action === "embeds") {
      const read = readPage(project, slug);
      return read.ok ? json(200, { ok: true, repo: project, slug, links: resolvePageLinks(store, project, read.page, access, ctx.now) }) : json(read.status, read);
    }
    if (action === "link") {
      const got = input();
      if ("bad" in got) return json(400, { ok: false, error: "bad-request", message: got.bad });
      const linked = linkPage(project, slug, body["target"], got.input);
      return linked.ok ? json(200, { ok: true, repo: project, page: linked.page, added: linked.added }) : json(linked.status, linked);
    }
    if (action === "attach") {
      const got = input();
      if ("bad" in got) return json(400, { ok: false, error: "bad-request", message: got.bad });
      const threadId = body["threadId"], taskId = body["taskId"], detach = body["detach"];
      if ((threadId !== undefined && typeof threadId !== "string") || (taskId !== undefined && typeof taskId !== "string")) {
        return json(400, { ok: false, error: "bad-request", message: "threadId and taskId must be text." });
      }
      if (detach !== undefined && typeof detach !== "boolean") return json(400, { ok: false, error: "bad-request", message: "detach must be true or false." });
      for (const [key, value, shape] of [["threadId", threadId, /^[a-f0-9]{32}$/], ["taskId", taskId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/]] as const) {
        if (typeof value === "string" && !shape.test(value)) return json(400, { ok: false, error: key === "threadId" ? "bad-thread" : "bad-task", message: key + " is not a valid id." });
      }
      const attached = attachPage(project, slug, {
        ...(typeof threadId === "string" ? { threadId } : {}),
        ...(typeof taskId === "string" ? { taskId } : {}),
      }, detach === true, got.input);
      return attached.ok ? json(200, { ok: true, repo: project, page: attached.page, changed: attached.changed, ...detail(attached.page) }) : json(attached.status, attached);
    }
    return json(404, { ok: false, error: "not-found", message: "No such Pages address." });
  }

  const ids = ["api.pages", "api.canvas.pages", "engine.canvas.pages"].flatMap(prefix => ACTIONS.map(action => prefix + "." + action));
  return handlersOf("pages", Object.fromEntries(ids.map(id => [id, (ctx: HandlerContext) => handle(ctx)])));
}
