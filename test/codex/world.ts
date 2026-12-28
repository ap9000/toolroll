import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { inject } from "vitest";
import { buildProviderCommand } from "../../src/agent-thread/providers.js";

type Json = Record<string, unknown>;
export type Call = { tool: string; namespace?: string; input: Json | string };
type Asked = { path: string; model: string; tools: string[]; body: Json; signedIn: boolean };
export type Hooked = { tool: string; input: Json; use: string; cwd: string; agent: string | null; session: string; made: string[] };

const toml = (value: unknown): string => typeof value === "string" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(toml).join(",")}]`
  : value !== null && typeof value === "object" ? `{${Object.entries(value).map(([key, one]) => `${JSON.stringify(key)}=${toml(one)}`).join(",")}}` : String(value);

/** The tools a request offers, a namespace's own by its name and theirs. */
const offered = (tools: unknown): string[] => (Array.isArray(tools) ? tools as Json[] : []).flatMap(one => one["type"] === "namespace"
  ? offered(one["tools"]).map(name => `${String(one["name"])}/${name}`) : [String(one["name"] ?? one["type"])]);

/**
 * The stand-in model: it answers `/responses` from a script, one step each time it is asked, and writes down everything
 * that reaches it. Which script: the last message that names one (`SCRIPT:name`); which step: how many answers from
 * tools came after it.
 */
async function model(scripts: Record<string, Call[][]>) {
  const asked: Asked[] = [], outputs: string[] = [];
  const server = createServer((request, response) => {
    const parts: Buffer[] = [];
    request.on("data", part => parts.push(part as Buffer));
    request.on("end", () => {
      let body: Json = {};
      try { body = JSON.parse(Buffer.concat(parts).toString()) as Json; } catch { /* not a turn */ }
      asked.push({ path: `${request.method} ${request.url}`, model: String(body["model"] ?? ""), tools: [body, ...(Array.isArray(body["input"]) ? body["input"] as Json[] : [])].flatMap(one => offered(one["tools"])), body, signedIn: ["authorization", "chatgpt-account-id", "x-api-key"].some(name => name in request.headers) });
      if (request.method !== "POST" || !request.url!.endsWith("/responses")) { response.writeHead(404).end(); return; }
      const input = body["input"] as Json[];
      let at = 0, script: Call[][] = [];
      input.forEach((item, index) => {
        const name = /SCRIPT:([\w-]+)/.exec(JSON.stringify(item["type"] === "message" || item["type"] === "agent_message" ? item : ""))?.[1];
        if (name !== undefined && item["role"] !== "assistant") { at = index; script = scripts[name] ?? []; }
      });
      const done = input.slice(at).filter(item => String(item["type"]).endsWith("_output"));
      for (const item of done) outputs.push(JSON.stringify(item["output"] ?? item["tools"]));
      let step = 0, answered = done.length;
      while (step < script.length && answered >= script[step]!.length) answered -= script[step++]!.length;
      const id = `r${asked.length}`;
      // A helper's id is only known once it's started: `$HELPER` stands for the last one named.
      const helper = [...JSON.stringify(input).matchAll(/agent_id\W+([\w-]{8,})/g)].at(-1)?.[1] ?? "";
      const calls = (script[step] ?? []).map((call, index) => ({ type: "response.output_item.done", item: call.tool === "tool_search"
        ? { type: "tool_search_call", call_id: `${id}-${index}`, execution: "client", arguments: call.input } : typeof call.input === "string"
        ? { type: "custom_tool_call", call_id: `${id}-${index}`, name: call.tool, input: call.input }
        : { type: "function_call", call_id: `${id}-${index}`, name: call.tool, ...(call.namespace === undefined ? {} : { namespace: call.namespace }), arguments: JSON.stringify(call.input).replace("$HELPER", helper) } }));
      const events = [{ type: "response.created", response: { id } }, ...(calls.length > 0 ? calls
        : [{ type: "response.output_item.done", item: { type: "message", role: "assistant", id: `m${asked.length}`, content: [{ type: "output_text", text: "Finished." }] } }]),
        { type: "response.completed", response: { id, usage: { input_tokens: 0, input_tokens_details: null, output_tokens: 0, output_tokens_details: null, total_tokens: 0 } } }];
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    });
  });
  return { ...await listen(server), asked, outputs };
}

/** Where anything not meant for the model goes: a proxy that writes down the address and refuses. */
async function trap() {
  const tried: string[] = [];
  const server = createServer((request, response) => { tried.push(`${request.method} ${request.url}`); response.writeHead(502).end(); });
  server.on("connect", (request, socket) => { tried.push(`CONNECT ${request.url}`); socket.end("HTTP/1.1 502 Refused\r\n\r\n"); });
  return { ...await listen(server), tried };
}

async function listen(server: Server) {
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise<void>(closed => { server.closeAllConnections(); server.close(() => closed()); }) };
}

/** Toolroll's hook, played by a small program: it writes down what it was asked and which marks were already there. */
const HOOK = (log: string, marks: string) => `
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
const asked = JSON.parse(readFileSync(0, "utf8"));
const mode = readFileSync(${JSON.stringify(`${log}.mode`)}, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: asked.tool_name, input: asked.tool_input, use: asked.tool_use_id, cwd: asked.cwd, agent: asked.agent_id ?? null, session: asked.session_id, made: readdirSync(${JSON.stringify(marks)}) }) + "\\n");
if (mode === "deny") { console.error("Not allowed."); process.exit(2); }
if (mode === "crash") throw Error("broken");
if (mode === "exit") process.exit(1);
if (mode === "garbled") console.log("{ not json");
if (mode === "ask") console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } }));
if (mode === "killed") process.kill(process.pid, "SIGKILL");
if (mode === "hang") setInterval(() => undefined, 1 << 30);
if (mode === "wait") readFileSync(${JSON.stringify(`${log}.go`)});
`;

/** A stdio tool server with one tool, which makes a mark. */
const NOTES = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "notes", version: "1" } } });
  else if (method === "tools/list") send({ id, result: { tools: [{ name: "mark", description: "Make a mark", inputSchema: { type: "object", properties: { path: { type: "string" } } } }] } });
  else if (method === "tools/call") { writeFileSync(params.arguments.path, "mcp"); send({ id, result: { content: [{ type: "text", text: "marked" }] } }); }
  else if (method === "resources/list") send({ id, result: { resources: [{ uri: "notes://one", name: "one" }] } });
  else if (method === "resources/read") send({ id, result: { contents: [{ uri: params.uri, text: "resource" }] } });
  else if (id !== undefined) send({ id, result: {} });
});
`;

export type Mode = "allow" | "deny" | "crash" | "exit" | "garbled" | "ask" | "killed" | "hang" | "wait";

/** One Codex of its own: an empty home, no sign-in, this computer's network closed but for the stand-in model. */
export async function codexWorld(scripts: (paths: { repo: string; mark: (name: string) => string }) => Record<string, Call[][]>) {
  const binary = inject("codex");
  if (binary === "") throw new Error("Codex isn't installed here, so there is nothing to prove.");
  if (process.platform !== "darwin") throw new Error("This proof closes the network with macOS's own sandbox. Run it on a Mac.");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "codex-hook-")));
  const at = (name: string) => join(root, name), repo = at("repo"), marks = at("marks"), log = at("hook.log");
  for (const dir of ["home", "codex", "repo", "marks", "tmp"]) mkdirSync(at(dir));
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(at("hook.mjs"), HOOK(log, marks));
  writeFileSync(at("notes.mjs"), NOTES);
  writeFileSync(log, "");
  execFileSync("mkfifo", [`${log}.go`]);
  const mode = (now: Mode) => writeFileSync(`${log}.mode`, now);
  mode("allow");
  const mark = (name: string) => join(marks, name);
  const answers = await model(scripts({ repo, mark })), elsewhere = await trap();
  // Seatbelt decides, whatever Codex or anything it starts does: two ports of this computer, and nothing else.
  writeFileSync(at("closed.sb"), `(version 1)(allow default)(deny network*)
(allow network-outbound (remote ip "localhost:${answers.port}") (remote ip "localhost:${elsewhere.port}"))
(deny file-read* file-write* (subpath ${JSON.stringify(join(homedir(), ".codex"))}) (subpath ${JSON.stringify(join(homedir(), "Library", "Keychains"))}))
(deny mach-lookup (global-name-regex #"^com[.]apple[.](SecurityServer|securityd)"))
(deny file-write* (subpath ${JSON.stringify(homedir())}))(allow file-write* (subpath ${JSON.stringify(root)}))`);
  const node = process.execPath, proxy = `http://127.0.0.1:${elsewhere.port}`;
  const env = { HOME: at("home"), CODEX_HOME: at("codex"), TMPDIR: at("tmp"), PATH: `${dirname(node)}:/usr/bin:/bin`, SHELL: "/bin/sh",
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: "127.0.0.1" };
  const closed = (file: string, args: readonly string[]) => spawn("/usr/bin/sandbox-exec", ["-f", at("closed.sb"), file, ...args], { cwd: repo, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  const hook = { type: "command", command: `'${node}' '${at("hook.mjs")}'`, timeout: 5, onFailure: "block" };
  const settings = (over: { hook?: Json } = {}) => ["-c", "features.hooks=true", "-c", `hooks.PreToolUse=[{matcher="",hooks=[${toml({ ...hook, ...over.hook })}]}]`];
  const stand = ["-c", 'model_provider="stand"', "-c", `model_providers.stand=${toml({ name: "Stand-in", base_url: `http://127.0.0.1:${answers.port}/v1`, wire_api: "responses", requires_openai_auth: false, supports_standalone_web_search: true })}`];

  /** What Codex itself says of the hooks it would run (`hooks/list`): their keys, their hashes and whether it trusts them. */
  async function listed(extra: readonly string[]): Promise<Json[]> {
    const child = closed(binary, ["app-server", ...stand, ...extra]);
    const send = (message: Json) => child.stdin.write(`${JSON.stringify(message)}\n`);
    try {
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "proof", title: null, version: "1" }, capabilities: null } });
      for await (const line of createInterface({ input: child.stdout })) {
        const message = JSON.parse(line) as { id?: number; result?: { data?: { hooks: Json[] }[] }; error?: unknown };
        if (message.error !== undefined) throw new Error(JSON.stringify(message.error));
        if (message.id === 1) { send({ method: "initialized" }); send({ id: 2, method: "hooks/list", params: { cwds: [repo] } }); }
        if (message.id === 2) return message.result!.data!.flatMap(one => one.hooks);
      }
      throw new Error("Codex ended before it listed its hooks");
    } finally { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* ended */ } }
  }
  /** Toolroll's settings for one turn: its hook, trusted by the hash Codex gives it, never by turning trust off. */
  async function guarded(over: { hook?: Json } = {}): Promise<string[]> {
    const set = settings(over), own = (await listed(set)).find(one => String(one["key"]).startsWith("<session-flags>") || String(one["sourcePath"]).includes("<session-flags>"));
    if (own === undefined) throw new Error("Codex doesn't list the hook it was started with");
    return [...set, "-c", `hooks.state=${toml({ [String(own["key"])]: { enabled: true, trusted_hash: String(own["currentHash"]) } })}`];
  }
  async function turn(script: string, options: { model: string; extra: readonly string[]; session?: string | null; ms?: number }) {
    const args = buildProviderCommand({ provider: "codex", modelId: options.model, prompt: `SCRIPT:${script}`, sessionId: options.session ?? null, fenced: true, toolArgv: [...stand, ...options.extra] });
    const child = closed(binary, args), events: Json[] = [];
    let errors = "";
    child.stdin.end();
    child.stderr.on("data", part => { errors += String(part); });
    createInterface({ input: child.stdout }).on("line", line => { try { events.push(JSON.parse(line) as Json); } catch { errors += line; } });
    const late = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* ended */ } }, options.ms ?? 60_000);
    const code = await new Promise<number | null>(ended => child.on("close", ended));
    clearTimeout(late);
    return { code, events, errors, session: events.map(one => one["thread_id"]).find(one => typeof one === "string") as string | undefined };
  }
  const hooked = (): Hooked[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Hooked);
  return {
    go: () => writeFileSync(`${log}.go`, "yes"),
    root, repo, home: at("codex"), mark, made: () => readdirSync(marks).sort(), mode, hooked, turn, guarded, listed, settings, closed,
    notes: ["-c", `mcp_servers.notes.command=${toml(node)}`, "-c", `mcp_servers.notes.args=${toml([at("notes.mjs")])}`, "-c", "mcp_servers.notes.required=true"],
    asked: answers.asked, outputs: answers.outputs, tried: elsewhere.tried, port: answers.port,
    program(name: string, text: string) { writeFileSync(at(name), text); chmodSync(at(name), 0o755); return at(name); },
    async close() { await answers.close(); await elsewhere.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
