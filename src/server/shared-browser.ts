/**
 * HTTP + Engine API handlers for the Shared Human + Agent Browser (`browser.v1`, ADR 0007):
 *   GET  /api/browser/state        &  GET  /engine/browser/state
 *   GET  /api/browser/frame        &  GET  /engine/browser/frame
 *   POST /api/browser/open         &  POST /engine/browser/open
 *   POST /api/browser/takeover     &  POST /engine/browser/takeover
 *   GET  /api/browser/credentials  &  GET  /engine/browser/credentials
 *   POST /api/browser/fill         &  POST /engine/browser/fill
 *   POST /api/browser/close        &  POST /engine/browser/close
 *
 * Security invariants:
 * - Reuses the exact in-process `BrowserControlManager` and `CredentialBroker` (domainMatchesOrigin + isolated-world
 *   focused-field injection).
 * - NEVER returns raw passwords, usernames, or OTP values in any HTTP response or audit detail.
 * - Re-verifies active approver standing (and local-owner act on local sessions) before mutations and right before
 *   1Password writes into the page.
 * - Enforces scheme + cloud-metadata SSRF checks on navigation URLs and `X-Content-Type-Options: nosniff` on all frames.
 */
import type { BrowserControlManager, BrowserHumanInput, BrowserSessionSummary } from "../browser-control.js";
import type { CredentialBroker, CredentialField } from "../credential-broker.js";
import { localActNow } from "../local-owner.js";
import type { HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { respond, SAFETY } from "./http.js";
import type { ServerRuntime } from "./runtime.js";

export interface SharedBrowserDeps {
  manager: BrowserControlManager;
  broker: CredentialBroker;
  onMutated?: () => void;
}

const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata"]);

function json(response: HandlerContext["response"], status: number, body: unknown): void {
  respond(response, status, "application/json", JSON.stringify(body));
}

function errorCodeOf(err: unknown): string {
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return "error";
}

function statusForCode(code: string): number {
  switch (code) {
    case "invalid_params":
      return 400;
    case "standing_revoked":
    case "origin_blocked":
    case "origin_mismatch":
    case "not_allowed":
      return 403;
    case "not_found":
      return 404;
    case "takeover_required":
    case "takeover_active":
    case "field_mismatch":
      return 409;
    case "unavailable":
      return 503;
    default:
      return 400;
  }
}

function sendBrowserError(response: HandlerContext["response"], err: unknown): void {
  const code = errorCodeOf(err);
  const message = err instanceof Error ? err.message : "Shared browser operation failed.";
  json(response, statusForCode(code), { error: message, code });
}

/**
 * Validates navigation URLs before reaching Chrome: allows only http://, https://, or about:blank, and rejects
 * link-local / cloud metadata / unspecified addresses (SSRF guard).
 */
export function validateBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw Object.assign(new Error("URL is required."), { code: "invalid_params" });
  if (trimmed.length > 2_000) throw Object.assign(new Error("URL is too long."), { code: "invalid_params" });
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw Object.assign(new Error("That isn't a valid URL."), { code: "invalid_params" });
  }
  if (parsed.href === "about:blank") return parsed.href;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw Object.assign(new Error("Only http:// and https:// pages are allowed."), { code: "invalid_params" });
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (
    METADATA_HOSTS.has(host) ||
    unbracketed === "0.0.0.0" ||
    unbracketed === "::" ||
    unbracketed.startsWith("169.254.") ||
    unbracketed.startsWith("fe80:") ||
    unbracketed.startsWith("::ffff:169.254.") ||
    unbracketed === "::ffff:0.0.0.0"
  ) {
    throw Object.assign(new Error("Navigation to link-local or metadata addresses is not allowed."), { code: "origin_blocked" });
  }
  return parsed.href;
}

function parseOptionalBool(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") return true;
  if (lower === "false" || lower === "0" || lower === "no" || lower === "off") return false;
  return undefined;
}

function parseOptionalNumber(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function parseHumanInput(posted: URLSearchParams): BrowserHumanInput | null {
  const rawKind = posted.get("kind")?.trim();
  if (!rawKind) return null;
  const kind = rawKind === "click" ? "tap" : rawKind === "type" ? "text" : rawKind;
  switch (kind) {
    case "tap": {
      const x = parseOptionalNumber(posted.get("x"));
      const y = parseOptionalNumber(posted.get("y"));
      if (x === undefined || y === undefined) {
        throw Object.assign(new Error("tap requires finite x and y in 0..1."), { code: "invalid_params" });
      }
      return { kind: "tap", x, y };
    }
    case "scroll": {
      const x = parseOptionalNumber(posted.get("x")) ?? 0.5;
      const y = parseOptionalNumber(posted.get("y")) ?? 0.5;
      const deltaY = parseOptionalNumber(posted.get("deltaY"));
      if (deltaY === undefined) {
        throw Object.assign(new Error("scroll requires finite deltaY."), { code: "invalid_params" });
      }
      return { kind: "scroll", x, y, deltaY };
    }
    case "text": {
      const text = posted.get("text") ?? "";
      if (text.length === 0 || text.length > 4_000) {
        throw Object.assign(new Error("text must be 1..4000 characters."), { code: "invalid_params" });
      }
      return { kind: "text", text, secure: parseOptionalBool(posted.get("secure")) === true };
    }
    case "key": {
      const key = posted.get("key") ?? "";
      if (!/^[A-Za-z0-9]{1,20}$/.test(key)) {
        throw Object.assign(new Error("key must be a valid key name."), { code: "invalid_params" });
      }
      return { kind: "key", key };
    }
    case "navigate": {
      const url = validateBrowserUrl(posted.get("url") ?? "");
      return { kind: "navigate", url };
    }
    case "back":
    case "forward":
    case "reload":
      return { kind };
    default:
      throw Object.assign(new Error("Unknown browser input kind."), { code: "invalid_params" });
  }
}

export function createSharedBrowserHandlers(runtime: ServerRuntime, deps: SharedBrowserDeps) {
  const { store, clock } = runtime;
  const { manager, broker, onMutated } = deps;

  function activeSessions(): BrowserSessionSummary[] {
    return manager
      .listProfiles("human")
      .map(p => p.activeSession)
      .filter((s): s is BrowserSessionSummary => s !== null);
  }

  function resolveSession(requestedSession: string | null, requestedProfile?: string | null): BrowserSessionSummary | null {
    const sessions = activeSessions();
    if (requestedSession && requestedSession.trim() !== "") {
      return sessions.find(s => s.id === requestedSession.trim()) ?? null;
    }
    if (requestedProfile && requestedProfile.trim() !== "") {
      const slug = requestedProfile.trim().toLowerCase();
      return sessions.find(s => s.profile === slug) ?? null;
    }
    return sessions[0] ?? null;
  }

  function proveStanding(ctx: HandlerContext, write: boolean): void {
    const account = store.accountOf(ctx.who.name);
    if (account === null || account.revokedAt !== null || account.role !== "approver") {
      throw Object.assign(new Error("Approver standing is required for shared browser control."), { code: "standing_revoked" });
    }
    if (write && ctx.who.via === "cookie" && ctx.who.authority === "local-owner") {
      if (localActNow(store, "shared-browser") === null) {
        throw Object.assign(new Error("Local sign-in no longer stands for shared browser control."), { code: "standing_revoked" });
      }
    }
  }

  async function state(ctx: HandlerContext, framePrefix: "/api/browser" | "/engine/browser"): Promise<void> {
    try {
      proveStanding(ctx, false);
      const profiles = manager.listProfiles("human");
      const sessionParam = ctx.url.searchParams.get("session");
      const profileParam = ctx.url.searchParams.get("profile");
      const active = resolveSession(sessionParam, profileParam);
      json(ctx.response, 200, {
        profiles,
        activeSession: active,
        takeoverOwner: active === null ? null : active.takeover ? "human" : "agent",
        onePasswordAvailable: broker.isAvailable(),
        latestFrame: active === null
          ? null
          : {
              url: `${framePrefix}/frame?session=${encodeURIComponent(active.id)}`,
              mime: "image/jpeg",
              width: active.width,
              height: active.height,
              updatedAt: active.updatedAt,
            },
      });
    } catch (err) {
      sendBrowserError(ctx.response, err);
    }
  }

  async function frame(ctx: HandlerContext): Promise<void> {
    try {
      proveStanding(ctx, false);
      const sessionParam = ctx.url.searchParams.get("session");
      const profileParam = ctx.url.searchParams.get("profile");
      const active = resolveSession(sessionParam, profileParam);
      if (active === null) {
        json(ctx.response, 404, { error: "No active shared browser session.", code: "not_found" });
        return;
      }
      const quality = parseOptionalNumber(ctx.url.searchParams.get("quality")) ?? 68;
      const captured = await manager.frame(active.id, quality, "human");
      const bytes = Buffer.from(captured.data, "base64");
      ctx.response.writeHead(200, {
        ...SAFETY,
        "Content-Type": captured.mime,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Content-Length": String(bytes.byteLength),
        "X-Browser-Session": captured.id,
        "X-Browser-Width": String(captured.width),
        "X-Browser-Height": String(captured.height),
        "X-Browser-Takeover": captured.takeover ? "1" : "0",
      });
      ctx.response.end(bytes);
    } catch (err) {
      sendBrowserError(ctx.response, err);
    }
  }

  async function open(ctx: HandlerContext): Promise<void> {
    try {
      proveStanding(ctx, true);
      const profileRaw = ctx.posted.get("profile")?.trim().toLowerCase();
      const profile = profileRaw && profileRaw.length > 0 ? profileRaw : "default";
      const urlRaw = ctx.posted.get("url")?.trim();
      const validatedUrl = urlRaw && urlRaw.length > 0 ? validateBrowserUrl(urlRaw) : undefined;
      const wantTakeover = parseOptionalBool(ctx.posted.get("takeover")) === true;

      const existing = activeSessions().find(s => s.profile === profile) ?? null;
      if (existing !== null && wantTakeover && !existing.takeover) {
        manager.setTakeover(existing.id, true, "Human opened URL");
      }
      const session = await manager.openSession(
        { profile, ...(validatedUrl !== undefined ? { url: validatedUrl } : {}) },
        "human",
      );
      if (existing === null && wantTakeover && !session.takeover) {
        const taken = manager.setTakeover(session.id, true, "Human took over");
        onMutated?.();
        json(ctx.response, 200, { session: taken });
        return;
      }
      onMutated?.();
      json(ctx.response, 200, { session });
    } catch (err) {
      sendBrowserError(ctx.response, err);
    }
  }

  async function takeover(ctx: HandlerContext): Promise<void> {
    try {
      proveStanding(ctx, true);
      const requestedSession = ctx.posted.get("session");
      const requestedProfile = ctx.posted.get("profile");
      const resolved = resolveSession(requestedSession, requestedProfile);
      if (resolved === null) {
        json(ctx.response, 404, { error: "No active shared browser session.", code: "not_found" });
        return;
      }
      const activeFlag = parseOptionalBool(ctx.posted.get("active"));
      const reasonRaw = ctx.posted.get("reason")?.trim();
      const reason = reasonRaw && reasonRaw.length > 0 ? reasonRaw.slice(0, 120) : null;
      const input = parseHumanInput(ctx.posted);

      let session: BrowserSessionSummary = resolved;
      if (activeFlag !== undefined) {
        session = manager.setTakeover(resolved.id, activeFlag, reason);
      } else if (input === null) {
        session = manager.setTakeover(resolved.id, true, reason);
      }
      if (input !== null) {
        session = await manager.humanInput(resolved.id, input);
      }
      onMutated?.();
      json(ctx.response, 200, {
        session,
        takeoverOwner: session.takeover ? "human" : "agent",
      });
    } catch (err) {
      sendBrowserError(ctx.response, err);
    }
  }

  async function credentials(ctx: HandlerContext): Promise<void> {
    try {
      proveStanding(ctx, false);
      const sessionParam = ctx.url.searchParams.get("session");
      const profileParam = ctx.url.searchParams.get("profile");
      const active = resolveSession(sessionParam, profileParam);
      if (active === null) {
        json(ctx.response, 200, {
          sessionId: null,
          origin: "",
          available: broker.isAvailable(),
          items: [],
        });
        return;
      }
      const origin = await manager.verifiedOrigin(active.id, "human");
      const matched = origin ? await broker.listMatching(origin) : [];
      // Strictly project metadata fields only — NEVER serialize secrets.
      const items = matched.map(item => ({
        id: item.id,
        title: item.title,
        vault: item.vault,
        domains: item.domains,
        hasOtp: item.hasOtp,
      }));
      json(ctx.response, 200, {
        sessionId: active.id,
        origin,
        available: broker.isAvailable(),
        items,
      });
    } catch (err) {
      sendBrowserError(ctx.response, err);
    }
  }

  async function fill(ctx: HandlerContext): Promise<void> {
    try {
      proveStanding(ctx, true);
      const requestedSession = ctx.posted.get("session");
      const requestedProfile = ctx.posted.get("profile");
      const active = resolveSession(requestedSession, requestedProfile);
      if (active === null) {
        json(ctx.response, 404, { error: "No active shared browser session.", code: "not_found" });
        return;
      }
      const itemId = ctx.posted.get("itemId")?.trim() ?? "";
      const fieldRaw = ctx.posted.get("field")?.trim() ?? "";
      const field: CredentialField | null =
        fieldRaw === "username" || fieldRaw === "password" || fieldRaw === "otp" ? fieldRaw : null;
      if (!itemId || field === null) {
        json(ctx.response, 400, {
          error: "itemId and field (username|password|otp) are required.",
          code: "invalid_params",
        });
        return;
      }
      const res = await manager.fillCredential(active.id, itemId, field, broker, "human", () => proveStanding(ctx, true));
      store.recordAction({
        at: clock().toISOString(),
        actor: ctx.who.name,
        repo: null,
        taskId: null,
        runId: null,
        action: "1Password credential filled in shared browser",
        outcome: "filled",
        source: "work",
        detail: `${field} on ${res.origin}`,
      });
      onMutated?.();
      json(ctx.response, 200, { ok: true, filled: res.filled, origin: res.origin });
    } catch (err) {
      sendBrowserError(ctx.response, err);
    }
  }

  async function close(ctx: HandlerContext): Promise<void> {
    try {
      proveStanding(ctx, true);
      const closeAll = parseOptionalBool(ctx.posted.get("all")) === true;
      if (closeAll) {
        manager.closeAll();
        onMutated?.();
        json(ctx.response, 200, { closed: true, sessionId: null });
        return;
      }
      const requestedSession = ctx.posted.get("session");
      const requestedProfile = ctx.posted.get("profile");
      const active = resolveSession(requestedSession, requestedProfile);
      if (active === null) {
        json(ctx.response, 200, { closed: false, sessionId: null });
        return;
      }
      const closed = manager.closeSession(active.id);
      onMutated?.();
      json(ctx.response, 200, { closed, sessionId: active.id });
    } catch (err) {
      sendBrowserError(ctx.response, err);
    }
  }

  return {
    registrations: handlersOf("pages", {
      "api.browser.state": ctx => state(ctx, "/api/browser"),
      "api.browser.frame": ctx => frame(ctx),
      "api.browser.open": ctx => open(ctx),
      "api.browser.takeover": ctx => takeover(ctx),
      "api.browser.credentials": ctx => credentials(ctx),
      "api.browser.fill": ctx => fill(ctx),
      "api.browser.close": ctx => close(ctx),
      "engine.browser.state": ctx => state(ctx, "/engine/browser"),
      "engine.browser.frame": ctx => frame(ctx),
      "engine.browser.open": ctx => open(ctx),
      "engine.browser.takeover": ctx => takeover(ctx),
      "engine.browser.credentials": ctx => credentials(ctx),
      "engine.browser.fill": ctx => fill(ctx),
      "engine.browser.close": ctx => close(ctx),
    }),
  };
}

export interface SharedBrowserLeadRunner {
  status: () => { profiles: ReturnType<BrowserControlManager["listProfiles"]>; activeSession: BrowserSessionSummary | null; onePasswordAvailable: boolean };
  open: (opts: { profile?: string; url?: string }) => Promise<{ session: BrowserSessionSummary }>;
  screenshot: (sessionId?: string) => Promise<{
    session: BrowserSessionSummary;
    nodes: Array<{ ref: string; role: string; name: string; value: string | null; focused: boolean }>;
    viewerFramePath: string;
    notice: string;
  }>;
  requestHumanTakeover: (opts: { session?: string; reason?: string }) => { session: BrowserSessionSummary; takeover: true; message: string };
  close: (sessionId?: string) => { closed: boolean; sessionId: string | null };
}

/**
 * Agent-scoped Shared Browser runner for the deferred Lead `shared_browser` tool.
 * Enforces strict zero-leak guarantees:
 * - Never exposes raw credentials or allows the LLM to auto-fill 1Password.
 * - Uses `"agent"` viewer/actor everywhere so passwords/filled values stay masked and human takeover lock is respected.
 */
export function createSharedBrowserLeadRunner(deps: SharedBrowserDeps): SharedBrowserLeadRunner {
  const { manager, broker, onMutated } = deps;

  const findAgentSession = (requested?: string): BrowserSessionSummary | null => {
    const sessions = manager
      .listProfiles("agent")
      .map(p => p.activeSession)
      .filter((s): s is BrowserSessionSummary => s !== null);
    if (requested && requested.trim() !== "") {
      return sessions.find(s => s.id === requested.trim()) ?? null;
    }
    return sessions[0] ?? null;
  };

  return {
    status: () => {
      const profiles = manager.listProfiles("agent");
      const activeSession = profiles.map(p => p.activeSession).find((s): s is BrowserSessionSummary => s !== null) ?? null;
      return {
        profiles,
        activeSession,
        onePasswordAvailable: broker.isAvailable(),
      };
    },
    open: async opts => {
      const validatedUrl = opts.url ? validateBrowserUrl(opts.url) : undefined;
      const session = await manager.openSession(
        {
          ...(opts.profile ? { profile: opts.profile } : {}),
          ...(validatedUrl ? { url: validatedUrl } : {}),
        },
        "agent",
      );
      onMutated?.();
      return { session };
    },
    screenshot: async sessionId => {
      const active = findAgentSession(sessionId);
      if (active === null) {
        throw Object.assign(new Error("No active shared browser session. Open a URL first."), { code: "not_found" });
      }
      const snap = await manager.snapshot(active.id, "agent");
      return {
        session: snap.session,
        nodes: snap.nodes,
        viewerFramePath: `/api/browser/frame?session=${encodeURIComponent(snap.session.id)}`,
        notice: "Accessibility snapshot captured with secrets masked. The operator can view the live visual frame in Mac (⌘⇧B), Web Shared Browser, or iPhone.",
      };
    },
    requestHumanTakeover: opts => {
      const active = findAgentSession(opts.session);
      if (active === null) {
        throw Object.assign(new Error("No active shared browser session to hand over. Open a URL first."), { code: "not_found" });
      }
      const reason = opts.reason?.trim().slice(0, 120) || "Human takeover requested for login or 2FA";
      manager.setTakeover(active.id, true, reason);
      onMutated?.();
      const redacted = findAgentSession(active.id) ?? active;
      return {
        session: redacted,
        takeover: true,
        message: "Human takeover flagged. The operator can take over and fill credentials via 1Password from Mac (⌘⇧B), Web Shared Browser, or iPhone, then hand back to the agent.",
      };
    },
    close: sessionId => {
      const active = findAgentSession(sessionId);
      if (active === null) return { closed: false, sessionId: null };
      if (active.takeover) {
        throw Object.assign(new Error("A person currently has takeover control of this browser session. Wait until they hand it back."), { code: "takeover_active" });
      }
      const closed = manager.closeSession(active.id);
      onMutated?.();
      return { closed, sessionId: active.id };
    },
  };
}
