import { handleTerminalConnection } from "../terminal-connection.js";
import { handleHandoffPull, handleHandoffPush } from "../local-handoff.js";
import { handleApprovalPingHttp, handlePresenceHttp, handleRemoteTerminalsHttp, handleStartRemoteTerminalHttp } from "../multiplayer-presence.js";
import { handleAssignTaskPersonHttp, handleListCandidatesHttp, handleOpenCandidatePrHttp, handlePromoteCandidateHttp } from "../multiplayer-handoff.js";
import { createDevicePairHandlers } from "../device-pair.js";
import { credentialProof, freshFacts, proveAccountNow, ssoNowAvailable, type FreshFacts } from "../scope.js";
import { handlersOf } from './handler-registry.js';
/** tasks handlers, moved without changing their route bodies. */
import { type IncomingMessage,type ServerResponse } from "node:http";
import { handleCliHttp,type RunOperateAs } from '../cli-http.js';
import { CodingWorkspace } from '../agent-thread/coding-compat.js';
import { createMcpHttp } from "../mcp-http.js";
import { createOAuthHttp,resourceMetadataUrl } from "../mcp-oauth.js";
import { reproveRemote,type Principal } from "../operate-remote.js";
import { RequestBudget,SourceAdmission,type Admission } from "../request-budget.js";
import {
type Store
} from "../store.js";
import type { TeamResponse } from '../team-contract.js';
import { handleTeamHttp, TEAM_PASSWORD_REVERIFY_MS } from '../team-http.js';
import { handleTeamsHttp } from "../teams.js";
import type { EdgeContext } from './handler-context.js';
import { flowHook,telegramHook,type RemoteHookContext } from "./remote-hooks.js";
import { respond,type ServeOptions } from "./http.js";
import { type Who } from "./session.js";
import { csrfMatches } from "./csrf-mask.js";

export interface RemoteRuntime {
  consoleAccess: import("../observe-cli.js").ConsoleAccess;
  identify: (request: IncomingMessage, touch?: boolean, limited?: boolean, refusedToken?: { principal?: Principal; elsewhere?: boolean; }) => Who | null;
  store: Store;
  admitPasswordSource: (request: IncomingMessage) => Admission;
  admitBearer: (request: IncomingMessage, actor: { name: string; principal?: Principal; }) => Admission;
  allowedHost: (host: string | undefined) => boolean;
  team: { execute: import("../team-contract.js").TeamExecute; start: () => void; close: () => Promise<void>; pass: () => Promise<void>; cursor: (actor: import("../team-contract.js").TeamActor, conversationId?: string) => number | null; domain: import("../team-leads.js").TeamLeads; };
  teamBrowserReply: (reply: TeamResponse, actor: { name: string; generation: number; }) => TeamResponse;
  requestBudget: RequestBudget;
  options: ServeOptions;
  coding: CodingWorkspace | null;
  codingProjects: () => string[];
  /** Native tools share the installation's login: only an installation-wide operator, on a project the coding workspace admits. */
  codingActorAllowed: (actor: { name: string; generation: number; }) => boolean;
  codingProjectAllowed: (repo: string) => boolean;
  liveCeiling: () => { repos: string[]; roots: readonly string[]; };
  clock: () => Date;
  evidenceRoot: string;
  consoleOrigin: (host: string | undefined) => string | null;
  managedRepos: () => string[];
  joinSourceOf: (request: IncomingMessage) => string;
  ssoSettings: () => import("../oidc.js").OidcSettings | null;
  oauthTokenBudget: SourceAdmission;
  hookContext: RemoteHookContext;
  teamsSourceBudget: SourceAdmission;
  teamsTenantBudget: SourceAdmission;
  freshFactsOf: (request: IncomingMessage, who: Who | null) => FreshFacts | null;
  /** Easy-start C2: the browser mutation key (server/mutation-key.ts). */
  browserKeys: import("./mutation-key.js").BrowserKeys;
  taskRooms: import("../task-live.js").TaskRooms;
  terminalHost: () => import("../live-terminal.js").TerminalHost | null;
}
export function createRemoteHandlers(runtime: RemoteRuntime) {
  const { identify, store, admitPasswordSource, admitBearer, allowedHost, team, teamBrowserReply, requestBudget, options, clock, evidenceRoot, consoleOrigin, managedRepos, joinSourceOf, ssoSettings, oauthTokenBudget, hookContext, teamsSourceBudget, teamsTenantBudget } = runtime;

  /**
   * The full principal a live `so_` API token stands for: its person and their generation, the token's own read/act
   * scope, its project limit narrowed by the person's current access, and its id. Every route that accepts an API token
   * builds its identity here and carries it whole, so no route can drop the token's narrower scope or projects.
   */
  const tokenPrincipalOf = (request: IncomingMessage): Principal | null => {
    const who = identify(request, false, true);
    return who?.via === "bearer" ? who.principal ?? null : null;
  };
  const presentsToken = (request: IncomingMessage): boolean => /^Bearer so_\S+$/.test(request.headers.authorization ?? "");
  /** When each live request's password bearer last proved its password: kept only while the request is. */
  const passwordProvedAt = new WeakMap<IncomingMessage, number>();
  const teamEndpoint = (request: IncomingMessage, response: ServerResponse) => handleTeamHttp(request, response, {
    consultations: { store, clock, repos: managedRepos },
    authenticate: request => {
      if (presentsToken(request)) {
        const principal = tokenPrincipalOf(request);
        return principal === null ? null : { name: principal.account, generation: principal.generation, principal };
      }
      const who = identify(request, request.method === 'POST');
      const account = who === null ? null : store.accountOf(who.name);
      if (!who || !account || account.revokedAt !== null) return null;
      // Easy-start C1: team conversations are a remote feature; a laptop's local owner (no password) never reaches them.
      if (who.via === 'cookie' && who.authority !== 'full') return null;
      if (who.via === 'bearer') passwordProvedAt.set(request, clock().getTime());
      return { name: who.name, generation: account.generation, role: account.role, via: who.via };
    },
    admit: admitPasswordSource,
    admitAuthenticated: admitBearer,
    revalidate: (request, actor) => {
      const account = store.accountOf(actor.name);
      if (!account || account.revokedAt !== null || account.generation !== actor.generation) return false;
      // An API token is re-proved against the store every time: unrevoked, unexpired, inside its project limit.
      if (actor.principal !== undefined) {
        const live = reproveRemote(store, actor.principal, clock());
        if (!live.ok) return false;
        // The post-body mutation check must see a scope lowered since authentication, too.
        actor.principal = { ...actor.principal, scope: live.scope };
        return true;
      }
      // A password bearer was proved when this connection opened, and is proved again (the password checked, through
      // the same per-source tries and locks) once TEAM_PASSWORD_REVERIFY_MS has passed since. Cookie expiry/revocation
      // is rechecked without allowing a passive stream to extend its lifetime.
      if (request.headers.authorization) {
        const now = clock().getTime(), provedAt = passwordProvedAt.get(request);
        if (provedAt !== undefined && now - provedAt < TEAM_PASSWORD_REVERIFY_MS) return true;
        const who = identify(request, false);
        if (who?.via !== 'bearer' || who.name !== actor.name || who.generation !== actor.generation) return false;
        passwordProvedAt.set(request, now);
        return true;
      }
      const who = identify(request, false);
      return who?.name === actor.name && who.via === 'cookie' && who.authority === 'full' && who.session.generation === actor.generation;
    },
    authorizeMutation: (request, actor) => {
      if (actor.principal !== undefined) return request.headers.origin === undefined;
      const who = identify(request, false);
      if (!who || who.name !== actor.name) return false;
      if (who.via === 'bearer') return request.headers.origin === undefined;
      if (who.authority !== 'full') return false;
      const origin = request.headers.origin, referer = request.headers.referer;
      const named = typeof origin === 'string' && origin !== 'null' ? origin : typeof referer === 'string' ? referer : null;
      if (named !== null && !allowedHost(named.replace(/^https?:\/\//, '').split('/')[0])) return false;
      // Easy-start C2: and, on a protected loopback install, the session's key (its header), which a cookie holder on
      // another port can't read.
      return csrfMatches(typeof request.headers['x-csrf-token'] === 'string' ? request.headers['x-csrf-token'] : null, who.session.csrf) && runtime.browserKeys.check(who, request, null) === null;
    },
    execute: async (actor, input) => {
      const reply = await team.execute(actor, input);
      if (actor.principal !== undefined) return reply;
      const who = identify(request, false);
      return who?.via === 'cookie' ? teamBrowserReply(reply, actor) : reply;
    },
  });
  // Remote CLI: one live API token names the person; the shared command boundary decides everything else.
  const waits = new AbortController();
  const cliEndpoint = (request: IncomingMessage, response: ServerResponse) => handleCliHttp(request, response, {
    shutdown: waits.signal,
    admit: principal => requestBudget.admit(principal.tokenId, "api"),
    authenticate: tokenPrincipalOf,
    run: async () => options.cliRunner ?? ((await import("../operate.js")) as { runOperateAs?: RunOperateAs }).runOperateAs ?? null,
    modeOf: options.cliModeOf,
    canvasRepos: runtime.codingProjects,
    consoleAccess: runtime.consoleAccess,
    store,
  });

  const mcpHttp = createMcpHttp({ store, clock, evidenceRoot, ...(options.requestBudgetClock === undefined ? {} : { requestBudgetClock: options.requestBudgetClock }), signedIn: request => identify(request, true, true) !== null, admit: person => requestBudget.admit(person.principal.tokenId, "mcp"),
    resourceMetadata: request => { const origin = consoleOrigin(request.headers.host); return origin === null ? null : resourceMetadataUrl(origin); },
    canvasRepos: runtime.codingProjects,
    enrolled: () => [...new Set([...managedRepos(), ...store.listProjects().map(project => project.path)])], ...(options.runOperateAs === undefined ? {} : { runAs: options.runOperateAs }) });

  // MCP sign-in: the console's own sign-in and step-up, a same-site consent form, and the person's current projects.
  const oauthHttp = createOAuthHttp({ store, clock,
    originOf: request => consoleOrigin(request.headers.host),
    requesterKey: joinSourceOf,
    session: request => {
      const who = identify(request, false);
      // Easy-start C1: connecting an outside app is a credential act; a local owner's session is never one that consents.
      if (who === null || who.via !== "cookie" || who.authority !== "full") return null;
      return { name: who.name, role: who.role, csrf: who.session.csrf, generation: who.session.generation,
        sso: who.session.sso === undefined ? null : { label: ssoSettings()?.label ?? "your identity provider",
          fresh: freshFacts.run(runtime.freshFactsOf(request, who), () => ssoNowAvailable(who.name)) } };
    },
    sameSite: request => {
      const origin = request.headers.origin, referer = request.headers.referer;
      const named = typeof origin === "string" && origin !== "null" ? origin : typeof referer === "string" ? referer : null;
      return named !== null && allowedHost(named.replace(/^https?:\/\//, "").split("/")[0]);
    },
    // Easy-start C2: the consent's own post presents the session's key too (its form carries it, filled by the page's
    // one nonce'd script while the key is required).
    keyed: (request, form) => {
      const who = identify(request, false);
      return who !== null && who.via === "cookie" && runtime.browserKeys.check(who, request, form) === null;
    },
    keyFill: () => runtime.browserKeys.required(),
    // The step-up for a credential: the person's password, or (empty) a fresh identity-provider check. What they may
    // grant (their role, their projects) is checked beside it.
    // Proved on this request's live session at the moment of consent (signed in here still, same generation), through
    // the one account step-up: a password typed now, or an explicit re-check (spent). Never a remembered password.
    confirm: (request, session, typed) => {
      const who = identify(request, false);
      if (who === null || who.via !== "cookie" || who.authority !== "full" || who.name !== session.name || who.session.generation !== session.generation) return false;
      // Connecting an outside app is a credential act: never a session (Passwordless) or a remembered password.
      return freshFacts.run(runtime.freshFactsOf(request, who), () => { const proved = proveAccountNow(store, who.name, typed, { credential: true }); return proved.ok && credentialProof(proved.method); });
    },
    projectsFor: account => store.knownRepos().filter(repo => store.accountCanAccess(account, repo)).sort(),
    admitToken: request => oauthTokenBudget.admit(joinSourceOf(request)),
  });
  const devicePair = createDevicePairHandlers({
    store,
    clock,
    allowedHost,
    browserKeys: runtime.browserKeys,
    identify,
    freshFactsOf: runtime.freshFactsOf,
    admitSource: admitPasswordSource,
  });
  const teams = async ({ request, response }: EdgeContext): Promise<void> => {
    if (options.configDir !== undefined && await handleTeamsHttp(request, response, { store, dir: options.configDir, ...(options.teamsFetcher ? { fetcher: options.teamsFetcher } : {}), clock,
      admitSource: request => teamsSourceBudget.admit(joinSourceOf(request)), admitTenant: tenant => teamsTenantBudget.admit(tenant) })) return;
    return respond(response, 404, 'text/plain; charset=utf-8', 'No such address.');
  };
  // Each protocol adapter keeps its own operation boundary; every row still names its own entry.
  const registrations = handlersOf("remote", {}, {
    "edge.telegram-hook": async ({ request, response }) => { await telegramHook(hookContext, request, response); },
    "edge.flow-form": async ({ request, response, url }) => { await flowHook(hookContext, request, response, url); },
    "edge.flow-form-send": async ({ request, response, url }) => { await flowHook(hookContext, request, response, url); },
    "edge.flow-hook": async ({ request, response, url }) => { await flowHook(hookContext, request, response, url); },
    "edge.mcp": async ({ request, response }) => { await mcpHttp(request, response); },
    "edge.oauth-discovery": async ({ request, response, url }) => { await oauthHttp(request, response, url); },
    "edge.oauth-register": async ({ request, response, url }) => { await oauthHttp(request, response, url); },
    "edge.oauth-token": async ({ request, response, url }) => { await oauthHttp(request, response, url); },
    "edge.oauth-authorize": async ({ request, response, url }) => { await oauthHttp(request, response, url); },
    "edge.oauth-consent": async ({ request, response, url }) => { await oauthHttp(request, response, url); },
    "edge.team-read": async ({ request, response }) => { await teamEndpoint(request, response); },
    "edge.team-send": async ({ request, response }) => { await teamEndpoint(request, response); },
    "edge.cli": async ({ request, response }) => { await cliEndpoint(request, response); },
    "edge.terminal-connection": async ({ request, response }) => { handleTerminalConnection(request, response, { store, clock, authenticate: tokenPrincipalOf, admit: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.handoff-pull": async ({ request, response, url }) => { await handleHandoffPull(request, response, url, { store, evidenceRoot, clock, authenticate: tokenPrincipalOf, admit: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.handoff-push": async ({ request, response, url }) => { await handleHandoffPush(request, response, url, { store, evidenceRoot, clock, authenticate: tokenPrincipalOf, admit: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.task-handoff-person": async ({ request, response, url }) => { await handleAssignTaskPersonHttp(request, response, url, { store, evidenceRoot, clock, liveCeiling: runtime.liveCeiling, allowedHost, browserKeys: runtime.browserKeys, identify, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.handoff-candidates": async ({ request, response, url }) => { await handleListCandidatesHttp(request, response, url, { store, evidenceRoot, clock, liveCeiling: runtime.liveCeiling, allowedHost, browserKeys: runtime.browserKeys, identify, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.handoff-promote": async ({ request, response, url }) => { await handlePromoteCandidateHttp(request, response, url, { store, evidenceRoot, clock, liveCeiling: runtime.liveCeiling, allowedHost, browserKeys: runtime.browserKeys, identify, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.handoff-open-pr": async ({ request, response, url }) => { await handleOpenCandidatePrHttp(request, response, url, { store, evidenceRoot, clock, liveCeiling: runtime.liveCeiling, allowedHost, browserKeys: runtime.browserKeys, identify, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.approval-ping": async ({ request, response, url }) => { handleApprovalPingHttp(request, response, url, { store, clock, liveCeiling: runtime.liveCeiling, consoleOrigin, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.remote-terminals": async ({ request, response }) => { handleRemoteTerminalsHttp(request, response, { store, clock, liveCeiling: runtime.liveCeiling, terminalHost: runtime.terminalHost, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.remote-terminal-start": async ({ request, response, url }) => { await handleStartRemoteTerminalHttp(request, response, url, { store, clock, liveCeiling: runtime.liveCeiling, terminalHost: runtime.terminalHost, codingActorAllowed: runtime.codingActorAllowed, codingProjectAllowed: runtime.codingProjectAllowed, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.presence": async ({ request, response }) => { handlePresenceHttp(request, response, { store, clock, liveCeiling: runtime.liveCeiling, taskRooms: runtime.taskRooms, terminalHost: runtime.terminalHost, identify, authenticateBearer: tokenPrincipalOf, admitBearer: principal => requestBudget.admit(principal.tokenId, "api") }); },
    "edge.connect-pair-start": async ({ request, response }) => { await devicePair.start(request, response); },
    "edge.connect-pair-poll": async ({ request, response }) => { await devicePair.poll(request, response); },
    "edge.connect-pair-page": async ({ request, response, url }) => { devicePair.page(request, response, url); },
    "edge.connect-pair-confirm": async ({ request, response, url }) => { await devicePair.confirm(request, response, url); },
    "edge.teams": teams,
  });
  return { registrations, close: () => waits.abort() };
}
