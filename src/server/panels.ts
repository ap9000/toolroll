/**
 * Read-only HTTP + Engine API handlers for declarative TUI panels:
 *   GET /api/panels
 *   GET /engine/panels
 *
 * Reads ~/.toolroll/panels.toml (overrideable via TOOLROLL_PANELS_FILE) and returns
 * normalized, secret-scrubbed PanelCard snapshots. Never writes to SQLite and never
 * executes arbitrary commands.
 */
import { readAllPanels, type PanelsReadOptions } from "../panels.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import type { ServerRuntime } from "./runtime.js";

function json(response: HandlerContext["response"], status: number, body: unknown): void {
  respond(response, status, "application/json", JSON.stringify(body));
}

export function createPanelHandlers(runtime: ServerRuntime, options?: Pick<PanelsReadOptions, "file" | "env" | "home" | "allowedRoots" | "fetch" | "timeoutMs">) {
  const { store, clock } = runtime;

  async function list(ctx: HandlerContext): Promise<void> {
    const { url, response, who } = ctx;
    const project = url.searchParams.get("project")?.trim() || undefined;
    const id = url.searchParams.get("id")?.trim() || undefined;
    const knownRepos = store.knownRepos();
    const visibleProjects = store.isInstanceOperator(who.name)
      ? null
      : knownRepos.filter(repo => store.accountCanAccess(who.name, repo));

    if (project !== undefined && !store.accountCanAccess(who.name, project)) {
      json(response, 200, { panels: [], cards: [], updatedAt: clock().toISOString() });
      return;
    }

    const result = await readAllPanels({
      ...options,
      repos: knownRepos,
      now: clock(),
      visibleProjects,
      ...(project !== undefined ? { project } : {}),
      ...(id !== undefined ? { id } : {}),
    });

    // Omit raw host config path from API response; expose only sanitized panel snapshots and cards.
    json(response, 200, {
      panels: result.panels,
      cards: result.cards,
      ...(result.errors.length > 0 ? { errors: result.errors } : {}),
      updatedAt: result.updatedAt,
    });
  }

  return {
    registrations: handlersOf("pages", {
      "api.panels.list": ctx => list(ctx),
      "engine.panels.list": ctx => list(ctx),
    }),
  };
}
