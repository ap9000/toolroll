/**
 * What an agent's MCP client is shown of the coordinator's tools, and the way to the rest. A client puts every listed
 * tool in front of its model on every turn, so tools/list names the few a coordinator uses all the time, `find_tools`
 * describes any other, and one of two callers runs it: reads and changes stay apart, so a client told to always allow
 * the first never allows filing or proposing by it.
 *
 * Listing is presentation only. A call through either caller becomes the same call by the tool's own name before anything
 * is checked, and a client that already calls a tool by its name still can.
 */
import { parseContract, toModelSchema } from "./contracts/contract.js";
import { GATEWAY_LOOKUP_INPUTS, type GatewayToolName } from "./contracts/gateway-tools.js";
import type { CallOutcome, Json } from "./mcp-core.js";

export type OpenedCall = { params: Record<string, unknown> } | { outcome: CallOutcome };
type Listed = { name: string; description: string; inputSchema: Json };

/** Shown to every coordinator, in this order after the registry's own. */
const ALWAYS: ReadonlySet<string> = new Set<GatewayToolName>([
  "status", "list_repos", "list_tasks", "get_task", "get_decision", "file_proposal",
  "claim_assignment", "get_assignment_inbox", "acknowledge_assignment_delivery",
]);

/** The tools that record something (a filing, a proposal, an assignment's owner, delivery or receipt); every other one
 * only reads. get_assignment_inbox saves the batch it hands over and where that consumer stands. */
const CHANGES: ReadonlySet<string> = new Set<GatewayToolName>([
  "claim_assignment", "acknowledge_assignment", "get_assignment_inbox", "acknowledge_assignment_delivery", "file_proposal", "file_roadmap_item",
  "propose_next", "propose_reserve", "propose_hold", "propose_unhold", "propose_scope", "propose_cancel", "propose_answer",
]);

/** What people call an act whose tool is described in other words. */
const ALSO: Partial<Record<GatewayToolName, string>> = {
  propose_next: "reorder order first top up priority", propose_scope: "tighten plan goal criteria", propose_unhold: "resume", propose_hold: "pause",
};

const callerOf = (name: string): "call_read_tool" | "call_write_tool" => CHANGES.has(name) ? "call_write_tool" : "call_read_tool";
const FOUND_AT_MOST = 6;

/** The tools/list answer for a registry: the same on every request, whatever the connection has looked up. */
export function listedTools(registry: readonly Listed[]): Listed[] {
  const rest = registry.filter(one => !ALWAYS.has(one.name));
  const named = (caller: string) => rest.filter(one => callerOf(one.name) === caller).map(one => one.name).join(", ");
  const lookup = (name: keyof typeof GATEWAY_LOOKUP_INPUTS, description: string): Listed =>
    ({ name, description, inputSchema: toModelSchema(GATEWAY_LOOKUP_INPUTS[name]) as Json });
  return [
    ...registry.filter(one => ALWAYS.has(one.name)),
    lookup("find_tools", "Describe Toolroll's other tools, with the input each takes: by exact name, or by what you want to do."),
    lookup("call_read_tool", `Run one of the other reads; find_tools gives its input. Nothing changes. ${named("call_read_tool")}.`),
    lookup("call_write_tool", `File, propose or record with one of the other tools; find_tools gives its input. Allowing this allows every tool it names, even one your client denies by its own name. A person still decides: nothing here approves. ${named("call_write_tool")}.`),
  ];
}

function find(registry: readonly Listed[], query: string): Json {
  const rest = registry.filter(one => !ALWAYS.has(one.name));
  const words = [...new Set(query.toLowerCase().split(/[^a-z0-9_]+/).filter(one => one.length >= 3))];
  // "queue" is a name in a list of nothing but names, and only a word in a sentence.
  const onlyNames = words.every(word => registry.some(one => one.name === word));
  const named = rest.filter(one => words.includes(one.name) && (onlyNames || one.name.includes("_")));
  const score = (one: Listed) => words.reduce((sum, word) => sum + (one.name.includes(word) ? 5 : 0)
    + (ALSO[one.name as GatewayToolName]?.split(" ").includes(word) ? 3 : 0) + (one.description.toLowerCase().includes(word) ? 1 : 0), 0);
  const found = named.length > 0 ? named : rest.map(one => ({ one, score: score(one) })).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).map(hit => hit.one);
  if (found.length === 0) return { tools: [], next: `Nothing matched. Ask by name: ${rest.map(one => one.name).join(", ")}.` };
  return { tools: found.slice(0, FOUND_AT_MOST).map(one => ({ name: one.name, call: callerOf(one.name), description: one.description, inputSchema: one.inputSchema })) };
}

/**
 * A tools/call as the call it stands for. `registry` is what this transport offers, so a tool it doesn't have can be
 * neither found nor reached here; everything else about the call is decided where a direct one is.
 */
export function openToolCall(registry: readonly Listed[], params: Record<string, unknown>): OpenedCall {
  const name = params["name"];
  if (typeof name !== "string" || !Object.hasOwn(GATEWAY_LOOKUP_INPUTS, name)) return { params };
  const invalid = (message: string) => ({ outcome: { kind: "error", code: -32602, message, fatal: false } as const });
  const args = params["arguments"] === undefined ? {} : params["arguments"];
  if (typeof args !== "object" || args === null || Array.isArray(args)) return invalid("arguments must be an object");
  if (name === "find_tools") {
    const read = parseContract(GATEWAY_LOOKUP_INPUTS.find_tools, args as Record<string, unknown>);
    if (!read.ok) return invalid(read.issues.map(one => one.line).join("; "));
    return { outcome: { kind: "result", result: { content: [{ type: "text", text: JSON.stringify(find(registry, read.value.query)) }] } } };
  }
  const read = parseContract(GATEWAY_LOOKUP_INPUTS.call_read_tool, args as Record<string, unknown>);
  if (!read.ok) return invalid(read.issues.map(one => one.line).join("; "));
  if (!registry.some(one => one.name === read.value.name)) return invalid(`no tool \`${read.value.name}\``);
  const caller = callerOf(read.value.name);
  if (caller !== name) {
    return { outcome: { kind: "result", result: { content: [{ type: "text", text: `${read.value.name} ${caller === "call_write_tool" ? "records something" : "only reads"}: use ${caller}.` }], isError: true } } };
  }
  return { params: { ...params, name: read.value.name, arguments: read.value.arguments ?? {} } };
}
