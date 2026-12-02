/**
 * HTTP + Engine API handlers for Agent-to-Agent Handoffs:
 *   GET  /api/tasks/:id/handoff-preview     &  GET  /engine/tasks/:id/handoff-preview
 *   POST /api/tasks/:id/handoff             &  POST /engine/tasks/:id/handoff
 */
import { executeTaskHandoff, previewTaskHandoff } from "../agent-handoff.js";
import type { LiveBus } from "../live-bus.js";
import { rowVisible } from "../project.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import type { ServerRuntime } from "./runtime.js";

const PREVIEW_PATH = /^\/(?:api|engine)\/tasks\/([^/]+)\/handoff-preview$/;
const HANDOFF_PATH = /^\/(?:api|engine)\/tasks\/([^/]+)\/handoff$/;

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

export function createHandoffHandlers(runtime: ServerRuntime, deps: { bus?: LiveBus } = {}) {
  const { store, clock, liveCeiling, evidenceRoot } = runtime;

  function readyAgentsNow(): string[] {
    const detected = runtime.localAgents?.agents ?? [];
    const ready = detected
      .filter(one => one.state === "signed-in")
      .map(one => one.id);
    if (ready.length > 0) return [...new Set(ready)];
    const states = runtime.localSignIn?.states;
    const fallback: string[] = [];
    if (states?.claude === "connected") fallback.push("claude");
    if (states?.codex === "connected") fallback.push("codex");
    return fallback.length > 0 ? fallback : ["claude", "codex", "gemini", "pi", "openrouter", "grok"];
  }

  function canAccessTask(whoName: string, taskId: string): boolean {
    const ref = store.lookupRef(taskId);
    if (ref === null) return false;
    if (ref.repo === null) return store.accountCanAccess(whoName, null);
    return rowVisible(liveCeiling(), ref.repo) && store.accountCanAccess(whoName, ref.repo);
  }

  async function preview(ctx: HandlerContext): Promise<void> {
    const taskId = decodeSegment(PREVIEW_PATH.exec(ctx.url.pathname)?.[1]);
    if (taskId === null || !canAccessTask(ctx.who.name, taskId)) {
      json(ctx.response, 404, { ok: false, error: "Task not found." });
      return;
    }
    const summary = previewTaskHandoff(store, taskId, {
      ...(evidenceRoot !== undefined ? { evidenceRoot } : {}),
      now: clock(),
      readyAgents: readyAgentsNow(),
    });
    if (summary === null) {
      json(ctx.response, 404, { ok: false, error: "Task not found." });
      return;
    }
    json(ctx.response, 200, { ok: true, ...summary });
  }

  async function handoff(ctx: HandlerContext): Promise<void> {
    if (store.isDemo()) {
      json(ctx.response, 403, { ok: false, error: "Handoffs are unavailable in demo mode." });
      return;
    }
    const taskId = decodeSegment(HANDOFF_PATH.exec(ctx.url.pathname)?.[1]);
    if (taskId === null || !canAccessTask(ctx.who.name, taskId)) {
      json(ctx.response, 404, { ok: false, error: "Task not found." });
      return;
    }
    const toAgent = ctx.posted.get("toAgent") ?? ctx.posted.get("agent") ?? "";
    const toModelRaw = ctx.posted.get("toModel") ?? ctx.posted.get("model");
    const note = ctx.posted.get("note") ?? "";
    if (toAgent.trim() === "") {
      json(ctx.response, 400, { ok: false, error: "Choose a target agent (toAgent)." });
      return;
    }
    const res = executeTaskHandoff(store, {
      taskId,
      toAgent,
      ...(toModelRaw !== null ? { toModel: toModelRaw } : {}),
      note,
      by: ctx.who.name,
      ...(evidenceRoot !== undefined ? { evidenceRoot } : {}),
      now: clock(),
      readyAgents: readyAgentsNow(),
    });
    if (!res.ok) {
      json(ctx.response, res.status, { ok: false, reason: res.reason, error: res.error });
      return;
    }
    deps.bus?.publish({ revision: `handoff:${taskId}:${Date.now()}` });
    json(ctx.response, 200, {
      ok: true,
      taskId: res.taskId,
      fromAgent: res.fromAgent,
      toAgent: res.toAgent,
      toModel: res.toModel,
      branch: res.branch,
      headSha: res.headSha,
      relayChain: res.relayChain,
      packetSummary: res.packetSummary,
    });
  }

  return {
    registrations: handlersOf("tasks", {
      "api.tasks.handoff-preview": ctx => preview(ctx),
      "engine.tasks.handoff-preview": ctx => preview(ctx),
      "api.tasks.handoff": ctx => handoff(ctx),
      "engine.tasks.handoff": ctx => handoff(ctx),
    }),
  };
}
