/**
 * HTTP + Engine API handlers for Standing Directions:
 *   GET    /api/directions         &  GET    /engine/directions
 *   POST   /api/directions         &  POST   /engine/directions
 *   PATCH  /api/directions/:id     &  PATCH  /engine/directions/:id
 *   DELETE /api/directions/:id     &  DELETE /engine/directions/:id
 */
import {
  addStandingDirection,
  listStandingDirections,
  removeStandingDirection,
  updateStandingDirection,
} from "../standing-directions.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import type { ServerRuntime } from "./runtime.js";

function json(response: HandlerContext["response"], status: number, body: unknown): void {
  respond(response, status, "application/json", JSON.stringify(body));
}

function directionIdFromPath(pathname: string, prefix: string): string {
  const raw = pathname.slice(prefix.length);
  return decodeURIComponent(raw);
}

function parseOptionalBool(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "off" || lower === "no") return false;
  return undefined;
}

export function createDirectionHandlers(runtime: ServerRuntime) {
  const { store, clock } = runtime;

  async function list(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    const scope = url.searchParams.get("scope") ?? undefined;
    const project = url.searchParams.get("project") ?? undefined;
    const enabledOnly = parseOptionalBool(url.searchParams.get("enabledOnly")) === true;
    const directions = listStandingDirections(store, {
      ...(scope !== undefined && scope.trim() !== "" ? { scope } : {}),
      ...(project !== undefined && project.trim() !== "" ? { project } : {}),
      ...(enabledOnly ? { enabledOnly: true } : {}),
    });
    json(response, 200, { directions });
  }

  async function add(ctx: HandlerContext): Promise<void> {
    const { posted, response } = ctx;
    const text = posted.get("text") ?? "";
    const scope = posted.get("scope") ?? undefined;
    const enabled = parseOptionalBool(posted.get("enabled"));
    const sourceRaw = posted.get("source");
    const source = sourceRaw === "lead" ? "lead" : "user";
    try {
      const direction = addStandingDirection(
        store,
        {
          text,
          ...(scope !== undefined ? { scope } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
          source,
        },
        clock(),
      );
      json(response, 201, { direction });
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : "Could not save standing direction." });
    }
  }

  async function update(ctx: HandlerContext, prefix: string): Promise<void> {
    const { url, posted, response } = ctx;
    const id = directionIdFromPath(url.pathname, prefix);
    const hasText = posted.has("text");
    const hasScope = posted.has("scope");
    const enabled = parseOptionalBool(posted.get("enabled"));
    if (!hasText && !hasScope && enabled === undefined) {
      json(response, 400, { error: "Provide at least one field to update (text, scope, or enabled)." });
      return;
    }
    try {
      const updated = updateStandingDirection(
        store,
        id,
        {
          ...(hasText ? { text: posted.get("text") ?? "" } : {}),
          ...(hasScope ? { scope: posted.get("scope") ?? "" } : {}),
          ...(enabled !== undefined ? { enabled } : {}),
        },
        clock(),
      );
      if (updated === null) {
        json(response, 404, { error: "Standing direction not found." });
        return;
      }
      json(response, 200, { direction: updated });
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : "Could not update standing direction." });
    }
  }

  async function remove(ctx: HandlerContext, prefix: string): Promise<void> {
    const { url, response } = ctx;
    const id = directionIdFromPath(url.pathname, prefix);
    let removed: boolean;
    try { removed = removeStandingDirection(store, id); }
    catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : "Could not remove standing direction." });
      return;
    }
    if (!removed) {
      json(response, 404, { error: "Standing direction not found." });
      return;
    }
    json(response, 200, { removed: true, id });
  }

  return {
    registrations: handlersOf("settings", {
      "api.directions.list": ctx => list(ctx),
      "api.directions.add": ctx => add(ctx),
      "api.directions.update": ctx => update(ctx, "/api/directions/"),
      "api.directions.remove": ctx => remove(ctx, "/api/directions/"),
      "engine.directions.list": ctx => list(ctx),
      "engine.directions.add": ctx => add(ctx),
      "engine.directions.update": ctx => update(ctx, "/engine/directions/"),
      "engine.directions.remove": ctx => remove(ctx, "/engine/directions/"),
    }),
  };
}
