import { readKey, readTag, unchanged } from "./server/conditional-read.js";
import { pendingAdvice, answerConsultation, confirmAndDispatchConsultation, ConsultationRefusal, declineConsultation, listConsultations } from "./lead-consultation.js";
import { verifyApproverStanding } from "./principal.js";
import type { Store } from "./store.js";
import { adapterPolicy } from "./server/route-policy.js";
import type { IncomingMessage, ServerResponse } from 'node:http';
import { LEAD_STARTER_PRESETS, TEAM_OPERATIONS, TEAM_MUTATIONS, teamScopeAllows, type TeamActor, type TeamExecute, type TeamRequest, type TeamResponse } from './team-contract.js';
import { limitWords, type Admission } from './request-budget.js';

export const TEAM_REQUEST_BYTES = 64 * 1024;
/** How long a password bearer's proof stands on a long live team stream (GET /live?room=team) before its password is
 * checked again. The account, its revocation and its credential generation are still rechecked on every signal. */
export const TEAM_PASSWORD_REVERIFY_MS = 5 * 60_000;
/** Account role belongs to HTTP authentication; API tokens carry their own scope. */
export type TeamHttpActor = TeamActor & { role?: 'approver' | 'viewer' };
export type TeamHttpOptions = {
  authenticate: (request: IncomingMessage) => TeamHttpActor | null | Promise<TeamHttpActor | null>;
  /** Recheck the original credential/session and current account, without extending idle expiry. */
  revalidate: (request: IncomingMessage, actor: TeamActor) => boolean;
  authorizeMutation: (request: IncomingMessage, actor: TeamActor) => boolean;
  execute: TeamExecute;
  consultations?: { store: Store; clock(): Date; repos(): readonly string[] };
  /** Source admission before credential verification. */
  admit?: (request: IncomingMessage) => Admission;
  /** Proved account/token admission, before reading the body or executing any operation. */
  admitAuthenticated?: (request: IncomingMessage, actor: TeamActor) => Admission;
};
const failure = (code: string, message: string): TeamResponse => ({ version: 1, ok: false, code, message });
function send(response: ServerResponse, status: number, value: TeamResponse, headers: Record<string, string> = {}): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  response.end(JSON.stringify(value));
}
async function body(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > TEAM_REQUEST_BYTES) throw new Error('too-large');
    chunks.push(bytes);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
function valid(value: unknown): value is TeamRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).every(key => key === 'operation' || key === 'args') &&
    typeof row.operation === 'string' && (TEAM_OPERATIONS as readonly string[]).includes(row.operation) &&
    !!row.args && typeof row.args === 'object' && !Array.isArray(row.args) &&
    !['actor', 'generation', 'authenticatedActor'].some(key => key in (row.args as object));
}

/** Authenticated browser and remote CLI share one operation boundary. Live
 * updates come from GET /live?room=team (server/live.ts). */
export async function handleTeamHttp(request: IncomingMessage, response: ServerResponse, options: TeamHttpOptions): Promise<boolean> {
  const url = new URL(request.url ?? '/', 'http://standing-orders.local');
  const list = url.pathname === "/api/consultations";
  const action = /^\/api\/consultations\/([a-f0-9-]{36})\/(confirm|decline|answer)$/.exec(url.pathname);
  if (!list && !action && url.pathname !== '/api/team') return false;
  const reject = (status: number, code: string, message: string) => { send(response, status, failure(code, message)); request.resume(); return true; };
  if ([...url.searchParams.keys()].some(key => /token|password|credential|authorization/i.test(key))) return reject(400, 'credentials-in-url', 'Credentials never travel in URLs.');
  const count = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization').length;
  if (count > 1) return reject(400, 'ambiguous-credentials', 'Send one authorization header.');
  const refuseAdmission = (admitted: Admission): boolean => {
    if (admitted.ok) return false;
    if (admitted.status === 503) return reject(503, 'limits-unavailable', 'Request limits could not be checked; nothing ran. Try again shortly.');
    send(response, 429, failure('rate-limited', limitWords(admitted.limit, admitted.retryAfter)), { 'retry-after': String(admitted.retryAfter) });
    request.resume();
    return true;
  };
  if (options.admit && refuseAdmission(options.admit(request))) return true;
  let actor: TeamHttpActor | null;
  try { actor = await options.authenticate(request); }
  catch { return reject(503, 'authentication-unavailable', 'Sign-in could not be checked.'); }
  if (!actor) return reject(401, 'unauthenticated', 'Sign in to continue.');
  if (options.admitAuthenticated && refuseAdmission(options.admitAuthenticated(request, actor))) return true;
  const policyPrincipal = () => ({ caller: request.headers.authorization ? 'bearer' as const : 'cookie' as const, capability: actor.principal?.scope ?? (actor.role === 'approver' ? 'act' as const : 'read' as const), token: actor.principal !== undefined });
  if (!adapterPolicy(policyPrincipal()).ok) return reject(403, 'read-only', 'Your token reads only. Use an act token for this.');
  const conversationId = url.searchParams.get('conversation') ?? undefined;
  let input: TeamRequest | undefined;
  let payload: unknown;
  if ((list && request.method !== "GET") || (action && request.method !== "POST"))
    return reject(405, "method-not-allowed", list ? "Use GET." : "Use POST.");
  if (request.method === 'GET') {
    const leadId = url.searchParams.get('lead');
    if (conversationId) input = { operation: 'show', args: { conversationId } };
    else if (url.searchParams.get('pins') === '1') input = { operation: 'pins', args: {} };
    else input = { operation: 'list', args: leadId ? { leadId } : {} };
  } else if (request.method === 'POST') {
    if (!options.authorizeMutation(request, actor)) return reject(403, 'csrf', 'Your sign-in changed. Reload before sending.');
    if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') return reject(415, 'invalid-content-type', 'Send application/json.');
    if (Number(request.headers['content-length'] ?? 0) > TEAM_REQUEST_BYTES) return reject(413, 'request-too-large', 'That message is too large.');
    let value: unknown;
    try { value = await body(request); }
    catch (error) { return reject(error instanceof Error && error.message === 'too-large' ? 413 : 400, 'invalid-body', 'Send a valid JSON request within the message limit.'); }
    if (action) payload = value;
    else if (valid(value)) input = value;
    else return reject(400, 'invalid-request', 'Choose a supported operation and its arguments.');
  } else return reject(405, 'method-not-allowed', 'Use GET or POST.');
  if (list || action) {
    const runtime = options.consultations;
    if (!runtime || actor.principal || actor.via !== "cookie" || request.headers.authorization ||
        !adapterPolicy(policyPrincipal(), "act").ok) return reject(403, "access", "Sign in to Chat as an approver.");
    if (action && action[2] !== "answer" && (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length))
      return reject(400, "invalid", "Use the saved request.");
    try {
      const { store } = runtime;
      const runConsult = () => {
        if (!options.revalidate(request, actor)) throw new ConsultationRefusal("access", "Sign in again.");
        const proof = verifyApproverStanding(store, actor.name, actor.generation, runtime.repos(), "personal");
        if (!proof.ok) throw new ConsultationRefusal("access", "Sign in again.");
        const ctx = { store, who: proof.who, now: runtime.clock() };
        if (!action) {
          if (url.searchParams.get("pending") === "1") return pendingAdvice(store, proof.who, ctx.now);
          const key = url.searchParams.get("thread");
          if (key === null) return listConsultations({ ...ctx, display: true });
          const thread = /^lead:[1-9]\d*$/.test(key) ? Number(key.slice(5)) :
            Number(store.handle.prepare("SELECT thread FROM team_conversation WHERE id=?").get(key)?.thread);
          if (!Number.isSafeInteger(thread)) throw new ConsultationRefusal("access", "Reopen this conversation.");
          return listConsultations({ ...ctx, thread, display: true });
        }
        const id = action[1]!;
        if (action[2] === "confirm") return confirmAndDispatchConsultation(ctx, id);
        if (action[2] === "decline") return declineConsultation(ctx, id);
        return answerConsultation(ctx, id, payload);
      };
      const result = action ? store.transact(runConsult) : runConsult();
      send(response, 200, { version: 1, ok: true, code: "ok", message: "", result });
    } catch (error) {
      if (error instanceof ConsultationRefusal)
        return reject(error.code === "access" ? 403 : error.code === "invalid" ? 400 : 409, error.code, error.message);
      return reject(503, "unavailable", "Requests are unavailable. Refresh and try again.");
    }
    return true;
  }
  if (!input || !options.revalidate(request, actor)) return reject(401, 'unauthenticated', 'Sign in to continue.');
  if (!adapterPolicy(policyPrincipal(), TEAM_MUTATIONS[input.operation] ? "act" : "read").ok || !teamScopeAllows(actor, input.operation)) return reject(403, 'read-only', 'Your token reads only. Use an act token for this.');
  try {
    const answer = await options.execute(actor, input);
    const result = answer.ok && input.operation === "list" && url.searchParams.get("starters") === "1"
      ? { ...answer, result: { starters: LEAD_STARTER_PRESETS } } : answer;
    // Team membership and read marks are checked by the operation itself. Never skip it on a workspace revision.
    if (request.method === "GET" && result.ok) {
      if (!options.revalidate(request, actor)) return reject(401, "unauthenticated", "Sign in to continue.");
      const body = JSON.stringify(result);
      const same = unchanged(request, response, readTag(readKey(request, actor), body));
      response.writeHead(same ? 304 : 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      response.end(same ? undefined : body);
      return true;
    }
    send(response, result.ok ? 200 : /forbidden|access|unauthor|member/.test(result.code) ? 403 : 409, result);
  } catch {
    send(response, 502, failure('delivery-unconfirmed', 'The response could not be confirmed. Check saved messages before sending again.'));
  }
  return true;
}
