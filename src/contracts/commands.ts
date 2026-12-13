import { z } from "zod";
import { VOCABULARY } from "../design/vocabulary.js";

import { COMMAND_TITLES } from "./command-titles.js";
export { COMMAND_TITLES };

type CommandId = keyof typeof COMMAND_TITLES;
const protection = z.enum(["approval", "release", "access", "destructive"]);
export const PROTECTED_COMMANDS: Partial<Record<CommandId, z.infer<typeof protection>>> = {
  "task.approve": "approval",
  "task.complete": "approval",
  "task.resume": "approval",
  "task.land": "approval",
  "task.release": "release",
  "release.review": "release",
  "release.approve": "release",
  "release.continue": "release",
  "task.cancel": "destructive",
  "agent.set": "access",
  "model.set": "access",
  "agent.sign-in": "access",
  "lib.share": "access",
  "term.stop-all": "destructive",
  "integration.connect": "access",
  "integration.disconnect": "access",
  "computer.stop": "destructive",
  "spend.budget": "access",
  "update.apply": "approval",
  "people.invite": "access",
  "people.revoke": "access",
};

const word = z.string().min(1).refine(value => value.trim() === value);
const unique = (items: string[]) => new Set(items).size === items.length;
const picker = z.enum([
  "project", "task", "thread", "agent", "model", "person", "role", "file", "page", "deck",
  "theme", "integration", "flow", "computer", "lead", "duration", "amount", "enum", "text",
]);
const argument = z.object({
  name: word,
  type: picker,
  required: z.boolean().optional(),
  default: z.enum(["focused", "current-project", "me", "selection"]).optional(),
  enum: z.array(word).min(1).refine(unique).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  unit: word.optional(),
}).refine(arg => arg.type !== "enum" || arg.enum !== undefined, "Choose at least one value.")
  .refine(arg => arg.min === undefined || arg.max === undefined || arg.min <= arg.max, "The range is reversed.");

const transport = z.enum(["web-local", "mac-local", "mac-remote", "ios", "tui-local", "tui-remote"]);
const minimum = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("route"),
    scope: z.enum(["none", "read", "act", "step-up"]),
    role: z.enum(["any", "approver", "operator"]),
    roleBrowser: z.boolean(),
    callers: z.array(z.enum(["anonymous", "service", "cookie", "bearer", "oauth", "coordinator", "lead"])).min(1),
    viewer: z.boolean(),
    freshness: z.enum(["never", "allowlist"]),
    project: z.enum(["none", "session", "form", "form-path", "library-item", "task", "task-ref", "run", "decision",
      "incident", "flow", "proposal", "conversation", "coding", "adapter"]),
    limited: z.enum(["deny", "collection", "unscoped", "resource", "self", "proposal", "conversation"]),
    needsProject: z.boolean(),
    local: z.enum(["allow", "deny"]),
    localAct: word.nullable(),
    proof: z.enum(["console", "public", "adapter"]),
  }),
  z.object({ kind: z.literal("client"), scope: z.enum(["none", "self", "read", "act"]) }),
  z.object({ kind: z.literal("paired"), scope: z.enum(["read", "act"]), passkey: z.enum(["none", "policy", "live"]) }),
]);

export const commandDescriptionSchema = z.strictObject({
  v: z.literal(1),
  id: word,
  title: word,
  aliases: z.array(word).refine(unique),
  symbol: z.enum(Object.keys(VOCABULARY.symbols) as (keyof typeof VOCABULARY.symbols)[]),
  group: word,
  args: z.array(argument).refine(args => unique(args.map(arg => arg.name)), "Duplicate argument."),
  context: z.array(z.union([z.enum(["global", "card", "page", "canvas", "terminal", "file", "settings", "selection"]),
    z.string().regex(/^thread\.[a-z][a-z-]*$/)])).min(1).refine(unique),
  result: z.enum(["navigate", "act", "insert", "message", "sheet", "client"]),
  minimum,
  availability: z.discriminatedUnion("state", [
    z.object({ state: z.literal("available") }),
    z.object({ state: z.literal("unavailable"), reason: word }),
    z.object({ state: z.literal("open-in-browser"), reason: word.optional() }),
  ]),
  transports: z.array(transport).min(1).refine(unique),
  next: z.enum(["run", "confirm", "review", "pick-argument", "open"]),
  consequence: word.optional(),
  protected: protection.optional(),
  background: z.boolean(),
  suggest: z.number(),
  source: z.enum(["core", "chat-action", "integration", "flow", "mcp", "skill", "user:project", "user:global"]),
  provenance: z.object({ label: word, path: word.optional() }).optional(),
}).superRefine((value, ctx) => {
  const refuse = (field: string, message: string) => ctx.addIssue({ code: "custom", path: [field], message });
  if (value.protected && (value.background || value.next === "run")) refuse("next", "Open the existing review or confirmation.");
  if (value.availability.state === "open-in-browser" && value.next !== "open") refuse("next", "Open in browser.");
  if (value.availability.state !== "available" && value.background) refuse("background", "This command cannot run here.");

  const prefix = { skill: "skill:", "user:project": "proj:", "user:global": "user:", mcp: "mcp:" } as const;
  if (Object.hasOwn(prefix, value.source)) {
    const namespace = prefix[value.source as keyof typeof prefix];
    if (!value.id.startsWith(namespace) || value.id === namespace) refuse("id", "Use the source namespace.");
    if (!value.provenance) refuse("provenance", "Name the source.");
    if (value.source === "mcp" && (value.result !== "sheet" || !/^mcp:[^:]+:.+$/.test(value.id))) refuse("result", "Open the authorised tool only.");
    if (value.background || value.next === "run") refuse("next", "Review the command first.");
    if ((value.source === "skill" || value.source === "user:project") && value.result !== "insert") refuse("result", "Insert a draft only.");
    if (value.source === "user:global" && !["insert", "sheet"].includes(value.result)) refuse("result", "Insert a draft or open a flow.");
    return;
  }

  if (!Object.hasOwn(COMMAND_TITLES, value.id)) return refuse("id", "Update Toolroll to use this command.");
  const id = value.id as CommandId;
  if (value.source === "flow" || value.source === "integration") {
    if (!id.startsWith(value.source + ".")) refuse("id", "Use a command from this source.");
    if (!value.provenance) refuse("provenance", "Name the source.");
  }
  if (value.title !== COMMAND_TITLES[id]) refuse("title", "Use the command title from the vocabulary.");
  if (value.protected !== PROTECTED_COMMANDS[id]) refuse("protected", "Keep the command's review requirements.");
});

export type CommandDescription = z.infer<typeof commandDescriptionSchema>;
