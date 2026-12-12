/**
 * HTTP + Engine API handler for "Swipe to decide":
 *   GET /engine/decide/deck
 *
 * Strictly read-only (zero writes, never mints approval nonces). Admits signed-in cookie and bearer callers
 * under the exact same project/account visibility as `/work/rows` and `/engine/roadmap`.
 */
import { checkEngineResponse } from "../contracts/engine-api.js";
import type { DecideDeckViewer } from "../decide-deck.js";
import { projectName } from "../project.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest, sendTerminalConnectionRefusal } from "../terminal-connection.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import { askInputs, workVisit } from "./work-visit.js";
import type { ServerRuntime } from "./runtime.js";

export function createDecideHandlers(runtime: ServerRuntime) {
  const { store } = runtime;

  async function decideDeck(ctx: HandlerContext): Promise<void> {
    const { request, response, url, who } = ctx;

    // Re-verify caller standing on read.
    let viewer: DecideDeckViewer;
    if (who.via === "cookie") {
      const current = rereadBrowser(runtime, request, who);
      if (current === null) {
        return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
      }
      const restricted = runtime.restricted();
      viewer = {
        name: current.name,
        role: current.role,
        via: "cookie",
        localOwner: who.authority === "local-owner",
        freshAt: null,
        passwordless: false,
        repos: runtime.admissionList(),
        includeUnscoped: !restricted && runtime.visible(null),
      };
    } else {
      const account = store.accountOf(who.name);
      const expectedRole = who.principal?.scope === "read" ? "viewer" : account?.role;
      if (account === null || account.revokedAt !== null || account.generation !== who.generation || expectedRole !== who.role) {
        return respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
      }
      if (who.principal !== undefined && isRemoteTerminalRequest(request)) {
        const admitted = admitRemoteTerminalRequest(request, store, who.principal, runtime.clock);
        if (!admitted.ok) return sendTerminalConnectionRefusal(request, response, admitted.status, admitted.error);
      }
      const restricted = runtime.restricted();
      const tokenReadOnly = who.principal?.scope === "read";
      viewer = {
        name: who.name,
        role: account.role === "approver" && !tokenReadOnly ? "approver" : "viewer",
        via: "bearer",
        localOwner: false,
        freshAt: null,
        passwordless: false,
        repos: runtime.admissionList(),
        includeUnscoped: !restricted && runtime.visible(null),
      };
    }

    const projectParams = url.searchParams.getAll("project");
    if (projectParams.length > 1) {
      return respond(response, 404, "application/json", JSON.stringify({ error: "project" }));
    }
    const rawProject = projectParams[0]?.trim() || null;
    const project = rawProject !== null && rawProject !== "__all" ? rawProject : null;
    if (project !== null && !runtime.visible(project)) {
      return respond(response, 404, "application/json", JSON.stringify({ error: "project" }));
    }
    const cursorParams = url.searchParams.getAll("cursor");
    const cursor = cursorParams.length === 1 ? (cursorParams[0]?.trim() || null) : null;

    const planAuthPreview = who.via === "cookie"
      ? (taskId: string) => {
          const view = runtime.taskViewData(taskId, who, null, { mintNonce: false, approvalOnly: true });
          if (view === null) return null;
          const freshAt = view.approvalFresh != null ? Date.parse(view.approvalFresh) : null;
          return {
            freshAt: freshAt !== null && Number.isFinite(freshAt) ? freshAt : null,
            localEligible: view.approvalLocal == null ? null : view.approvalLocal.eligible,
            localMessage: view.approvalLocal != null && view.approvalLocal.eligible === false ? view.approvalLocal.message : null,
            formDigest: view.approvalDigest ?? null,
          };
        }
      : undefined;

    await workVisit(runtime, ctx, now => ({
      kind: "deck", evidenceRoot: runtime.evidenceRoot, project, cursor,
      projects: runtime.consoleProjects().map(path => ({ path, name: projectName(path) })),
      access: runtime.workAccess(), viewer, surface: "web",
      asks: viewer.role === "approver" && who.via === "cookie" ? askInputs(runtime, viewer.name, project, now) : null,
    }), result => {
      if (result.kind !== "deck") throw Error("Missing decision deck");
      respond(response, 200, "application/json", JSON.stringify(checkEngineResponse("decideDeck", result.deck)));
    }, planAuthPreview);
  }

  return {
    registrations: handlersOf("tasks", {
      "engine.decide.deck": decideDeck,
    }),
  };
}
