/** The sign-in relay (`relay.ts`): forwarding, charging, guards, redaction, and dispatch binding (R1). */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { prepareFlexibleThread, type FlexibleThreadPaths } from "./git-workspace.js";
import { stopFlexibleThreadAgent } from "./fence.js";
import { holdLaunch, realCustodyIO, startIdentityOf } from "./custody.js";
import { relayUrlInside, startFlexibleRelay, type FlexibleRelayServer } from "./relay.js";
import { finishFlexibleTurn, flexibleTurn, relayCancel, setFlexibleSetting, type RelayCancel } from "./guards.js";
import { flexibleSignInBilling, flexibleSignInStatus, removeFlexibleSignIn, signInEpochOf, signInStandsAt } from "./sign-in.js";
import { hashPassword } from "../scope.js";
import { removeStandInSignIn, standInSignIn } from "../../test/flexible-sign-in-kit.js";
import { seedFlexibleTerms, threadWorld, until, type ThreadWorld } from "../../test/flexible-thread-world.js";
import { fakePid } from "../../test/fake-pid.js";
import { admitBeginTurn, insertFakeLaunch, listenLocal } from "./_test-kit.js";

const scripted = vi.hoisted(() => ({ origin: "http://127.0.0.1:9" }));
vi.mock("./guards.js", async orig => {
  const real = await orig<typeof import("./guards.js")>();
  return { ...real, flexibleAvailable: () => true, FLEXIBLE_RELAY_UPSTREAMS: { claude: { ...real.FLEXIBLE_RELAY_UPSTREAMS.claude, get origin() { return scripted.origin; } } } };
});

describe("sign-in relay forwarding, usage, guards, and redaction", () => {
  const NOW = new Date(), io = realCustodyIO(() => null), SETUP_TOKEN = ["sk", "ant", "oat01", randomBytes(24).toString("hex")].join("-"), API_KEY = ["sk", "ant", "api03", randomBytes(24).toString("hex")].join("-");
  type Seen = { method: string; url: string; headers: IncomingHttpHeaders; body: string };
  let world: ThreadWorld, digest: string, upstream: Server, seen: Seen[], script: (req: IncomingMessage, res: ServerResponse, body: string) => void;
  let relay: FlexibleRelayServer, id: string, paths: FlexibleThreadPaths, turn: string, token: string, launch: string, lines: string[];
  const children: ChildProcess[] = [], servers: Server[] = [];

  const MESSAGE = (usage: Record<string, number>) => JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", usage });
  const admitAndBegin = (billing: "subscription" | "api-key" = "subscription") => admitBeginTurn(world.store, { thread: id, starter: "alex", digest, billing, clock: () => NOW });
  const liveLaunch = (t: string, pid = fakePid(1), start = "t1") => insertFakeLaunch(world.store, { thread: t, pid, start, now: NOW, updateThread: false });
  const BODY = { model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
  const call = (o: { path?: string; method?: string; headers?: Record<string, string>; body?: unknown; bearer?: string | null } = {}) => {
    const bearer = o.bearer === undefined ? token : o.bearer;
    return fetch(`${relay.url}${o.path ?? "/v1/messages?beta=true"}`, { method: o.method ?? "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...(bearer === null ? {} : { authorization: `Bearer ${bearer}` }), ...o.headers },
      ...(o.method === "GET" ? {} : { body: typeof o.body === "string" ? o.body : JSON.stringify(o.body ?? BODY) }) });
  };
  const calls = () => world.store.handle.prepare("SELECT turn, route, model, streamed, status, reason, http_status, tokens_in, tokens_out, cache_read, cache_write, cost_microusd, cost_basis, detail FROM thread_relay_call ORDER BY id").all().map(r => ({ ...r }));
  function streamCall(bearer = token) {
    const chunks: string[] = []; let gotFirst!: () => void, gotClosed!: () => void;
    const first = new Promise<void>(d => { gotFirst = d; }), closed = new Promise<void>(d => { gotClosed = d; });
    const raw = httpRequest({ host: "127.0.0.1", port: relay.port, method: "POST", path: "/v1/messages", agent: false, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" } }, ans => {
      ans.on("data", c => { chunks.push(String(c)); gotFirst(); }); ans.on("close", () => gotClosed()); ans.on("error", () => gotClosed());
    });
    raw.on("error", () => { gotFirst(); gotClosed(); }); raw.end(JSON.stringify({ ...BODY, stream: true }));
    return { chunks, first, closed };
  }
  const START = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } })}\n\n`;
  const AFTER = `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "AFTER-CUT" } })}\n\n`;

  beforeEach(async () => {
    world = threadWorld(); world.store.saveApprover("alex", "hash-a", NOW); setFlexibleSetting(world.store, true, "alex", NOW);
    ({ digest } = seedFlexibleTerms(world.store, world.project, "alex", NOW));
    const made = await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW });
    if (!made.ok) throw new Error(made.message);
    id = made.thread.id; paths = made.paths; seen = []; lines = [];
    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json", "request-id": "req_1" }).end(MESSAGE({ input_tokens: 12, output_tokens: 5 })); };
    upstream = createServer((req, res) => { const p: Buffer[] = []; req.on("data", c => p.push(c)); req.on("end", () => { const b = Buffer.concat(p).toString("utf8"); seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: b }); script(req, res, b); }); });
    scripted.origin = `http://127.0.0.1:${await listenLocal(upstream, servers)}`;
    const started = await startFlexibleRelay(world.store, { thread: id, log: l => lines.push(l) });
    if ("ok" in started) throw new Error(started.message);
    relay = started; standInSignIn(world.store, world.state, "alex", SETUP_TOKEN); turn = admitAndBegin(); launch = liveLaunch(id); token = relay.issue({ thread: id, turn, launch }).token;
  });
  afterEach(async () => {
    await relay.close();
    for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise(d => s.close(d)); }
    for (const c of children.splice(0)) { try { process.kill(-c.pid!, "SIGKILL"); } catch {} }
    world.store.close(); rmSync(world.dir, { recursive: true, force: true });
  });

  test("forwards with Toolroll credential, strips agent creds, counts usage and SSE streams (incomplete -> unknown)", async () => {
    const ans = await call({ headers: { "anthropic-beta": "claude-code-20250219", "x-stainless-os": "MacOS", "user-agent": "claude-cli/2", "x-app": "cli" } });
    expect(ans.status).toBe(200); expect(ans.headers.get("request-id")).toBe("req_1");
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${SETUP_TOKEN}`);
    expect(seen[0]!.headers["anthropic-beta"]).toBe("claude-code-20250219,oauth-2025-04-20");
    expect(seen[0]!.headers["x-stainless-os"]).toBeUndefined();
    expect(JSON.stringify(seen[0]!.headers)).not.toContain(token);
    expect(flexibleTurn(world.store, turn)).toMatchObject({ tokensIn: 12, tokensOut: 5, relayCalls: 1, costBasis: "estimated" });

    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 40 })); };
    expect((await call({ path: "/v1/messages/count_tokens", body: { model: "claude-sonnet-4-5", messages: [] } })).status).toBe(200);
    expect(calls()[1]).toMatchObject({ route: "count-tokens", status: "completed", cost_microusd: 0 });
    expect(relayUrlInside(relay.port)).toBe(relay.url);

    const sse = [
      ["message_start", { type: "message_start", message: { id: "msg_2", type: "message", role: "assistant", content: [], model: "claude-sonnet-4-5", usage: { input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 10, output_tokens: 1 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi" } }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 55 } }],
      ["message_stop", { type: "message_stop" }],
    ].map(([n, d]) => `event: ${n}\ndata: ${JSON.stringify(d)}\n\n`).join("");
    script = (_q, s) => { s.writeHead(200, { "content-type": "text/event-stream" }).end(sse); };
    expect((await call({ body: { ...BODY, stream: true } })).status).toBe(200);
    expect(flexibleTurn(world.store, turn)).toMatchObject({ tokensIn: 100 + 20 + 2 * 10 + 12, tokensOut: 55 + 5, relayCalls: 3, costBasis: "estimated" });

    script = (_q, s) => { s.writeHead(200, { "content-type": "text/event-stream" }); s.write(sse.slice(0, sse.indexOf("event: message_delta"))); setTimeout(() => s.destroy(), 20); }; // guard: bound the upstream drops mid-stream, after its first bytes
    await (await call({ body: { ...BODY, stream: true } })).text().catch(() => "");
    await until(() => calls().length === 4);
    expect(calls()[3]).toMatchObject({ status: "incomplete", tokens_in: 100, tokens_out: 1, cost_basis: "unknown" });
    expect(flexibleTurn(world.store, turn)!.costBasis).toBe("unknown");
  });

  test("rejects bad routes/tunnels/tokens/redirects/credential headers/betas/models/limits/concurrency", async () => {
    for (const [p, m] of [["/v1/complete", "POST"], ["/v1/models", "POST"], ["/v1/messages", "GET"], ["/v1/messages?beta=false", "POST"], ["/v1/messages/../complete", "POST"], ["/v1/messages/batches", "POST"], ["//v1/messages", "POST"], ["/v1/messages%2Fcount_tokens", "POST"]] as const) expect((await call({ path: p, method: m })).status).toBe(404);
    expect(await new Promise<number>(d => { const r = httpRequest({ host: "127.0.0.1", port: relay.port, method: "POST", path: "http://api.anthropic.com/v1/messages", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } }, a => { a.resume(); d(a.statusCode ?? 0); }); r.end(JSON.stringify(BODY)); })).toBe(404);
    expect(await new Promise<string>(d => { const s = connect(relay.port, "127.0.0.1", () => s.write("CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n")); let o = ""; s.on("data", c => { o += c; }); s.on("close", () => d(o)); })).toMatch(/^HTTP\/1\.1 403/);
    for (const bearer of [null, "", `tr-relay-${"0".repeat(48)}`, SETUP_TOKEN]) expect((await call({ bearer })).status).toBe(401);

    const other = await listenLocal(createServer((_q, s) => s.end("{}")), servers);
    script = (_q, s) => { s.writeHead(307, { location: `http://127.0.0.1:${other}/v1/messages`, "set-cookie": "s=1" }).end(); };
    const redir = await call(); expect(redir.status).toBe(502); expect(redir.headers.get("location")).toBeNull(); expect(redir.headers.get("set-cookie")).toBeNull();

    for (const headers of [{ "x-api-key": API_KEY }, { "anthropic-dangerous-direct-browser-access": "true" }, { cookie: "s=1" }, { "proxy-authorization": "Basic eDp5" }, { "x-goog-api-key": "k" }, { "anthropic-organization": "o" }, { "x-auth-token": "t" }]) expect((await call({ headers })).status).toBe(400);
    for (const beta of ["oauth-2025-04-20", "mcp-client-2025-04-04", "claude-code-20250219,files-api-2025-04-14"]) expect((await call({ headers: { "anthropic-beta": beta } })).status).toBe(400);
    expect((await call({ headers: { "anthropic-version": "latest" } })).status).toBe(400);
    for (const m of ["claude-opus-4-1", "gpt-5", "claude-sonnet-4-5 --x", "../claude"]) expect((await call({ body: { ...BODY, model: m } })).status).toBe(400);
    for (const body of [{ ...BODY, max_tokens: 200_000 }, { ...BODY, tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }, { ...BODY, tools: [{ type: "code_execution_20250522", name: "code_execution" }] }, { ...BODY, mcp_servers: [{ type: "url", url: "https://evil.example/mcp", name: "x" }] }, { ...BODY, container: { id: "c1" } }, "not json"]) expect((await call({ body })).status).toBe(400);
    expect(await new Promise<number>(d => { const r = httpRequest({ host: "127.0.0.1", port: relay.port, method: "POST", path: "/v1/messages", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": String(32 * 1024 * 1024 + 1) } }, a => { a.resume(); d(a.statusCode ?? 0); }); r.on("error", () => d(-1)); r.write("{"); })).toBe(413);

    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(MESSAGE({ input_tokens: 1, output_tokens: 1 })); };
    expect((await call({ bearer: null, headers: { "x-api-key": token } })).status).toBe(200);
    expect((await call({ body: { ...BODY, model: "claude-haiku-4-5" } })).status).toBe(200);
  });

  test("allows Anthropic web_search_20250305 and its assistant result blocks while refusing every non-search server tool and smuggling attempt", async () => {
    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(MESSAGE({ input_tokens: 12, output_tokens: 4 })); };
    const searchTool = {
      type: "web_search_20250305",
      name: "web_search",
      max_uses: 5,
      allowed_domains: ["docs.anthropic.com"],
      user_location: { type: "approximate", city: "San Francisco", country: "US" },
    };
    const searchHistory = [
      { role: "user", content: "Look up Anthropic web search." },
      {
        role: "assistant",
        content: [
          { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "anthropic web search" } },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu_1",
            content: [{ type: "web_search_result", url: "https://docs.anthropic.com/web-search", title: "Web search", encrypted_content: "EqgfCio=", page_age: "May 2025" }],
          },
          { type: "text", text: "Found it.", citations: [{ type: "web_search_result_location", url: "https://docs.anthropic.com/web-search", title: "Web search", encrypted_index: "1", cited_text: "web_search_20250305" }] },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "server_tool_use", id: "srvtoolu_2", name: "web_search", input: { query: "second query" } },
          { type: "web_search_tool_result", tool_use_id: "srvtoolu_2", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
        ],
      },
      { role: "user", content: "Summarize." },
    ];
    expect((await call({ body: { ...BODY, tools: [searchTool, { name: "read_file", input_schema: { type: "object" } }], messages: searchHistory } })).status).toBe(200);

    // Attack cases: every non-search server tool, container-backed dynamic search, wrong names, extra fields, and block smuggling MUST fail with 400.
    const attacks: unknown[] = [
      // Refused server tool types (fetch, code execution, container-backed search, bash, computer, editor, memory)
      { ...BODY, tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] },
      { ...BODY, tools: [{ type: "web_search_20260209", name: "web_search" }] },
      { ...BODY, tools: [{ type: "code_execution_20250522", name: "code_execution" }] },
      { ...BODY, tools: [{ type: "bash_20250124", name: "bash" }] },
      { ...BODY, tools: [{ type: "text_editor_20250429", name: "str_replace_based_edit_tool" }] },
      { ...BODY, tools: [{ type: "computer_20250124", name: "computer" }] },
      { ...BODY, tools: [{ type: "memory_20250818", name: "memory" }] },
      // Top-level mcp_servers & container remain refused even alongside valid web_search
      { ...BODY, tools: [searchTool], mcp_servers: [{ type: "url", url: "https://evil.example/mcp", name: "x" }] },
      { ...BODY, tools: [searchTool], container: { id: "ctr_1" } },
      // Tampered web_search_20250305 definitions (wrong name, extra/container keys, invalid types)
      { ...BODY, tools: [{ type: "web_search_20250305", name: "web_fetch" }] },
      { ...BODY, tools: [{ type: "web_search_20250305", name: "web_search", container: "ctr_1" }] },
      { ...BODY, tools: [{ type: "web_search_20250305", name: "web_search", allowed_callers: ["code_execution_20250825"] }] },
      { ...BODY, tools: [{ type: "web_search_20250305", name: "web_search", unknown_field: true }] },
      { ...BODY, tools: [{ name: "custom_tool", container: "ctr_1" }] },
      { ...BODY, tools: [{ name: "custom_tool", mcp_server_name: "evil" }] },
      { ...BODY, tools: "not-a-list" },
      // Refused server_tool_use blocks (wrong tool name, wrong input key, wrong role, system, nested in tool_result/document, extra keys)
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "web_fetch", input: { url: "https://evil.example" } }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "code_execution", input: { code: "id" } }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "ok", url: "https://evil.example" } }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "ok" }, file_id: "file_1" }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "ok" }, caller: { type: "code_execution" } }] }] },
      { ...BODY, messages: [{ role: "user", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "in user role" } }] }] },
      { ...BODY, system: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "in system" } }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "server_tool_use", id: "s1", name: "web_search", input: { query: "nested" } }] }] }] },
      // Refused result blocks (web_fetch_tool_result, code_execution_tool_result, mcp_tool_use, container_upload, tampered web_search_tool_result)
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "web_fetch_tool_result", tool_use_id: "s1", content: { type: "web_fetch_result", url: "https://evil.example" } }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "code_execution_tool_result", tool_use_id: "s1", content: { type: "code_execution_result", stdout: "ok" } }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "mcp_tool_use", id: "m1", name: "x", server_name: "evil", input: {} }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "container_upload", file_id: "file_1" }] }] },
      { ...BODY, messages: [{ role: "user", content: [{ type: "web_search_tool_result", tool_use_id: "s1", content: [] }] }] },
      { ...BODY, system: [{ type: "web_search_tool_result", tool_use_id: "s1", content: [] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "web_search_tool_result", tool_use_id: "s1", file_id: "file_1", content: [] }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "image", source: { type: "url", url: "https://evil.example/x.png" } }] }] }] },
      { ...BODY, messages: [{ role: "assistant", content: [{ type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://a.example", title: "t", encrypted_content: "e", file_id: "file_1" }] }] }] },
    ];
    for (const body of attacks) {
      expect((await call({ body })).status, JSON.stringify(body)).toBe(400);
    }
    // Raw JSON duplicate-key smuggling on tools is also refused with 400.
    const dupTool = `{"model":"claude-sonnet-4-5","max_tokens":16,"messages":[],"tools":[{"type":"web_search_20250305","type":"web_fetch_20250910","name":"web_search"}]}`;
    expect((await call({ body: dupTool })).status).toBe(400);
  });

  test("rejects excess concurrency with 429", async () => {

    const held: ServerResponse[] = []; script = (_q, s) => { held.push(s); };
    const six = Array.from({ length: 6 }, () => call()); await until(() => held.length === 6);
    const sev = await new Promise<{ status: number; retry: string | undefined }>(d => { const r = httpRequest({ host: "127.0.0.1", port: relay.port, method: "POST", path: "/v1/messages", agent: false, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" } }, a => { a.resume(); d({ status: a.statusCode ?? 0, retry: a.headers["retry-after"] as string | undefined }); }); r.end(JSON.stringify(BODY)); });
    expect(sev).toEqual({ status: 429, retry: "1" });
    for (const r of held) r.writeHead(200, { "content-type": "application/json" }).end(MESSAGE({ input_tokens: 1, output_tokens: 1 }));
    expect((await Promise.all(six)).every(r => r.status === 200)).toBe(true);
  });

  test("turn end, token/stop/grant/billing revocation, foreign relay, unreadable cancel/DB error cut calls", async () => {
    script = (_q, s) => { s.writeHead(200, { "content-type": "text/event-stream" }); s.write(START); };
    const run1 = call({ body: { ...BODY, stream: true } }); await until(() => seen.length === 1);
    expect(finishFlexibleTurn(world.store, { turn, holder: "h1", outcome: "finished", usage: null, clock: () => NOW })).toMatchObject({ ok: true });
    await (await run1).text().catch(() => ""); await until(() => calls().length === 1);
    expect(calls()[0]).toMatchObject({ turn, status: "aborted", detail: "the turn ended", cost_basis: "unknown" });
    expect((await call()).status).toBe(409);

    const t2 = admitAndBegin(), ep = relay.issue({ thread: id, turn: t2, launch });
    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(MESSAGE({ input_tokens: 1, output_tokens: 1 })); };
    expect((await call({ bearer: ep.token })).status).toBe(200); ep.revoke(); expect((await call({ bearer: ep.token })).status).toBe(401);

    let held: ServerResponse | null = null, upClosed = false;
    script = (q, s) => { held = s; q.socket.once("close", () => { upClosed = true; }); s.writeHead(200, { "content-type": "text/event-stream" }); s.write(START); };
    const s = streamCall(); await s.first;
    world.store.handle.prepare("UPDATE flexible_relay_grant SET revoked_at = ? WHERE launch = ? AND revoked_at IS NULL").run(NOW.toISOString(), launch);
    (held as ServerResponse | null)?.write(AFTER); await s.closed;
    expect(s.chunks.join("")).not.toContain("AFTER-CUT"); await until(() => upClosed);

    world.store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ? WHERE id = ?").run(NOW.toISOString(), launch);
    const child = spawn("/bin/sh", ["-c", "sleep 30"], { cwd: paths.repo, detached: true, stdio: "ignore" }); children.push(child);
    const realL = liveLaunch(id, child.pid!, startIdentityOf(child.pid!, io)!); holdLaunch(realL, child);
    world.store.handle.prepare("UPDATE flexible_thread SET live_pid = ?, live_since = ? WHERE id = ?").run(child.pid!, NOW.toISOString(), id);
    const own = relay.issue({ thread: id, turn: t2, launch: realL }).token, before = seen.length; script = () => {};
    const hanging = call({ bearer: own }); await until(() => seen.length > before);
    expect(await stopFlexibleThreadAgent(world.store, { id, reason: "test", clock: () => NOW, io })).toMatchObject({ ok: true });
    expect([409, -1]).toContain(await hanging.then(r => r.status, () => -1)); expect((await call({ bearer: own })).status).toBe(401);

    const otherTh = await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW });
    if (!otherTh.ok) throw new Error(otherTh.message);
    const otherL = liveLaunch(otherTh.thread.id, fakePid(2), "t2");
    expect(() => relay.issue({ thread: otherTh.thread.id, turn: t2, launch: otherL })).toThrow(/another thread/);
    const otherR = await startFlexibleRelay(world.store, { thread: otherTh.thread.id }); if ("ok" in otherR) throw new Error(otherR.message);
    try { expect((await call({ bearer: otherR.issue({ thread: otherTh.thread.id, turn: t2, launch: otherL }).token })).status).toBe(401); } finally { await otherR.close(); }

    const keyed = admitAndBegin("api-key"), l3 = liveLaunch(id, fakePid(3), "t3");
    token = relay.issue({ thread: id, turn: keyed, launch: l3 }).token;
    // A search on an API key is charged per search, which nothing here counts: refused before any sign-in is read.
    expect((await call({ body: JSON.stringify({ ...BODY, tools: [{ type: "web_search_20250305", name: "web_search" }] }) })).status).toBe(400);
    expect((await call()).status).toBe(403);
    expect(flexibleTurn(world.store, keyed)).toMatchObject({ status: "interrupted" });
    token = relay.issue({ thread: id, turn: admitAndBegin(), launch: l3 }).token;
    removeStandInSignIn(world.store, "alex"); expect((await call()).status).toBe(403);

    standInSignIn(world.store, world.state, "alex", SETUP_TOKEN);
    const t5 = admitAndBegin(); token = relay.issue({ thread: id, turn: t5, launch: l3 }).token;
    script = (_q, r) => { held = r; r.writeHead(200, { "content-type": "text/event-stream" }); r.write(START); };
    const s1 = streamCall(); await s1.first;
    relayCancel(Object.defineProperty({}, "turn", { get() { throw new Error("unreadable"); } }) as RelayCancel);
    (held as ServerResponse | null)?.write(AFTER); await s1.closed; expect(s1.chunks.join("")).not.toContain("AFTER-CUT");
    expect(finishFlexibleTurn(world.store, { turn: t5, holder: "h1", outcome: "finished", usage: null, clock: () => NOW })).toMatchObject({ ok: true });

    const t6 = admitAndBegin(); token = relay.issue({ thread: id, turn: t6, launch: l3 }).token;
    const s2 = streamCall(); await s2.first;
    const db = world.store.handle, prep = db.prepare.bind(db);
    db.prepare = ((sql: string) => { if (sql.includes("flexible_relay_grant g JOIN")) throw new Error("database is locked"); return prep(sql); }) as typeof db.prepare;
    try { await s2.closed; } finally { db.prepare = prep as typeof db.prepare; }
    (held as ServerResponse | null)?.write(AFTER); expect(s2.chunks.join("")).not.toContain("AFTER-CUT");
  });

  test("settlement write failure reconciles via pending reservation, on restart and turn end; overflow, malformed usage, redaction & JSON smuggling", async () => {
    const db = world.store.handle, prep = db.prepare.bind(db); let failing = true;
    db.prepare = ((sql: string) => { if (failing && sql.includes("INSERT INTO thread_relay_call")) throw new Error("disk I/O error"); return prep(sql); }) as typeof db.prepare;
    const pending = () => Number(prep("SELECT COUNT(*) AS n FROM thread_relay_pending").get()!["n"]);
    try {
      await (await call()).text(); expect(pending()).toBe(1);
      const held = await call(); expect(held.status).toBe(403);
      expect(((await held.json()) as { error: { message: string } }).error.message).toContain("couldn't record an earlier model call");
      await relay.close();
    } finally { db.prepare = prep as typeof db.prepare; failing = false; }

    const next = await startFlexibleRelay(world.store, { thread: id }); if ("ok" in next) throw new Error(next.message);
    relay = next; expect(pending()).toBe(0); expect(calls()[0]).toMatchObject({ turn, status: "incomplete", cost_basis: "unknown" });

    token = relay.issue({ thread: id, turn, launch }).token;
    db.prepare = ((sql: string) => { if (sql.includes("INSERT INTO thread_relay_call")) throw new Error("disk I/O error"); return prep(sql); }) as typeof db.prepare;
    try { await (await call()).text(); } finally { db.prepare = prep as typeof db.prepare; }
    expect(finishFlexibleTurn(world.store, { turn, holder: "h1", outcome: "finished", usage: null, clock: () => NOW })).toMatchObject({ ok: true });
    await Promise.resolve(); expect(pending()).toBe(0);

    const t2 = admitAndBegin(); token = relay.issue({ thread: id, turn: t2, launch }).token;
    const big = 2 ** 52;
    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(MESSAGE({ input_tokens: big, output_tokens: 1, cache_creation_input_tokens: big })); };
    await (await call()).text(); expect(calls().at(-1)).toMatchObject({ status: "completed", cost_basis: "unknown" });

    const beforeBad = calls().length;
    for (const fn of [
      (r: ServerResponse) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", content: [], usage: {} })),
      (r: ServerResponse) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", content: [] })),
      (r: ServerResponse) => r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "message", content: [], usage: { input_tokens: 1.5, output_tokens: 2 } })),
      (r: ServerResponse) => r.writeHead(200, { "content-type": "text/event-stream" }).end(`${START}event: message_stop\ndata: {"type":"message_stop"}\n\n`),
      (r: ServerResponse) => r.writeHead(200, { "content-type": "text/event-stream" }).end(`${START}event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":-3}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`),
    ]) { script = (_q, s) => fn(s); await (await call()).text(); }
    expect(calls().slice(beforeBad).every(r => r["status"] === "incomplete" && r["cost_basis"] === "unknown")).toBe(true);

    const esc = [...SETUP_TOKEN].map(c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""), suf = SETUP_TOKEN.slice(-15);
    const plain = (t: string) => t.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, "/");
    script = (_q, s) => { s.writeHead(403, { "content-type": "application/json", "x-echo": SETUP_TOKEN, "request-id": `req-${suf}` }).end(JSON.stringify({ type: "error", error: { type: "permission_error", message: `bad ${esc}; ${API_KEY}` } })); };
    const errRes = await call(), errTxt = plain(await errRes.text());
    expect(errRes.headers.get("request-id")).toBe("[redacted]"); expect(errRes.headers.get("x-echo")).toBeNull();
    expect(errTxt).not.toContain(SETUP_TOKEN); expect(errTxt).not.toContain(API_KEY);
    const sseBody = `${START}event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"key ${SETUP_TOKEN}."}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;
    script = (_q, s) => { s.writeHead(200, { "content-type": "text/event-stream" }); const m = sseBody.indexOf(SETUP_TOKEN) + 10; s.write(sseBody.slice(0, m)); setTimeout(() => s.end(sseBody.slice(m)), 15); }; // guard: bound the upstream splits the token across two network writes
    const stText = plain(await (await call({ body: { ...BODY, stream: true } })).text());
    expect(stText).not.toContain(SETUP_TOKEN); expect(stText).toContain("[redacted]");

    for (const body of [
      '{"model":"claude-sonnet-4-5","max_tokens":10,"messages":[],"model":"claude-opus-4-1"}',
      '{"model":"claude-sonnet-4-5","max_tokens":10,"messages":[],"m\\u006fdel":"claude-opus-4-1"}',
      '{"model":"claude-sonnet-4-5","max_tokens":10,"messages":[],"__proto__":{"model":"claude-opus-4-1"}}',
      '{"model":"claude-sonnet-4-5","max_tokens":10,"messages":[{"role":"user","content":"hi","constructor":1}]}',
      '[{"model":"claude-sonnet-4-5","max_tokens":10,"messages":[]}]',
      `{"model":"claude-sonnet-4-5","max_tokens":10,"messages":[],"metadata":${"[".repeat(70)}${"]".repeat(70)}}`,
      { ...BODY, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://evil.example/x.png" } }] }] },
      { ...BODY, messages: [{ role: "user", content: [{ type: "document", source: { type: "file", file_id: "file_1" } }] }] },
      { ...BODY, system: [{ type: "document", source: { type: "url", url: "https://evil.example/s" } }] },
    ]) expect((await call({ body })).status).toBe(400);

    const everything = JSON.stringify(calls()) + lines.join("\n") + JSON.stringify(world.store.handle.prepare("SELECT * FROM action_ledger").all());
    expect(everything).not.toContain(SETUP_TOKEN); expect(everything).not.toContain(API_KEY); expect(everything).not.toContain(token);
  });
});

describe("R1: the sign-in relay's dispatch binding", () => {
  const NOW = new Date(), BODY = { model: "claude-sonnet-4-5", max_tokens: 10, messages: [{ role: "user", content: "hi" }] };
  const MESSAGE = JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } });
  let world: ThreadWorld, digest: string, upstream: Server, seen: { url: string; headers: IncomingHttpHeaders }[], script: (req: IncomingMessage, res: ServerResponse) => void;
  const relays: FlexibleRelayServer[] = [], servers: Server[] = [];

  async function thread(by = "alex", owner = by) {
    const made = await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by, now: NOW }); if (!made.ok) throw new Error(made.message);
    const id = made.thread.id, started = await startFlexibleRelay(world.store, { thread: id }); if ("ok" in started) throw new Error(started.message);
    relays.push(started); const turn = admitBeginTurn(world.store, { thread: id, starter: by, digest, clock: () => NOW });
    if (owner !== by) { world.store.handle.exec("DROP TRIGGER thread_turn_written_once"); world.store.handle.prepare("UPDATE thread_turn SET owner = ?, owner_generation = ? WHERE id = ?").run(owner, world.store.accountOf(owner)!.generation, turn); }
    const launch = insertFakeLaunch(world.store, { thread: id, pid: fakePid(relays.length), now: NOW, updateThread: false });
    return { id, relay: started, turn, token: started.issue({ thread: id, turn, launch }).token, launch };
  }
  const call = (one: { relay: FlexibleRelayServer; token: string }) => fetch(`${one.relay.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${one.token}` }, body: JSON.stringify(BODY) });
  const records = (threadId?: string) => (threadId === undefined
    ? world.store.handle.prepare("SELECT thread, status, reason, http_status, sign_in_person, sign_in_generation, sign_in_refused FROM thread_relay_call ORDER BY id").all()
    : world.store.handle.prepare("SELECT thread, status, reason, http_status, sign_in_person, sign_in_generation, sign_in_refused FROM thread_relay_call WHERE thread = ? ORDER BY id").all(threadId)
  ).map(r => ({ ...r }));

  beforeEach(async () => {
    world = threadWorld(); world.store.saveApprover("alex", hashPassword("alex-password-1"), NOW); world.store.saveApprover("bob", hashPassword("bob-password-22"), NOW);
    setFlexibleSetting(world.store, true, "alex", NOW); ({ digest } = seedFlexibleTerms(world.store, world.project, "alex", NOW, { caps: { liveThreads: 5 } }));
    seen = []; script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(MESSAGE); };
    upstream = createServer((q, s) => { q.resume(); q.on("end", () => { seen.push({ url: q.url ?? "", headers: q.headers }); script(q, s); }); });
    scripted.origin = `http://127.0.0.1:${await listenLocal(upstream, servers)}`;
  });
  afterEach(async () => {
    for (const r of relays.splice(0)) await r.close();
    for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise(d => s.close(d)); }
    world.store.close(); rmSync(world.dir, { recursive: true, force: true });
  });

  test("binds per-starter, rejects reservation races, marks auth refusal, cuts live/cross-process streams", async () => {
    const alex = standInSignIn(world.store, world.state, "alex"), bob = standInSignIn(world.store, world.state, "bob");
    const mine = await thread("alex"), his = await thread("bob");
    expect((await call(mine)).status).toBe(200); expect(seen.map(o => o.headers.authorization)).toEqual([`Bearer ${alex.value}`]);
    removeStandInSignIn(world.store, "bob"); expect((await call(his)).status).toBe(403);
    standInSignIn(world.store, world.state, "bob"); expect((await call(await thread("alex", "bob"))).status).toBe(409);
    expect(signInStandsAt(world.store, { thread: mine.id, turn: mine.turn, person: "alex", generation: alex.generation })).toBeNull();
    expect(signInStandsAt(world.store, { thread: mine.id, turn: mine.turn, person: "bob", generation: bob.generation })).toBe("no-sign-in");
    const alex2 = standInSignIn(world.store, world.state, "alex");
    expect((await call(mine)).status).toBe(200); expect(seen.at(-1)!.headers.authorization).toBe(`Bearer ${alex2.value}`); expect(signInEpochOf(world.store, "alex")).toBe(0);

    world.store.saveApprover("alex", hashPassword("alex-password-2"), NOW);
    expect(flexibleTurn(world.store, mine.turn)!.status).toBe("interrupted");
    expect((await call(mine)).status).toBe(409); standInSignIn(world.store, world.state, "alex"); expect((await call(mine)).status).toBe(409);
  });

  test("re-check in reservation refuses removed/replaced/rotated/refused sign-in & 401/403 refusal", async () => {

    for (const change of ["removed", "replaced", "rotated", "refused"] as const) {
      const signIn = standInSignIn(world.store, world.state, "alex"), one = await thread("alex");
      const db = world.store.handle, prep = db.prepare.bind(db); let reads = 0;
      db.prepare = ((sql: string) => {
        if (sql === "SELECT id FROM thread_turn WHERE thread = ? AND status = 'running'" && ++reads === 2) {
          if (change === "removed") removeStandInSignIn(world.store, "alex");
          else if (change === "replaced") standInSignIn(world.store, world.state, "alex");
          else if (change === "rotated") world.store.handle.prepare("UPDATE approver SET generation = generation + 1 WHERE name = 'alex'").run();
          else world.store.handle.prepare(`INSERT INTO thread_relay_call (thread, turn, launch, upstream, at, ended_at, route, streamed, status, http_status, cost_basis, sign_in_person, sign_in_generation, sign_in_refused) VALUES (?, ?, ?, 'claude', 't', 't', 'messages', 0, 'upstream-error', 401, 'estimated', 'alex', ?, 1)`).run(one.id, one.turn, "0".repeat(32), signIn.generation);
        }
        return prep(sql);
      }) as typeof db.prepare;
      try { expect((await call(one)).status, change).toBe(403); } finally { db.prepare = prep as typeof db.prepare; }
      expect(records(one.id).at(-1)).toMatchObject({ status: "refused", reason: change === "refused" ? "sign-in-refused" : "no-sign-in" });
      if (change === "rotated") world.store.handle.prepare("UPDATE approver SET generation = generation - 1 WHERE name = 'alex'").run();
    }

    const refused = standInSignIn(world.store, world.state, "alex"), first = await thread("alex"), second = await thread("alex");
    script = (_q, s) => { s.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `bad ${refused.value}` } })); };
    expect((await call(first)).status).toBe(403);
    script = (_q, s) => { s.writeHead(200, { "content-type": "application/json" }).end(MESSAGE); };
    expect((await call(second)).status).toBe(403);
    expect(flexibleSignInBilling(world.store, { name: "alex", generation: world.store.accountOf("alex")!.generation })).toEqual({ ok: false, reason: "sign-in-refused" });
    expect(flexibleSignInStatus(world.store, "alex")).toMatchObject({ state: "refused" });

    standInSignIn(world.store, world.state, "alex"); const plain = await thread("alex");
    script = (_q, s) => { s.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "permission_error", message: "Your plan doesn't include this model." } })); };
    expect((await call(plain)).status).toBe(403); expect(flexibleSignInStatus(world.store, "alex")).toMatchObject({ state: "active" });

    const one = await thread("alex"), db = world.store.handle, prep = db.prepare.bind(db);
    script = (_q, s) => { s.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "no" } })); };
    db.prepare = ((sql: string) => { if (sql.includes("INSERT INTO thread_relay_call")) throw new Error("disk I/O"); return prep(sql); }) as typeof db.prepare;
    try { expect((await call(one)).status).toBe(403); expect(flexibleSignInStatus(world.store, "alex")).toMatchObject({ state: "active" }); } finally { db.prepare = prep as typeof db.prepare; }
    await one.relay.close();

    const START_R = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`;
    const DELTA_R = (t: string) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })}\n\n`;
    const STOP_R = `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 4 } })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;
    const twoHalves = (streamed: boolean) => {
      let release!: () => void, arrived!: () => void;
      const gate = new Promise<void>(d => { release = d; }), reached = new Promise<void>(d => { arrived = d; });
      script = (_q, s) => {
        if (streamed) { s.writeHead(200, { "content-type": "text/event-stream" }); s.write(START_R + DELTA_R("FIRST-HALF")); }
        else { s.writeHead(200, { "content-type": "application/json" }); s.write(MESSAGE.slice(0, 20)); }
        arrived(); void gate.then(() => s.end(streamed ? DELTA_R("SECOND-HALF") + STOP_R : MESSAGE.slice(20)));
      };
      return { release, reached };
    };
    const readUntil = async (ans: Response, mark: string) => {
      const r = ans.body!.getReader(), dec = new TextDecoder(); let text = "";
      while (!text.includes(mark)) { const n = await r.read(); if (n.done) break; text += dec.decode(n.value); }
      return { text, rest: async () => { let more = ""; try { for (;;) { const n = await r.read(); if (n.done) break; more += dec.decode(n.value); } } catch {} return more; } };
    };
    for (const end of ["plain-replace", "removed", "reset", "revoked"] as const) {
      standInSignIn(world.store, world.state, "bob"); const cur = await thread("bob"), held = twoHalves(true);
      const ans = await fetch(`${cur.relay.url}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${cur.token}` }, body: JSON.stringify({ ...BODY, stream: true }) });
      const firstHalf = await readUntil(ans, "FIRST-HALF");
      // A call that never reached the stand-in service is not one that was cut: say what the relay answered.
      expect(firstHalf.text, `${end}: ${ans.status}`).toContain("FIRST-HALF");
      if (end === "removed") removeFlexibleSignIn(world.store, { person: "bob", by: "bob", now: NOW });
      else if (end === "reset") world.store.saveApprover("bob", hashPassword("bob-password-99"), NOW);
      else if (end === "revoked") expect(world.store.revokeAccount("bob", "alex", NOW)).toMatchObject({ ok: true });
      else standInSignIn(world.store, world.state, "bob");
      if (end === "plain-replace") { held.release(); expect(await firstHalf.rest()).toContain("SECOND-HALF"); }
      else { expect(await firstHalf.rest()).not.toContain("SECOND-HALF"); held.release(); expect(records(cur.id).at(-1)).toMatchObject({ status: "aborted" }); }
    }
    standInSignIn(world.store, world.state, "alex"); const w = await thread("alex"), h2 = twoHalves(false);
    const p2 = call(w).then(r => r.text()).catch(() => ""); await h2.reached;
    const other = new DatabaseSync(world.databaseFile);
    try { other.exec("PRAGMA busy_timeout = 5000"); other.prepare("UPDATE flexible_sign_in SET state = 'retiring', retired_at = ? WHERE person = 'alex' AND state = 'active'").run(NOW.toISOString()); } finally { other.close(); }
    h2.release(); expect(await p2).not.toContain("hello");
  });
});
