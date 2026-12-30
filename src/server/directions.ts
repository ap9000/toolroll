/**
 * HTTP + Engine API handlers for Standing Directions:
 *   GET    /api/directions         &  GET    /engine/directions
 *   POST   /api/directions         &  POST   /engine/directions
 *   PATCH  /api/directions/:id     &  PATCH  /engine/directions/:id
 *   DELETE /api/directions/:id     &  DELETE /engine/directions/:id
 */
import {
  addStandingDirection,
  directionDigest,
  directionProject,
  getStandingDirection,
  normalizeDirectionScope,
  DirectionChanged,
  DirectionNotTheirs,
  listStandingDirections,
  removeStandingDirection,
  updateStandingDirection,
  visibleDirectionProjects,
  waitingDirection,
  type StandingDirection,
} from "../standing-directions.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { requestContext } from "./request-context.js";
import { respond } from "./http.js";
import type { ServerRuntime } from "./runtime.js";

function json(response: HandlerContext["response"], status: number, body: unknown): void {
  respond(response, status, "application/json", JSON.stringify(body));
}

/** Only a signed-in person's browser or app writes as them: a token is a program, whoever's it is. */
const writer = (ctx: HandlerContext) => (ctx.who.via === "cookie" ? "person" : "program");
/** A direction as a client shows it. `digest` stands for exactly what it shows, and comes back as `saw` with a change. */
const shown = (one: StandingDirection) => ({ ...one, digest: directionDigest(one) });
const refused = (response: HandlerContext["response"], error: unknown, said: string): void =>
  json(response, error instanceof DirectionChanged ? 409 : error instanceof DirectionNotTheirs ? 403 : 400,
    { error: error instanceof Error ? error.message : said, ...(error instanceof DirectionChanged ? { direction: shown(error.current) } : {}) });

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

  function access(ctx: HandlerContext) {
    const limited = runtime.restricted();
    const paths = () => [...runtime.consoleProjects(), ...runtime.sidebarProjects().map(one => one.path)];
    const projects = [...new Set(paths())].filter(runtime.visible);
    let all: string[] | undefined;
    function savedProjects(row: StandingDirection) {
      if (row.scope === "global") return [];
      all ??= [...new Set([...projects, ...requestContext.exit(paths)])];
      return visibleDirectionProjects(row, projects, all);
    }
    function visible(row: StandingDirection) {
      if (waitingDirection(row) && row.account !== ctx.who.name &&
          (writer(ctx) !== "person" || !store.isInstanceOperator(ctx.who.name))) return false;
      return !limited || savedProjects(row).length > 0;
    }
    return { limited, projects, savedProjects, visible };
  }

  function change<T>(ctx: HandlerContext, id: string | null, apply: (scope: { scope?: string; exactScope?: true }) => T): T {
    return store.transact(() => {
      const current = id === null ? null : getStandingDirection(store, id);
      if (id !== null && !current) return apply({});
      const { limited, projects, savedProjects, visible } = access(ctx);
      if (current && !visible(current)) throw new DirectionNotTheirs("This direction is outside your access.");
      const posted = ctx.posted.get("scope");
      const rewriting = current && ctx.posted.has("text") && savedProjects(current).length > 1;
      if (current && posted === null) {
        if (rewriting) throw new DirectionNotTheirs("Choose one project for this direction.");
        if (limited && !current.exactScope && (ctx.posted.has("text") || parseOptionalBool(ctx.posted.get("enabled")))) {
          const matches = savedProjects(current);
          if (matches.length !== 1) throw new DirectionNotTheirs("Choose one project for this direction.");
          return apply({ scope: matches[0]!, exactScope: true });
        }
        return apply({});
      }
      const scope = normalizeDirectionScope(posted);
      const path = scope === "global" ? undefined : directionProject(scope, projects);
      if (path) return apply({ scope: path, exactScope: true });
      if (limited || rewriting) throw new DirectionNotTheirs("Choose a project you can access.");
      // A name that fits no project, or several, would be saved and never apply.
      if (scope !== "global" && !/[\\/]/.test(scope) && writer(ctx) === "program") throw new DirectionNotTheirs("Choose one project for this direction.");
      return scope !== "global" && /[\\/]/.test(scope) ? apply({ scope, exactScope: true }) : apply({ scope });
    });
  }

  async function list(ctx: HandlerContext): Promise<void> {
    const { url, response } = ctx;
    const scope = url.searchParams.get("scope") ?? undefined;
    const project = url.searchParams.get("project") ?? undefined;
    const enabledOnly = parseOptionalBool(url.searchParams.get("enabledOnly")) === true;
    const { limited, projects, visible } = access(ctx);
    const directions = listStandingDirections(store, {
      ...(scope !== undefined && scope.trim() !== "" ? { scope: directionProject(scope, projects) ?? scope } : {}),
      ...(project !== undefined && project.trim() !== "" ? { project: directionProject(project, projects) ?? project } : {}),
      ...(enabledOnly ? { enabledOnly: true } : {}),
    });
    const options = url.searchParams.get("options") === "1";
    json(response, 200, { directions: directions.filter(visible).map(shown),
      ...(options ? { scopes: limited ? projects : ["global", ...projects] } : {}) });
  }

  async function add(ctx: HandlerContext): Promise<void> {
    const { posted, response } = ctx;
    const text = posted.get("text") ?? "";
    const enabled = parseOptionalBool(posted.get("enabled"));
    try {
      const direction = change(ctx, null, scope => addStandingDirection(
        store,
        {
          text,
          ...scope,
          ...(enabled !== undefined ? { enabled } : {}),
          account: ctx.who.name,
          by: writer(ctx),
        },
        clock(),
      ));
      json(response, 201, { direction: shown(direction) });
    } catch (error) {
      refused(response, error, "Could not save standing direction.");
    }
  }

  async function update(ctx: HandlerContext, prefix: string): Promise<void> {
    const { url, posted, response } = ctx;
    const id = directionIdFromPath(url.pathname, prefix);
    const hasText = posted.has("text");
    const hasScope = posted.has("scope");
    const enabled = parseOptionalBool(posted.get("enabled")), keep = parseOptionalBool(posted.get("keep")) === true, saw = posted.get("saw");
    if (!hasText && !hasScope && !keep && enabled === undefined) {
      json(response, 400, { error: "Provide at least one field to update (text, scope, or enabled)." });
      return;
    }
    try {
      const updated = change(ctx, id, scope => updateStandingDirection(
        store,
        id,
        {
          ...(hasText ? { text: posted.get("text") ?? "" } : {}),
          ...scope,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(keep ? { keep: true as const } : {}),
          ...(saw !== null ? { saw } : {}),
        },
        writer(ctx),
        clock(),
      ));
      if (updated === null) {
        json(response, 404, { error: "Standing direction not found." });
        return;
      }
      json(response, 200, { direction: shown(updated) });
    } catch (error) {
      refused(response, error, "Could not update standing direction.");
    }
  }

  async function remove(ctx: HandlerContext, prefix: string): Promise<void> {
    const { url, response } = ctx;
    const id = directionIdFromPath(url.pathname, prefix);
    let removed: boolean;
    try { removed = change(ctx, id, () => removeStandingDirection(store, id, writer(ctx))); }
    catch (error) {
      refused(response, error, "Could not remove standing direction.");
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
