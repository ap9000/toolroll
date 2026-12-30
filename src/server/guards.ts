import { syncProjectIdentities, type ProjectIdentities } from "../project-identity.js";
import { OWNER_ACTIONS,sharedActionPayload } from '../chat-actions.js';
import { CONSOLE_FORMS,readForm,type FormFieldOf,type FormView } from "../contracts/console-api.js";
import { seesFlow } from "../flow-visible.js";
import { accountAccessOf, type TaskFamily } from "../store.js";

import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage,type ServerResponse } from "node:http";
import { markBearer } from "../remote-run.js";
import { tokenLive,tokenProjects } from "../api-tokens.js";
import { oauthProjects,oauthTokenAllowed } from "../oauth-grant.js";
import { REMOTE_MESSAGES,reproveRemote,type Principal } from "../operate-remote.js";
import {
rowVisible
} from "../project.js";
import {
authenticateAccount,
authenticateApprover as checkApproverPassword, credentialProof
} from "../scope.js";
import { SourceBudget } from "../sign-in-guard.js";
import {
localModeOf,
type Run,
type Store
} from "../store.js";
import { currentLocalOwner, localBindingStands, localOwnerStandsNow } from "../local-owner.js";
import type { RouteDeclaration } from './route-table.js';
import { pageReadsOf } from "../work-reads.js";
import { requestContext } from "./request-context.js";
import { refuse } from "./refuse.js";
import { matchTaskPath } from "./http.js";
import { PersistentSessions,SESSION_COOKIE,sessionWithinLifetime,type Session,type Who } from "./session.js";
import { requestFromThisComputer } from "../public-access.js";
import { csrfMatches } from "./csrf-mask.js";
/** Shared browser, credential and project guards. Runtime access is lazy to preserve server initialization order. */
export interface GuardsRuntime {
  store: Store;
  liveCeiling: () => { repos: string[]; roots: readonly string[]; canon?: (path: string) => string | null };
  codingProjects: () => string[];
  /** Project identities read without touching folders (project-identity.ts); absent: the synchronous reads. */
  identities?: ProjectIdentities;
  unscopedMode: boolean;
  managedRepos: () => string[];
  ceiling: import("../project.js").ProjectCeiling;
  allowedHost: (host: string | undefined) => boolean;
  defaultProject: string | null;
  actionTarget: (url: URL, who: Who, request: IncomingMessage, body?: FormView<FormFieldOf<"ledgerTarget">> | null) => { repo: string | null; taskId: string | null; runId: number | null; action: string; };
  team: { execute: import("../team-contract.js").TeamExecute; start: () => void; close: () => Promise<void>; pass: () => Promise<void>; cursor: (actor: import("../team-contract.js").TeamActor, conversationId?: string) => number | null; domain: import("../team-leads.js").TeamLeads; };
  joinSourceOf: (request: IncomingMessage) => string;
  /** The server's clock (serve.ts clock, injectable through ServeOptions.clock), so sign-in budgets, token expiry and session lifetime read one time. */
  clock: () => Date;
  signInBudget: SourceBudget;
  passwordAllowed: (name: string) => boolean;
  sessions: PersistentSessions;
  /** Easy-start C2: the browser mutation key's one check (server/mutation-key.ts). */
  browserKeys: Pick<import("./mutation-key.js").BrowserKeys, "check">;
  /** Whether a deferred unreadable project belongs to this console's own deferred scope (only `projects.retry-access`). */
  libraryProject?: (who: Who, request: IncomingMessage, id: string) => string | null | undefined;
  deferredProjectVisible?: (repo: string) => boolean;
}
export function createSharedGuards(runtime: GuardsRuntime) {
  const syncIdentities = syncProjectIdentities();

  // v99: wrong passwords. One address guessing across names runs out of tries here; each name
  // locks on its own (sign-in-guard.ts), and every lock, whatever road it came by, is kept.
  /**
   * Every step-up in the console: a password typed now, or (an empty field) an explicit identity-provider re-check
   * made on request and not yet spent, or — inside an allowlisted act only — a remembered password (cockpit B2,
   * scope.ts proveAccountNow / freshnessFor, reading the request's live facts). Standing (an approver, with access to
   * the project) is checked either way.
   */
  /** A credential act (docs/plans/passwordless.md): only a password typed now (or a one-use provider re-check) proves it. */
  function authenticateCredential(who: Who, token: string, repo?: string | null): ReturnType<typeof checkApproverPassword> {
    if (who.via !== "cookie") return { ok: false, reason: "not-an-approver" };
    const proved = checkApproverPassword(runtime.store, who.name, token, repo, { credential: true });
    return !proved.ok || credentialProof(proved.method) ? proved : { ok: false, reason: "not-an-approver" };
  }
  function authenticateApprover(who: Who, token: string, repo?: string | null): ReturnType<typeof checkApproverPassword> {
    // Re-entering a password never upgrades a machine credential into a browser ceremony.
    if (who.via !== "cookie") return { ok: false, reason: "not-an-approver" };
    return checkApproverPassword(runtime.store, who.name, token, repo);
  }
  // Native tools share the installation's login and can read beyond a project.
  // Account project membership cannot provide an OS read boundary.
  function codingActorAllowed(actor: { name: string; generation: number }): boolean {
    return runtime.store.isInstanceOperator(actor.name) && runtime.store.accountOf(actor.name)?.generation === actor.generation;
  }

  const restricted = (): boolean => {
    const facts = requestContext.getStore(), actor = facts?.actor;
    return actor !== undefined && (runtime.store.accountOf(actor)?.projects !== null || (facts?.tokenProjects !== undefined && facts.tokenProjects !== null));
  };
  const visible = (repo: string | null): boolean => {
    const facts = requestContext.getStore(), actor = facts?.actor, tp = facts?.tokenProjects;
    if (tp !== undefined && tp !== null && (repo === null || !tp.includes(repo))) return false;
    return rowVisible(runtime.liveCeiling(), repo) && (actor === undefined || runtime.store.accountCanAccess(actor, repo));
  };
  function codingProjectAllowed(repo: string): boolean { return runtime.codingProjects().includes(repo); }
  /** The enumerable admission list for roll-up SQL: repos-only ceilings
   * enumerate themselves; root ceilings enumerate the STORED repos that
   * pass the ceiling (Codex roll-up review, finding 11); unscoped = null. */
  const admissionList = (): string[] | null => {
    const reads = pageReadsOf(runtime.store);
    if (reads === null) return resolveAdmission();
    const facts = requestContext.getStore();
    const repos = reads.value(JSON.stringify(["admission", facts?.actor, facts?.tokenProjects]), resolveAdmission);
    return repos === null ? null : [...repos];
  };
  const resolveAdmission = (): string[] | null =>
    restricted()
      ? (() => {
        const facts = requestContext.getStore()!;
        const accountProjects = runtime.store.accountOf(facts.actor!)?.projects ?? null;
        const tp = facts.tokenProjects ?? null;
        const base = tp !== null
          ? (accountProjects === null ? [...tp] : tp.filter(repo => accountProjects.includes(repo)))
          : [...(accountProjects ?? [])];
        return base.filter(visibleNow());
      })()
      : runtime.unscopedMode
      ? null
      : [...new Set([...runtime.managedRepos(), ...(runtime.ceiling.roots.length === 0 ? [] : runtime.store.knownRepos().filter(visibleNow()))])];
  /** The task behind a resource, for the ceiling check; null = no ref (visible). */
  const taskRepoOf = (taskRef: number): string | null => runtime.store.refForId(taskRef)?.repo ?? null;

  /**
   * The one gate every POST passes — parse elsewhere, authorize here. A
   * refusal names its status; null means proceed. Duplicated security fields
   * are refused outright: two `csrf` values in one body is not a preference,
   * it is a smuggling attempt.
   */
  function authorizeMutation(
    request: IncomingMessage,
    who: Who,
    body: FormView<FormFieldOf<"mutationGuard">>,
    options?: { allowJson?: boolean },
  ): { status: number; message: string; reconnect?: import("./mutation-key.js").Reconnect } | null {
    // A read token never mutates, whatever its person's role (operate-remote.ts says the same to the remote CLI).
    if (who.via === "bearer") {
      if (who.principal !== undefined) {
        const live = reproveRemote(runtime.store, who.principal, runtime.clock());
        if (!live.ok) return { status: 403, message: REMOTE_MESSAGES.stale };
        if (live.scope !== "act") return { status: 403, message: REMOTE_MESSAGES.read };
      }
    }
    const current = runtime.store.accountOf(who.name);
    if (current === null || current.revokedAt !== null || current.role !== who.role || current.generation !== (who.via === "cookie" ? who.session.generation : who.generation)) {
      return { status: 403, message: "Your access changed. Sign in again." };
    }
    const type = request.headers["content-type"] ?? "";
    const isForm = type.startsWith("application/x-www-form-urlencoded");
    const isJson = options?.allowJson === true && /^application\/json(?:\s*;|$)/i.test(type);
    const isEmptyDelete = options?.allowJson === true && request.method === "DELETE" && type === "";
    if (!isForm && !isJson && !isEmptyDelete) {
      return { status: 415, message: "forms only" };
    }
    for (const field of ["csrf", "token", "digest", "nonce", "confirm"] as const) {
      if (body.getAll(field).length > 1) {
        return { status: 400, message: `duplicated ${field} field` };
      }
    }
    if (who.via === "cookie") {
      // A PRESENT Origin must name this server. An ABSENT one is not a
      // forgery: iOS Safari and some in-app browsers omit Origin on
      // same-origin form posts, and refusing them locked the console on
      // the operator's own phone. The per-session CSRF token below is the
      // primary proof either way — a cross-site attacker can post, but
      // cannot read the token to include it.
      const origin = request.headers.origin;
      const referer = request.headers.referer;
      const named = typeof origin === "string" && origin !== "null" ? origin : typeof referer === "string" ? referer : null;
      if (named !== null && !runtime.allowedHost(named.replace(/^https?:\/\//, "").split("/")[0])) {
        return { status: 403, message: "origin not allowed" };
      }
      if (!csrfMatches(body.get("csrf"), who.session.csrf)) {
        return { status: 403, message: "stale form — reload and try again" };
      }
      // Easy-start C2: on a protected loopback install the CSRF token is rendered into pages any cookie holder can read,
      // so a mutation also presents the session's key, which only this console's own origin holds.
      const keyed = runtime.browserKeys.check(who, request, body.sent);
      if (keyed !== null) return keyed;
      // Easy-start C1 (after the CSRF and key proofs, so a forged post learns nothing more): a local owner's session
      // mutates only inside the console's admission of a row marked for it (which set the local owner this chain acts
      // as), and only while that still stands; anywhere else it is refused.
      if (who.authority !== "full") {
        const local = currentLocalOwner();
        if (local === null || local.account !== who.name || !localOwnerStandsNow(runtime.store, local)) return { status: 403, message: "Set a password to do this." };
      }
    }
    return null;
  }

  /**
   * The project a request views through — cookie sessions carry their open
   * project; bearer callers may name one per request, constrained by the
   * ceiling. Returns undefined when a named project is outside the ceiling:
   * that is a refusal, not a fallback.
   */
  function projectOf(who: Who, request: IncomingMessage): string | null | undefined {
    const fallback = () => restricted() ? admissionList()?.[0] ?? null : runtime.defaultProject;
    if (who.via === "cookie") {
      const selected = who.session.project;
      if (!restricted()) {
        if (selected === null || visible(selected)) return selected;
        // A saved selection can outlive the live ceiling, including its startup default.
        const project = fallback();
        return visible(project) ? project : null;
      }
      return selected !== null && visible(selected) ? selected : fallback();
    }
    const header = request.headers["x-standing-orders-project"];
    if (header === undefined) return fallback();
    if (Array.isArray(header)) return undefined;
    // A request's path, never resolved on this thread (project-identity.ts): a known identity or exactly a saved one.
    const canonical = identities().vouched(header, savedIdentities);
    if (canonical === undefined || !visible(canonical)) return undefined;
    return canonical;
  }

  /**
   * What a project-limited account may do at this address: a projection of the route table's `limited` column
   * (server/route-table.ts), never a hand-kept list. An address the table does not declare is instance-only.
   */
  function resolveRouteProject(source: RouteDeclaration['project'], url: URL, who: Who, request: IncomingMessage, body: URLSearchParams | null): string | null | undefined {
    const id = Number(url.pathname.split('/')[2]);
    const runRepo = (runId: number | null | undefined): string | null => {
      const run = runId == null ? null : runtime.store.getRun(runId);
      return run === null ? null : runtime.store.refForId(run.taskRef)?.repo ?? null;
    };
    switch (source) {
      case 'library-item': return runtime.libraryProject?.(who, request, url.pathname.split('/')[4]!);
      case 'none': return null;
      case 'session': return projectOf(who, request) ?? null;
      case 'form': return body?.get('repo')?.trim() || projectOf(who, request) || null;
      case 'form-path': {
        const path = body?.get('path')?.trim() ?? '';
        // Invalid/missing paths keep the opener's existing 400 response and recoverable form.
        // Never resolved here: an unknown path passes on to the opener, which resolves it off the thread and checks again.
        return path === '' ? null : identities().vouched(path, savedIdentities) ?? null;
      }
      case 'task': {
        const task = matchTaskPath(url.pathname, '(?:/[a-z-]+)?$');
        return task === null ? null : runtime.store.lookupRef(task.taskId)?.repo ?? null;
      }
      case 'task-ref': return Number.isSafeInteger(id) && id > 0 ? runtime.store.refForId(id)?.repo ?? null : null;
      case 'run': return runRepo(id);
      case 'decision': return runRepo(runtime.store.getDecision(id)?.run);
      case 'incident': return runRepo(runtime.store.openIncidents().find(one => one.id === id)?.run);
      case 'flow': {
        const flow = runtime.store.getFlow(id);
        // Archiving a workflow and cancelling its card stay open to whoever approves on the project.
        return flow !== null && (seesFlow(flow, who.name) || body !== null && /\/(?:archive|cancel)$/.test(url.pathname)) ? flow.repo : null;
      }
      case 'proposal': case 'coding': return runtime.actionTarget(url, who, request, body === null ? null : readForm(body, CONSOLE_FORMS.ledgerTarget)).repo;
      case 'conversation': return projectOf(who, request) ?? null;
      case 'adapter': throw new Error('A console route cannot delegate project admission to a protocol adapter');
    }
  }

  function projectRequestAllowed(route: RouteDeclaration, source: RouteDeclaration['project'], url: URL, who: Who, request: IncomingMessage, response: ServerResponse, body: URLSearchParams | null): boolean {
    const path = url.pathname;
    const project = resolveRouteProject(source, url, who, request, body);
    // General is an affirmative admission. An absent or hidden item must never use the open project.
    if (project === undefined) {
      refuse(response, who, 404, "Item unavailable.", "/library");
      return false;
    }
    if (restricted() && body !== null) {
      const repos = readForm(body, CONSOLE_FORMS.projectCeiling).getAll("repo");
      if (repos.length > 1 || repos.some(repo => repo.trim() !== "" && !visible(repo.trim()))) {
        refuse(response, who, 403, "That project is outside your access.", "/projects"); return false;
      }
    }
    if (!restricted()) {
      const allowed = project === null || visible(project) || (route.id === 'projects.retry-access' && (runtime.deferredProjectVisible?.(project) ?? false));
      if (!allowed) {
        if (source === 'form-path') refuse(response, who, 403, "that project is outside this console's reach", "/projects");
        else if (source === 'form') refuse(response, who, 403, "that project is outside what this server was configured to show", "/projects");
        else refuse(response, who, 404, "No such resource in your projects.", "/projects");
        return false;
      }
      return true;
    }
    if (source === 'form-path' && project !== null && !visible(project)) {
      refuse(response, who, 403, "that project is outside this console's reach", "/projects"); return false;
    }
    if (route?.id === 'engine.chat' && request.method === 'GET' && who.via === 'bearer' && who.principal !== undefined) return true;
    // Shared coordination has its own complete audience/project admission.
    // A person's open-project filter does not deny an explicitly scoped room.
    if (route?.limited === 'conversation' && request.method === 'GET' && who.via === 'cookie' && url.searchParams.get('private') !== '1' && ((!url.searchParams.has('task') && !url.searchParams.has('result')) || url.searchParams.has('conversation'))) {
      try {
        const snapshot = runtime.team.domain.snapshot({ name: who.name, generation: who.session.generation }, url.searchParams.get('conversation') ?? undefined, url.searchParams.get('lead') ?? undefined);
        if ((snapshot.leads.length > 0 || url.searchParams.get('team') === '1') && (!snapshot.selected || snapshot.selected.projects.every(visible))) return true;
      } catch { refuse(response, who, 404, 'This conversation is unavailable.', '/projects'); return false; }
    }
    // The person's own settings and saved objects (personal pairing, their chat-approval setting, their coding
    // sessions): each route separately proves cookie, standing, password and every project it names.
    if (route?.limited === "self") return true;
    if (route?.limited === "proposal") {
      const proposal=runtime.store.getLeadProposal(Number(path.split('/')[3])),action=proposal?.kind==='action'?sharedActionPayload(proposal.payload):null;
      const shared = proposal ? runtime.store.handle.prepare('SELECT id FROM team_conversation WHERE thread=?').get(proposal.thread) : null;
      if (shared && who.via === 'cookie') {
        try { const access = runtime.team.domain.access({ name: who.name, generation: who.session.generation }, String(shared['id']), 'contributor'); if (access.conversation.projects.every(visible)) return true; }
        catch { /* The same scoped refusal below also covers revoked membership. */ }
      }
      if(action&&proposal&&runtime.store.getLeadThread(proposal.thread)?.approver===who.name&&visible(action.repo)&&runtime.store.accountCanAccess(who.name,action.repo))return true;
      // A card about the person themselves (what their lead knows about them) is in no project.
      if(action&&proposal&&action.repo===''&&OWNER_ACTIONS.has(action.operation)&&runtime.store.getLeadThread(proposal.thread)?.approver===who.name)return true;
      refuse(response,who,404,'No such action in your projects.','/projects');return false;
    }
    // A task address whose id does not decode names no task.
    const undecodable = route?.project === "task" && matchTaskPath(path, "(?:/[a-z-]+)?$") === null;
    if (route === null || route.limited === "deny" || route.limited === "conversation" || undecodable) {
      refuse(response, who, 403, "This area requires instance access. Your account operates within its assigned projects.", "/projects");
      return false;
    }
    if (route.limited === "resource") {
      if (!visible(project)) {
        refuse(response, who, 404, "No such resource in your projects.", "/projects"); return false;
      }
    }
    // Every collection except the unscoped ones must have a concrete project;
    // NULL otherwise means all rows in legacy store APIs.
    if (route.limited !== "unscoped" && !visible(projectOf(who, request) ?? null)) {
      refuse(response, who, 403, "No assigned project is available. Ask an instance operator for access.", "/projects"); return false;
    }
    if (route.id === "board") {
      url.searchParams.delete("scope");
      if (url.searchParams.get("view") === "order") url.searchParams.delete("view");
    }
    // Work (S2a; Tasks before it, P1.4) keeps the board's rule: the queue's order view stays an instance view, never a limited person's.
    if ((route.id === "tasks" || route.id === "home") && url.searchParams.get("view") === "order") url.searchParams.set("view", "board");
    return true;
  }

  function workAccess() {
    // The reader's own lead's claims read "<name> is on it" (lead-voice.ts); nobody else's.
    return { principal: 'operator' as const, repos: admissionList(), includeUnplaced: visible(null), viewer: requestContext.getStore()?.actor ?? null };
  }
  function familyOf(taskId: string): TaskFamily | null {
    const access = workAccess();
    const load = () => runtime.store.taskFamilyOf(taskId, access.repos, access.includeUnplaced);
    const reads = pageReadsOf(runtime.store);
    return reads === null ? load() : structuredClone(reads.value(JSON.stringify(["family", taskId, access]), load));
  }

  // ---- identity ------------------------------------------------------------

  function identify(request: IncomingMessage, touch = true, limited = false, refusedToken?: { principal?: Principal; elsewhere?: boolean }, recordTokenUse = true): Who | null {
    // v101: an API token. Wrong ones spend the address's tries like a wrong password; expired or revoked ones, and a removed account's, name no one.
    const presented = /^Bearer (so_\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (presented !== undefined) {
      const source = runtime.joinSourceOf(request), at = runtime.clock().getTime();
      if (runtime.signInBudget.waitFor(source, at) > 0) return null;
      // The one credential check (api-tokens.ts): only a person's API token signs in here.
      const found = runtime.store.presentedCredential(presented);
      const kept = found?.kind === "person" ? runtime.store.apiTokenSecret(found.id) : null;
      if (kept === null) { runtime.signInBudget.failed(source, at); return null; }
      if (!tokenLive(kept.row, at)) return null;
      // v111: a token limited to some projects signs in only where its limit travels with it (the remote CLI and MCP,
      // through Principal.projects); the console's own pages and APIs check the account's access alone, so it is refused there.
      const account = runtime.store.accountOf(kept.row.account);
      if (account === null || account.revokedAt !== null) return null;
      const principal: Principal = { kind: "person", account: kept.row.account, generation: account.generation, scope: kept.row.access, tokenId: kept.row.id,
        projects: tokenProjects(tokenProjects(account.projects, kept.row.projects), oauthProjects(runtime.store, kept.row.id)) };
      // Preserve proof only for a refusal and its admission charge. This never makes an OAuth token a console login.
      if (!oauthTokenAllowed(runtime.store, kept.row.id, new URL(request.url ?? "/", "http://placeholder").pathname, new Date(at)) ||
          (kept.row.projects !== null && !limited)) {
        if (refusedToken !== undefined) refusedToken.principal = principal;
        return null;
      }
      // A second proof after waiting is still the same use. Cookie touch and token accounting are independent.
      if (recordTokenUse) runtime.store.touchApiToken(kept.row.id, new Date(at));
      return { name: kept.row.account, via: "bearer", role: kept.row.access === "read" ? "viewer" : account.role, token: kept.row.name, generation: account.generation, principal };
    }
    const bearer = /^Bearer (.+):(.+)$/.exec(request.headers.authorization ?? "");
    if (bearer !== null) {
      // A password on a request is a sign-in too: the same per-address tries and per-name lock.
      const source = runtime.joinSourceOf(request), at = runtime.clock().getTime();
      if (runtime.signInBudget.waitFor(source, at) > 0) return null;
      const authenticated = authenticateAccount(runtime.store, bearer[1] as string, bearer[2] as string);
      if (!authenticated.ok && authenticated.reason === "unknown") runtime.signInBudget.failed(source, at);
      return authenticated.ok && runtime.passwordAllowed(bearer[1] as string) ? { name: bearer[1] as string, via: "bearer", role: authenticated.role, generation: authenticated.generation } : null;
    }
    const cookies = request.headers.cookie ?? "";
    const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([0-9a-f]{64})`).exec(cookies);
    if (match === null) return null;
    // Local-owner slice 0: a local owner's session works only from this computer — a loopback peer naming a loopback
    // Host, with no forwarding header — on every request, not only when it was made. From anywhere else it signs in
    // no one, and is not touched (refusedToken.elsewhere says why, for the refusal).
    const found = lookupSession(match[1] as string, false);
    if (found !== null && found.authority !== "full" && !requestFromThisComputer(request)) {
      if (refusedToken !== undefined) refusedToken.elsewhere = true;
      return null;
    }
    const session = touch && found !== null ? lookupSession(match[1] as string, true) : found;
    return session === null ? null : { name: session.name, via: "cookie", session, role: session.role, authority: session.authority };
  }

  /**
   * Constant-time against the session table, small as it is — and every hit
   * is re-proved against time and the approver's credential generation. A
   * rotated credential kills its cookies the same way it kills its Telegram
   * bindings: authority derived from the old secret does not outlive it.
   */
  function lookupSession(candidate: string, touch = true): Session | null {
    const bytes = Buffer.from(candidate, "utf8");
    let found: [string, Session] | null = null;
    for (const [id, session] of runtime.sessions) {
      const stored = Buffer.from(id, "utf8");
      if (stored.length === bytes.length && timingSafeEqual(stored, bytes)) { found = [id, session]; break; }
    }
    // v101: not in memory, maybe from before a restart.
    if (found === null) { const loaded = runtime.sessions.load(candidate); if (loaded !== null) found = [candidate, loaded]; }
    for (const [id, session] of found === null ? [] : [found]) {
      const now = runtime.clock().getTime();
      if (!sessionWithinLifetime(session, now)) {
        runtime.sessions.delete(id);
        return null;
      }
      if (runtime.store.approverGeneration(session.name) !== session.generation) {
        runtime.sessions.delete(id);
        return null;
      }
      // v147: a local owner's session stands only while local mode is on, at the generation it was made under, for its
      // owner. Off, moved or changed hands: the session is ended, never read as full.
      if (session.authority !== "full" && !localBindingStands(localModeOf(runtime.store), { account: session.name, localGeneration: session.localGeneration })) {
        runtime.sessions.delete(id);
        return null;
      }
      // Ended in another process (or from Sessions): the cached copy is dropped, never used.
      if (!runtime.sessions.stillSaved(id)) { Map.prototype.delete.call(runtime.sessions, id); return null; }
      // Sessions are stamped on the server clock when they sign in, so a touch keeps lastSeen on that same clock.
      if (touch) { session.lastSeen = now; runtime.sessions.persist(session, true); }
      // A touch that found the session ended elsewhere dropped it: this request is not signed in by it.
      if (touch && !runtime.sessions.holds(session)) return null;
      return session;
    }
    return null;
  }

  /**
   * When this server is scoped to a repo, a run whose task belongs to a
   * different repo does not exist here — its evidence may hold that other
   * repo's diffs, and one console instance is one trust domain.
   */
  function runVisible(run: Run): boolean {
    return visible(taskRepoOf(run.taskRef));
  }
  // Defined last, so the reviewed functions above keep their places (password-freshness.test.ts).
  /** Project identities read without touching a folder (project-identity.ts); absent: the synchronous reads. */
  function identities(): ProjectIdentities { return runtime.identities ?? syncIdentities; }
  /** The projects `up` proved and admitted (each its own identity): what a request may name without a read. */
  function savedIdentities(): string[] { return runtime.managedRepos(); }
  /** visible() for a list of projects decided at one instant: the ceiling and the person's account read once, each
   * project then decided by the same rule (fast reads: a list read the account once per project). */
  const visibleNow = (): ((repo: string | null) => boolean) => {
    const actor = requestContext.getStore()?.actor;
    const ceiling = runtime.liveCeiling(), reaches = actor === undefined ? null : accountAccessOf(runtime.store, actor);
    return repo => rowVisible(ceiling, repo) && (reaches === null || reaches(repo));
  };
  function identifyRequest(...args: Parameters<typeof identify>): Who | null {
    const who = identify(...args);
    if (who?.via === "bearer") markBearer(who.name);
    return who;
  }

  return { authenticateApprover, authenticateCredential, authorizeMutation, projectOf, resolveRouteProject, projectRequestAllowed, identify: identifyRequest, lookupSession, restricted, visible, visibleNow, admissionList, codingActorAllowed, codingProjectAllowed, workAccess, familyOf, taskRepoOf, runVisible };
}
