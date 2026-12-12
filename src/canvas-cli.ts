import { coordinatorToken } from "./assignment-adapters.js";
import { canvasCoordinator, canvasEnrollment, readAgentCanvas, type CanvasReader } from "./canvas-agent.js";
import { checkedEnvelopeJson as envelopeJson } from "./contracts/cli.js";
import { envValue } from "./names.js";
import type { Store } from "./store.js";

export const CANVAS_HELP = `toolroll canvas list --repo NAME [--json]
toolroll canvas pins --repo NAME --screen ID [--json]`;

type Cli = { write: (line: string) => void; json: boolean };
type Flags = Map<string, string | true>;

/** Local reads follow the project read commands. Never fall back to local access on bad credentials. */
export function localCanvasReader(store: Store, flags: Flags): CanvasReader {
  const enrolled = () => canvasEnrollment(store);
  const denied: CanvasReader = { store, enrolled, verify: () => null };
  const credential = coordinatorToken(flags, process.env);
  if ("ok" in credential) return denied;
  const token = credential.token ?? envValue(process.env, "COORDINATOR");
  const lead = envValue(process.env, "LEAD_TOKEN");
  if (token !== undefined) {
    if (lead !== undefined) return denied;
    return { store, enrolled, verify: () => canvasCoordinator(store, token.trim()) };
  }
  if (lead !== undefined) {
    return { store, enrolled, verify: () => {
      const actor = store.leadFor(lead);
      return actor === null ? null : { identity: actor.id, allows: repo => store.accountCanAccess(actor.owner, repo) };
    } };
  }
  return { store, enrolled, verify: () => ({ identity: "local", allows: () => true }) };
}

export function runCanvasCommand(positional: readonly string[], flags: Flags, repos: readonly string[], reader: CanvasReader, cli: Cli): number {
  const action = positional[0];
  const command = action === "list" || action === "pins" ? `canvas ${action}` : "canvas";
  const refuse = (reason: string, message: string) => {
    cli.write(cli.json ? envelopeJson({ ok: false, command, reason, message }) : message);
    return reason === "usage" ? 2 : 3;
  };
  if (positional.length !== 1 || (action !== "list" && action !== "pins") ||
      [...flags.keys()].some(name => !["repo", "screen", "json", "db", "token-env", "token-file"].includes(name)) ||
      repos.length !== 1 || repos[0] !== flags.get("repo") || flags.has("screen") !== (action === "pins")) return refuse("usage", CANVAS_HELP);
  const answer = readAgentCanvas(reader, action === "list" ? "canvas_list_screens" : "canvas_read_pins",
    { repo: repos[0], ...(action === "pins" ? { screen: flags.get("screen") } : {}) });
  if (!answer.ok) return refuse(answer.reason, answer.message);
  const { body } = answer;
  if (cli.json) { cli.write(envelopeJson({ ok: true, command, ...body })); return 0; }
  const lines = [body.notice];
  if ("screens" in body) {
    if (!body.screens.length) lines.push("No screens found.");
    for (const item of body.screens) {
      const variants = item.variants.map(one => `${one.variant} ${one.capturedAt ?? "date unknown"}`).join(", ");
      lines.push(`${item.id} · ${item.outstanding} outstanding of ${item.pins} · ${item.title}`,
        `  ${variants || "No captures"} · Freshness ${item.freshness}`);
    }
  } else {
    if (!body.pins.length && !body.more) lines.push("No published pins found.");
    for (const pin of body.pins) {
      lines.push(`${pin.id} · ${pin.kind} · ${pin.status} · version ${pin.version}`, pin.body);
      if (pin.element) lines.push(`  Element ${pin.element}`);
      if (pin.file) lines.push(`  Source ${pin.file}${pin.line === null ? "" : `:${pin.line}`}`);
      if (pin.selector) lines.push(`  Selector ${pin.selector}`);
      if (pin.task) lines.push(`  Task ${pin.task.id} · ${pin.task.status} · ${pin.task.title}`);
    }
  }
  if (body.more) lines.push("Partial results. Counts may be incomplete.");
  cli.write(lines.join("\n"));
  return 0;
}
