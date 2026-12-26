/**
 * Universal Direct Chat slash commands and context-window meter formatting.
 * Shared across server dispatch (Claude, Codex, Gemini, and every Direct Chat provider)
 * and the Direct Chat browser composer popover.
 */

import { looksLikeValue } from "../secret-shapes.js";
import type { DirectChatProvider, DirectChatUsage } from "./providers.js";

export type DirectChatSlashCommandKind = "builtin" | "skill" | "provider" | "terminal";

export type DirectChatSlashCommand = {
  name: string;
  usage: string;
  description: string;
  kind: DirectChatSlashCommandKind;
  opensInTerminal?: boolean;
  argsHint?: string | null;
};

export type ParsedDirectChatSlashCommand = {
  name: string;
  rawName: string;
  args: string;
  raw: string;
};

export type DirectChatContextMeter = {
  percent: number;
  contextTokens: number;
  contextWindow: number;
  compactTokens: string;
  label: string;
};


/**
 * Marks a turn that only records a local slash-command receipt (/model, /effort, /compact, or a terminal-only
 * command). It is kept in `switched_from_provider`, which forks copy and which every reader maps to null unless it
 * names a provider. A receipt can land after a running turn, so predecessor checks look past trailing receipts.
 */
export const LOCAL_SLASH_RECEIPT_MARK = "local-slash-receipt";

type TurnReader = { prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] } };

/**
 * Whether `expectedId` is still the newest turn of the chat that is not a local slash-command receipt, and every turn
 * after it is such a receipt. A receipt typed while the agent worked must not make a queued follow-up look stale.
 */
export function predecessorUnchangedByLaterTurns(db: TurnReader, threadId: string, expectedId: string): { found: boolean; unchanged: boolean; status: string | null } {
  const expected = db.prepare("SELECT seq, status FROM direct_chat_turn WHERE thread_id = ? AND id = ?").get(threadId, expectedId) as { seq?: number; status?: string } | undefined;
  if (expected === undefined) return { found: false, unchanged: false, status: null };
  const later = db.prepare("SELECT switched_from_provider FROM direct_chat_turn WHERE thread_id = ? AND seq > ?").all(threadId, expected.seq) as Array<{ switched_from_provider?: unknown }>;
  const unchanged = later.every(row => row.switched_from_provider === LOCAL_SLASH_RECEIPT_MARK);
  return { found: true, unchanged, status: expected.status ?? null };
}

export const DIRECT_CHAT_TERMINAL_URL = "/term";

const SLASH_COMMAND_RE = /^\/([A-Za-z0-9][A-Za-z0-9._:-]{0,63})(?:\s+([\s\S]*))?$/;

const BUILTIN_COMMANDS: readonly DirectChatSlashCommand[] = [
  {
    name: "compact",
    usage: "/compact [note]",
    description: "Compact this chat into a fresh session with a brief handoff",
    kind: "builtin",
    argsHint: "[note]",
  },
  {
    name: "model",
    usage: "/model [id]",
    description: "Show or switch the model for this chat",
    kind: "builtin",
    argsHint: "[model-id]",
  },
  {
    name: "effort",
    usage: "/effort [low|medium|high|xhigh|max]",
    description: "Show or set reasoning effort for this chat",
    kind: "builtin",
    argsHint: "[low|medium|high|xhigh|max]",
  },
  { name: "secret", usage: "/secret [name]", description: "Give the agent a key or password without putting it in the chat", kind: "builtin", argsHint: "[name]" },
  { name: "swarm", usage: "/swarm <brief> | <item> | <item>", description: "Propose 2 to 20 tasks with a shared brief", kind: "builtin", argsHint: "<brief> | <item> | <item>" },
  { name: "goal", usage: "/goal <objective>", description: "Propose a task with a plan", kind: "builtin", argsHint: "<objective>" },
  { name: "loop", usage: "/loop <schedule> | <prompt>", description: "Propose a recurring flow", kind: "builtin", argsHint: "<schedule> | <prompt>" },
];

const TERMINAL_ONLY_COMMANDS: readonly DirectChatSlashCommand[] = [
  {
    name: "usage",
    usage: "/usage",
    description: "Inspect live provider usage limits in the terminal",
    kind: "terminal",
    opensInTerminal: true,
  },
  {
    name: "config",
    usage: "/config",
    description: "Edit interactive CLI settings in the terminal",
    kind: "terminal",
    opensInTerminal: true,
  },
  {
    name: "permissions",
    usage: "/permissions",
    description: "Manage CLI tool permissions interactively in the terminal",
    kind: "terminal",
    opensInTerminal: true,
  },
];

const TERMINAL_COMMAND_NAMES = new Set(TERMINAL_ONLY_COMMANDS.map(c => c.name));

/** Parse a leading slash command from a Direct Chat composer message. Paths like /src/foo.ts return null. */
export function parseDirectChatSlashCommand(input: string): ParsedDirectChatSlashCommand | null {
  const raw = input.replace(/\r\n/g, "\n").trim();
  if (!raw.startsWith("/")) return null;
  const match = SLASH_COMMAND_RE.exec(raw);
  if (!match) return null;
  const rawName = match[1]!;
  return {
    name: rawName.toLowerCase(),
    rawName,
    args: (match[2] ?? "").trim(),
    raw,
  };
}

/** `/secret [NAME]`. `extra` says something followed the name. It may be the value itself, so it is never handed on. */
export function secretCommand(input: string): { name: string | null; extra: boolean } | null {
  const match = /^\s*\/secret(?:$|[\s:=]+([^]*)$)/i.exec(input);
  if (!match) return null;
  const rest = (match[1] ?? "").trim(), word = /^[A-Z][A-Z0-9_]*(?=$|[\s:=])/.exec(rest)?.[0];
  const name = word === undefined || looksLikeValue(word) ? null : word;
  return { name, extra: rest !== (name ?? "") };
}

export function isTerminalOnlySlashCommand(name: string): boolean {
  return TERMINAL_COMMAND_NAMES.has(name.toLowerCase());
}

/** The agents that can be handed a secret from a card (direct-host.ts sendMessage). */
export const hasSecretCards = (provider: DirectChatProvider): boolean => provider === "claude" || provider === "codex";

/** Build the Direct Chat slash command catalog for a thread: built-ins, repo/library skills, provider commands, and CLI-only commands. */
export function buildDirectChatSlashCatalog(input: {
  provider: DirectChatProvider;
  skills?: readonly { name: string; description?: string | null }[];
  providerCommands?: readonly { name: string; description?: string | null; usage?: string | null; argsHint?: string | null | undefined }[];
}): DirectChatSlashCommand[] {
  const out: DirectChatSlashCommand[] = [];
  const seen = new Set<string>();
  const add = (cmd: DirectChatSlashCommand) => {
    const key = cmd.name.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ ...cmd, name: key });
  };

  for (const cmd of BUILTIN_COMMANDS) if (cmd.name !== "secret" || hasSecretCards(input.provider)) add(cmd);

  for (const skill of input.skills ?? []) {
    const key = skill.name.trim().toLowerCase();
    if (!key || seen.has(key) || TERMINAL_COMMAND_NAMES.has(key)) continue;
    const desc = (skill.description ?? "").trim().replace(/\s+/g, " ");
    add({
      name: key,
      usage: `/${key} [prompt]`,
      description: desc ? (desc.length > 120 ? `${desc.slice(0, 117)}…` : desc) : `Run the ${key} skill`,
      kind: "skill",
      argsHint: "[prompt]",
    });
  }

  for (const cmd of input.providerCommands ?? []) {
    const key = cmd.name.replace(/^\//, "").trim().toLowerCase();
    const first = key.split(" ", 1)[0]!;
    if (!key || seen.has(key) || TERMINAL_COMMAND_NAMES.has(first) || BUILTIN_COMMANDS.some(one => one.name === first)) continue;
    const desc = (cmd.description ?? "").trim().replace(/\s+/g, " ");
    add({
      name: key,
      usage: (cmd.usage ?? `/${key}`).trim() || `/${key}`,
      description: desc || `Run ${input.provider} command /${key}`,
      kind: "provider",
      ...(cmd.argsHint ? { argsHint: cmd.argsHint } : {}),
    });
  }

  for (const cmd of TERMINAL_ONLY_COMMANDS) add(cmd);

  return out;
}

/** Filter slash commands for the composer autocomplete popover, ranking prefix matches ahead of substring matches. */
export function filterDirectChatSlashCommands(
  catalog: readonly DirectChatSlashCommand[],
  query: string,
): DirectChatSlashCommand[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...catalog];
  const prefix: DirectChatSlashCommand[] = [];
  const contains: DirectChatSlashCommand[] = [];
  for (const cmd of catalog) {
    if (cmd.name.startsWith(q)) prefix.push(cmd);
    else if (cmd.name.includes(q) || cmd.description.toLowerCase().includes(q)) contains.push(cmd);
  }
  return [...prefix, ...contains];
}

/** Expand a /<skill> invocation into a provider-neutral instruction while keeping the user's original message in chat history. */
export function formatSlashSkillPrompt(
  skill: { name: string; description?: string | null },
  args: string,
): string {
  const desc = (skill.description ?? "").trim();
  const header = `[Invoke skill "${skill.name}"${desc ? ` — ${desc}` : ""}. Follow its instructions from the supplied skills directory.]`;
  const body = args.trim() || `Run the ${skill.name} skill for the current repository context.`;
  return `${header}\n\n${body}`;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return m >= 10 ? `${Math.round(m)}M` : `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return k >= 10 ? `${Math.round(k)}k` : `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(tokens));
}

/** Format context window usage from real DirectChatUsage measurements. Returns null if no context window or token count is present. */
export function formatDirectChatContextMeter(
  usage: Pick<DirectChatUsage, "contextTokens" | "contextWindow"> | null | undefined,
): DirectChatContextMeter | null {
  if (!usage) return null;
  const { contextTokens, contextWindow } = usage;
  if (
    typeof contextTokens !== "number" || !Number.isFinite(contextTokens) || contextTokens <= 0 ||
    typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0
  ) {
    return null;
  }
  const percent = Math.min(100, Math.max(0, Math.round((contextTokens / contextWindow) * 100)));
  const compactTokens = `${formatCompactTokens(contextTokens)} / ${formatCompactTokens(contextWindow)}`;
  return {
    percent,
    contextTokens,
    contextWindow,
    compactTokens,
    label: `${percent}% · ${compactTokens}`,
  };
}
