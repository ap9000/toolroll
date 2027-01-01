import { createHash } from "node:crypto";
import type { CommandCatalog, CommandNoun, CommandTarget } from "../contracts/command-catalog.js";
import { seesFlow } from "../flow-visible.js";
import { canPressTrigger, triggerConfigOf } from "../flow-triggers.js";
import { libraryList } from "../library/search.js";
import { projectChoices } from "../project-choices.js";
import { projectName } from "../project.js";
import type { HandlerContext } from "../server/handler-context.js";
import { respond } from "../server/http.js";
import { libraryReader } from "../server/library.js";
import { matchRoute } from "../server/route-table.js";
import type { ServerRuntime } from "../server/runtime.js";
import { SETTINGS_SECTIONS, sectionHref } from "../server/settings-section-table.js";
import { admitSection } from "../server/settings-sections.js";
import { routePrincipalOf } from "../server/route-policy.js";
import { validatorMatches, weakValidator } from "../server/validators.js";
import { taskLinkOf } from "../task-link.js";
import { workIndexPage, workIndexTask } from "../work-index.js";
import { admission, taskTargets } from "./availability.js";
import type { CommandId } from "./core.js";
import { DESTINATIONS, LEGACY } from "./destinations.js";

const hash = (parts: unknown) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const paths: Partial<Record<CommandId, string>> = {
  "nav.home": "/", "nav.chat": "/chat", "nav.library": "/library", "nav.settings": "/settings",
  "nav.agents": "/agents", "nav.activity": "/activity", "nav.find": "/search", "nav.open": "/search",
  "nav.back": "/", "nav.forward": "/", "task.new": "/tasks/new", "chat.ask": "/chat",
  "roadmap.new": "/roadmap?new=1", "roadmap.filter": "/roadmap", "roadmap.layout": "/roadmap",
  "roadmap.promote": "/roadmap", "fleet.show": "/agents/live", "agent.set": "/settings/models",
  "lead.provider": "/settings/lead", "model.set": "/settings/models", "agent.sign-in": "/settings/agents", "term.open": "/term",
  "theme.set": "/settings/general?section=appearance", "appearance.accent": "/settings/general?section=appearance",
  "notify.set": "/settings/alerts", "integration.status": "/settings/integrations",
  "people.invite": "/people", "people.revoke": "/people", "spend.show": "/spend", "spend.budget": "/spend",
  "update.check": "/settings/updates", "update.apply": "/settings/updates", "help.whats-new": "/whats-new",
  "help.keys": "/settings?section=shortcuts",
};

function catalog(runtime: ServerRuntime, ctx: HandlerContext, partition: string): CommandCatalog {
  const { who, project, now, url, request } = ctx;
  const { store } = runtime;
  const web = who.via === "cookie";
  const access = admission(runtime, who, project, web ? "web-local" : "tui-remote");
  const { commands, admitted } = access;
  const nouns: CommandNoun[] = [];
  const destinations: CommandTarget[] = [];
  const canOpen = (href: string) => {
    const row = matchRoute("GET", href.split(/[?#]/)[0]!, "console");
    return row !== null && admitted(row);
  };
  const q = url.searchParams.get("q")?.trim() ?? "";
  const focused = url.searchParams.get("task");
  const work = runtime.workAccess();
  const options = { root: runtime.evidenceRoot, view: "all" as const, limit: 40 };
  const rows = workIndexPage(store, now, work, options).items;
  if (focused && !rows.some(one => one.rootId === focused || one.activeTaskId === focused)) {
    const row = workIndexTask(store, focused, now, work, runtime.evidenceRoot);
    if (row) rows.unshift(row);
  }
  if (q) {
    for (const view of ["all", "archived"] as const) {
      for (const row of workIndexPage(store, now, work, { ...options, view, query: q, limit: 12 }).items) {
        if (!rows.some(one => one.rootId === row.rootId)) rows.push(row);
      }
    }
  }
  for (const row of rows) {
    if (!runtime.visible(row.repo) || !store.accountCanAccess(who.name, row.repo)) continue;
    const href = taskLinkOf({ task: row.rootId });
    const actions = taskTargets(runtime, who, row, now, access);
    nouns.push({ id: row.rootId, kind: "task", title: row.title, href, actions,
      needs: row.status.views.includes("needs-you"), aliases: row.activeTaskId,
      detail: [row.rootId, row.repo && projectName(row.repo), row.archived ? "Archived" : row.status.label].filter(Boolean).join(" · ") });
  }
  const projects = runtime.sidebarProjects().filter(one => runtime.visible(one.path) && store.accountCanAccess(who.name, one.path));
  const managed = new Set(runtime.managedRepos());
  for (const { value: path, label: name } of projectChoices(projects)) {
    const encoded = encodeURIComponent(path);
    const actions: CommandTarget[] = [];
    if (commands.has("task.new")) actions.push({ id: "task.new", href: "/tasks/new?project=" + encoded });
    if (commands.has("task.release") && managed.has(path) && canOpen("/settings/project")) {
      actions.push({ id: "task.release", href: "/settings/project?repo=" + encoded + "#release-approval" });
    }
    nouns.push({ id: path, kind: "project", title: name, detail: "Project", href: "/?project=" + encoded, actions });
  }
  if (web && canOpen("/flows")) {
    for (const flow of store.listFlows(runtime.consoleProjects())) {
      if (flow.state !== "active" || !runtime.visible(flow.repo) || !store.accountCanAccess(who.name, flow.repo) || !seesFlow(flow, who.name)) continue;
      const href = "/flows/" + flow.id;
      const actions: CommandTarget[] = [];
      for (const trigger of store.flowTriggers(flow.id)) {
        if (trigger.state === "removed" || trigger.flow !== flow.id) continue;
        const config = triggerConfigOf(trigger);
        const detail = (config?.kind === "button" ? config.label : trigger.kind) + " #" + trigger.id;
        const id = trigger.state === "paused" ? "flow.resume" : "flow.pause";
        if (commands.has(id)) actions.push({ id, href: href + "?trigger=" + trigger.id, detail });
        if (commands.has("flow.run") && canPressTrigger(trigger)) actions.push({ id: "flow.run", href: href + "?start=" + trigger.id, detail });
      }
      nouns.push({ id: String(flow.id), kind: "flow", title: flow.name, detail: projectName(flow.repo), href, actions });
    }
  }
  if (web) {
    if (canOpen("/chat") && !access.local) {
      const rooms = runtime.team.domain.snapshot({ name: who.name, generation: who.session.generation });
      for (const room of rooms.conversations) {
        if (!room.projects.every(repo => runtime.visible(repo) && store.accountCanAccess(who.name, repo))) continue;
        nouns.push({ id: room.id, kind: "thread", title: room.title, detail: "Chat",
          href: "/chat?conversation=" + encodeURIComponent(room.id), actions: [] });
      }
    }
    const person = { name: who.name, via: who.via, role: who.role, authority: who.authority,
      operator: store.isInstanceOperator(who.name), restricted: runtime.restricted(),
      installation: runtime.options.telegramTokenFile !== undefined && !runtime.restricted(),
      passwordSet: store.accountOf(who.name)?.passwordSet === true, principal: routePrincipalOf(who),
      unscopedConsole: runtime.unscopedMode, demo: store.isDemo() };
    for (const section of SETTINGS_SECTIONS) {
      const access = admitSection(section, person, project);
      if (!access.ok) continue;
      const href = sectionHref(section);
      // Settings owns the Forget form, even when there is nothing left to forget.
      if (section.id === "this-browser" && access.can["forget"] && commands.has("password.forget") && canOpen(href)) {
        destinations.push({ id: "password.forget", href });
      }
      nouns.push({ id: href, title: section.title, href, kind: "setting", detail: "Settings", actions: [] });
    }
    for (const [title, href, detail, aliases] of [...DESTINATIONS, ...LEGACY]) {
      if (!canOpen(href) || (href.startsWith("/settings/updates") && !store.databaseFile())) continue;
      const existing = nouns.find(one => one.kind === "setting" && one.href === href && one.title === title);
      if (existing && aliases) { existing.aliases = aliases; continue; }
      nouns.push({ id: title, title, href, kind: "setting", detail, aliases: aliases ?? "", actions: [] });
    }
    if (q && commands.has("nav.library")) {
      const actor = libraryReader(runtime, who, request);
      if (actor) for (const item of libraryList(actor, { q }, now).items.slice(0, 8)) {
        nouns.push({ kind: "page", id: item.id, title: item.title, detail: item.project, aliases: q,
          href: item.personal ? "/library?" + new URLSearchParams({project:item.personal.id,page:item.personal.slug}) : "/library?item=" + encodeURIComponent(item.id), actions: [] });
      }
    }
  }
  const updates = web && commands.has("update.check") && store.databaseFile() ? runtime.settingsUpdates(who.name, who.session.csrf) : null;
  for (const id of commands.keys()) {
    const href = paths[id];
    if (!href || (web && !canOpen(href))) continue;
    if (id === "task.new" && projects.length) continue;
    if ((id === "term.open" || id === "agent.sign-in") && !runtime.terminalAvailable) continue;
    if (id === "update.check" && !updates || id === "update.apply" && !updates?.latest?.newer) continue;
    if (id === "chat.ask" && (!web || !runtime.leadPrincipal(who))) continue;
    if ((id === "roadmap.layout" || id === "roadmap.promote") && !url.searchParams.get("context")?.startsWith("roadmap")) continue;
    destinations.push({ id, href });
  }
  const offered = new Set([...destinations, ...nouns.flatMap(noun => noun.actions)].map(target => target.id));
  const recentKey = hash([store.workspaceIdentity(), who.name]);
  return { v: 1, partition, recentKey, nouns, destinations, commands: [...commands.values()].filter(one => offered.has(one.id)).map(one =>
    one.id.startsWith("flow.") ? { ...one, source: "flow", provenance: { label: "Flows" } } : one) };
}

/** Conditional reads cache only in the private client. Rebuild the authorised projection before comparing its bytes. */
export function commandsHandler(runtime: ServerRuntime) {
  return async (ctx: HandlerContext) => {
    const { who, response, request, url, project } = ctx;
    const json = "application/json; charset=utf-8";
    const deny = () => respond(response, 403, json, JSON.stringify({ error: "session" }));
    if ([...url.searchParams].some(([key, value]) => !["q", "context", "task"].includes(key) ||
        url.searchParams.getAll(key).length !== 1 || value.length > 200 || /[\p{Cc}\p{Cf}]/u.test(value))) {
      return respond(response, 400, json, JSON.stringify({ error: "request" }));
    }
    if (!ctx.proveWork || (who.via === "bearer" && !who.principal)) return deny();
    if (!ctx.proveWork()) return;
    const transport = who.via === "cookie" ? "web-local" : "tui-remote";
    const key = () => hash([runtime.store.workspaceIdentity(), who.name, who.role, transport,
      who.via === "cookie" ? [runtime.sessions.hashOf(who.session), who.session.generation, who.session.projectRevision,
        who.authority, who.session.localGeneration] : [who.generation, who.principal?.tokenId, who.principal?.scope, who.principal?.projects],
      runtime.workAccess(), runtime.store.accountOf(who.name)?.projects, project, url.searchParams.get("context"), url.searchParams.get("task")]);
    const partition = key();
    const body = JSON.stringify(catalog(runtime, ctx, partition));
    if (!ctx.proveWork()) return;
    if (key() !== partition) return deny();
    const etag = weakValidator(hash([partition, url.search, body]));
    response.setHeader("Cache-Control", "private, no-cache, must-revalidate");
    response.setHeader("Vary", "Cookie, Authorization, X-Toolroll-Client, X-Standing-Orders-Project");
    response.setHeader("ETag", etag);
    if (validatorMatches(request.headers["if-none-match"], etag)) return respond(response, 304, json, "");
    respond(response, 200, json, body);
  };
}
