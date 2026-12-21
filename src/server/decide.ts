/**
 * HTTP + Engine API handlers for "Swipe to decide" and the Needs-you tray:
 *   GET /engine/decide/deck
 *   GET /engine/chat/tray[?project=&thread=]   the same deck, read as the tray (chat-v2.md V2-B1: one Needs-you engine)
 *
 * Strictly read-only (zero writes, never mints approval nonces). Admits signed-in cookie and bearer callers
 * under the exact same project/account visibility as `/work/rows` and `/engine/roadmap`; the tray's chat-native asks are
 * then read under the same account's project access.
 */
import { parseThreadKey, threadKeyText } from "../chat-v2/keys.js";
import { removeTrayDraft, saveTrayDraft, trayOf } from "../chat-v2/tray.js";
import { checkEngineResponse } from "../contracts/engine-api.js";
import type { DecideDeckRead } from "../decide-deck-types.js";
import type { DecideDeckViewer } from "../decide-deck.js";
import { projectName } from "../project.js";
import type { ProjectAccess } from "../project-access.js";
import { admitRemoteTerminalRequest, isRemoteTerminalRequest, sendTerminalConnectionRefusal } from "../terminal-connection.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import {
  pauseTurbo, rememberTurboPause, saveTurboCriteria, setTurboMode, TURBO_SURFACES, TURBO_SURFACE_LABELS,
  turboAuditFeed, turboCriteria, turboMode, undoTurboApproval,
} from "../turbo-mode.js";
import { jsonBodyOf, respond, safeReturn } from "./http.js";
import { rereadBrowser } from "./live.js";
import { readWork } from "./work-read.js";
import { askInputs, workVisit } from "./work-visit.js";
import type { ServerRuntime } from "./runtime.js";

export function createDecideHandlers(runtime: ServerRuntime) {
  const { store } = runtime;

  /** The caller as the deck sees them, re-proved on this read; null after a refusal was sent. */
  function deckViewer(ctx: HandlerContext): DecideDeckViewer | null {
    const { request, response, who } = ctx;
    if (who.via === "cookie") {
      const current = rereadBrowser(runtime, request, who);
      if (current === null) {
        respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
        return null;
      }
      const restricted = runtime.restricted();
      return {
        name: current.name,
        role: current.role,
        via: "cookie",
        localOwner: who.authority === "local-owner",
        freshAt: null,
        passwordless: false,
        repos: runtime.admissionList(),
        includeUnscoped: !restricted && runtime.visible(null),
      };
    }
    const account = store.accountOf(who.name);
    const expectedRole = who.principal?.scope === "read" ? "viewer" : account?.role;
    if (account === null || account.revokedAt !== null || account.generation !== who.generation || expectedRole !== who.role) {
      respond(response, 403, "application/json", JSON.stringify({ error: "session" }));
      return null;
    }
    if (who.principal !== undefined && isRemoteTerminalRequest(request)) {
      const admitted = admitRemoteTerminalRequest(request, store, who.principal, runtime.clock);
      if (!admitted.ok) { sendTerminalConnectionRefusal(request, response, admitted.status, admitted.error); return null; }
    }
    const restricted = runtime.restricted();
    const tokenReadOnly = who.principal?.scope === "read";
    return {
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

  /** The `?project=` of a deck or tray read: one, visible, or null for every project; undefined after a refusal was sent. */
  function projectOf(ctx: HandlerContext): string | null | undefined {
    const projectParams = ctx.url.searchParams.getAll("project");
    if (projectParams.length > 1) {
      respond(ctx.response, 404, "application/json", JSON.stringify({ error: "project" }));
      return undefined;
    }
    const rawProject = projectParams[0]?.trim() || null;
    const project = rawProject !== null && rawProject !== "__all" ? rawProject : null;
    if (project !== null && !runtime.visible(project)) {
      respond(ctx.response, 404, "application/json", JSON.stringify({ error: "project" }));
      return undefined;
    }
    return project;
  }

  /** The tray's viewer, filtered exactly as the deck filters: the admission list, unscoped items and the console's visibility. */
  const trayViewer = (viewer: DecideDeckViewer, access: ProjectAccess) => ({
    name: viewer.name, role: viewer.role, access, repos: viewer.repos, includeUnscoped: viewer.includeUnscoped ?? viewer.repos === null, visible: runtime.visible,
  });

  /** The browser's approval preview for a plan, from the console's own task view (no nonce minted). */
  const planPreview = (ctx: HandlerContext) => ctx.who.via === "cookie"
    ? (taskId: string) => {
        const view = runtime.taskViewData(taskId, ctx.who, null, { mintNonce: false, approvalOnly: true });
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

  /** The deck job for this caller, as the console reads it. */
  const deckJob = (ctx: HandlerContext, viewer: DecideDeckViewer, project: string | null, cursor: string | null, now: Date) => ({
    kind: "deck" as const, evidenceRoot: runtime.evidenceRoot, project, cursor,
    projects: runtime.consoleProjects().map(path => ({ path, name: projectName(path) })),
    access: runtime.workAccess(), viewer, surface: "web" as const,
    asks: viewer.role === "approver" && ctx.who.via === "cookie" ? askInputs(runtime, viewer.name, project, now) : null,
  });

  /** The deck read now, in this process, for a write that checks against it (no reader, nothing kept). */
  function deckNow(ctx: HandlerContext, viewer: DecideDeckViewer, now: Date): DecideDeckRead {
    const job = deckJob(ctx, viewer, null, null, now);
    const preview = planPreview(ctx);
    let ready = readWork(store, now, job);
    if (ready.kind === "previews" && preview) ready = readWork(store, now, { ...job, previews: new Map(ready.plans.map(id => [id, preview(id)])) });
    if (ready.kind !== "deck") throw Error("Missing decision deck");
    return ready.deck;
  }

  /** Builds the deck for this caller as the console does, then hands it (and the clock it was built at) to `deliver`. */
  async function deckVisit(ctx: HandlerContext, viewer: DecideDeckViewer, project: string | null, cursor: string | null, deliver: (deck: DecideDeckRead, now: Date) => void): Promise<void> {
    const planAuthPreview = planPreview(ctx);
    let built: Date | null = null;
    await workVisit(runtime, ctx, now => {
      built = now;
      return deckJob(ctx, viewer, project, cursor, now);
    }, result => {
      if (result.kind !== "deck") throw Error("Missing decision deck");
      deliver(result.deck, built ?? ctx.now);
    }, planAuthPreview);
  }

  async function decideDeck(ctx: HandlerContext): Promise<void> {
    const viewer = deckViewer(ctx);
    if (viewer === null) return;
    const project = projectOf(ctx);
    if (project === undefined) return;
    const cursorParams = ctx.url.searchParams.getAll("cursor");
    const cursor = cursorParams.length === 1 ? (cursorParams[0]?.trim() || null) : null;
    await deckVisit(ctx, viewer, project, cursor, deck => {
      respond(ctx.response, 200, "application/json", JSON.stringify(checkEngineResponse("decideDeck", deck)));
    });
  }

  /** GET /engine/chat/tray: the deck as the tray reads it, plus the chat-native asks; `?thread=` narrows to one thread. */
  async function chatTray(ctx: HandlerContext): Promise<void> {
    const viewer = deckViewer(ctx);
    if (viewer === null) return;
    const project = projectOf(ctx);
    if (project === undefined) return;
    const threadParams = ctx.url.searchParams.getAll("thread");
    if (threadParams.length > 1 || [...ctx.url.searchParams.keys()].some(key => key !== "project" && key !== "thread")) {
      return respond(ctx.response, 400, "application/json", JSON.stringify({ error: "request" }));
    }
    const threadKey = threadParams.length === 1 ? parseThreadKey(threadParams[0]) : null;
    if (threadParams.length === 1 && threadKey === null) return respond(ctx.response, 400, "application/json", JSON.stringify({ error: "request" }));
    await deckVisit(ctx, viewer, project, null, (deck, now) => {
      const account = store.accountOf(viewer.name);
      // Re-proved after the deck was built: the chat-native asks are read under the account as it stands now.
      if (account === null || account.revokedAt !== null) return respond(ctx.response, 403, "application/json", JSON.stringify({ error: "session" }));
      const tray = trayOf({ store, now, deck, project, threadKey: threadKey === null ? null : threadKeyText(threadKey), viewer: trayViewer(viewer, account.projects) });
      respond(ctx.response, 200, "application/json", JSON.stringify(checkEngineResponse("chatTray", tray)));
    });
  }

  /** POST /engine/chat/tray/draft and /draft/remove: "Save & next" keeps a question's answer for later, never an approval's;
   * the saved need is checked against this person's tray as it stands now. There is no flush route: each saved answer
   * is sent on its own route by the client, one at a time (chat-v2.md M3). */
  const trayDraft = (act: "save" | "remove") => async (ctx: HandlerContext): Promise<void> => {
    const viewer = deckViewer(ctx);
    if (viewer === null) return;
    const said = (status: number, words: string) => respond(ctx.response, status, "application/json", JSON.stringify({ ok: false, said: words }));
    if (viewer.role !== "approver") return said(403, "Sign in as an approver to save an answer.");
    const raw = jsonBodyOf(ctx.posted);
    if (raw === null || !raw.ok) return said(400, "Send JSON: the item and your answer.");
    const keys = Object.keys(raw.data).sort().join(",");
    const need = raw.data["need"];
    if (typeof need !== "string" || need.length > 200 || (act === "save" ? keys !== "need,payload" : keys !== "need")) return said(400, act === "save" ? "Send JSON: the item and your answer." : "Send JSON: the item.");
    if (act === "remove") {
      removeTrayDraft(store, viewer.name, need);
      return respond(ctx.response, 200, "application/json", JSON.stringify({ ok: true }));
    }
    // Checked and written together: the tray as it stands now, in this process, then the row.
    const now = ctx.now;
    const account = store.accountOf(viewer.name);
    if (account === null || account.revokedAt !== null || account.role !== "approver") return said(403, "Sign in as an approver to save an answer.");
    const saved = store.transact(() => {
      const tray = trayOf({ store, now, deck: deckNow(ctx, viewer, now), project: null, viewer: trayViewer(viewer, account.projects) });
      return saveTrayDraft(store, tray, viewer.name, need, raw.data["payload"], now);
    });
    if (!saved.ok) return said(saved.status, saved.said);
    respond(ctx.response, 200, "application/json", JSON.stringify({ ok: true }));
  };

  /**
   * Turbo Mode from a person's browser: `op` is read, on, pause, criteria or undo. `on` and `criteria` need the password
   * typed now; pause and undo only narrow, so they are one tap. The answer is always the current state and feed.
   */
  async function turbo(ctx: HandlerContext): Promise<void> {
    const { who, posted, response, now } = ctx;
    const reply = (status: number, error: string | null) => {
      response.setHeader("Cache-Control", "no-store");
      const mode = turboMode(store);
      respond(response, status, "application/json", JSON.stringify({
        ok: error === null, ...(error === null ? {} : { error }), mode,
        criteria: turboCriteria(store),
        surfaces: TURBO_SURFACES.map(key => ({ key, label: TURBO_SURFACE_LABELS[key] })),
        projects: runtime.consoleProjects().filter(path => runtime.visible(path)).map(path => ({ path, name: projectName(path) })),
        feed: turboAuditFeed(store, 20),
        canChange: who.via === "cookie" && who.authority === "full" && who.role === "approver",
      }));
    };
    if (who.via !== "cookie") return reply(403, "Only a person signed in to the console uses Turbo Mode.");
    const op = posted.get("op") ?? "read";
    if (op === "read") return reply(200, null);
    if (who.authority !== "full") return reply(403, "Sign in with your password to change Turbo Mode.");
    const by = who.name;
    const proved = () => {
      const password = posted.get("password") ?? "";
      return password !== "" && runtime.authenticateCredential(who, password).ok;
    };
    let result: { ok: true } | { ok: false; error: string };
    if (op === "on") result = setTurboMode(store, { by, via: "cookie", mode: "turbo", passwordProved: proved() }, now);
    else if (op === "pause") {
      result = pauseTurbo(store, { by, via: "cookie" }, now);
      if (result.ok) for (const repo of new Set(turboCriteria(store).map(one => one.repo))) rememberTurboPause(store, repo, by, now);
    } else if (op === "criteria") {
      let criteria: unknown = null;
      if (posted.has("repo")) {
        // The pill's form posts one repo, surface and label per row; a row with no project or no label is dropped.
        const repos = posted.getAll("repo"), surfaces = posted.getAll("surface"), labels = posted.getAll("label");
        criteria = repos.map((repo, at) => ({ repo: repo.trim(), surface: surfaces[at] ?? "", label: (labels[at] ?? "").trim() }))
          .filter(one => one.repo !== "" && one.label !== "");
      } else try { criteria = JSON.parse(posted.get("criteria") ?? "[]"); } catch { criteria = null; }
      result = Array.isArray(criteria)
        ? saveTurboCriteria(store, { by, via: "cookie", criteria, passwordProved: proved() }, now)
        : { ok: false, error: "Send the criteria as a list." };
    } else if (op === "undo") {
      result = undoTurboApproval(store, { by, via: "cookie", approval: Number(posted.get("approval")) }, now);
    } else result = { ok: false, error: "Unknown Turbo Mode action." };
    // A plain form post from the server-drawn pill goes back to the page it came from.
    const back = posted.get("back");
    if (back !== null && !(ctx.request.headers.accept ?? "").includes("application/json")) {
      const safe = safeReturn(back);
      response.statusCode = 303;
      response.setHeader("Location", result.ok ? safe : `${safe}${safe.includes("?") ? "&" : "?"}turboProblem=${encodeURIComponent(result.error)}`);
      response.end();
      return;
    }
    return reply(result.ok ? 200 : 403, result.ok ? null : result.error);
  }

  return {
    registrations: [...handlersOf("tasks", { "engine.decide.deck": decideDeck, "engine.turbo": turbo }),
      ...handlersOf("chat", { "engine.chat.tray": chatTray, "engine.chat.tray-draft": trayDraft("save"), "engine.chat.tray-draft-remove": trayDraft("remove") })],
  };
}
