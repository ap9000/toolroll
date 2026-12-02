/**
 * HTTP + Engine API handler for Unified Task Overview:
 *   GET /api/tasks/:id/overview
 *   GET /engine/tasks/:id/overview
 */
import { rowVisible } from "../project.js";
import { taskOverviewOf } from "../task-overview.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import type { ServerRuntime } from "./runtime.js";

const OVERVIEW_PATH = /^\/(?:api|engine)\/tasks\/([^/]+)\/overview$/;

function json(response: HandlerContext["response"], status: number, body: unknown): void {
  respond(response, status, "application/json", JSON.stringify(body));
}

function decodeSegment(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.trim() === "" ? null : decoded;
  } catch {
    return null;
  }
}

export function createTaskOverviewHandlers(runtime: ServerRuntime) {
  const { store, clock, liveCeiling, evidenceRoot } = runtime;

  function canAccessTask(whoName: string, taskId: string): boolean {
    const ref = store.lookupRef(taskId);
    if (ref === null) return false;
    if (ref.repo === null) return store.accountCanAccess(whoName, null);
    return rowVisible(liveCeiling(), ref.repo) && store.accountCanAccess(whoName, ref.repo);
  }

  async function overview(ctx: HandlerContext): Promise<void> {
    const taskId = decodeSegment(OVERVIEW_PATH.exec(ctx.url.pathname)?.[1]);
    if (taskId === null || !canAccessTask(ctx.who.name, taskId)) {
      json(ctx.response, 404, { ok: false, error: "Task not found." });
      return;
    }
    const data = taskOverviewOf(store, taskId, {
      evidenceRoot: evidenceRoot ?? "",
      now: clock(),
      access: {
        principal: "operator",
        repos: liveCeiling().repos,
        includeUnplaced: true,
        viewer: ctx.who.name,
      },
    });
    if (data === null) {
      json(ctx.response, 404, { ok: false, error: "Task not found." });
      return;
    }
    json(ctx.response, 200, { ok: true, ...data });
  }

  return {
    registrations: handlersOf("tasks", {
      "api.tasks.overview": ctx => overview(ctx),
      "engine.tasks.overview": ctx => overview(ctx),
    }),
  };
}
