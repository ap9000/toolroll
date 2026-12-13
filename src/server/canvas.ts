import type { CanvasCaptureManager } from "../canvas-capture.js";
import { CONSOLE_FORMS, readForm } from "../contracts/console-api.js";
import { localActNow, localOwnerStandsNow } from "../local-owner.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond } from "./http.js";
import { rereadBrowser } from "./live.js";
import type { ServerRuntime } from "./runtime.js";

/** The local Mac and web console can request the saved target. Neither route grants access. */
export function canvasHandlers(runtime: ServerRuntime, captures: CanvasCaptureManager) {
  const { store } = runtime;
  async function handle(ctx: HandlerContext, start: boolean) {
    const { who, posted, response, request } = ctx;
    const send = (code: number, result: unknown) => respond(response, code, "application/json", JSON.stringify(result));
    const body = readForm(posted, CONSOLE_FORMS.canvasCapture);
    const selected = (start ? body.get("repo") : ctx.url.searchParams.get("repo")) ?? "";
    const repo = runtime.consoleProjects().find(path => path === selected);
    const denied = "Sign in as an approver for this project to capture screens.";
    if (!repo || who.via !== "cookie" || who.role !== "approver" || store.isDemo()) return send(403, { error: denied });
    const local = start && who.authority === "local-owner" ? localActNow(store, "canvas-capture") : null;
    const check = () => {
      const current = rereadBrowser(runtime, request, who);
      if (current?.role !== "approver" || current.authority !== who.authority || !runtime.visible(repo)
        || !runtime.consoleProjects().includes(repo) || !store.accountCanAccess(who.name, repo) || store.isDemo()
        || (start && who.authority === "local-owner" && (!local || !localOwnerStandsNow(store, local)))) throw new Error(denied);
    };
    try {
      check();
      const digest = captures.digest(repo);
      if (!start) return send(200, { ...captures.status(repo, repo), digest });
      if ([...posted.keys()].some(key => !["repo", "digest", "fullResolution", "csrf", "toolroll-key"].includes(key))) {
        return send(400, { error: "Choose the capture target in Canvas on your Mac." });
      }
      if (!digest || body.get("digest") !== digest) return send(409, { error: "Capture settings changed. Check Canvas on your Mac." });
      const status = store.transact(() => {
        check();
        store.recordAction({
          at: runtime.clock().toISOString(), actor: who.name, repo, taskId: null, runId: null,
          action: "canvas capture requested", outcome: "requested", source: "work", detail: digest,
        });
        return captures.start({ projectId: repo, repo, target: "web", digest, fullResolution: body.get("fullResolution") === "1" }, check);
      });
      return send(200, { ...status, digest });
    } catch (error) {
      if (error instanceof Error && error.message === denied) return send(403, { error: denied });
      return send(409, { error: "Canvas couldn’t start this capture. Check the target and try again." });
    }
  }
  return handlersOf("pages", {
    "engine.canvas.status": ctx => handle(ctx, false),
    "engine.canvas.capture": ctx => handle(ctx, true),
  });
}
