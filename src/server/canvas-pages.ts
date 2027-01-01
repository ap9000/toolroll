import { savePersonalVersion, personalHistoryReader } from "../personal-history.js";
import { personalPages } from "../personal-pages.js";
import { replyPageIds, replyPages, undoReplyPage } from "../lead-pages.js";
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
import { createHash } from "node:crypto";
import {
  attachPage, createPage, linkPage, listPages, pageBacklinks, pageOptions, pageReturns, pageSlugProblem, readPage,
  pageBase, pageAppDigest, readPageApp, pageBlocksRequest, pageFileStands, pageDraftScope, pageProjectId, pageThread, pageTask, pageView, resolvePageDataBinding, pageLinks, roadmapItemBacklinks, updatePage,
  type PageDataBinding, type PageDataSource, type PageListFilter, type PageRecord, type PageWrite,
} from "../pages.js";
import { projectRowKnown } from "../store.js";
import { citationRequest, readCitations } from "../page-citations.js";
import { historyReader, historyRequest, pageFolderId } from "../page-history.js";
import type { PageFailure, PageProject, PageRights } from "../contracts/canvas-page.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { jsonBodyOf, respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";
import type { Who } from "./session.js";

type Reader = { person: string; projects: { path: string; name: string }[]; repos: string[]; includeUnscoped: boolean } & PageRights;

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

/** Who may change a Page, for every view that shows one. A session begun without the password can't (route-table.ts), so
 * no one is offered an act it refuses. */
export function pageRights(account: ReturnType<ServerRuntime["store"]["accountOf"]>, who: Who): PageRights {
  const approver = account?.role === "approver" && who.role === "approver";
  if (who.via === "bearer") return { canEdit: approver && who.principal?.scope !== "read" };
  return { canEdit: approver && who.authority === "full",
    ...(approver && who.authority === "local-owner" && account.passwordSet ? { signIn: true as const } : {}) };
}

export function canvasPagesHandlers(runtime: ServerRuntime) {
  const { store } = runtime;
  const history = historyReader();
  const personalHistory = personalHistoryReader();

  function reader(ctx: HandlerContext, afterWait = false, selected?: Reader["projects"][number]): Reader | null {
    const { who } = ctx;
    const account = store.accountOf(who.name);
    if (!account || account.revokedAt !== null) return null;
    if (who.via === "cookie") {
      if (!rereadBrowser(runtime, ctx.request, who)) return null;
    } else {
      if (account.generation !== who.generation) return null;
      if (afterWait) {
        const again = runtime.identify(ctx.request, false, false, undefined, false);
        if (again?.via !== "bearer" || again.name !== who.name || again.generation !== who.generation
          || again.principal?.tokenId !== who.principal?.tokenId) return null;
      }
    }
    const ceiling = runtime.admissionList();
    if (selected && !projectRowKnown(store, selected.path)) return null;
    const projects = (selected ? [selected] : store.listProjects()).filter(({ path: repo }) =>
      (ceiling === null || ceiling.includes(repo)) && runtime.visible(repo) && store.accountCanAccess(who.name, repo));
    return { person: who.name, projects, repos: projects.map(p => p.path), includeUnscoped: !runtime.restricted(),
      ...pageRights(account, who) };
  }

  function locate(who: Reader, fields: Record<string, unknown>, filter: PageListFilter): { repo: string; project: PageProject } | null {
    const candidates = new Set<unknown>();
    if (fields.repo != null && fields.repo !== "") candidates.add(fields.repo);
    if (filter.threadId) candidates.add(pageThread(store, filter.threadId, who.person)?.repo);
    if (filter.taskId) {
      const task = pageTask(store, filter.taskId);
      if (!task || (task.repo === null && (!who.includeUnscoped || (!candidates.size && !fields.project)))) return null;
      if (task.repo !== null) candidates.add(task.repo);
    }
    if (candidates.size > 1) return null;
    const id = fields.project;
    if (id !== undefined && (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) return null;
    for (const { path: repo, name } of who.projects) {
      if (candidates.size && !candidates.has(repo)) continue;
      const identity = pageProjectId(repo);
      if (identity && (id === undefined || identity === id)) return { repo, project: { id: identity, name } };
    }
    return null;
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
    const fields = write ? body : Object.fromEntries(ctx.url.searchParams);
    const app = pageAppDigest(fields);
    if (fields.app !== undefined && (write || ctx.route.id !== "engine.canvas.pages.read" ||
        ctx.url.searchParams.size !== 3 || !app)) {
      return json(400, { ok: false, error: "bad-request", message: "Check the app request." });
    }
    if (!write && fields.replies !== undefined) {
      const ids = replyPageIds(fields.replies);
      if (!ids || ctx.url.searchParams.size !== 1 || actionOf(ctx.route.id) !== "list") return json(400, { ok: false });
      const principal = runtime.leadPrincipal(ctx.who, "read");
      if (!principal) return json(403, { ok: false });
      const cards = replyPages(store, who.person, who.repos.filter(repo => principal.repos.includes(repo)), ids, who.canEdit && !store.isDemo() ? ctx.now : undefined);
      const current = reader(ctx, true);
      if (!current || JSON.stringify(current.repos) !== JSON.stringify(who.repos)) return json(403, { ok: false });
      return json(200, { cards, canEdit: current.canEdit && !store.isDemo() });
    }
    const live = fields.blocks !== undefined ? pageBlocksRequest(fields, parts[0]) : null;
    if (fields.blocks !== undefined && (!live || write || actionOf(ctx.route.id) !== "read" || ctx.url.searchParams.size !== 3)) {
      return json(400, { ok: false, error: "bad-request", message: "Check the page blocks request." });
    }
    const browsing = !write && !live && !app && (fields.evidence !== undefined || fields.history !== undefined || fields.digest !== undefined);
    if (browsing && (actionOf(ctx.route.id) !== "read" || ctx.url.searchParams.size !== 3 ||
        typeof fields.project !== "string" || !/^[a-f0-9]{64}$/.test(fields.project) || !(historyRequest(fields) || citationRequest(fields)))) {
      return json(400, { ok: false, error: "bad-request", message: "Check the page request." });
    }
    if (write && [fields.repo, fields.project, fields.thread, fields.task].filter(value => value != null).length > 1) {
      return json(400, { ok: false, error: "bad-request", message: "Choose one project, thread or task." });
    }
    if (write && body.draftScope !== undefined && (typeof body.project !== "string" ||
        typeof body.title !== "string" || typeof body.body !== "string")) {
      return json(400, { ok: false, error: "bad-request", message: "Send the project, title and page text." });
    }
    const filter: PageListFilter = {};
    if (fields.thread !== undefined) {
      if (typeof fields.thread !== "string" || !/^[a-f0-9]{32}$/.test(fields.thread)) return json(400, { ok: false, error: "bad-thread" });
      filter.threadId = fields.thread;
    }
    if (fields.task !== undefined) {
      if (typeof fields.task !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(fields.task)) return json(400, { ok: false, error: "bad-task" });
      filter.taskId = fields.task;
    }
    if ((fields.repo == null || fields.repo === "") && fields.project === undefined && !filter.threadId && !filter.taskId && who.repos.length !== 1) {
      return json(400, { ok: false, error: "repo-required", message: "Choose a project." });
    }
    const missing = () => json(404, { ok: false, error: "not-found", message: "No such project." });
    if (live && ctx.who.via !== "cookie") return missing();
    const ownWorkspace = (create = false) => ctx.who.via === "cookie" && who.canEdit && runtime.leadPrincipal(ctx.who)?.allProjects
      ? personalPages(store, who.person, create) : null;
    const personal = fields.project && !filter.threadId && !filter.taskId && fields.repo === undefined ? ownWorkspace() : null;
    // Only the signed-in owner's directory accepts this alias. Detail, history
    // and mutation requests still bind to the account-specific project ID.
    const ownList = !write && fields.project === "personal" && ctx.route.id === "engine.canvas.pages.list" && ctx.url.searchParams.size === 1;
    const own = personal && (personal.id === fields.project || ownList) ? personal : null;
    if (fields.project === "personal" && !own) return missing();
    if (own && (app || (browsing && !historyRequest(fields)) || live || !["list","read","create","update"].includes(actionOf(ctx.route.id) ?? "") ||
        (write && (!body.draftScope || body.threadIds || body.taskIds || body.chosenOption !== undefined || body.genre || body.undo)))) return missing();
    const found = own ? {repo: own.path, project: {id:own.id, name:own.name}} : locate(who, fields, filter);
    if (!found) return missing();
    const project = found.repo;
    const access = (reader: Reader): PageRights => store.isDemo() ? { canEdit: false } : reader.canEdit
      ? { canEdit: true, draftScope: pageDraftScope(store, reader.person) }
      : { canEdit: false, ...(reader.signIn ? { signIn: true } : {}) };
    const rights = access(who);
    if (write && body.draftScope !== undefined && body.draftScope !== rights.draftScope) {
      return json(403, { ok: false, error: "session", message: "Reopen this page to check your access." });
    }
    const exposed = own ? { ...found, repo: "personal" } : found;
    const detail = (page: PageRecord) => ({ ...exposed, ...rights, options: pageOptions(page.body, page.frontmatter.genre),
      returns: pageReturns(store, project, page, who.person, who.includeUnscoped) });
    function writableProjects() {
      if (own) return reader(ctx, true)?.canEdit && ownWorkspace()?.path === project ? [project] : [];
      const again = reader(ctx, true, { path: project, name: found!.project.name });
      return again?.canEdit && !store.isDemo() && pageProjectId(project) === found!.project.id ? again.repos : [];
    }
    if (write && body.undo !== undefined) {
      if (actionOf(ctx.route.id) !== "update" || body.project !== found.project.id ||
          Object.keys(body).some(k => !["project", "reply", "undo", "csrf"].includes(k))) return missing();
      const projects = () => {
        const principal = runtime.leadPrincipal(ctx.who, "act");
        return principal ? writableProjects().filter(repo => principal.repos.includes(repo)) : [];
      };
      const result = undoReplyPage(store, who.person, projects, found.project.id, parts[0]!, body.reply, body.undo, ctx.now);
      return json(result.ok ? 200 : result.status, result);
    }
    const writeInput = (): PageWrite | { bad: string } => {
      const threadIds = body["threadIds"], taskIds = body["taskIds"], chosen = body["chosenOption"];
      if (threadIds !== undefined && strings(threadIds) === undefined) return { bad: "threadIds must be a list of thread ids." };
      if (taskIds !== undefined && strings(taskIds) === undefined) return { bad: "taskIds must be a list of task ids." };
      if (chosen !== undefined && ctx.who.via !== "cookie") return { bad: "Sign in to choose an option." };
      if (chosen !== undefined && chosen !== null && typeof chosen !== "string") return { bad: "chosenOption must be a letter or null." };
      if (body.expectedDigest !== undefined && typeof body.expectedDigest !== "string") return { bad: "Read this page again before saving." };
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
        ...(own ? { prepareVersion: savePersonalVersion(project) } : {}),
        textOnly: true, decision: { store, repo: project, project: found.project.id },
        allowed: () => writableProjects().includes(project),
        actor: who.person, rationale: typeof body["rationale"] === "string" ? body["rationale"] : "", now: ctx.now,
      };
    };
    const input = () => {
      const got = writeInput();
      return "bad" in got ? got : { input: got };
    };

    // Retry only a scoped editor save. Keep digests in the existing mutation ledger, never
    // page text or permissions. A later edit cannot be acknowledged as this one.
    const save = (slug: unknown, input: PageWrite, creating: boolean) => {
      if (own && (!writableProjects().length || ownWorkspace(creating)?.path !== project)) return {ok:false as const,status:403,error:"session",message:"Reopen this page."};
      const write = () => creating ? createPage(project, slug, input) : updatePage(project, slug, input);
      const key = body.idempotencyKey;
      if (key === undefined) return write();
      if (!body.draftScope || typeof key !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(key) ||
          typeof slug !== "string" || Object.keys(body).some(k =>
            !["project", "draftScope", "idempotencyKey", "title", "body", "rationale", creating ? "slug" : "expectedDigest"].includes(k))) {
        return { ok: false as const, status: 400, error: "bad-request", message: "Reopen the page before saving." };
      }
      const hash = createHash("sha256").update(JSON.stringify([found.project.id, slug, creating, input.expectedDigest,
        input.title, input.body, input.rationale])).digest("hex");
      const mutation = { idempotencyKey: `page-save:${rights.draftScope}:${key.toLowerCase()}`, actor: who.person, at: ctx.now };
      const receipt = store.replay<PageFailure | { ok: true; hash: string; digest: string }>(mutation, "page-save", () => {
        const result = write();
        return result.ok ? { ok: true, hash, digest: result.page.digest } : result;
      }, result => result.ok);
      if (!receipt.ok) return receipt;
      if (receipt.hash !== hash) return { ok: false as const, status: 409, error: "different-edit", message: "Check your changes and try again." };
      const current = readPage(project, slug);
      if (current.ok && current.page.digest !== receipt.digest) {
        return { ok: false as const, status: 409, error: "stale", message: "The page changed. Read it again." };
      }
      return current;
    };

    const action = actionOf(ctx.route.id);
    if (action === "list" || action === "create") {
      if (!write) {
        const listing = listPages(project, filter);
        if (own && (!reader(ctx, true)?.canEdit || ownWorkspace()?.id !== own.id)) return missing();
        return json(200, { ok: true, ...exposed, ...rights, ...listing });
      }
      const got = input();
      if ("bad" in got) return json(400, { ok: false, error: "bad-request", message: got.bad });
      const made = save(body["slug"], got.input, true);
      return made.ok ? json(201, { ok: true, page: made.page, ...detail(made.page) }) : json(made.status, made);
    }
    if (action === "data") {
      const limits = ctx.url.searchParams.getAll("limit");
      if (limits.length && (limits.length > 1 || !/^(?:[1-9][0-9]?|100)$/.test(limits[0]!))) {
        return json(400, { ok: false, error: "bad-limit", message: "Choose a whole number from 1 to 100." });
      }
      const binding: PageDataBinding = { source: (ctx.url.searchParams.get("source") ?? "") as PageDataSource, project,
        ...(limits.length ? { limit: Number(limits[0]) } : {}),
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
      if (!write) {
        if (own) {
          if (browsing && historyRequest(fields) && ctx.who.via === "cookie") {
            const readerId = runtime.sessions.hashOf(ctx.who.session);
            return readerId ? json(200, personalHistory(project, slug, fields, readerId)) : missing();
          }
          const view = pageView(store, project, found.project, slug, { ...who, repos: [], includeUnscoped: false }, ctx.now);
          return view.ok ? json(200, {...view, ...rights, repo:"personal"}) : json(view.status, view);
        }
        const recheck = () => {
          const current = reader(ctx, true, live ? { path: project, name: found.project.name } : undefined);
          if (!current || !current.repos.includes(project) || (!live && locate(current, fields, filter)?.project.id !== found.project.id)) {
            throw Error("Page unavailable");
          }
        };
        if (app) {
          const result = readPageApp(project, slug, app);
          try { recheck(); } catch { return missing(); }
          return result ? json(200, result) : missing();
        }
        if (live) {
          const folder = pageFolderId(project);
          if (!folder) return missing();
          const { refreshPageBlocks } = await import("../page-blocks.js");
          if (ctx.response.destroyed) return;
          const controller = new AbortController();
          const abort = () => controller.abort();
          ctx.response.once("close", abort);
          let result;
          try { result = await refreshPageBlocks(store, project, live, ctx.now, recheck, folder, runtime.evidenceRoot, who.person, controller.signal); }
          catch { return missing(); }
          finally { ctx.response.off("close", abort); }
          if (ctx.response.destroyed) return;
          return result ? json(200, result) : missing();
        }
        if (browsing && (historyRequest(fields) || citationRequest(fields))) {
          const principal = ctx.who;
          const scope = JSON.stringify([who.person, principal.via, principal.via === "cookie" ? runtime.sessions.hashOf(principal.session) :
            [principal.generation, principal.principal?.tokenId]]);
          if (citationRequest(fields)) {
            const result = readCitations(runtime, project, slug, found.project.id, scope, fields, recheck);
            return result ? json(200, result) : missing();
          }
          const result = await history(project, slug, found.project.id, scope, fields, recheck);
          try { recheck(); } catch { return missing(); }
          return result && pageFileStands(project, slug, fields.digest) ? json(200, result) : missing();
        }
        let base;
        if (ctx.url.searchParams.get("base") === "head") {
          const before = readPage(project, slug);
          if (!before.ok) return json(before.status, before);
          const check = () => {
            recheck();
            if (!pageFileStands(project, slug, before.page.digest)) throw Error("Page changed");
          };
          base = await pageBase(project, slug, check);
          try { check(); } catch { return missing(); }
        }
        const current = base ? reader(ctx, true) : who;
        if (!current) return missing();
        const checked = base ? locate(current, fields, filter) : found;
        if (checked?.repo !== project || checked.project.id !== found.project.id) return missing();
        const view = pageView(store, project, checked.project, slug, current, ctx.now);
        return view.ok ? json(200, { ...view, ...(view.page.frontmatter.genre === "app" ? {} : access(current)), base }) : json(view.status, view);
      }
      const got = input();
      if ("bad" in got) return json(400, { ok: false, error: "bad-request", message: got.bad });
      if ((body.title !== undefined || body.body !== undefined) && !got.input.expectedDigest) {
        return json(400, { ok: false, error: "digest-required", message: "Read this page before saving." });
      }
      const saved = save(slug, got.input, false);
      return saved.ok ? json(200, { ok: true, page: saved.page, ...detail(saved.page) }) : json(saved.status, saved);
    }
    if (action === "backlinks") return json(200, { ok: true, repo: project, slug, backlinks: pageBacklinks(project, slug) });
    if (action === "embeds") {
      const read = readPage(project, slug);
      return read.ok ? json(200, { ok: true, repo: project, slug, ...pageLinks(store, project, read.page, who, ctx.now) }) : json(read.status, read);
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
      return attached.ok ? json(200, { ok: true, page: attached.page, changed: attached.changed, ...detail(attached.page) }) : json(attached.status, attached);
    }
    return json(404, { ok: false, error: "not-found", message: "No such Pages address." });
  }

  const ids = ["api.pages", "api.canvas.pages", "engine.canvas.pages"].flatMap(prefix => ACTIONS.map(action => prefix + "." + action));
  return handlersOf("pages", Object.fromEntries(ids.map(id => [id, (ctx: HandlerContext) => handle(ctx)])));
}
