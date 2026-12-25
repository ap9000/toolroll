import { CHAT_TASK_ACTIONS } from "../chat-task-actions.js";
import { COMMAND_TITLES, PROTECTED_COMMANDS, type CommandDescription } from "../contracts/commands.js";
import { COMMAND_INVENTORY } from "./inventory.js";

export type CommandId = keyof typeof COMMAND_TITLES;
export type Transport = CommandDescription["transports"][number];
type Arg = CommandDescription["args"][number];
type Owned = Extract<typeof COMMAND_INVENTORY[CommandId], { status: "owned" }>;
export type CommandDefinition = Owned & {
  id: CommandId;
  description: Omit<CommandDescription, "availability" | "minimum" | "transports">;
};

const groups: Record<string, [string, CommandDescription["symbol"]]> = {
  nav: ["Navigation", "search"], task: ["Tasks", "thread"], release: ["Tasks", "approvals"],
  roadmap: ["Roadmap", "nextUp"], agent: ["Agents", "agents"], model: ["Agents", "agents"],
  lead: ["Agents", "lead"], fleet: ["Agents", "agents"], flow: ["Workflows", "refresh"],
  chat: ["Chat", "chat"], canvas: ["Canvas", "screen"], term: ["Terminals", "terminal"],
  integration: ["Integrations", "network"], browser: ["Browser", "screen"], computer: ["Computers", "computers"],
  theme: ["Appearance", "appearance"], appearance: ["Appearance", "appearance"], notify: ["Settings", "notifications"],
  spend: ["Spend", "general"], update: ["Updates", "refresh"], password: ["Settings", "locked"],
  people: ["People", "approvals"], help: ["Help", "info"],
};
const symbols: Partial<Record<CommandId, CommandDescription["symbol"]>> = {
  "nav.home": "inbox", "nav.library": "folder", "nav.chat": "chat", "nav.agents": "agents", "nav.settings": "general",
  "nav.back": "back", "nav.forward": "next", "task.new": "add", "roadmap.new": "add", "task.complete": "selected",
  "task.approve": "approvals", "task.resume": "security", "task.land": "approvals", "task.release": "approvals",
  "task.retry": "refresh", "task.diff": "folder", "task.log": "terminal", "task.stop": "close", "task.cancel": "close",
};
const consequences: Partial<Record<CommandId, string>> = {
  "task.stop": CHAT_TASK_ACTIONS.stop.detail, "task.resume": CHAT_TASK_ACTIONS.resume.detail,
  "task.retry": CHAT_TASK_ACTIONS.retry.detail, "task.plan": CHAT_TASK_ACTIONS.plan.detail,
  "task.run-checks": CHAT_TASK_ACTIONS.run_checks.detail, "task.run-full-checks": CHAT_TASK_ACTIONS.run_full_checks.detail,
  "task.approve": "Review the plan and confirm before work starts.",
  "task.complete": "Review the result before marking it complete.",
  "task.cancel": "Confirm cancellation on the task.",
  "task.release": "Review the project first. Approval is separate.",
  "release.approve": "Review the release and use your passkey.",
  "release.continue": "Confirm with your password.",
};
const arg = (type: Arg["type"], required = true): Arg => ({ name: type, type, required });
const task: Arg = { ...arg("task"), default: "focused" };
const project: Arg = { name: "project", type: "project", default: "current-project" };
const role: Arg = { name: "role", type: "role", enum: ["plans", "builds", "reviews"] };
const args: Partial<Record<CommandId, Arg[]>> = {
  "nav.open": [{ name: "item", type: "text", required: true, default: "selection" }], "nav.find": [arg("text")],
  "task.new": [project, arg("text")], "task.send-back": [task, arg("text")], "task.steer": [task, arg("text")],
  "task.handoff": [task, arg("agent")], "task.assign": [task, arg("person")], "task.release": [arg("project")],
  "agent.set": [arg("agent"), project, role], "model.set": [arg("model"), project, role],
  "agent.sign-in": [arg("agent")], "lead.provider": [arg("agent")],
  "chat.ask": [arg("text")], "chat.new-thread": [project], "chat.direct": [project, arg("agent", false)],
  "chat.attach": [arg("file")], "term.open": [project], "term.release": [arg("thread")],
  "canvas.capture": [project, arg("text")], "theme.set": [arg("theme")], "spend.budget": [arg("amount")],
  "people.invite": [arg("person"), arg("role")], "people.revoke": [arg("person")],
  "integration.connect": [arg("integration")], "integration.disconnect": [arg("integration")],
};
const client = new Set<CommandId>(["nav.back", "nav.forward", "roadmap.layout", "help.keys"]);
const navigate = new Set<CommandId>(["task.diff", "task.log", "fleet.show", "spend.show", "integration.status", "help.whats-new", "roadmap.filter"]);

/** Build once. Adapter modules and the names of the handlers stay on this side of the wire. */
function define(id: CommandId, entry: Owned): CommandDefinition {
  const family = id.split(".")[0]!;
  const [group, symbol] = groups[family]!;
  const onTask = (family === "task" && id !== "task.new" && id !== "task.release") || family === "release";
  const slash = entry.adapters["/"];
  const protection = PROTECTED_COMMANDS[id];
  const result = client.has(id) ? "client" : family === "nav" || navigate.has(id) ? "navigate"
    : id === "chat.ask" ? "insert" : slash !== "not-offered" && slash.mode === "draft" ? "message" : "sheet";
  const inputs = args[id] ?? (onTask ? [task] : family === "flow" ? [arg("flow"), { name: "trigger", type: "text" as const, required: true }] : []);
  const description: CommandDefinition["description"] = {
    v: 1, id, title: COMMAND_TITLES[id], aliases: slash === "not-offered" ? [] : slash.aliases,
    symbol: symbols[id] ?? symbol, group, args: inputs,
    context: onTask ? ["global", "thread.task", "card"] : family === "chat" ? ["thread.project", "thread.task"] : ["global"],
    result, next: protection ? "review" : inputs.some(a => a.required) ? "pick-argument" : "open",
    ...(protection ? { protected: protection } : {}), ...(consequences[id] ? { consequence: consequences[id] } : {}),
    background: false, suggest: protection ? 0 : id === "task.new" ? 10 : family === "nav" ? 2 : 0, source: "core",
  };
  return Object.freeze({ ...entry, id, description: Object.freeze(description) });
}

export const CORE_COMMANDS = Object.freeze((Object.keys(COMMAND_INVENTORY) as CommandId[]).flatMap(id => {
  const entry = COMMAND_INVENTORY[id];
  return entry.status === "owned" ? [define(id, entry)] : [];
}));
