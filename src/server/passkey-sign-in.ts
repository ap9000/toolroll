/**
 * Passkeys on the sign-in page and in Settings → Passkeys: the HTTP side only. Every rule about a key lives in
 * web-login-passkeys.ts; what is here is where the request came from, who is asking, and what the answer looks like.
 */
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PasskeysViewData } from "../browser/views/settings-types.js";
import type { WebAuthnAssertionPayload } from "../companion/webauthn.js";
import { CONSOLE_FORMS, readForm, type FormView } from "../contracts/console-api.js";
import { transportOf } from "../public-access.js";
import { SourceAdmission } from "../request-budget.js";
import { proveAccountNow, typedPasswordNow } from "../scope.js";
import { deviceWords } from "../settings-data.js";
import { finishEnrollment, finishSignIn, liveLoginPasskeys, loginAddressOf, mayUseLoginPasskey, removeLoginPasskey, renameLoginPasskey, startEnrollment, startSignIn, WEB_LOGIN_CHALLENGE_MS,
  WEB_LOGIN_KEYS_MAX, type EnrollingSession, type EnrollRefusal, type LoginAddress } from "../web-login-passkeys.js";
import type { EdgeContext, HandlerContext } from "./handler-context.js";
import { handlersOf } from "./handler-registry.js";
import { form, loginReturn, redirect, respond, sayTo } from "./http.js";
import { rereadBrowser } from "./live.js";
import { settingsViewScreen } from "./one-time-secret.js";
import type { ServerRuntime } from "./runtime.js";
import { browserCaller, PersistentSessions, SESSION_COOKIE, type Who } from "./session.js";

/** A sign-in page asks once when it opens and once for a press of the button. */
const ASKS_PER_MINUTE = 30;
const PAGE = "/settings/passkeys";
export const PASSKEY_REFUSED = "That passkey didn't work here. Try again, or use your password.";

const REFUSALS: Record<EnrollRefusal | "invalid", string> = {
  password: "Enter your Toolroll password to add a passkey.",
  session: "Your sign-in changed. Reload the page and try again.",
  "not-allowed": "Your account doesn't sign in with a password, so it can't use a passkey here.",
  full: `You have ${WEB_LOGIN_KEYS_MAX} passkeys. Remove one first.`,
  invalid: "The passkey wasn't added. Try again.",
};

/** A post from this console's own page: the browser says same-origin, and any Origin it names is exactly this one.
 * Signed out there is no form token; a browser that says neither is refused. */
function fromOwnPage(request: IncomingMessage, address: LoginAddress): boolean {
  const site = request.headers["sec-fetch-site"], origin = request.headers.origin;
  if (site !== undefined && site !== "same-origin") return false;
  if (origin !== undefined && origin !== address.origin && !(origin === "null" && site === "same-origin")) return false;
  return site === "same-origin" || origin === address.origin;
}

export function createPasskeySignInHandlers(runtime: ServerRuntime) {
  const { store, sessions, clock, consoleOrigin, joinSourceOf, fromThisComputer, passwordAllowed, signInBudget, recordSignIn, arrival, cookieSecure, browserKeys, chromeFor, sendScreen } = runtime;
  const asks = new SourceAdmission({ perMinute: ASKS_PER_MINUTE }), answers = new SourceAdmission({ perMinute: ASKS_PER_MINUTE });
  /** Ties a sign-in's challenges to the browser that asked. Over https only this exact host can set it (`__Host-`). */
  const BROWSER_COOKIE = cookieSecure === "" ? "so-passkey" : "__Host-so-passkey";
  const browserOf = (request: IncomingMessage): string | null => new RegExp(`(?:^|;\\s*)${BROWSER_COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`).exec(request.headers.cookie ?? "")?.[1] ?? null;
  const json = (response: ServerResponse, status: number, value: unknown): void => respond(response, status, "application/json; charset=utf-8", JSON.stringify(value));

  /** Where this request may use a passkey, or null: decided from the console's own address and the proved transport. */
  function addressOf(request: IncomingMessage): LoginAddress | null {
    const transport = transportOf({ peer: request.socket.remoteAddress, joinSource: joinSourceOf(request), forwardedProto: request.headers["x-forwarded-proto"], forwarded: request.headers["forwarded"] });
    return loginAddressOf({ consoleOrigin: consoleOrigin(request.headers.host), https: transport.https, fromThisComputer: fromThisComputer(request) });
  }

  // ---- signing in

  async function options(ctx: EdgeContext): Promise<void> {
    const { request, response } = ctx, address = addressOf(request);
    request.resume();
    if (address === null || !fromOwnPage(request, address)) return json(response, 403, { error: PASSKEY_REFUSED });
    const source = joinSourceOf(request), admitted = asks.admit(source), wait = signInBudget.waitFor(source, Date.now());
    if (!admitted.ok || wait > 0) {
      response.setHeader("Retry-After", String(admitted.ok ? Math.ceil(wait / 1000) : "retryAfter" in admitted ? admitted.retryAfter : 60));
      return json(response, 429, { error: "Too many sign-in attempts. Try again in a few minutes." });
    }
    // One per browser, kept: two sign-in tabs, or a second ask, must not undo a passkey being answered.
    const browser = browserOf(request) ?? randomBytes(32).toString("base64url");
    const challenge = startSignIn(store, { browser, address, now: clock() });
    response.setHeader("Set-Cookie", `${BROWSER_COOKIE}=${browser}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${WEB_LOGIN_CHALLENGE_MS / 1000}${cookieSecure}`);
    return json(response, 200, { challenge, rpId: address.rpId });
  }

  async function signIn(ctx: EdgeContext): Promise<void> {
    const { request, response } = ctx;
    const body = readForm(await form(request), CONSOLE_FORMS.loginPasskey), returnTo = loginReturn(body.get("return"));
    const source = joinSourceOf(request), at = Date.now(), address = addressOf(request);
    const back = (): void => redirect(response, `/login?passkey=refused${returnTo === "/" ? "" : `&return=${encodeURIComponent(returnTo)}`}`);
    if (address === null || !fromOwnPage(request, address)) return back();
    // A flood is refused unrecorded, so it can't fill the audit trail.
    if (!answers.admit(source).ok) return back();
    // Already waiting: refused before anything is checked, and the wait isn't made longer.
    if (signInBudget.waitFor(source, at) > 0) { recordSignIn("unknown account", "sign-in refused", "too many tries", "passkey"); return back(); }
    const browser = browserOf(request), payload = assertionOf(body);
    const id = randomBytes(32).toString("hex"), keys: { keyEpoch: string | null; keyHash: string | null } = { keyEpoch: null, keyHash: null };
    const key = browserKeys.issue(keys, request);
    const opened = browser === null || payload === null ? null : finishSignIn(store, {
      browser, address, payload, passwordAllowed, now: clock(),
      session: { ...arrival(request), ...keys, idHash: PersistentSessions.hash(id), csrf: randomBytes(32).toString("hex"), createdAt: clock().getTime(), lastSeen: clock().getTime(), project: runtime.defaultProject, projectRevision: 1 },
    });
    if (opened === null) {
      signInBudget.failed(source, at);
      recordSignIn("unknown account", "sign-in refused", "passkey");
      return back();
    }
    recordSignIn(opened.account, "signed in", "passkey");
    const cookies = [`${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/${cookieSecure}`, `${BROWSER_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${cookieSecure}`];
    if (key !== null) return browserKeys.deliver(response, key, returnTo, cookies);
    response.setHeader("Set-Cookie", cookies);
    return redirect(response, returnTo);
  }

  // ---- Settings → Passkeys: a person's own, whoever they are

  async function passkeysPage(ctx: HandlerContext): Promise<void> {
    const { url, request, response, project } = ctx, who = browserCaller(ctx.who), address = addressOf(request);
    const data: PasskeysViewData = {
      offered: who.authority !== "full" || !mayUseLoginPasskey(store, who.name, passwordAllowed) ? "account" : address === null ? "address" : "yes",
      host: address?.rpId ?? null,
      suggested: deviceWords(request.headers["user-agent"] ?? null),
      keys: liveLoginPasskeys(store, who.name).map(one => ({ id: one.credentialId, label: one.label, host: new URL(one.origin).host, added: one.createdAt.slice(0, 10), used: one.lastUsedAt?.slice(0, 10) ?? null })),
    };
    return sendScreen(response, 200, settingsViewScreen("Passkeys", { kind: "settings-passkeys", data, said: url.searchParams.get("said"), problem: url.searchParams.get("problem") }, { chrome: chromeFor(project, "settings"), sensitive: true }));
  }

  const enrolling = (request: IncomingMessage, who: Who & { via: "cookie" }): EnrollingSession | null => {
    const sessionHash = sessions.hashOf(who.session);
    return who.authority !== "full" || sessionHash === null ? null : { account: who.name, generation: who.session.generation, sessionHash, stands: () => rereadBrowser(runtime, request, who) !== null };
  };
  /** The password typed into this very form: never a remembered one, Passwordless or a provider re-check. */
  const typedNow = (who: Who, body: FormView<"password">) => () => body.getAll("password").length === 1 && typedPasswordNow(proveAccountNow(store, who.name, body.get("password") ?? "", { credential: true }));

  async function addOptions(ctx: HandlerContext): Promise<void> {
    const { request, response } = ctx, who = browserCaller(ctx.who), address = addressOf(request), session = enrolling(request, who);
    if (address === null || session === null) return json(response, 403, { error: REFUSALS["not-allowed"] });
    const started = startEnrollment(store, { session, address, passwordTypedNow: typedNow(who, readForm(ctx.posted, CONSOLE_FORMS.passkeyOptions)), passwordAllowed, now: ctx.now });
    if (!started.ok) return json(response, started.reason === "full" ? 409 : 403, { error: REFUSALS[started.reason] });
    return json(response, 200, { challenge: started.challenge, rpId: address.rpId, userId: started.userHandle, userName: who.name, exclude: started.exclude });
  }

  async function add(ctx: HandlerContext): Promise<void> {
    const { request, response } = ctx, who = browserCaller(ctx.who), address = addressOf(request), session = enrolling(request, who);
    const body = readForm(ctx.posted, CONSOLE_FORMS.passkeyAdd);
    if (address === null || session === null) return json(response, 403, { error: REFUSALS["not-allowed"] });
    const added = finishEnrollment(store, { session, address, passwordAllowed, now: ctx.now, label: body.get("label") ?? "",
      payload: { credentialId: body.get("credentialId") ?? "", clientDataJSON: body.get("clientDataJSON") ?? "", attestationObject: body.get("attestationObject") ?? "" } });
    if (!added.ok) return json(response, added.reason === "invalid" ? 400 : 403, { error: REFUSALS[added.reason] });
    return json(response, 200, { href: `${PAGE}?said=${encodeURIComponent(`Added ${added.label}. You can sign in with it from now on.`)}` });
  }

  async function rename(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who), body = readForm(ctx.posted, CONSOLE_FORMS.passkeyRename), back = sayTo(ctx.response, PAGE);
    const done = renameLoginPasskey(store, who.name, body.get("credential") ?? "", body.get("label") ?? "");
    return done === "renamed" ? back("said", "Renamed.") : back("problem", done === "unnamed" ? "Give the passkey a name." : "That passkey is already gone.");
  }

  async function remove(ctx: HandlerContext): Promise<void> {
    const who = browserCaller(ctx.who), body = readForm(ctx.posted, CONSOLE_FORMS.passkeyRemove), back = sayTo(ctx.response, PAGE);
    const removed = removeLoginPasskey(store, { account: who.name, credentialId: body.get("credential") ?? "", passwordTypedNow: typedNow(who, body), now: ctx.now });
    if (!removed.ok) return back("problem", removed.reason === "gone" ? "That passkey is already gone." : "Enter your Toolroll password to remove a passkey.");
    const here = sessions.hashOf(who.session);
    for (const hash of removed.sessions) sessions.endByHash(hash);
    // Signed in with the one just removed: this browser is signed out too.
    return here !== null && removed.sessions.includes(here) ? redirect(ctx.response, "/login") : back("said", `Removed ${removed.label}.`);
  }

  return {
    addressOf,
    registrations: handlersOf("people", {
      "settings.passkeys": passkeysPage, "settings.passkeys-options": addOptions, "settings.passkeys-add": add, "settings.passkeys-rename": rename, "settings.passkeys-remove": remove,
    }, { "edge.login-passkey-options": options, "edge.login-passkey": signIn }),
  };
}

function assertionOf(body: FormView<"credentialId" | "clientDataJSON" | "authenticatorData" | "signature" | "userHandle">): WebAuthnAssertionPayload | null {
  const one = (name: "credentialId" | "clientDataJSON" | "authenticatorData" | "signature" | "userHandle"): string => body.getAll(name).length === 1 ? body.get(name) ?? "" : "";
  const payload = { credentialId: one("credentialId"), clientDataJSON: one("clientDataJSON"), authenticatorData: one("authenticatorData"), signature: one("signature"), userHandle: one("userHandle") };
  return Object.values(payload).every(value => /^[A-Za-z0-9_-]{1,12000}$/.test(value)) ? payload : null;
}
