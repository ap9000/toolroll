/**
 * Canvas Phase 1, slice 1: the Pages HTTP API (/api/pages...). Reads need a signed-in reader; writes need an approver
 * (the route table decides both) and name a rationale, which is kept with the actor in the page's frontmatter.
 * Pages live in a project's docs/pages/<slug>.md; the project is `repo` (a canonical path) or, by default, the only
 * project the reader can see.
 */
import {
  createPage, linkPage, listPages, pageBacklinks, pageSlugProblem, readPage, resolvePageDataBinding, resolvePageLinks,
  roadmapItemBacklinks, updatePage, type PageDataBinding, type PageDataSource, type PageWrite,
} from "../pages.js";
import type { RoadmapViewerAccess } from "../roadmap-reads.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { jsonBodyOf, respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";

type Reader = { person: string; repos: string[] | null; includeUnscoped: boolean; canEdit: boolean };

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
    const parts = ctx.url.pathname.split("/").slice(3).filter(part => part !== "").map(part => { try { return decodeURIComponent(part); } catch { return "\u0000"; } });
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
    const view = (slug: string) => {
      const read = readPage(project, slug);
      if (!read.ok) return json(read.status, read);
      return json(200, { ok: true, repo: project, page: read.page, links: resolvePageLinks(store, project, read.page, access, ctx.now),
        backlinks: pageBacklinks(project, slug) });
    };
    const writeInput = (): PageWrite => ({
      ...(typeof body["title"] === "string" ? { title: body["title"] } : {}),
      ...(typeof body["genre"] === "string" ? { genre: body["genre"] } : {}),
      ...(typeof body["status"] === "string" ? { status: body["status"] } : {}),
      ...(typeof body["body"] === "string" ? { body: body["body"] } : {}),
      ...(Array.isArray(body["links"]) ? { links: body["links"] as string[] } : {}),
      ...(typeof body["expectedDigest"] === "string" ? { expectedDigest: body["expectedDigest"] } : {}),
      actor: who.person, rationale: typeof body["rationale"] === "string" ? body["rationale"] : "", now: ctx.now,
    });

    const id = ctx.route.id;
    if (id === "api.pages.list" || id === "api.pages.create") {
      if (!write) return json(200, { ok: true, repo: project, ...listPages(project) });
      const made = createPage(project, body["slug"], writeInput());
      return made.ok ? json(201, { ok: true, repo: project, page: made.page }) : json(made.status, made);
    }
    if (id === "api.pages.data") {
      const binding: PageDataBinding = { source: (ctx.url.searchParams.get("source") ?? "") as PageDataSource, project,
        ...(ctx.url.searchParams.get("limit") ? { limit: Number(ctx.url.searchParams.get("limit")) } : {}),
        ...(ctx.url.searchParams.get("board") ? { filter: { board: ctx.url.searchParams.get("board")! } } : {}) };
      const result = resolvePageDataBinding(store, binding, { repos: who.repos, includeUnscoped: who.includeUnscoped, person: who.person, now: ctx.now });
      return "ok" in result ? json(result.status, result) : json(200, { ok: true, repo: project, ...result });
    }
    if (id === "api.pages.roadmap-backlinks") {
      const item = parts[1] ?? "";
      return json(200, { ok: true, repo: project, item, pages: roadmapItemBacklinks(project, item) });
    }
    const slug = parts[0]!;
    const slugProblem = pageSlugProblem(slug);
    if (slugProblem) return json(400, { ok: false, error: "bad-slug", message: slugProblem });
    if (id === "api.pages.read" || id === "api.pages.update") {
      if (!write) return view(slug);
      const saved = updatePage(project, slug, writeInput());
      return saved.ok ? json(200, { ok: true, repo: project, page: saved.page }) : json(saved.status, saved);
    }
    if (id === "api.pages.backlinks") return json(200, { ok: true, repo: project, slug, backlinks: pageBacklinks(project, slug) });
    if (id === "api.pages.embeds") {
      const read = readPage(project, slug);
      return read.ok ? json(200, { ok: true, repo: project, slug, links: resolvePageLinks(store, project, read.page, access, ctx.now) }) : json(read.status, read);
    }
    if (id === "api.pages.link") {
      const linked = linkPage(project, slug, body["target"], writeInput());
      return linked.ok ? json(200, { ok: true, repo: project, page: linked.page, added: linked.added }) : json(linked.status, linked);
    }
    return json(404, { ok: false, error: "not-found", message: "No such Pages address." });
  }

  return handlersOf("pages", Object.fromEntries([
    "api.pages.list", "api.pages.create", "api.pages.data", "api.pages.roadmap-backlinks", "api.pages.read", "api.pages.update",
    "api.pages.backlinks", "api.pages.embeds", "api.pages.link",
  ].map(id => [id, (ctx: HandlerContext) => handle(ctx)])));
}
