/**
 * Toolroll's Pi extension (docs/every-agent-plan.md step 6): a Pi build's project tools, the same ones every other
 * builder gets (project-tools.ts deliverTools).
 *
 * Pi loads it for a Toolroll launch only, named on that launch's command line (`--extension <this file>`, which
 * still loads under `--no-extensions`); it is never written into the operator's Pi settings or extensions folder.
 * The launch's tools file (TOOLROLL_PI_TOOLS, a 0600 file in the launch's own private folder) names each server as
 * the launch's tool broker serves it: its address and the launch's broker token, exactly what Claude's `--mcp-config`
 * file names. A tool's own secrets never reach this file or this process: they stay in the broker (tool-broker.ts).
 *
 * Each server's tools are listed once at start (Pi waits for an extension's start before the session begins) and
 * registered with Pi as `mcp__<server>__<tool>`, the name Claude and Pi's own MCP support give them; a call goes to the
 * broker as an MCP `tools/call` over streamable HTTP. A research step's servers name the only actions it may call,
 * and the broker refuses any other.
 *
 * Self-contained on purpose: it runs inside Pi's process (inside the build's fence), so it imports nothing of
 * Toolroll's and nothing but Node's own modules.
 */
import { readFileSync } from "node:fs";

/** The variable naming a launch's tools file. */
export const PI_TOOLS_ENV = "TOOLROLL_PI_TOOLS";

/** One server of a launch, as project-tools.ts piToolArgs writes it. */
export type PiToolServer = { name: string; url: string; token: string; tools?: string[] };
export type PiToolsFile = { version: 1; servers: PiToolServer[] };

/** The part of Pi's extension API this uses (`pi.registerTool`). */
export type PiToolDefinition = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(toolCallId: string, params: unknown, signal?: AbortSignal): Promise<{ content: PiContent[]; details: Record<string, unknown> }>;
};
export type PiExtensionApi = { registerTool(tool: PiToolDefinition): void };
type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const START_TIMEOUT_MS = 60_000;
const PROTOCOL_VERSION = "2025-06-18";

/** A tool's Pi name: `mcp__<server>__<tool>`, letters, digits and `_` only, at most 64 characters. */
export function piToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);
}

/** The launch's tools file, re-proved: anything out of shape reads as no servers. */
export function readPiToolsFile(text: string): PiToolServer[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return []; }
  const file = parsed as Partial<PiToolsFile> | null;
  if (file === null || typeof file !== "object" || file.version !== 1 || !Array.isArray(file.servers)) return [];
  return file.servers.filter((one): one is PiToolServer => one !== null && typeof one === "object" && typeof one.name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(one.name)
    && typeof one.url === "string" && /^http:\/\/127\.0\.0\.1:\d+\//.test(one.url) && typeof one.token === "string" && one.token !== ""
    && (one.tools === undefined || (Array.isArray(one.tools) && one.tools.every(name => typeof name === "string"))));
}

/** One server's MCP conversation over streamable HTTP: JSON or an event stream back, its session id carried. */
export class BrokerClient {
  private session: string | null = null;
  private next = 1;
  constructor(private readonly server: PiToolServer, private readonly fetcher: typeof fetch = fetch) {}

  private async post(body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    const id = body["id"];
    const response = await this.fetcher(this.server.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${this.server.token}`,
        "mcp-protocol-version": PROTOCOL_VERSION,
        ...(this.session === null ? {} : { "mcp-session-id": this.session }),
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    this.session = response.headers.get("mcp-session-id") ?? this.session;
    if (id === undefined) return null;
    if (!response.ok) throw new Error(`the tool's server answered HTTP ${response.status}`);
    const type = response.headers.get("content-type") ?? "";
    const text = await response.text();
    const messages = type.includes("text/event-stream")
      ? text.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim())
      : [text];
    for (const raw of messages) {
      let message: Record<string, unknown>;
      try { message = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
      if (message === null || typeof message !== "object" || message["id"] !== id) continue;
      const error = message["error"] as { message?: unknown } | undefined;
      if (error !== undefined) throw new Error(typeof error.message === "string" ? error.message.slice(0, 500) : "the tool's server refused");
      return (message["result"] ?? null) as Record<string, unknown> | null;
    }
    throw new Error("the tool's server sent no answer");
  }

  private request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
    return this.post({ jsonrpc: "2.0", id: this.next++, method, params }, signal);
  }

  async start(): Promise<void> {
    const signal = AbortSignal.timeout(START_TIMEOUT_MS);
    await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "toolroll-pi", version: "1" } }, signal);
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
  }

  async listTools(): Promise<{ name: string; description?: string; inputSchema?: Record<string, unknown> }[]> {
    const tools: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.request("tools/list", cursor === undefined ? {} : { cursor }, AbortSignal.timeout(START_TIMEOUT_MS));
      for (const one of Array.isArray(result?.["tools"]) ? result["tools"] as unknown[] : []) {
        const tool = one as { name?: unknown; description?: unknown; inputSchema?: unknown };
        if (typeof tool?.name !== "string") continue;
        tools.push({ name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}),
          ...(tool.inputSchema !== null && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema) ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}) });
      }
      cursor = typeof result?.["nextCursor"] === "string" ? result["nextCursor"] : undefined;
      if (cursor === undefined) break;
    }
    return tools;
  }

  async call(name: string, args: unknown, signal?: AbortSignal): Promise<PiContent[]> {
    const result = await this.request("tools/call", { name, arguments: args !== null && typeof args === "object" ? args : {} }, signal);
    const content = (Array.isArray(result?.["content"]) ? result["content"] : []) as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown }[];
    const out: PiContent[] = content.flatMap((item): PiContent[] => {
      if (item?.type === "text" && typeof item.text === "string") return [{ type: "text", text: item.text }];
      if (item?.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") return [{ type: "image", data: item.data, mimeType: item.mimeType }];
      return [{ type: "text", text: JSON.stringify(item) }];
    });
    if (result?.["structuredContent"] !== undefined && out.length === 0) out.push({ type: "text", text: JSON.stringify(result["structuredContent"]) });
    // A tool's own failure is Pi's tool error: thrown, its words carried.
    if (result?.["isError"] === true) throw new Error(out.filter(one => one.type === "text").map(one => (one as { text: string }).text).join("\n").slice(0, 4000) || "the tool failed");
    return out.length === 0 ? [{ type: "text", text: "" }] : out;
  }
}

/** Register every server's tools with Pi. A server that can't be reached is left out, said on stderr (never its token). */
export async function registerBrokerTools(pi: PiExtensionApi, servers: readonly PiToolServer[], fetcher: typeof fetch = fetch): Promise<void> {
  for (const server of servers) {
    const client = new BrokerClient(server, fetcher);
    let tools: Awaited<ReturnType<BrokerClient["listTools"]>>;
    try {
      await client.start();
      tools = await client.listTools();
    } catch (error) {
      process.stderr.write(`toolroll: the ${server.name} tool could not be started: ${error instanceof Error ? error.message.slice(0, 200) : "unreachable"}\n`);
      continue;
    }
    for (const tool of tools) {
      if (server.tools !== undefined && !server.tools.includes(tool.name)) continue;
      pi.registerTool({
        name: piToolName(server.name, tool.name),
        label: `${server.name}: ${tool.name}`,
        description: (tool.description ?? `${tool.name} from ${server.name}`).slice(0, 4000),
        parameters: tool.inputSchema ?? { type: "object", properties: {} },
        async execute(_toolCallId, params, signal) {
          return { content: await client.call(tool.name, params, signal), details: { server: server.name, tool: tool.name } };
        },
      });
    }
  }
}

/** Pi's entry point: the launch's tools, or nothing when this launch has none. */
export default async function toolrollPiTools(pi: PiExtensionApi): Promise<void> {
  const file = process.env[PI_TOOLS_ENV];
  if (file === undefined || file === "") return;
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch {
    process.stderr.write("toolroll: this launch's tools file could not be read, so it has no project tools\n");
    return;
  }
  await registerBrokerTools(pi, readPiToolsFile(text));
}
