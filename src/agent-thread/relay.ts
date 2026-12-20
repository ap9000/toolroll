/**
 * Loopback sign-in relay for interactive agent threads.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Store } from "../store.js";
import { interruptTurnAndStop, issueRelayGrant, revokeRelayGrant } from "./custody.js";
import { FLEXIBLE_RELAY_UPSTREAMS, FLEXIBLE_UNAVAILABLE, chargeFlexibleTurn, flexibleAvailable, flexibleTurn, onRelayCancel, relayCancel, type FlexibleCostBasis, type FlexibleTurnRow, type RelayCancel, type RelayUpstream } from "./guards.js";
import { signInEpochOf, signInForTurn, signInHoldsFor, signInRefusedBy, signInRefusedWords, signInStandsAt, type DispatchSignIn } from "./sign-in.js";

export { FLEXIBLE_RELAY_UPSTREAMS, relayCancel, type RelayCancel };
export type FlexibleRelayEndpoint = { url: string; token: string; revoke: () => void };
export type FlexibleRelay = { url: string; port: number; issue: (grant: { thread: string; turn: string; launch: string }) => FlexibleRelayEndpoint };
export type FlexibleRelayServer = FlexibleRelay & { thread: string; inFlight: () => number; close: () => Promise<void> };
export type FlexibleRelayRefusal = { ok: false; reason: "not-available" | "invalid-request" | "thread-unknown" | "no-state-folder"; message: string };

const START_WORDS = Object.freeze({ "not-available": FLEXIBLE_UNAVAILABLE, "invalid-request": "That isn't a thread Toolroll can start a sign-in relay for. Nothing was started.", "thread-unknown": "There's no such thread, or it isn't ready.", "no-state-folder": "Toolroll's state folder can't be found, so its sign-in relay can't start." } as const);
const refuse = (reason: keyof typeof START_WORDS): FlexibleRelayRefusal => ({ ok: false, reason, message: START_WORDS[reason] });
const LINUX_SECOND_RELAY_PORT = 1080;
export const relayUrlInside = (port: number, platform: NodeJS.Platform = process.platform): string => platform === "linux" ? `http://127.0.0.1:${LINUX_SECOND_RELAY_PORT}` : `http://127.0.0.1:${port}`;

type CallReason = "threads-off" | "unsettled" | "check-failed" | "credential-header" | "header" | "beta" | "route" | "too-many" | "no-turn" | "billing-mismatch" | "no-sign-in" | "sign-in-refused" | "body-too-large" | "body" | "model" | "max-tokens" | "server-tool" | "server-fetch";
export const RELAY_CALL_ANSWERS: Readonly<Record<CallReason, { status: number; type: string; message: string }>> = Object.freeze({
  "threads-off": { status: 403, type: "permission_error", message: "Interactive agent threads were turned off in Toolroll, so nothing was sent to the model." },
  unsettled: { status: 403, type: "permission_error", message: "Toolroll couldn't record an earlier model call in this turn yet, so it sent nothing more. Send your message again in a moment." },
  "check-failed": { status: 403, type: "permission_error", message: "Toolroll couldn't check whether this thread may still use Claude, so nothing was sent. Send your message again; if this keeps happening, restart Toolroll." },
  "credential-header": { status: 400, type: "invalid_request_error", message: "Toolroll's sign-in relay chooses the credential itself: a call can't carry its own key, sign-in or service override." },
  header: { status: 400, type: "invalid_request_error", message: "A request header isn't in a form Toolroll's sign-in relay accepts." },
  beta: { status: 400, type: "invalid_request_error", message: "That anthropic-beta feature isn't one Toolroll's sign-in relay allows." },
  route: { status: 404, type: "not_found_error", message: "Toolroll's sign-in relay only forwards messages and token counts." },
  "too-many": { status: 429, type: "rate_limit_error", message: "This thread has too many model calls running at once. Try again when one finishes." },
  "no-turn": { status: 409, type: "invalid_request_error", message: "This thread has no turn running, so nothing was sent to the model." },
  "billing-mismatch": { status: 403, type: "permission_error", message: "This turn was admitted for a different kind of Claude sign-in than the one saved, so nothing was sent." },
  "no-sign-in": { status: 403, type: "permission_error", message: "The person who started this thread has no Claude sign-in for threads that counts now (none saved, removed, or their account changed), so nothing was sent. Save one in Settings → General, or with `toolroll config set flexible-sign-in`." },
  "sign-in-refused": { status: 403, type: "permission_error", message: "Claude didn't accept this Claude sign-in for threads earlier, so nothing was sent. Save a new one in Settings → General, or with `toolroll config set flexible-sign-in`." },
  "body-too-large": { status: 413, type: "request_too_large", message: "That request is larger than Toolroll's sign-in relay forwards." },
  body: { status: 400, type: "invalid_request_error", message: "That request isn't JSON Toolroll's sign-in relay can read." },
  model: { status: 400, type: "invalid_request_error", message: "That model isn't one this turn may use." },
  "max-tokens": { status: 400, type: "invalid_request_error", message: "max_tokens is missing or larger than Toolroll's sign-in relay allows." },
  "server-tool": { status: 400, type: "invalid_request_error", message: "Server tools and connectors would reach the network outside this thread's proxy, so Toolroll's sign-in relay doesn't forward them." },
  "server-fetch": { status: 400, type: "invalid_request_error", message: "That request asks the model service to fetch something itself (a URL or a stored file), outside this thread's proxy, so Toolroll's sign-in relay doesn't forward it. Send the content inline." },
});

const TURN_ENDING_REFUSALS: ReadonlySet<CallReason> = new Set(["no-sign-in", "sign-in-refused", "billing-mismatch", "threads-off"]);
const UNAUTHORIZED = "This relay token isn't authorized (it was never issued, its launch ended, or its thread was stopped).";
const jsonRes = (res: ServerResponse, status: number, body: string, extra: OutgoingHttpHeaders = {}) => { if (res.headersSent) res.destroy(); else res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra }).end(body); };
const errorBody = (type: string, message: string) => JSON.stringify({ type: "error", error: { type, message } });

const KEY_SHAPE = /sk-ant-[A-Za-z0-9_-]{6,}/g, REDACTED = "[redacted]", FRAGMENT = 8;
function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join(REDACTED);
  return out.replace(KEY_SHAPE, REDACTED);
}
function fragmentsOf(secret: string): string[] {
  const body = secret.replace(/^sk-ant-[a-z]{2,8}\d{0,3}-/, ""), out: string[] = [];
  for (let at = 0; at + FRAGMENT <= body.length; at++) out.push(body.slice(at, at + FRAGMENT));
  return out;
}
const unescaped = (t: string): string => t.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, "/");
const leaks = (text: string, secrets: readonly string[]): boolean => [text, unescaped(text)].some(f => redact(f, secrets) !== f || secrets.some(s => fragmentsOf(s).some(p => f.includes(p))));
function redactDeep(v: unknown, secrets: readonly string[]): unknown {
  if (typeof v === "string") return redact(v, secrets);
  if (Array.isArray(v)) return v.map(o => redactDeep(o, secrets));
  return v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, o]) => [redact(k, secrets), redactDeep(o, secrets)])) : v;
}
const redactHeader = (v: string | string[], secrets: readonly string[]) => Array.isArray(v) ? v.map(o => leaks(o, secrets) ? REDACTED : o) : leaks(v, secrets) ? REDACTED : v;
function sanitizedJson(text: string, secrets: readonly string[]): string | null {
  try { const out = JSON.stringify(redactDeep(JSON.parse(text) as unknown, secrets)); return leaks(out, secrets) ? null : out; } catch { return null; }
}
function sanitizeEvent(event: string, secrets: readonly string[]): string {
  if (!leaks(event, secrets)) return event;
  const lines = event.split(/\r?\n/), name = lines.find(l => l.startsWith("event:")), data = lines.filter(l => l.startsWith("data:")).map(l => l.slice(5).replace(/^ /, "")).join("\n");
  const clean = data === "" ? null : sanitizedJson(data, secrets);
  return clean === null ? "" : `${name === undefined ? "" : `${redact(name, secrets)}\n`}data: ${clean}\n\n`;
}
const sanitizeWhole = (t: string, s: readonly string[]) => (!leaks(t, s) ? t : sanitizedJson(t, s));

const sha256 = (t: string): string => createHash("sha256").update(t, "utf8").digest("hex");
const RELAY_TOKEN = /^tr-relay-[0-9a-f]{48}$/;
type Grant = { digest: string; thread: string; launch: string; holder: string };
function grantOf(store: Store, token: string): Grant | null {
  if (!RELAY_TOKEN.test(token)) return null;
  const digest = sha256(token);
  const row = store.handle.prepare("SELECT g.token_digest AS digest, g.thread AS thread, g.launch AS launch, l.holder AS holder FROM flexible_relay_grant g JOIN flexible_thread_launch l ON l.id = g.launch AND l.thread = g.thread WHERE g.token_digest = ? AND g.revoked_at IS NULL AND l.state = 'live'").get(digest);
  if (row === undefined) return null;
  const stored = Buffer.from(String(row["digest"]), "hex"), given = Buffer.from(digest, "hex");
  return stored.length === given.length && timingSafeEqual(stored, given) ? { digest, thread: String(row["thread"]), launch: String(row["launch"]), holder: String(row["holder"]) } : null;
}
const grantStillLive = (store: Store, digest: string): boolean => store.handle.prepare("SELECT 1 AS ok FROM flexible_relay_grant g JOIN flexible_thread_launch l ON l.id = g.launch AND l.thread = g.thread WHERE g.token_digest = ? AND g.revoked_at IS NULL AND l.state = 'live'").get(digest) !== undefined;
function authorizedNow(store: Store, digest: string, turn: string, person: string, epoch: number): boolean {
  try {
    return store.handle.prepare("SELECT 1 AS ok FROM flexible_relay_grant g JOIN flexible_thread_launch l ON l.id = g.launch AND l.thread = g.thread JOIN thread_turn t ON t.id = ? AND t.thread = g.thread AND t.status = 'running' WHERE g.token_digest = ? AND g.revoked_at IS NULL AND l.state = 'live'").get(turn, digest) !== undefined && signInHoldsFor(store, { turn, person, epoch });
  } catch { return false; }
}

const SSE_EVENT_LIMIT = 1024 * 1024, PARSE_LIMIT = 16 * 1024 * 1024, ERROR_BODY_LIMIT = 64 * 1024, UPSTREAM_IDLE_MS = 10 * 60_000, WATCH_MS = 250;
function currentTurn(store: Store, thread: string, grant: Grant, provider: string): FlexibleTurnRow | null {
  const rows = store.handle.prepare("SELECT id FROM thread_turn WHERE thread = ? AND status = 'running'").all(thread);
  if (rows.length !== 1) return null;
  const turn = flexibleTurn(store, String(rows[0]!["id"])), starter = store.handle.prepare("SELECT created_by FROM flexible_thread WHERE id = ?").get(thread)?.["created_by"];
  return turn !== null && turn.status === "running" && turn.provider === provider && turn.holder === grant.holder && typeof starter === "string" && turn.owner === starter ? turn : null;
}

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Meter = { feed: (text: string) => void; finish: () => { complete: boolean; usage: Usage }; stopped: () => boolean };
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
function anthropicMeter(route: "messages" | "count-tokens", streamed: boolean): Meter {
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let broken = false, started = false, stopped = false, errored = false, buffer = "", startUsage = false, deltaUsage = false, read: { complete: boolean; usage: Usage } | null = null;
  const has = (raw: unknown, req: readonly string[]) => raw !== null && typeof raw === "object" && !Array.isArray(raw) && req.every(k => count((raw as Record<string, unknown>)[k]) !== null);
  const take = (raw: unknown) => {
    if (raw === null || typeof raw !== "object") return;
    const u = raw as Record<string, unknown>;
    const max = (k: keyof Usage, v: unknown) => { const n = count(v); if (n !== null) usage[k] = Math.max(usage[k], n); else if (v !== undefined && v !== null) broken = true; };
    max("input", u["input_tokens"]); max("output", u["output_tokens"]); max("cacheRead", u["cache_read_input_tokens"]); max("cacheWrite", u["cache_creation_input_tokens"]);
  };
  const event = (block: string) => {
    const data = block.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).replace(/^ /, "")).join("\n");
    if (data === "") return;
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(data) as Record<string, unknown>; } catch { broken = true; return; }
    if (parsed["type"] === "message_start") { started = true; const raw = (parsed["message"] as Record<string, unknown> | undefined)?.["usage"]; if (has(raw, ["input_tokens", "output_tokens"])) startUsage = true; take(raw); }
    else if (parsed["type"] === "message_delta") { if (has(parsed["usage"], ["output_tokens"])) deltaUsage = true; take(parsed["usage"]); }
    else if (parsed["type"] === "message_stop") stopped = true;
    else if (parsed["type"] === "error") errored = true;
  };
  return {
    stopped: () => stopped,
    feed(text) {
      if (broken) return;
      buffer += text;
      if (!streamed) { if (buffer.length > PARSE_LIMIT) { broken = true; buffer = ""; } return; }
      for (let at = buffer.search(/\r?\n\r?\n/); at >= 0; at = buffer.search(/\r?\n\r?\n/)) { event(buffer.slice(0, at)); buffer = buffer.slice(at + buffer.slice(at).match(/^\r?\n\r?\n/)![0].length); }
      if (buffer.length > SSE_EVENT_LIMIT) { broken = true; buffer = ""; }
    },
    finish() {
      return read ??= (() => {
        if (streamed) { if (!broken && buffer.trim() !== "") event(buffer); return { complete: !broken && started && startUsage && deltaUsage && stopped && !errored, usage }; }
        if (broken) return { complete: false, usage };
        try {
          const p = JSON.parse(buffer) as Record<string, unknown>;
          if (route === "count-tokens") return { complete: count(p["input_tokens"]) !== null, usage };
          take(p["usage"]);
          return { complete: !broken && p["type"] === "message" && has(p["usage"], ["input_tokens", "output_tokens"]), usage };
        } catch { return { complete: false, usage }; }
      })();
    },
  };
}
const USAGE_READERS: Readonly<Record<RelayUpstream["usage"], (route: "messages" | "count-tokens", streamed: boolean) => Meter>> = Object.freeze({ "anthropic-messages": anthropicMeter });

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function jsonShapeProblem(text: string): string | null {
  const stack: { object: boolean; keys: Set<string>; expectKey: boolean }[] = [];
  let at = 0, top = true;
  while (at < text.length && /[\s]/.test(text[at]!)) at++;
  if (text[at] !== "{") return "the request isn't one JSON object";
  while (at < text.length) {
    const c = text[at]!;
    if (c === "{" || c === "[") {
      if (!top && stack.length === 0) return "more than one JSON value";
      top = false;
      if (stack.length >= 64) return "the request is nested too deeply";
      stack.push({ object: c === "{", keys: new Set(), expectKey: c === "{" }); at++;
    } else if (c === "}" || c === "]") { stack.pop(); at++; }
    else if (c === '"') {
      const start = at++;
      while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
      at++;
      const frame = stack.at(-1);
      if (frame?.object === true && frame.expectKey) {
        let key: string;
        try { key = JSON.parse(text.slice(start, at)) as string; } catch { return null; }
        if (RESERVED_KEYS.has(key)) return `the reserved key ${key}`;
        if (frame.keys.has(key)) return `the key ${key.slice(0, 40)} is repeated`;
        frame.keys.add(key); frame.expectKey = false;
      }
    } else if (c === ",") { const frame = stack.at(-1); if (frame?.object === true) frame.expectKey = true; at++; }
    else { if (stack.length === 0 && !/\s/.test(c)) return "more than one JSON value"; at++; }
  }
  return null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const WEB_SEARCH_TOOL_KEYS = new Set(["type", "name", "max_uses", "allowed_domains", "blocked_domains", "user_location", "cache_control"]);
const USER_LOCATION_KEYS = new Set(["type", "city", "region", "country", "timezone"]);
const CACHE_CONTROL_KEYS = new Set(["type", "ttl"]);
const SERVER_TOOL_USE_KEYS = new Set(["type", "id", "name", "input", "cache_control"]);
const WEB_SEARCH_RESULT_BLOCK_KEYS = new Set(["type", "tool_use_id", "content", "cache_control"]);
const WEB_SEARCH_RESULT_ITEM_KEYS = new Set(["type", "url", "title", "encrypted_content", "page_age"]);
const WEB_SEARCH_ERROR_KEYS = new Set(["type", "error_code"]);
const FORBIDDEN_TOOL_KEYS = new Set(["container", "mcp_server_name", "server_name", "allowed_callers"]);

function validCacheControl(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObject(value) || value["type"] !== "ephemeral") return false;
  if (!Object.keys(value).every(k => CACHE_CONTROL_KEYS.has(k))) return false;
  return value["ttl"] === undefined || (typeof value["ttl"] === "string" && value["ttl"].length <= 32);
}

function validDomainList(value: unknown): boolean {
  if (value === undefined) return true;
  return Array.isArray(value) && value.length <= 200 && value.every(d => typeof d === "string" && d.length > 0 && d.length <= 253);
}

function validUserLocation(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isPlainObject(value) || value["type"] !== "approximate") return false;
  if (!Object.keys(value).every(k => USER_LOCATION_KEYS.has(k))) return false;
  for (const key of ["city", "region", "country", "timezone"] as const) {
    const v = value[key];
    if (v !== undefined && v !== null && (typeof v !== "string" || v.length > 200)) return false;
  }
  return true;
}

function validAllowedServerTool(tool: Record<string, unknown>, expectedName: string): boolean {
  if (tool["name"] !== expectedName) return false;
  if (!Object.keys(tool).every(k => WEB_SEARCH_TOOL_KEYS.has(k))) return false;
  const maxUses = tool["max_uses"];
  if (maxUses !== undefined && (typeof maxUses !== "number" || !Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 100)) return false;
  if (!validDomainList(tool["allowed_domains"]) || !validDomainList(tool["blocked_domains"])) return false;
  if (!validUserLocation(tool["user_location"]) || !validCacheControl(tool["cache_control"])) return false;
  return true;
}

/** A vendor's search is charged per search, which the relay's token meter doesn't count: on an API key it stays refused. */
function refusedToolIn(parsed: Record<string, unknown>, upstream: RelayUpstream, billing: "api-key" | "subscription"): string | null {
  const top = upstream.refusedFields.find(f => parsed[f] !== undefined);
  if (top !== undefined) return top;
  if (parsed["tools"] === undefined) return null;
  if (!Array.isArray(parsed["tools"])) return "tools";
  for (const entry of parsed["tools"] as unknown[]) {
    if (!isPlainObject(entry)) return "tools";
    if (Object.keys(entry).some(k => FORBIDDEN_TOOL_KEYS.has(k))) return "tools";
    const type = entry["type"];
    if (type === undefined) continue;
    if (typeof type !== "string") return "tools";
    if (upstream.clientToolTypes.includes(type)) continue;
    if (billing === "subscription" && Object.hasOwn(upstream.serverToolTypes, type) && validAllowedServerTool(entry, upstream.serverToolTypes[type]!)) continue;
    return "tools";
  }
  return null;
}

function validServerToolUse(block: Record<string, unknown>, allowedNames: readonly string[], where: string): string | null {
  if (!Object.keys(block).every(k => SERVER_TOOL_USE_KEYS.has(k))) return `${where} has a server_tool_use with disallowed fields`;
  if (typeof block["id"] !== "string" || block["id"].length === 0 || block["id"].length > 200) return `${where} has a server_tool_use without an id`;
  if (typeof block["name"] !== "string" || !allowedNames.includes(block["name"])) return `${where} has a server_tool_use for a refused tool`;
  const input = block["input"];
  if (!isPlainObject(input) || !Object.keys(input).every(k => k === "query")) return `${where} has a server_tool_use with disallowed input`;
  if (input["query"] !== undefined && typeof input["query"] !== "string") return `${where} has a server_tool_use with non-text query`;
  if (!validCacheControl(block["cache_control"])) return `${where} has a server_tool_use with invalid cache_control`;
  return null;
}

function validWebSearchToolResult(block: Record<string, unknown>, where: string): string | null {
  if (!Object.keys(block).every(k => WEB_SEARCH_RESULT_BLOCK_KEYS.has(k))) return `${where} has a web_search_tool_result with disallowed fields`;
  if (typeof block["tool_use_id"] !== "string" || block["tool_use_id"].length === 0 || block["tool_use_id"].length > 200) return `${where} has a web_search_tool_result without a tool_use_id`;
  if (!validCacheControl(block["cache_control"])) return `${where} has a web_search_tool_result with invalid cache_control`;
  const content = block["content"];
  if (Array.isArray(content)) {
    for (const item of content as unknown[]) {
      if (!isPlainObject(item) || item["type"] !== "web_search_result") return `${where} has a web_search_tool_result with a disallowed item`;
      if (!Object.keys(item).every(k => WEB_SEARCH_RESULT_ITEM_KEYS.has(k))) return `${where} has a web_search_result with disallowed fields`;
      if (typeof item["url"] !== "string" || typeof item["title"] !== "string" || typeof item["encrypted_content"] !== "string") return `${where} has a malformed web_search_result`;
      if (item["page_age"] !== undefined && item["page_age"] !== null && typeof item["page_age"] !== "string") return `${where} has a malformed web_search_result page_age`;
    }
    return null;
  }
  if (isPlainObject(content) && content["type"] === "web_search_tool_result_error" && Object.keys(content).every(k => WEB_SEARCH_ERROR_KEYS.has(k)) && typeof content["error_code"] === "string") {
    return null;
  }
  return `${where} has a malformed web_search_tool_result`;
}

function serverFetchIn(body: Record<string, unknown>, upstream: RelayUpstream): string | null {
  const allowed = upstream.contentBlocks;
  const serverNames = Object.values(upstream.serverToolTypes);
  const blocks = (value: unknown, where: string, depth: number, allowServerSearch: boolean): string | null => {
    if (typeof value === "string" || value === undefined) return null;
    if (!Array.isArray(value)) return `${where} isn't text or a list of blocks`;
    if (depth > 8) return `${where} is nested too deeply`;
    for (const one of value) {
      if (one === null || typeof one !== "object" || Array.isArray(one)) return `${where} has a block that isn't one`;
      const block = one as Record<string, unknown>, type = typeof block["type"] === "string" ? block["type"] : "";
      if (allowServerSearch && depth === 0 && type === "server_tool_use") {
        const problem = validServerToolUse(block, serverNames, where);
        if (problem !== null) return problem;
        continue;
      }
      if (allowServerSearch && depth === 0 && upstream.serverResultBlocks.includes(type)) {
        const problem = validWebSearchToolResult(block, where);
        if (problem !== null) return problem;
        continue;
      }
      const sources = Object.hasOwn(allowed, type) ? allowed[type]! : null;
      if (sources === null) return `${where} has a ${type.slice(0, 40) || "nameless"} block`;
      if (block["file_id"] !== undefined) return `${where} names a stored file`;
      if (block["source"] !== undefined) {
        const source = block["source"];
        if (source === null || typeof source !== "object" || Array.isArray(source)) return `${where} has a ${type} source that isn't one`;
        const kind = typeof (source as Record<string, unknown>)["type"] === "string" ? (source as Record<string, unknown>)["type"] as string : "";
        if (!sources.includes(kind)) return `${where} has a ${type} from a ${kind.slice(0, 40) || "nameless"} source`;
        if (kind === "content") { const inner = blocks((source as Record<string, unknown>)["content"], `${where} ${type}`, depth + 1, false); if (inner !== null) return inner; }
      }
      if (type === "tool_result") { const inner = blocks(block["content"], `${where} tool result`, depth + 1, false); if (inner !== null) return inner; }
    }
    return null;
  };
  const system = blocks(body["system"], "system", 0, false);
  if (system !== null) return system;
  const messages = body["messages"];
  if (messages !== undefined && !Array.isArray(messages)) return "messages isn't a list";
  for (const m of (messages ?? []) as unknown[]) {
    if (m === null || typeof m !== "object" || Array.isArray(m)) return "a message isn't one";
    const msg = m as Record<string, unknown>;
    const inner = blocks(msg["content"], "a message", 0, msg["role"] === "assistant");
    if (inner !== null) return inner;
  }
  return null;
}

const UPSTREAM_OF: Readonly<Record<string, keyof typeof FLEXIBLE_RELAY_UPSTREAMS>> = Object.freeze({ claude: "claude" });
const PASS_BACK = /^(?:content-type|request-id|retry-after|x-should-retry|anthropic-ratelimit-[a-z0-9-]+)$/, THREAD_ID = /^[0-9a-f]{32}$/;
type CallRecord = { turn: string | null; at: string; route: "messages" | "count-tokens" | "other"; model: string | null; streamed: boolean; status: "completed" | "incomplete" | "upstream-error" | "redirect-refused" | "aborted" | "refused"; reason: CallReason | null; httpStatus: number | null; usage: Usage; charge: { costUsd: number | null; incomplete: boolean } | null; detail: string | null; signIn?: { person: string; generation: string; epoch?: number } | null; signInRefused?: boolean };

export async function startFlexibleRelay(store: Store, input: { thread: string; log?: (line: string) => void }): Promise<FlexibleRelayServer | FlexibleRelayRefusal> {
  if (!flexibleAvailable(store)) return refuse("not-available");
  if (typeof input?.thread !== "string" || !THREAD_ID.test(input.thread) || (input.log !== undefined && typeof input.log !== "function")) return refuse("invalid-request");
  const thread = input.thread, row = store.handle.prepare("SELECT state FROM flexible_thread WHERE id = ?").get(thread);
  if (row === undefined || row["state"] !== "ready") return refuse("thread-unknown");
  const file = store.databaseFile();
  let state: string;
  try { if (!file || file === ":memory:") return refuse("no-state-folder"); state = dirname(realpathSync(file)); } catch { return refuse("no-state-folder"); }
  const log = (line: string) => { try { input.log?.(redact(line)); } catch { /* ignore listener errors */ } };
  type Live = { digest: string; launch: string; turn: string; person: string; epoch: number; cut: boolean; abort: (why: string) => void };
  const calls = new Set<Live>(), ours = new Set<number>(), instance = randomBytes(16).toString("hex"), unsettled = new Map<number, () => boolean>();
  let pending = 0, closing = false;

  const settle = (grant: Grant, record: CallRecord, secrets: readonly string[], reservation: number | null = null): boolean => {
    let written = false;
    try {
      store.transact(() => {
        if (reservation !== null && Number(store.handle.prepare("DELETE FROM thread_relay_pending WHERE id = ?").run(reservation).changes) !== 1) { written = true; return; }
        let cost = 0, basis: FlexibleCostBasis | null = null, detail = record.detail;
        if (record.status !== "refused" && record.turn !== null) {
          const u = record.usage, charged = record.charge === null ? null : chargeFlexibleTurn(store, { turn: record.turn, usage: { tokensIn: u.input + u.cacheRead + 2 * u.cacheWrite, tokensOut: u.output, costUsd: record.charge.costUsd }, ...(record.model === null ? {} : { model: record.model }), incomplete: record.charge.incomplete });
          if (charged !== null && charged.ok) { cost = charged.costMicrousd; basis = charged.basis; }
          else {
            const unknown = chargeFlexibleTurn(store, { turn: record.turn, usage: { tokensIn: 0, tokensOut: 0, costUsd: null }, incomplete: true });
            if (!unknown.ok) throw new Error(`the call couldn't be charged: ${charged === null ? "no charge" : charged.reason}, then ${unknown.reason}`);
            basis = "unknown"; detail = `${detail ?? ""}${detail ? "; " : ""}its usage couldn't be charged (${charged === null ? "no charge" : charged.reason}), so it counts as unknown`;
          }
        }
        const refused = record.status === "refused", signIn = record.signIn ?? null, signInRefused = signIn !== null && record.signInRefused === true && record.status === "upstream-error";
        store.handle.prepare("INSERT INTO thread_relay_call (thread, turn, launch, upstream, at, ended_at, route, model, streamed, status, reason, http_status, tokens_in, tokens_out, cache_read, cache_write, cost_microusd, cost_basis, detail, sign_in_person, sign_in_generation, sign_in_refused, sign_in_epoch) VALUES (?, ?, ?, 'claude', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(thread, record.turn, grant.launch, record.at, new Date().toISOString(), record.route, record.model !== null && record.model.length <= 200 ? record.model : null, record.streamed ? 1 : 0, record.status, record.reason, record.httpStatus, refused ? 0 : record.usage.input, refused ? 0 : record.usage.output, refused ? 0 : record.usage.cacheRead, refused ? 0 : record.usage.cacheWrite, cost, basis, detail === null ? null : redact(detail, secrets).slice(0, 500), signIn?.person ?? null, signIn?.generation ?? null, signInRefused ? 1 : null, signIn?.epoch ?? null);
        if (signInRefused && record.turn !== null && record.httpStatus !== null) interruptTurnAndStop(store, { turn: record.turn, words: signInRefusedWords(record.httpStatus), reason: "Claude refused its owner's sign-in for threads", at: new Date().toISOString(), launch: grant.launch });
        if (refused && record.turn !== null && record.reason !== null && TURN_ENDING_REFUSALS.has(record.reason)) interruptTurnAndStop(store, { turn: record.turn, words: RELAY_CALL_ANSWERS[record.reason].message, reason: `the relay refused its call (${record.reason})`, at: new Date().toISOString(), launch: grant.launch });
        written = true;
      });
    } catch (error) { log(redact(`relay: a call's record couldn't be written (its reservation holds the thread until it is): ${error instanceof Error ? error.message : String(error)}`, secrets)); return false; }
    log(redact(`relay call ${record.status}${record.reason === null ? "" : ` (${record.reason})`} · ${record.route} · ${record.model ?? "-"} · ${record.httpStatus ?? "-"}${record.detail === null ? "" : ` · ${record.detail}`}`, secrets));
    return written;
  };
  const reconcile = (r: Record<string, unknown>): void => {
    const id = Number(r["id"]), turnId = String(r["turn"]), free = r["route"] === "count-tokens";
    if (Number(store.handle.prepare("DELETE FROM thread_relay_pending WHERE id = ?").run(id).changes) !== 1) return;
    const charged = chargeFlexibleTurn(store, { turn: turnId, usage: { tokensIn: 0, tokensOut: 0, costUsd: free ? 0 : null }, incomplete: !free });
    if (!charged.ok) throw new Error(`its reservation couldn't be reconciled: ${charged.reason}`);
    store.handle.prepare("INSERT INTO thread_relay_call (thread, turn, launch, upstream, at, ended_at, route, model, streamed, status, reason, http_status, cost_microusd, cost_basis, detail, sign_in_person, sign_in_generation, sign_in_epoch) VALUES (?, ?, ?, 'claude', ?, ?, ?, NULL, 0, 'incomplete', NULL, NULL, 0, ?, ?, ?, ?, ?)")
      .run(thread, turnId, String(r["launch"]), String(r["reserved_at"]), new Date().toISOString(), free ? "count-tokens" : "messages", charged.basis, free ? "a token count whose record was lost; it costs nothing" : "its charge was never recorded, so it counts as unknown", r["sign_in_person"] ?? null, r["sign_in_generation"] ?? null, r["sign_in_epoch"] ?? null);
    unsettled.delete(id);
  };
  const sweep = (): void => {
    let rows: Record<string, unknown>[];
    try { rows = store.handle.prepare("SELECT id, turn, launch, relay, route, reserved_at, sign_in_person, sign_in_generation, sign_in_epoch FROM thread_relay_pending WHERE thread = ? ORDER BY id").all(thread) as Record<string, unknown>[]; } catch { return; }
    for (const r of rows) {
      if (ours.has(Number(r["id"]))) continue;
      if (r["relay"] === instance) { try { if (flexibleTurn(store, String(r["turn"]))?.status === "running") continue; } catch { continue; } }
      try { store.transact(() => reconcile(r)); } catch (e) { log(`relay: a reservation couldn't be reconciled yet: ${e instanceof Error ? e.message : String(e)}`); }
    }
  };

  type Forwarded = { status: CallRecord["status"]; httpStatus: number | null; usage: Usage; charge: CallRecord["charge"]; detail: string | null; streamed: boolean; signInRefused: boolean };
  const forward = (target: URL, headers: OutgoingHttpHeaders, body: Buffer, response: ServerResponse, route: "messages" | "count-tokens", streamedAsked: boolean, upstream: RelayUpstream, secrets: readonly string[], started: (live: Live) => void, grant: Grant, turn: string, person: string, epoch: number, ended: (res: Forwarded) => void) => new Promise<Live>(resolve => {
    const free = route === "count-tokens";
    let sent = false, settled = false, streamed = streamedAsked, meter: Meter | null = null;
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing = send({ protocol: target.protocol, hostname: target.hostname, port: target.port === "" ? undefined : Number(target.port), method: "POST", path: `${target.pathname}${target.search}`, headers, agent: false, timeout: UPSTREAM_IDLE_MS, ...(target.protocol === "https:" ? { servername: target.hostname } : {}) });
    const finish = (status: CallRecord["status"], httpStatus: number | null, detail: string | null, complete: boolean, answer: () => void = () => {}, signInRefused = false) => {
      if (settled) return;
      settled = true;
      const usage = meter?.finish().usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const charge = free || (!sent && !complete) || status === "upstream-error" || status === "redirect-refused" ? { costUsd: 0, incomplete: false } : complete ? { costUsd: null, incomplete: false } : { costUsd: null, incomplete: true };
      try { ended({ status, httpStatus, usage, charge, detail, streamed, signInRefused }); } finally { try { answer(); } catch { /* hung up */ } resolve(live); }
    };
    const live: Live = {
      digest: grant.digest, launch: grant.launch, turn, person, epoch, cut: false,
      abort: why => { live.cut = true; outgoing.destroy(); finish("aborted", null, why, false, () => jsonRes(response, 409, errorBody("invalid_request_error", `Stopped: ${why}.`))); },
    };
    started(live);
    outgoing.on("timeout", () => outgoing.destroy(new Error("the model service stopped answering")));
    outgoing.on("error", error => { if (!settled) finish(sent ? "incomplete" : "upstream-error", null, redact(`the model service couldn't be reached: ${error.message}`, secrets), false, () => jsonRes(response, 502, errorBody("api_error", "Toolroll's sign-in relay couldn't reach the model service."))); });
    outgoing.on("finish", () => { sent = true; });
    response.on("close", () => { if (!response.writableFinished && !settled) { outgoing.destroy(); finish("aborted", null, "the agent hung up", false); } });
    outgoing.on("response", answer => {
      const status = answer.statusCode ?? 502;
      if (status >= 300 && status < 400) { answer.resume(); finish("redirect-refused", status, "a redirect, not followed", false, () => jsonRes(response, 502, errorBody("api_error", "The model service answered with a redirect, which Toolroll's sign-in relay doesn't follow."))); return; }
      if (status < 200 || status >= 300) {
        const parts: Buffer[] = []; let size = 0;
        answer.on("data", (c: Buffer) => { if (size < ERROR_BODY_LIMIT) { parts.push(c); size += c.length; } });
        answer.on("end", () => {
          const raw = Buffer.concat(parts).toString("utf8").slice(0, ERROR_BODY_LIMIT);
          let parsed: unknown; try { parsed = JSON.parse(raw) as unknown; } catch { parsed = undefined; }
          let out = parsed !== null && typeof parsed === "object" ? JSON.stringify(redactDeep(parsed, secrets)) : errorBody("api_error", redact(raw, secrets).slice(0, 2000));
          if (leaks(out, secrets)) out = errorBody("api_error", "The model service's error was withheld: it carried a credential.");
          const pass: OutgoingHttpHeaders = {};
          for (const [k, v] of Object.entries(answer.headers)) if (PASS_BACK.test(k) && k !== "content-type" && v !== undefined) pass[k] = redactHeader(v, secrets);
          let kind = "error"; try { const v = JSON.parse(out) as { error?: { type?: unknown } }; if (typeof v.error?.type === "string" && /^[a-z_]{1,60}$/.test(v.error.type)) kind = v.error.type; } catch {}
          if (signInRefusedBy(status, kind)) finish("upstream-error", status, `Claude didn't accept the sign-in (HTTP ${status})`, false, () => jsonRes(response, 403, errorBody("permission_error", signInRefusedWords(status))), true);
          else finish("upstream-error", status, `the model service said ${kind}`, false, () => jsonRes(response, status, out, pass));
        });
        answer.on("error", () => finish("upstream-error", status, "the model service's error was cut off", false, () => { if (!response.headersSent) response.writeHead(502).end(); else response.destroy(); }));
        return;
      }
      streamed = /^text\/event-stream/i.test(String(answer.headers["content-type"] ?? ""));
      meter = USAGE_READERS[upstream.usage](route, streamed);
      const pass: OutgoingHttpHeaders = { "cache-control": "no-store" };
      for (const [k, v] of Object.entries(answer.headers)) if (PASS_BACK.test(k) && v !== undefined) pass[k] = redactHeader(v, secrets);
      response.writeHead(status, pass);
      const decoder = new StringDecoder("utf8");
      const lapsed = (why = "its authority ended before its answer did") => { outgoing.destroy(); finish("aborted", status, why, meter!.finish().complete, () => response.destroy()); };
      let held = "", events = "";
      const takeEvents = (final: boolean): string | null => {
        let out = "";
        for (let at = events.search(/\r?\n\r?\n/); at >= 0; at = events.search(/\r?\n\r?\n/)) { const end = at + events.slice(at).match(/^\r?\n\r?\n/)![0].length; out += sanitizeEvent(events.slice(0, end), secrets); events = events.slice(end); }
        if (final && events !== "") { out += sanitizeEvent(events, secrets); events = ""; }
        return events.length > SSE_EVENT_LIMIT ? null : out;
      };
      answer.on("data", (chunk: Buffer) => {
        if (settled || live.cut) return;
        const text = decoder.write(chunk);
        meter!.feed(text);
        if (!streamed) { held += text; if (held.length > PARSE_LIMIT) lapsed("its answer was too large to check"); return; }
        events += text;
        const out = takeEvents(false);
        if (out === null) { lapsed("an event of its answer was too large to check"); return; }
        if (out === "") return;
        if (!authorizedNow(store, grant.digest, turn, person, epoch)) { lapsed(); return; }
        response.write(out);
      });
      answer.on("end", () => {
        if (settled || live.cut) return;
        const rest = decoder.end();
        if (rest !== "") meter!.feed(rest);
        events += rest;
        const out = streamed ? takeEvents(true) ?? "" : sanitizeWhole(held + rest, secrets), read = meter!.finish();
        if (!authorizedNow(store, grant.digest, turn, person, epoch)) { lapsed(); return; }
        if (out === null) { finish("aborted", status, "its answer was withheld: it carried a credential", read.complete, () => response.destroy()); return; }
        finish(read.complete ? "completed" : "incomplete", status, read.complete ? null : "the answer's usage couldn't be read whole", read.complete, () => response.end(out));
      });
      const cutOff = () => { if (!settled) finish("incomplete", status, "the model service's answer was cut off", false, () => response.destroy()); };
      answer.on("aborted", cutOff); answer.on("error", cutOff); answer.on("close", () => { if (!answer.complete) cutOff(); });
    });
    outgoing.end(body);
  });

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const at = new Date().toISOString();
    const reply = (status: number, type: string, message: string, extra: OutgoingHttpHeaders = {}) => jsonRes(response, status, errorBody(type, message), extra);
    const bearer = request.headers.authorization === undefined ? undefined : /^Bearer (\S+)$/.exec(String(request.headers.authorization))?.[1] ?? "";
    const xkey = request.headers["x-api-key"] === undefined ? undefined : String(request.headers["x-api-key"]);
    if (bearer !== undefined && xkey !== undefined) { request.resume(); reply(400, "invalid_request_error", RELAY_CALL_ANSWERS["credential-header"].message); return; }
    const tokenHeader = bearer !== undefined ? "authorization" : xkey !== undefined ? "x-api-key" : null;
    let grant: Grant | null = null;
    try { grant = grantOf(store, bearer ?? xkey ?? ""); } catch { grant = null; }
    if (grant === null || grant.thread !== thread || closing) { request.resume(); reply(401, "authentication_error", UNAUTHORIZED); return; }
    const authed = grant, upstream = FLEXIBLE_RELAY_UPSTREAMS[UPSTREAM_OF["claude"]!];
    let route: { path: string; kind: "messages" | "count-tokens"; queries: readonly string[] } | null = null, model: string | null = null, streamed = false, turn: FlexibleTurnRow | null = null;
    const refused = (reason: CallReason, detail: string | null = null, extra: OutgoingHttpHeaders = {}) => {
      const words = RELAY_CALL_ANSWERS[reason];
      request.resume(); reply(words.status, words.type, words.message, extra);
      settle(authed, { turn: turn?.id ?? null, at, route: route?.kind ?? "other", model, streamed, status: "refused", reason, httpStatus: words.status, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, charge: null, detail }, []);
    };
    if (calls.size + pending >= upstream.limits.concurrency) { refused("too-many", null, { "retry-after": "1" }); return; }
    pending++;
    let reserved = true;
    const release = () => { if (reserved) { reserved = false; pending--; } };
    try {
      const raw = String(request.url ?? ""), [path, query = ""] = raw.split(/\?(.*)$/s, 2) as [string, string?];
      route = upstream.routes.find(o => o.path === path) ?? null;
      if (request.method !== "POST" || route === null || !route.queries.includes(query) || raw.includes("#")) { route = null; refused("route"); return; }
      for (const [k, v] of Object.entries(request.headers)) {
        if (k === tokenHeader) continue;
        if (upstream.refused.test(k)) { refused("credential-header", `refused header ${k}`); return; }
        const shape = upstream.passHeaders[k];
        if (shape !== undefined && (Array.isArray(v) || typeof v !== "string" || !shape.test(v))) { refused("header", `header ${k}`); return; }
      }
      const betas = request.headers["anthropic-beta"] === undefined ? [] : String(request.headers["anthropic-beta"]).split(",").map(o => o.trim()).filter(Boolean);
      const unlisted = betas.find(o => !upstream.betas.includes(o));
      if (unlisted !== undefined) { refused("beta", `beta ${unlisted.slice(0, 80)}`); return; }
      if (request.headers["content-type"] === undefined) { refused("header", "no content-type"); return; }
      turn = currentTurn(store, thread, authed, "claude");
      if (turn === null) { refused("no-turn"); return; }
      const declared = request.headers["content-length"] === undefined ? null : Number(request.headers["content-length"]);
      if (declared !== null && (!Number.isSafeInteger(declared) || declared > upstream.limits.maxBodyBytes)) { response.once("finish", () => request.destroy()); refused("body-too-large", null, { connection: "close" }); return; }
      const chunks: Buffer[] = []; let size = 0, tooLarge = false;
      const ended = await new Promise<boolean>(done => {
        request.on("data", (c: Buffer) => { if (!tooLarge) { size += c.length; if (size > upstream.limits.maxBodyBytes) { tooLarge = true; done(true); } else chunks.push(c); } });
        request.once("end", () => done(true)); request.once("error", () => done(false)); request.once("close", () => done(!request.readableAborted));
      });
      if (tooLarge) { chunks.length = 0; response.once("finish", () => request.destroy()); refused("body-too-large", null, { connection: "close" }); return; }
      if (!ended) { release(); response.destroy(); return; }
      const text = Buffer.concat(chunks).toString("utf8"), shape = jsonShapeProblem(text);
      if (shape !== null) { refused("body", shape); return; }
      let parsed: Record<string, unknown>;
      try { const v = JSON.parse(text) as unknown; if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("not object"); parsed = v as Record<string, unknown>; } catch { refused("body"); return; }
      model = typeof parsed["model"] === "string" ? parsed["model"] : null;
      if (model === null || !upstream.models.test(model) || (model !== turn.model && !upstream.helperModels.test(model))) { if (model !== null && !upstream.models.test(model)) model = null; refused("model"); return; }
      streamed = parsed["stream"] === true;
      if (parsed["stream"] !== undefined && typeof parsed["stream"] !== "boolean") { refused("body", "stream isn't true or false"); return; }
      if (route.kind === "messages") { const max = parsed["max_tokens"]; if (typeof max !== "number" || !Number.isSafeInteger(max) || max < 1 || max > upstream.limits.maxTokens) { refused("max-tokens"); return; } }
      const serverTool = refusedToolIn(parsed, upstream, turn.billing);
      if (serverTool !== null) { refused("server-tool", `field ${serverTool}`); return; }
      const fetched = serverFetchIn(parsed, upstream);
      if (fetched !== null) { refused("server-fetch", fetched); return; }
      const found = signInForTurn(store, state, turn);
      if (!found.ok) { refused(found.reason); return; }
      const credential: DispatchSignIn = found.signIn, auth = upstream.auth[credential.kind];
      if (auth.billing !== turn.billing) { refused("billing-mismatch"); return; }
      const secrets = [credential.value], signIn = { person: credential.person, generation: credential.generation };
      let reservation: number | null = null, epoch = -1;
      let blocked: "unauthorized" | "no-turn" | "unsettled" | "threads-off" | "no-sign-in" | "sign-in-refused" | null = null;
      try {
        store.transact(() => {
          // Keep indentation aligned with flexible-disabled.test.ts reservation pin.
          if (!flexibleAvailable(store)) { blocked = "threads-off"; return; }
          if (!grantStillLive(store, authed.digest)) { blocked = "unauthorized"; return; }
          const now = currentTurn(store, thread, authed, "claude");
          if (now === null || now.id !== turn!.id) { blocked = "no-turn"; return; }
          const stands = signInStandsAt(store, { thread, turn: now.id, person: signIn.person, generation: signIn.generation });
          if (stands !== null) { blocked = stands; return; }
          epoch = signInEpochOf(store, signIn.person);
          for (const pr of store.handle.prepare("SELECT id, turn, launch, relay, route, reserved_at, sign_in_person, sign_in_generation, sign_in_epoch FROM thread_relay_pending WHERE thread = ? ORDER BY id").all(thread)) {
            if (ours.has(Number(pr["id"]))) continue;
            if (pr["relay"] === instance && flexibleTurn(store, String(pr["turn"]))?.status === "running") { blocked = "unsettled"; return; }
            reconcile(pr);
          }
          reservation = Number(store.handle.prepare("INSERT INTO thread_relay_pending (thread, turn, launch, holder, relay, route, reserved_at, sign_in_person, sign_in_generation, sign_in_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(thread, turn!.id, authed.launch, authed.holder, instance, route!.kind, new Date().toISOString(), signIn.person, signIn.generation, epoch).lastInsertRowid);
        });
      } catch { refused("check-failed"); return; }
      if (blocked === "unauthorized") { release(); request.resume(); reply(401, "authentication_error", UNAUTHORIZED); return; }
      if (blocked !== null) { refused(blocked); return; }
      const reservedId = reservation!;
      ours.add(reservedId);
      const sent = Buffer.from(JSON.stringify(parsed), "utf8"), target = new URL(`${route.path}${query === "" ? "" : `?${query}`}`, upstream.origin);
      const headers: OutgoingHttpHeaders = { host: target.host, "content-type": "application/json", "content-length": String(sent.length), "accept-encoding": "identity", "anthropic-version": String(request.headers["anthropic-version"] ?? "2023-06-01") };
      for (const name of ["accept", "user-agent", "x-app"]) if (typeof request.headers[name] === "string") headers[name] = request.headers[name];
      const allBetas = [...new Set([...betas, ...auth.betas])];
      if (allBetas.length > 0) headers["anthropic-beta"] = allBetas.join(",");
      headers[auth.header] = `${auth.prefix}${credential.value}`;
      const routeKind = route.kind, turnId = turn.id;
      const live = await forward(target, headers, sent, response, routeKind, streamed, upstream, secrets, o => { release(); calls.add(o); }, authed, turnId, signIn.person, epoch, res => {
        const record: CallRecord = { turn: turnId, at, route: routeKind, model, streamed: res.streamed, status: res.status, reason: null, httpStatus: res.httpStatus, usage: res.usage, charge: res.charge, detail: res.detail, signIn: { ...signIn, epoch }, signInRefused: res.signInRefused };
        if (!settle(authed, record, secrets, reservedId)) unsettled.set(reservedId, () => settle(authed, record, secrets, reservedId));
        ours.delete(reservedId);
      });
      calls.delete(live);
    } finally { release(); }
  };

  const cut = (call: Live, why: string) => { if (call.cut) return; call.cut = true; calls.delete(call); queueMicrotask(() => call.abort(why)); };
  const stopListening = onRelayCancel(cancel => {
    for (const call of [...calls]) {
      if (cancel.turn !== undefined && cancel.turn === call.turn) cut(call, "the turn ended");
      else if (cancel.launch !== undefined && cancel.launch === call.launch) cut(call, "this thread's agent was stopped");
      else if (cancel.digest !== undefined && cancel.digest === call.digest) cut(call, "its relay token was revoked");
      else if (cancel.person !== undefined && cancel.person === call.person) cut(call, "its Claude sign-in for threads was removed or ended");
    }
    if (cancel.turn !== undefined) queueMicrotask(sweep);
  }, () => { for (const call of [...calls]) cut(call, "Toolroll couldn't check its authority"); });

  const watcher = setInterval(() => {
    for (const call of [...calls]) {
      let why: string | null = null;
      try {
        if (!grantStillLive(store, call.digest)) why = "this thread's agent was stopped";
        else if (flexibleTurn(store, call.turn)?.status !== "running") why = "the turn ended";
        else if (!signInHoldsFor(store, { turn: call.turn, person: call.person, epoch: call.epoch })) why = "its Claude sign-in for threads ended";
      } catch { why = "Toolroll couldn't check its authority"; }
      if (why !== null) cut(call, why);
    }
    for (const [id, retry] of [...unsettled]) if (retry()) unsettled.delete(id);
    sweep();
  }, WATCH_MS);
  watcher.unref();

  const server: Server = createServer((request, response) => {
    response.on("error", () => {});
    void handle(request, response).catch(e => {
      log(`relay: a call failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" }).end(errorBody("api_error", "Toolroll's sign-in relay failed on this call.")); else response.destroy();
    });
  });
  server.on("connect", (_req, socket) => { socket.on("error", () => {}); socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n"); });
  server.on("clientError", (_e, socket) => { try { socket.end("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n"); } catch { /* gone */ } });
  server.headersTimeout = 30_000; server.requestTimeout = 120_000;
  try { await new Promise<void>((done, failed) => { server.once("error", failed); server.listen(0, "127.0.0.1", () => { server.off("error", failed); done(); }); }); }
  catch { clearInterval(watcher); return refuse("invalid-request"); }
  sweep();
  const address = server.address(), port = typeof address === "object" && address !== null ? address.port : 0, url = `http://127.0.0.1:${port}`;
  return {
    thread, url, port,
    issue: grant => { if (grant.thread !== thread) throw new Error("this relay serves another thread"); const token = issueRelayGrant(store, grant); return { url, token, revoke: () => { revokeRelayGrant(store, token); } }; },
    inFlight: () => calls.size + pending,
    close: () => new Promise<void>(done => { closing = true; clearInterval(watcher); stopListening(); for (const c of [...calls]) { calls.delete(c); c.cut = true; c.abort("the relay closed"); } server.closeAllConnections(); server.close(() => done()); }),
  };
}
