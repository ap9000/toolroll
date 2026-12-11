/**
 * HTTP + Engine API handler for "Swipe to decide":
 *   GET /engine/decide/deck
 *
 * Strictly read-only (zero writes, never mints approval nonces). Admits signed-in cookie and bearer callers
 * under the exact same project/account visibility as `/work/rows` and `/engine/roadmap`.
 */
import { checkEngineResponse } from "../contracts/engine-api.js";
import { buildDecideDeck, type DecideDeckViewer } from "../decide-deck.js";
import { builderReadyFor, firstRunBuilderRepo } from "../dispatch.js";
import { withBuilderStep } from "../first-run.js";
import { projectName } from "../project.js";
import { consentDoorOf } from "../task-projection.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest, sendTerminalConnectionRefusal } from "../terminal-connection.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { blockedProjectAsks, flowAsks, harnessProblemAsks, NO_HOME_ASKS, releaseAsks, setupAsks } from "./home-asks.js";
import { respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";

export function createDecideHandlers(runtime: ServerRuntime) {
  const { store } = runtime;

  async function decideDeck(ctx: HandlerContext): Promise<void> {
    const { request, response, url, who, now } = ctx;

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

    const consoleProjects = runtime.consoleProjects();
    const projects = consoleProjects.map(path => ({ path, name: projectName(path) }));
    const access = runtime.workAccess();
    const approver = viewer.role === "approver" && who.via === "cookie";
    const asks = approver
      ? {
          ...releaseAsks(store, now, access, project, true),
          flows: flowAsks(store, consoleProjects, { name: viewer.name, approver: true }, project),
          setup: runtime.restricted()
            ? []
            : setupAsks(
                withBuilderStep(
                  runtime.firstRunStepsNow(now),
                  builderReadyFor(store, firstRunBuilderRepo(store, project, runtime.visible, runtime.managedRepos()), now),
                ),
                true,
              ),
          projects: blockedProjectAsks(store, project, !runtime.restricted(), runtime.blockedProjectVisible),
          harnessProblems: harnessProblemAsks(store, project, true, repo => store.accountCanAccess(viewer.name, repo), store.accountOf(viewer.name)?.projects === null, now),
        }
      : NO_HOME_ASKS;

    const closedDoor = (taskId: string) => {
      const scope = store.getScope(taskId);
      const door = consentDoorOf(scope, runtime.routeViewOf(taskId, store.lookupRef(taskId), scope, now, who));
      return door.open ? null : door;
    };

    const planAuthPreview = who.via === "cookie"
      ? (taskId: string) => {
          const view = runtime.taskViewData(taskId, who, null, { mintNonce: false });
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

    const payload = buildDecideDeck({
      store,
      now,
      evidenceRoot: runtime.evidenceRoot,
      project,
      projects,
      viewer,
      surface: "web",
      asks,
      closedDoor,
      ...(cursor !== null ? { cursor } : {}),
      ...(planAuthPreview === undefined ? {} : { planAuthPreview }),
    });

    // Re-check remote bearer standing before emitting bytes.
    if (who.via === "bearer" && who.principal !== undefined && isRemoteTerminalRequest(request)) {
      const after = admitRemoteTerminalRequest(request, store, who.principal, runtime.clock);
      if (!after.ok) return sendTerminalConnectionRefusal(request, response, after.status, after.error);
    }

    return respond(response, 200, "application/json", JSON.stringify(checkEngineResponse("decideDeck", payload)));
  }

  return {
    registrations: handlersOf("tasks", {
      "engine.decide.deck": decideDeck,
    }),
  };
}
