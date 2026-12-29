/**
 * One-click connections: services whose MCP servers let an app register
 * itself (OAuth dynamic client registration, with PKCE), so connecting one is
 * a sign-in and nothing else: no developer app to create, no key to paste.
 *
 * Connect finds the server's sign-in (its protected-resource metadata, or the
 * authorization server at its origin), registers Toolroll as a client
 * with this console's callback, and sends the person to the service to sign
 * in. The callback trades the code for tokens, which live in the tool's own
 * secrets (the OS keychain, or its file where there is none; never the
 * database, never a log), and the tool joins the project like any other:
 * tested, listed, and given to subagents under rules. The worker refreshes
 * tokens before they expire, and each run gets an access token of its own
 * (oauth-run-token.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import { basename } from "node:path";
import { LOCAL_APPS, addToolTo, catalogTool, localAppOf, projectToolsOf, readToolSecrets, secretsSetFor, renewingSignIn, RUN_SIGN_IN_WAIT_MS, SECRET_SAVE_MS, setToolSecretsAsync, signInNotice, testTool, testToolOf, type ToolTest, type ProjectTool, type ToolSpec } from "./project-tools.js";
import type { Store } from "./store.js";
import { envValue } from "./names.js";
import { readAuthorizationServer, readProtectedResource, readRegistration, readTokenResponse, type TokenResponse } from "./contracts/integration-metadata.js";
import { ACCESS, CLIENT, CLIENT_SECRET, EXPIRES, GRANTED, REFRESH, RESOURCE, REVOKE_URL, RenewalLate, TOKEN_URL, readScope, revokeAccessToken, scopeList, signInAddress, signedIn, mintsRunTokens, withinDeadline } from "./oauth-run-token.js";
import { SecretLockBusy, SecretStoreError } from "./tool-secret-store.js";

import { checkedState, connectionState, SIGN_IN_NEXT, type ConnectionState } from "./tool-connection.js";

export { readScope, scopeList };

/**
 * A one-click service. `reads` names what a research step may read there:
 * an action is read-only only when it is named by a reading verb (READING)
 * and every other word in its name is one of these.
 */
export type OneClick = { id: string; label: string; url: string; about: string; reads?: readonly string[];
  /** Send no scope: the server applies its own preset for this resource (PostHog's MCP preset). Naming scopes there
   * shows a 75-group permission grid instead, and the person can stop on it without ever coming back. */
  serverScopes?: true;
  /** Actions a research step may use by exact name, checked before the name rule: only while the connection's saved
   * grant is read-only (readOnlyGrant). PostHog's server lists one action, `exec`, that reads or writes as the grant allows. */
  readActions?: readonly string[] };

/**
 * Services that connect this way: their servers speak streamable HTTP and
 * advertise registering clients on the spot. Advertising isn't accepting:
 * Figma's server advertises it, but its registration answers 403 to any app
 * Figma hasn't approved, so Figma connects through its desktop app instead
 * (LOCAL_APPS). A service is listed only when its registration accepts
 * Toolroll; mcp-connect.test.ts replays each one's answer (no live calls).
 *
 * Signed in end to end, live: Mobbin. The rest register in replayed checks
 * only, until someone signs in to each for real.
 */
export const ONE_CLICK: readonly OneClick[] = [
  { id: "stripe", label: "Stripe", url: "https://mcp.stripe.com/", about: "Payments, customers, refunds and invoices." },
  { id: "notion", label: "Notion", url: "https://mcp.notion.com/mcp", about: "Pages and databases: search, read and write." },
  { id: "linear", label: "Linear", url: "https://mcp.linear.app/mcp", about: "Issues, projects and comments.",
    reads: ["issue", "project", "team", "comment", "label", "cycle", "document", "status", "statuses", "user"] },
  { id: "sentry", label: "Sentry", url: "https://mcp.sentry.dev/mcp", about: "Errors and issues, with their stack traces.",
    reads: ["organization", "project", "issue", "detail", "details", "event", "trace", "release", "tag", "attachment"] },
  { id: "atlassian", label: "Jira and Confluence", url: "https://mcp.atlassian.com/v1/mcp", about: "Jira issues and Confluence pages." },
  { id: "intercom", label: "Intercom", url: "https://mcp.intercom.com/mcp", about: "Customer conversations and contacts.",
    reads: ["conversation", "contact"] },
  { id: "attio", label: "Attio", url: "https://mcp.attio.com/mcp", about: "Your CRM: people, companies, deals and notes." },
  { id: "zapier", label: "Zapier", url: "https://mcp.zapier.com/api/mcp/mcp", about: "Thousands of apps, through the actions you choose in Zapier." },
  { id: "square", label: "Square", url: "https://mcp.squareup.com/mcp", about: "Payments, orders, customers and catalog." },
  { id: "paypal", label: "PayPal", url: "https://mcp.paypal.com/mcp", about: "Payments, invoices and disputes." },
  { id: "klaviyo", label: "Klaviyo", url: "https://mcp.klaviyo.com/mcp", about: "Email and SMS lists, campaigns and profiles." },
  { id: "webflow", label: "Webflow", url: "https://mcp.webflow.com/mcp", about: "Sites, pages and CMS items." },
  { id: "wix", label: "Wix", url: "https://mcp.wix.com/mcp", about: "Your Wix site, store and bookings." },
  { id: "canva", label: "Canva", url: "https://mcp.canva.com/mcp", about: "Designs: search, create and export." },
  { id: "vercel", label: "Vercel", url: "https://mcp.vercel.com/", about: "Projects, deployments and logs.",
    reads: ["team", "project", "deployment", "build", "runtime", "log", "logs", "vercel", "documentation"] },
  { id: "cloudflare", label: "Cloudflare", url: "https://mcp.cloudflare.com/mcp", about: "Workers, DNS and your Cloudflare account.",
    reads: ["account", "worker", "workers", "observability", "analytics", "log", "logs", "page", "pages", "project", "deployment"] },
  // Mobbin's sign-in is its Supabase auth server, on another origin: its protected-resource metadata names it.
  { id: "mobbin", label: "Mobbin", url: "https://api.mobbin.com/mcp", about: "Real app screens and flows to learn from.",
    reads: ["screen", "flow", "app", "site", "element", "pattern", "ui", "ios", "android", "web"] },
  { id: "posthog", label: "PostHog", url: "https://mcp.posthog.com/mcp", about: "Product analytics, funnels and events.", serverScopes: true, readActions: ["exec"],
    reads: ["insight", "run", "event", "definition", "property", "properties"] },
  { id: "betterstack", label: "Better Stack", url: "https://mcp.betterstack.com", about: "Uptime checks and incidents.",
    reads: ["uptime", "monitor", "incident", "availability", "response", "time"] },
];
const loopback = (value: string) => { try { const url = new URL(value); return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname); } catch { return false; } };
/**
 * The list, with one service standing in on this computer when the person
 * running Toolroll says so ("stripe|Stripe|http://127.0.0.1:5123/mcp"
 * in TOOLROLL_TEST_CONNECT): how the end-to-end check signs in for
 * real without a real account. Only a loopback address is taken.
 */
export function oneClickServices(environment: NodeJS.ProcessEnv = process.env): typeof ONE_CLICK {
  const [id = "", label = "", url = ""] = (envValue(environment, "TEST_CONNECT") ?? "").split("|");
  if (!/^[a-z0-9-]{1,40}$/.test(id) || label === "" || !loopback(url)) return ONE_CLICK;
  const known = ONE_CLICK.find(one => one.id === id);
  const standIn: OneClick = { id, label, url, about: known?.about ?? "A service on this computer.", ...(known?.reads === undefined ? {} : { reads: known.reads }), ...(known?.readActions === undefined ? {} : { readActions: known.readActions }) };
  return ONE_CLICK.some(one => one.id === id) ? ONE_CLICK.map(one => one.id === id ? standIn : one) : [...ONE_CLICK, standIn];
}
export const oneClickOf = (id: string) => oneClickServices().find(one => one.id === id) ?? null;

/** What to use when a service won't let Toolroll sign in by itself. */
const INSTEAD: Readonly<Record<string, string>> = { figma: "Connect Figma (desktop app) instead." };

/** An app on this computer that Connect adds without a sign-in (LOCAL_APPS): its tool, name and one line of how. */
export const localConnectOf = (id: string): { id: string; label: string; about: string } | null => {
  const app = LOCAL_APPS.find(one => one.tool === id), tool = catalogTool(id);
  return app === undefined || tool === null ? null : { id, label: tool.label, about: app.connect };
};

/**
 * Where each service stands in a project: connected, open to connect, or its name taken by a tool set up another way.
 * `local` connects with no sign-in. `research` says, for a connected service research can't use because of the access
 * it was granted, why (shown on its Tools entry beside Reconnect read-only).
 */
export function connectionsOf(store: Store, repo: string, home?: string): { id: string; label: string; about: string; state: ConnectionState | "open" | "taken"; local?: true; research?: string }[] {
  const tools = projectToolsOf(store, repo);
  const signIn = oneClickServices().map(service => {
    const had = tools.find(one => one.name === service.id);
    let names: string[] | undefined;
    if (had && signedIn(had.spec)) {
      try { names = secretsSetFor(repo, had.spec, home); } catch { names = []; }
    }
    const state = had === undefined ? "open" as const : had.spec.url === service.url && signedIn(had.spec)
      ? connectionState(had, names) ?? "not-connected" : "taken" as const;
    const withheld = state === "connected" && service.readActions !== undefined ? researchAccess(service, had!, grantOf(repo, service.id, home)).withheld : null;
    return { id: service.id, label: service.label, about: service.about, state, ...(withheld === null ? {} : { research: withheld.said }) };
  });
  const local = LOCAL_APPS.flatMap(app => {
    const one = localConnectOf(app.tool);
    if (one === null) return [];
    const had = tools.find(tool => tool.name === one.id);
    return [{ ...one, state: had === undefined ? "open" as const : localAppOf(had.spec) !== null ? checkedState(had.lastTest) : "taken" as const, local: true as const }];
  });
  return [...signIn, ...local].sort((a, b) => Number(b.state === "sign-in") - Number(a.state === "sign-in"));
}

/** The verbs that only read. An action named by anything else is withheld from research. */
const READING = new Set(["list", "get", "search", "find", "read", "query", "describe", "fetch", "view", "export-image"]);
/** Words that only qualify what is read ("insights-get-all", "get_by_id"). */
const QUALIFIERS = new Set(["all", "by", "id", "ids"]);

/**
 * Whether an action only reads: its name has a reading verb, and every other
 * word is a reading verb, a qualifier or something this service lets
 * research read. An allow-list: a word nobody listed withholds the action.
 */
export function readsOnly(action: string, subjects: readonly string[]): boolean {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(action)) return false;
  const words = action.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/).filter(word => word !== "")
    .join(" ").replace(/\bexport images?\b/g, "export-image").split(" ");
  const subject = (word: string) => subjects.includes(word) || subjects.includes(word.replace(/s$/, ""));
  return words.some(word => READING.has(word)) && words.every(word => READING.has(word) || QUALIFIERS.has(word) || subject(word));
}

/** Whether a saved grant only reads: it names at least one scope and every one is a read or identity scope. Unknown (null) never is. */
// A scope a server adds to every token without being asked, that grants no access to data. PostHog adds
// `introspection` (its ALWAYS_ALLOWED_SCOPES): it lets the token be checked, and has no write form. Never requested.
const GRANTED_ANYWAY = new Set(["introspection"]);
export const readOnlyGrant = (grant: readonly string[] | null): boolean =>
  grant !== null && grant.some(readScope) && grant.every(scope => readScope(scope) || GRANTED_ANYWAY.has(scope));
/** The scope a connected service's sign-in was granted, as saved beside its token; null when it was never proved. */
export function grantOf(repo: string, tool: string, home?: string): string[] | null {
  try { return scopeList(readToolSecrets(repo, tool, home)[GRANTED]); } catch { return null; }
}

/**
 * What research may use of one connected service: its exact `readActions` while the saved grant only reads, and
 * otherwise (as for every service) the actions whose names only read. A service with `readActions` that gives
 * research nothing says why, plainly, for the run and its Tools entry.
 */
function researchAccess(service: { label: string; reads?: readonly string[] | undefined; readActions?: readonly string[] | undefined }, tool: ProjectTool, grant: readonly string[] | null): { reads: string[]; withheld: { said: string; reason: string } | null } {
  const listed = tool.lastTest?.ok ? tool.lastTest.tools : [];
  const exact = service.readActions !== undefined && readOnlyGrant(grant) ? service.readActions : [];
  const reads = listed.filter(action => exact.includes(action) || (service.reads !== undefined && readsOnly(action, service.reads)));
  if (reads.length > 0 || service.readActions === undefined || listed.length === 0 || readOnlyGrant(grant)) return { reads, withheld: null };
  const why = grant === null ? `${service.label} didn't say what access it granted, so research runs can't use it`
    : `${service.label} is connected with write access, so research runs can't use it`;
  return { reads, withheld: { said: `${why}.`, reason: `${why}; reconnect read-only` } };
}

/**
 * What a research step may use of a project's connected services: each
 * signed-in service's read-only actions, as its last test listed them —
 * by server (`reads`, for Codex's `enabled_tools`) and named the way Claude
 * allows them (`mcp__<service>__<action>`). `local` is the loopback host of
 * each app on this computer it reads (its proxy lets only those through). A service not connected, without
 * read-only actions, or left out of this run (`launched`) gives nothing. `withheld` is why a service that can name
 * its research actions gave none (its grant, `granted`, writes or was never proved): the run says so.
 */
export type ResearchTools = { services: { id: string; label: string }[]; allowed: string[]; reads: Record<string, string[]>; local: string[]; withheld?: Record<string, string> };
export function researchToolsOf(tools: readonly ProjectTool[], launched: ReadonlySet<string> | null = null, granted: (tool: string) => readonly string[] | null = () => null): ResearchTools {
  const research: ResearchTools = { services: [], allowed: [], reads: {}, local: [] };
  // Signed-in services, then apps on this computer (each exactly as listed: its own address, no key).
  const readable = [
    ...oneClickServices().map(service => ({ id: service.id, label: service.label, reads: service.reads, readActions: service.readActions, is: (spec: ToolSpec) => spec.url === service.url && spec.bearer === ACCESS })),
    ...LOCAL_APPS.map(app => ({ id: app.tool, label: catalogTool(app.tool)?.label ?? app.tool, reads: app.reads, readActions: undefined, is: (spec: ToolSpec) => localAppOf(spec) === app })),
  ];
  for (const service of readable) {
    const tool = tools.find(one => one.name === service.id);
    if ((service.reads === undefined && service.readActions === undefined) || tool === undefined || !service.is(tool.spec) || (launched !== null && !launched.has(tool.name))) continue;
    const { reads, withheld } = researchAccess(service, tool, service.readActions === undefined ? null : granted(tool.name));
    if (withheld !== null) research.withheld = { ...research.withheld, [service.id]: withheld.reason };
    if (reads.length === 0) continue;
    research.services.push({ id: service.id, label: service.label });
    research.allowed.push(...reads.map(action => `mcp__${service.id}__${action}`));
    research.reads[service.id] = reads;
    if (localAppOf(tool.spec) !== null) research.local.push(new URL(tool.spec.url!).host);
  }
  return research;
}

/** Where a service sends the person back after they sign in. */
export const CONNECT_CALLBACK = "/settings/tools/connected";
const VISIT_MS = 15 * 60_000, RENEW_RETRY_MS = 5 * 60_000;
/** How long a connection waits for a renewal in flight: longer than a renewal turn's deadline (1.5 times a run's wait), so it always comes after. */
const CONNECT_WAIT_MS = Math.ceil(RUN_SIGN_IN_WAIT_MS * 1.5) + 5_000;


type Fetch = typeof fetch;
type Server = { authorize: string; token: string; register: string; scopes: string[]; resource: string | null; revoke: string | null };
/** The most scope text a sign-in address carries (addresses stay well under 8 KB). */
const SCOPE_PARAM_LIMIT = 6_000;
/** A sign-in on its way: what the callback needs to finish it (kept in the console's memory, 15 minutes). `kit` or `template` is the page it returns to. */
export type ConnectVisit = { service: string; repo: string; by: string; kit: string | null; template: string | null; verifier: string; clientId: string; clientSecret: string | null; token: string; resource: string; redirect: string; expires: number;
  /** The scope asked for, when one was: the grant when the token answer leaves `scope` out (RFC 6749 §5.1). */
  scope?: string | null;
  /** Where the service revokes a token, when its metadata said: a run's own token is revoked there when the run ends. */
  revoke?: string | null;
  /** The signer's account generation when the password was typed at Connect: a rotation or revocation since ends the visit. */
  generation?: number;
  /** From a kit: the one grant the password at Connect proved (its subagent, this tool, this project); nothing else. */
  grant?: { subagent: number; tool: string; repo: string } | null };

const json = async (fetcher: Fetch, url: string): Promise<Record<string, unknown> | null> => {
  try {
    const answer = await fetcher(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (!answer.ok) return null;
    const body = await answer.json() as unknown;
    return body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
};
const secure = (value: string) => { try { return new URL(value).protocol === "https:"; } catch { return false; } };

/** A server's sign-in: the resource metadata its 401 names (or the well-known one), then its authorization server's metadata. */
export async function discoverSignIn(mcpUrl: string, fetcher: Fetch = fetch): Promise<Server | null> {
  const mcp = new URL(mcpUrl);
  // Sign-in addresses are https, except a stand-in on this computer whose own sign-in is here too (OAuth's loopback exception).
  const https = (value: unknown): value is string => typeof value === "string" && (secure(value) || (loopback(mcpUrl) && loopback(value)));
  let pointer: string | null = null;
  try {
    const probe = await fetcher(mcpUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "toolroll", version: "1" } } }), signal: AbortSignal.timeout(10_000) });
    pointer = /resource_metadata="([^"]+)"/.exec(probe.headers.get("www-authenticate") ?? "")?.[1] ?? null;
    await probe.body?.cancel();
  } catch { pointer = null; }
  const found = (pointer !== null && https(pointer) ? await json(fetcher, pointer) : null)
    ?? await json(fetcher, `${mcp.origin}/.well-known/oauth-protected-resource${mcp.pathname === "/" ? "" : mcp.pathname}`)
    ?? await json(fetcher, `${mcp.origin}/.well-known/oauth-protected-resource`);
  const resource = found === null ? {} : readProtectedResource(found);
  const issuers = (resource.authorization_servers ?? []).filter(https);
  const issuer = new URL(issuers[0] ?? mcp.origin);
  const path = issuer.pathname === "/" ? "" : issuer.pathname.replace(/\/$/, "");
  const answered = await json(fetcher, `${issuer.origin}/.well-known/oauth-authorization-server${path}`)
    ?? await json(fetcher, `${issuer.origin}/.well-known/oauth-authorization-server`)
    ?? (path === "" ? null : await json(fetcher, `${issuer.origin}${path}/.well-known/openid-configuration`))
    ?? await json(fetcher, `${issuer.origin}/.well-known/openid-configuration`);
  if (answered === null) return null;
  const meta = readAuthorizationServer(answered);
  const { authorization_endpoint: authorize, token_endpoint: token, registration_endpoint: register } = meta;
  if (!https(authorize) || !https(token) || !https(register)) return null;
  if (!(meta.code_challenge_methods_supported ?? ["S256"]).includes("S256")) return null;
  // Ask for every scope the server lists for this resource: a token missing one the server itself requires is
  // refused after a successful sign-in (PostHog lists 155 and needs user:read, the 140th). Only well-formed scope
  // tokens, and at most what fits a sign-in address.
  const listed = resource.scopes_supported ?? [];
  const scopes: string[] = [];
  for (const one of listed) { if (scopes.join(" ").length + one.length + 1 > SCOPE_PARAM_LIMIT) break; scopes.push(one); }
  // A token is for the resource the server names (Stripe's has no trailing slash), when it names one.
  const named = resource.resource;
  return { authorize, token, register, scopes, resource: https(named) ? named : null, revoke: https(meta.revocation_endpoint) ? meta.revocation_endpoint : null };
}

/**
 * Start connecting a service: find its sign-in, register this console as a
 * client, and hand back the address to send the person to (and the visit the
 * callback finishes). The person's password was checked before this.
 */
export async function startConnect(input: { service: string; repo: string; by: string; origin: string; kit?: string | null; template?: string | null; readOnly?: boolean }, fetcher: Fetch, now: number): Promise<{ ok: true; go: string; state: string; visit: ConnectVisit } | { ok: false; said: string }> {
  const service = oneClickOf(input.service);
  if (service === null) return { ok: false, said: "Choose a service from the list." };
  const server = await discoverSignIn(service.url, fetcher);
  if (server === null) return { ok: false, said: `${service.label} didn't offer a sign-in just now. Try again in a minute.` };
  const redirect = `${input.origin}${CONNECT_CALLBACK}`;
  let clientId: string, clientSecret: string | null;
  try {
    const registered = await fetcher(server.register, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ client_name: "Toolroll", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }) });
    // Figma's answer (Oct 2026): it registers only apps it has approved. Said before reading a body that may not be JSON.
    if (registered.status === 401 || registered.status === 403) return { ok: false, said: `${service.label} doesn't let other apps sign in this way yet.${INSTEAD[service.id] === undefined ? "" : ` ${INSTEAD[service.id]}`}` };
    const body = readRegistration(await registered.json());
    // A `null` answer that says it registered is no answer, as it always read.
    if (registered.ok && body === null) return { ok: false, said: `${service.label} couldn't be reached.` };
    if (!registered.ok || body?.client_id === undefined) return { ok: false, said: `${service.label} didn't let Toolroll register (HTTP ${registered.status}).` };
    clientId = body.client_id;
    clientSecret = body.client_secret ?? null;
  } catch {
    return { ok: false, said: `${service.label} couldn't be reached.` };
  }
  const resource = server.resource ?? service.url;
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const go = new URL(server.authorize);
  go.searchParams.set("response_type", "code");
  go.searchParams.set("client_id", clientId);
  go.searchParams.set("redirect_uri", redirect);
  go.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
  go.searchParams.set("code_challenge_method", "S256");
  go.searchParams.set("state", state);
  go.searchParams.set("resource", resource);
  // Reconnect read-only (a service that names its research actions): only the read and identity scopes the server
  // lists. Otherwise every listed scope, or none where the server applies its own preset.
  const scopes = input.readOnly === true && service.readActions !== undefined ? server.scopes.filter(readScope)
    : service.serverScopes === true ? [] : server.scopes;
  if (input.readOnly === true && service.readActions !== undefined && scopes.length === 0) return { ok: false, said: `${service.label} didn't list any read-only access to ask for.` };
  const scope = scopes.length > 0 ? scopes.join(" ") : null;
  if (scope !== null) go.searchParams.set("scope", scope);
  return { ok: true, go: go.toString(), state, visit: { service: service.id, repo: input.repo, by: input.by, kit: input.kit ?? null, template: input.template ?? null, verifier, clientId, clientSecret, token: server.token, resource, redirect, expires: now + VISIT_MS, scope, revoke: server.revoke } };
}

/** The spec a connected service joins the project with: its MCP address, signed in with the token its sign-in gave. */
export function connectedSpec(serviceId: string): ToolSpec | null {
  const service = oneClickOf(serviceId);
  if (service === null) return null;
  return { name: service.id, transport: "http", command: null, args: [], url: service.url, bearer: ACCESS, headerSecrets: {},
    secrets: [ACCESS, REFRESH, CLIENT, CLIENT_SECRET, TOKEN_URL, EXPIRES, RESOURCE].map(name => ({ name, optional: name !== ACCESS })), about: `${service.label}: ${service.about} Connected by signing in.` };
}

const tokensFrom = (body: TokenResponse, now: number) => ({
  access: body.access_token ?? null,
  refresh: body.refresh_token ?? null,
  expires: body.expires_in === undefined ? null : new Date(now + body.expires_in * 1000).toISOString(),
});

/**
 * Finish connecting: trade the code for tokens, add the tool to the project
 * (or refresh its sign-in, when it's there already), keep the tokens in its
 * secrets, and test it.
 */
export async function finishConnect(store: Store, visit: ConnectVisit, code: string, now: Date, options: { fetcher?: Fetch; home?: string | undefined; test?: boolean; omitEnv?: readonly string[];
  /** The signer's standing, checked again after the token answer and before anything changes. */
  stillStanding?: () => boolean } = {}): Promise<{ ok: true; said: string } | { ok: false; said: string }> {
  const service = oneClickOf(visit.service)!;
  const fetcher = options.fetcher ?? fetch, home = options.home;
  const spec = connectedSpec(service.id)!;
  const had = projectToolsOf(store, visit.repo).find(one => one.name === spec.name);
  if (had !== undefined && (had.spec.url !== spec.url || had.spec.bearer !== ACCESS)) return { ok: false, said: `This project already has a tool called ${spec.name}, set up another way. Remove it on this page to connect ${service.label} by signing in.` };
  let body: TokenResponse;
  try {
    const answer = await fetcher(visit.token, { method: "POST", redirect: "error", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: visit.redirect, client_id: visit.clientId, code_verifier: visit.verifier, resource: visit.resource, ...(visit.clientSecret === null ? {} : { client_secret: visit.clientSecret }) }) });
    const read = readTokenResponse(await answer.json());
    // An answer of `null` reads as none, like one that isn't JSON.
    if (read === null) return { ok: false, said: `${service.label} couldn't be reached to finish the sign-in.` };
    body = read;
    if (!answer.ok) return { ok: false, said: `${service.label} didn't finish the sign-in (${body.error ?? `HTTP ${answer.status}`}).` };
  } catch {
    return { ok: false, said: `${service.label} couldn't be reached to finish the sign-in.` };
  }
  const tokens = tokensFrom(body, now.getTime());
  if (tokens.access === null) return { ok: false, said: `${service.label} didn't send a sign-in token.` };
  if (options.stillStanding !== undefined && !options.stillStanding()) return { ok: false, said: "Your access changed during the sign-in, so nothing was connected. Connect again." };
  if (had === undefined) {
    const added = addToolTo(store, visit.repo, spec, `${service.label}, connected by signing in`, visit.by, now, { home });
    if (!added.ok) return { ok: false, said: added.message };
  }
  // The grant: what the answer says, or what was asked for when it says nothing; never one from an earlier sign-in.
  const granted = body.scopeSaid ? scopeList(body.scope) : scopeList(visit.scope ?? null);
  const values = { [ACCESS]: tokens.access, [CLIENT]: visit.clientId, [TOKEN_URL]: visit.token, [RESOURCE]: visit.resource, [GRANTED]: granted?.join(" ") ?? "", [REVOKE_URL]: visit.revoke ?? "", [REFRESH]: tokens.refresh ?? "",
    [EXPIRES]: tokens.expires ?? "", [CLIENT_SECRET]: visit.clientSecret ?? "" };
  // Saved in the renewals' own line and lock, after any renewal in flight has saved or been cut off, so a renewal of
  // the earlier sign-in never lands over this one (a save that outlives its turn is dropped: setToolSecretsAsync).
  try {
    const expected = had ?? projectToolsOf(store, visit.repo).find(one => one.name === spec.name);
    const saved = await renewingSignIn(visit.repo, spec.name, home, async turn => {
      if (!expected || !active(store, expected) || options.stillStanding?.() === false) return false;
      return await setToolSecretsAsync(visit.repo, spec.name, values, home, {
        acceptSave: () => store.transact(() => {
          if (!active(store, expected)) return "remove";
          if (!turn.wanted() || options.stillStanding?.() === false) return "restore";
          store.handle.prepare("UPDATE project_tool SET last_test_json = NULL WHERE id = ?").run(expected.id);
          store.handle.prepare("DELETE FROM integration_check WHERE key = ?").run(`mcp:${visit.repo}:${spec.name}`);
          signInNotice(store, expected, false, now);
          return "save";
        }),
        connected: () => active(store, expected),
      }) === "saved";
    }, { waitMs: CONNECT_WAIT_MS });
    if (!saved) {
      await discardGrant(values, fetcher);
      return { ok: false, said: "The project or your access changed. Connect again." };
    }
  } catch (error) {
    await discardGrant(values, fetcher);
    if (!(error instanceof RenewalLate) && !(error instanceof SecretLockBusy)) throw error;
    return { ok: false, said: `${service.label} is busy renewing its sign-in. Connect again in a moment.` };
  }
  // The success line names the project it went to: the page and chat may be looking at another.
  const to = basename(visit.repo);
  if (options.test === false) return { ok: true, said: `${service.label} is signed in for ${to}. Not checked yet.` };
  const tested = await testToolOf(store, visit.repo, spec.name, now, { home, fetcher, ...(options.omitEnv === undefined ? {} : { omitEnv: options.omitEnv }) });
  return tested?.ok ? { ok: true, said: `${service.label} is connected to ${to}: ${tested.tools.length} action${tested.tools.length === 1 ? "" : "s"}. Let a subagent use it from its page.` }
    : { ok: true, said: `${service.label} is signed in for ${to}, but its test didn't pass yet: ${tested?.problem ?? "no answer"}.` };
}

async function discardGrant(values: Record<string, string>, fetcher: Fetch) {
  await Promise.all([revokeAccessToken(values, values[ACCESS]!, { fetcher }),
    ...(values[REFRESH] ? [revokeAccessToken(values, values[REFRESH], { fetcher, hint: "refresh_token" })] : [])]);
}

type RenewOptions = { fetcher?: Fetch; home?: string | undefined; signInWaitMs?: number; timeoutMs?: number; monotonic?: () => number; remaining?: () => number; inPassing?: true };
function budget(options: RenewOptions, cap: number): number {
  const ms = Math.min(cap, Math.ceil(options.remaining?.() ?? cap));
  if (ms <= 0) throw new RenewalLate("The connection check timed out.");
  return ms;
}
type Renewal = { renewed: boolean; failure?: ToolTest; problem?: string };
const due = (values: Record<string, string>, now: Date, ahead: number) =>
  Date.parse(values[EXPIRES] ?? "") <= now.getTime() + ahead;

function failed(tool: ProjectTool, now: Date, connection: ConnectionState, problem: string): ToolTest {
  const last = tool.lastTest;
  const good = last?.ok ? last.at : last?.lastSuccessAt;
  return { at: now.toISOString(), ok: false, tools: [], problem, connection,
    ...(good ? { lastSuccessAt: good } : {}), ...(last?.reads ? { reads: last.reads } : {}) };
}

function active(store: Store, tool: ProjectTool): boolean {
  return !!store.handle.prepare("SELECT 1 FROM project_tool WHERE id = ? AND repo = ? AND name = ? AND digest = ? AND state = 'active'")
    .get(tool.id, tool.repo, tool.name, tool.digest);
}

function saveTest(store: Store, tool: ProjectTool, test: ToolTest, now: Date): void {
  store.transact(() => {
    const changed = store.handle.prepare("UPDATE project_tool SET last_test_json = ? WHERE id = ? AND state = 'active' AND digest = ?")
      .run(JSON.stringify(test), tool.id, tool.digest);
    if (!changed.changes) return;
    if (test.ok) store.handle.prepare("DELETE FROM integration_check WHERE key = ? AND outcome = 'failed' AND checked_at <= ?")
      .run(`mcp:${tool.repo}:${tool.name}`, test.at);
    if (test.ok || test.connection === "sign-in") signInNotice(store, tool, !test.ok, now);
  });
}

// Recheck inside the same cross-process lock used by run tokens. A queued caller may
// already have a fresh access token, or a refusal that the worker must back off from.
async function renew(store: Store, tool: ProjectTool, seen: Record<string, string>, now: Date, options: RenewOptions, worker: boolean): Promise<Renewal> {
  const { repo, name } = tool;
  const { home, fetcher = fetch } = options;
  const idle = { renewed: false };
  const late = "its sign-in didn't renew in time; it is tried again on a later pass";
  try {
    const waitMs = budget(options, options.signInWaitMs ?? RUN_SIGN_IN_WAIT_MS);
    return await renewingSignIn(repo, name, home, async turn => {
      const current = projectToolsOf(store, repo).find(one => one.id === tool.id && one.digest === tool.digest);
      if (!current) return idle;
      const latest = readToolSecrets(repo, name, home);
      if (latest[ACCESS] !== seen[ACCESS] || latest[EXPIRES] !== seen[EXPIRES]) return idle;
      const last = current.lastTest;
      if (last?.renewalFailedAt && now.getTime() - Date.parse(last.renewalFailedAt) < RENEW_RETRY_MS &&
          (worker || last.connection === "sign-in")) return { renewed: false, failure: last };
      const stop = (state: "sign-in" | "unreachable", problem: string): Renewal => {
        const failure = failed(current, now, state, state === "sign-in" ? SIGN_IN_NEXT : problem);
        failure.renewalFailedAt = failure.at;
        if (!options.inPassing && turn.wanted()) saveTest(store, current, failure, now);
        return { renewed: false, failure, problem };
      };
      const refused = () => stop("sign-in", "its sign-in ran out; connect it again on the Tools page");
      const offline = () => stop("unreachable", "couldn't reach it to renew its sign-in");
      const endpoint = latest[TOKEN_URL];
      if (!mintsRunTokens(latest) || !signInAddress(endpoint)) return refused();
      try {
        const answer = await fetcher(endpoint, { method: "POST", redirect: "error", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, signal: AbortSignal.any([turn.signal, AbortSignal.timeout(budget(options, 15_000))]),
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: latest[REFRESH]!, client_id: latest[CLIENT]!, ...(latest[CLIENT_SECRET] ? { client_secret: latest[CLIENT_SECRET] } : {}), ...(latest[RESOURCE] ? { resource: latest[RESOURCE] } : {}) }) });
        const body = readTokenResponse(await answer.json().catch(() => null));
        if (answer.status >= 500 || answer.status === 429) return offline();
        if (answer.status === 401 || answer.status === 403 || body?.error === "invalid_grant" || body?.error === "invalid_client") return refused();
        if (!answer.ok || !body?.access_token) return offline();
        const tokens = tokensFrom(body, now.getTime());
        const drop = () => {
          if (!active(store, tool)) void discardGrant({ ...latest, [ACCESS]: body.access_token!, [REFRESH]: tokens.refresh ?? latest[REFRESH]! }, fetcher);
          else void revokeAccessToken(latest, body.access_token!, { fetcher });
        };
        if (!turn.held()) { drop(); return idle; }
        try {
          const saved = await setToolSecretsAsync(repo, name, { [ACCESS]: body.access_token, [EXPIRES]: tokens.expires ?? "",
            ...(tokens.refresh ? { [REFRESH]: tokens.refresh } : {}),
            ...(body.scopeSaid ? { [GRANTED]: scopeList(body.scope)?.join(" ") ?? "" } : {}) }, home, {
              expectRefresh: latest[REFRESH]!, timeoutMs: budget(options, Math.min(SECRET_SAVE_MS, Math.ceil(waitMs / 2))),
              acceptSave: () => active(store, tool) ? "save" : "remove",
            });
          if (saved === "superseded") { drop(); return idle; }
        } catch {
          drop();
          return stop("unreachable", "its renewed sign-in couldn't be saved; check that the keychain is unlocked");
        }
        return { renewed: true };
      } catch { return offline(); }
    }, { waitMs });
  } catch (error) {
    if (!(error instanceof RenewalLate) && !(error instanceof SecretLockBusy)) throw error;
    return { renewed: false, failure: failed(tool, now, "unreachable", late), problem: late };
  }
}

export async function checkSignIn(store: Store, tool: ProjectTool, now: Date, options: RenewOptions, justRenewed = false, rechecked = false): Promise<ToolTest | null> {
  const { repo, name } = tool;
  if (!signedIn(tool.spec) || !active(store, tool)) return null;
  if (!options.remaining) {
    const monotonic = options.monotonic ?? (() => performance.now());
    const deadline = monotonic() + (options.timeoutMs ?? 60_000);
    options = { ...options, remaining: () => deadline - monotonic() };
  }
  const read = () => readToolSecrets(repo, name, options.home);
  const before = store.handle.prepare("SELECT last_test_json FROM project_tool WHERE id = ?").get(tool.id)?.["last_test_json"];
  const unavailable = (reason: string) => {
    const failure = failed(tool, now, "unreachable", reason);
    if (!options.inPassing) {
      store.handle.prepare("UPDATE project_tool SET last_test_json = ? WHERE id = ? AND state = 'active' AND last_test_json IS ?")
        .run(JSON.stringify(failure), tool.id, before ?? null);
    }
    return failure;
  };
  try {
    let values = read();
    const check = () => {
      const timeoutMs = budget(options, 60_000);
      return withinDeadline(testTool(tool.spec, values, { ...options, timeoutMs, server: { problem: "A sign-in requires a web service." } }),
        timeoutMs, "Connection check");
    };
    const expired = due(values, now, 0);
    const refresh = async () => {
      const result = await renew(store, tool, values, now, options, false);
      if (result.failure) return result.failure.renewalFailedAt ? result.failure : unavailable(result.failure.problem!);
      if (!active(store, tool)) return null;
      values = read();
      return undefined;
    };
    if (!justRenewed && expired) {
      const failure = await refresh();
      if (failure !== undefined) return failure;
    }
    let answer = await check();
    // An early rejection can mean a service invalidated the access token before its stated expiry.
    if (!justRenewed && !expired && !answer.ok && answer.refused && mintsRunTokens(values)) {
      const failure = await refresh();
      if (failure !== undefined) return failure;
      answer = await check();
    }
    const test: ToolTest = answer.ok ? { at: now.toISOString(), ok: true, tools: answer.tools, reads: answer.reads, problem: null }
      : !values[ACCESS] ? failed(tool, now, "not-connected", "Not connected")
      : failed(tool, now, answer.refused ? "sign-in" : "unreachable", answer.problem);
    if (test.ok || !options.inPassing) {
      const saved = await renewingSignIn(repo, name, options.home, async turn => {
        if (!turn.wanted() || !active(store, tool) || read()[ACCESS] !== values[ACCESS]) return false;
        budget(options, RUN_SIGN_IN_WAIT_MS);
        saveTest(store, tool, test, now);
        return true;
      }, { waitMs: budget(options, RUN_SIGN_IN_WAIT_MS) });
      // A renewal or reconnection landed during this check, so check the current sign-in once. If another lands then, a
      // working answer still stands for the person who asked, unsaved.
      if (!saved && (!active(store, tool) || read()[ACCESS] === values[ACCESS])) return null;
      if (!saved && !rechecked) return await checkSignIn(store, tool, now, options, justRenewed, true);
      if (!saved && !test.ok) return null;
    }
    return test;
  } catch (error) {
    if (error instanceof SecretStoreError) return unavailable("The saved sign-in couldn't be read. Check the keychain.");
    if (error instanceof RenewalLate || error instanceof SecretLockBusy) return unavailable("The connection check timed out. Check again.");
    throw error;
  }
}

export async function refreshConnections(store: Store, repos: readonly string[], now: Date, options: RenewOptions = {}): Promise<{ refreshed: number; problems: string[] }> {
  const report = { refreshed: 0, problems: [] as string[] };
  for (const repo of repos) for (const tool of projectToolsOf(store, repo)) {
    if (!signedIn(tool.spec)) continue;
    const values = readToolSecrets(repo, tool.name, options.home);
    if (!due(values, now, 10 * 60_000) || (!mintsRunTokens(values) && !due(values, now, 0))) continue;
    const result = await renew(store, tool, values, now, options, true);
    if (result.problem) report.problems.push(`${tool.name}: ${result.problem}`);
    if (result.renewed) {
      report.refreshed++;
      if (tool.lastTest && !tool.lastTest.ok) {
        const checked = await checkSignIn(store, tool, now, options, true);
        if (checked && !checked.ok) report.problems.push(`${tool.name}: ${checked.problem}`);
      }
    }
  }
  return report;
}
