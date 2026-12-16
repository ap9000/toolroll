/**
 * The project's own Claude helpers (`.claude/agents/*.md`), handed to a run that loads no settings files.
 *
 * A build's isolation (provider.ts CLAUDE_BUILD_ISOLATION_ARGV) turns every setting source off, which keeps the
 * repository's hooks, plugins, MCP servers and permissions out of the run. It also hid the helpers a project's CLAUDE.md
 * may ask for. Only what makes a helper is read back here: its name, description, instructions and tool limits. Every
 * other field (hooks, mcpServers, permissionMode, skills, memory...) is dropped, and so is `model`: a helper runs on the
 * model the task was approved with. The run's fence, denied tools and permission mode hold for a helper as they do for
 * the agent that starts it.
 *
 * An agent can write its own checkout, so a helper file is read through a scope that follows no link (canvas-fs.ts): a
 * link planted there can't bring a file the fence denies into the next launch, and a file the fence denies by name is
 * never read. Anything unreadable is left out.
 */
import { realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { parseDocument } from "yaml";
import { withDirScope, type HeldDir } from "./canvas-fs.js";

export type ProjectHelper = { description: string; prompt: string; tools?: string[]; disallowedTools?: string[] };

const LIMITS = { entries: 64, depth: 3, helpers: 16, fileBytes: 16 * 1024, totalBytes: 48 * 1024, description: 2_000, tools: 64, tool: 200 } as const;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A tool list as Claude writes one: names between commas, or a YAML list. Null when it is neither. */
function toolList(value: unknown): string[] | null {
  const parts: unknown[] | null = typeof value === "string" ? splitTools(value) : Array.isArray(value) ? value : null;
  if (parts === null || parts.length > LIMITS.tools) return null;
  const names: string[] = [];
  for (const one of parts) {
    if (typeof one !== "string" || one.length > LIMITS.tool) return null;
    const name = one.trim();
    if (name !== "") names.push(name);
  }
  return names;
}

/** Splits on commas outside parentheses: `Bash(git log, git show), Read` is two tools. */
function splitTools(value: string): string[] {
  const parts: string[] = [];
  let depth = 0, from = 0;
  for (let at = 0; at < value.length; at += 1) {
    const char = value[at];
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (char === "," && depth === 0) { parts.push(value.slice(from, at)); from = at + 1; }
  }
  return [...parts, value.slice(from)];
}

/** One helper file, or null when it isn't one. A tool limit that can't be read drops the helper: it never runs with more. */
export function parseProjectHelper(body: string): { name: string; helper: ProjectHelper } | null {
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(body);
  if (match === null) return null;
  let front: unknown;
  try {
    const doc = parseDocument(match[1]!, { uniqueKeys: true });
    if (doc.errors.length > 0) return null;
    front = doc.toJS({ maxAliasCount: 0 });
  } catch { return null; }
  if (front === null || typeof front !== "object" || Array.isArray(front)) return null;
  const { name, description, tools, disallowedTools } = front as Record<string, unknown>;
  const prompt = body.slice(match[0].length).trim();
  if (typeof name !== "string" || !NAME.test(name) || typeof description !== "string" || description.trim() === "" || prompt === "") return null;
  const limits: Pick<ProjectHelper, "tools" | "disallowedTools"> = {};
  if (tools !== undefined && tools !== null) {
    const list = toolList(tools);
    if (list === null || list.length === 0) return null;
    limits.tools = list;
  }
  if (disallowedTools !== undefined && disallowedTools !== null) {
    const list = toolList(disallowedTools);
    if (list === null) return null;
    if (list.length > 0) limits.disallowedTools = list;
  }
  return { name, helper: { description: description.trim().slice(0, LIMITS.description), prompt, ...limits } };
}

/** Whether a path in the checkout is one the run may not read: a denied path, or anything below one. Letter case is
 * ignored, as a Mac's disk does. A denied folder that holds the checkout itself says nothing here: the run's own
 * checkout is given back from it. */
function deniedIn(checkout: string, workspace: string, denied: readonly string[]): (path: string) => boolean {
  const roots = [...new Set([checkout, workspace].map(root => root.toLowerCase() + sep))];
  const spellings = denied.flatMap(path => { try { return [path, realpathSync.native(path)]; } catch { return [path]; } }).map(path => path.toLowerCase());
  const below = spellings.flatMap(path => roots.filter(root => path.startsWith(root)).map(root => path.slice(root.length)));
  return path => below.some(one => { const asked = path.toLowerCase(); return asked === one || asked.startsWith(one + sep); });
}

/** The helpers in a checkout's `.claude/agents` and its folders, in path order, within the limits above. `denied`: the
 * run's fence, whose files are never read here on the run's behalf. */
export function projectHelpers(workspace: string, denied: readonly string[] = []): Record<string, ProjectHelper> {
  const found = new Map<string, ProjectHelper>();
  let checkout: string;
  try { checkout = realpathSync(workspace); } catch { return {}; }
  const refused = deniedIn(checkout, workspace, denied);
  withDirScope(scope => {
    const root = scope.checkout(checkout);
    const claude = root === null ? null : scope.child(root, ".claude");
    const agents = claude === null ? null : scope.child(claude, "agents");
    if (agents === null) return;
    let total = 0, entries = LIMITS.entries;
    const walk = (folder: HeldDir, path: string, depth: number): void => {
      if (refused(path)) return;
      for (const name of scope.list(folder, entries).sort()) {
        if (entries-- <= 0 || found.size >= LIMITS.helpers) return;
        const at = join(path, name);
        if (refused(at)) continue;
        if (!name.endsWith(".md")) {
          const child = depth >= LIMITS.depth || scope.peek(folder, name)?.isDirectory() !== true ? null : scope.child(folder, name);
          if (child !== null) { walk(child, at, depth + 1); scope.release(child); }
          continue;
        }
        const read = scope.readFile(folder, name, LIMITS.fileBytes);
        const parsed = read === null ? null : parseProjectHelper(read.bytes.toString("utf8"));
        if (parsed === null || found.has(parsed.name)) continue;
        const size = Buffer.byteLength(JSON.stringify(parsed));
        if (total + size > LIMITS.totalBytes) continue;
        total += size;
        found.set(parsed.name, parsed.helper);
      }
    };
    walk(agents, join(".claude", "agents"), 1);
  });
  return Object.fromEntries(found);
}
