/**
 * A command-line program a build needs and this computer doesn't have. The agent never installs it and never writes the
 * command: it asks, with an option whose id is `install-<tool>` (as `wait-for-<task>` is). Toolroll owns that option: its
 * words, and the one command it runs, come from the fixed list below. A signed-in approver picks it; the worker then
 * installs it before the next attempt starts, and the agent is told how that went.
 *
 * Only Homebrew's own catalog is used, from its usual folders, with a fixed argument list and no shell.
 */
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { recordActionWhole } from "./action-ledger.js";
import { plainAgentEnv } from "./agent-fence.js";
import { parseDecision, type ParsedDecision, type ParseResult, type Problem } from "./decision.js";
import type { ExecResult, RunOptions } from "./exec.js";
import type { Decision, Store } from "./store.js";

type Tool = { name: string; program: string; formula: string };
const tool = (name: string, program: string, formula: string = program): Tool => ({ name, program, formula });
/** What Toolroll can install, by the name an agent asks with. */
export const INSTALLABLE_TOOLS: Readonly<Record<string, Tool>> = Object.freeze({
  cmake: tool("CMake", "cmake"), deno: tool("Deno", "deno"), elixir: tool("Elixir", "elixir"), ffmpeg: tool("FFmpeg", "ffmpeg"),
  gh: tool("GitHub CLI", "gh"), go: tool("Go", "go"), gradle: tool("Gradle", "gradle"), helm: tool("Helm", "helm"), hugo: tool("Hugo", "hugo"),
  imagemagick: tool("ImageMagick", "magick", "imagemagick"), jq: tool("jq", "jq"), just: tool("just", "just"),
  kubectl: tool("kubectl", "kubectl", "kubernetes-cli"), maven: tool("Maven", "mvn", "maven"), php: tool("PHP", "php"), pnpm: tool("pnpm", "pnpm"),
  poppler: tool("Poppler", "pdftotext", "poppler"), postgres: tool("PostgreSQL 17", "initdb", "postgresql@17"), protobuf: tool("Protocol Buffers", "protoc", "protobuf"),
  redis: tool("Redis", "redis-server", "redis"), ripgrep: tool("ripgrep", "rg", "ripgrep"), rust: tool("Rust", "cargo", "rust"),
  shellcheck: tool("ShellCheck", "shellcheck"), swiftlint: tool("SwiftLint", "swiftlint"), uv: tool("uv", "uv"), wget: tool("wget", "wget"), yarn: tool("Yarn", "yarn"),
});
const PREFIX = "install-";
const BREWS = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew", "/home/linuxbrew/.linuxbrew/bin/brew"];
const INSTALL_TIMEOUT_MS = 15 * 60_000;
/** The ledger's record of each install Toolroll ran. */
export const TOOL_INSTALL_ACTION = "tool installed";

/** The tool an option names, or null for any other option. */
export function toolOfOption(id: string): Tool | null {
  const key = id.startsWith(PREFIX) ? id.slice(PREFIX.length) : "";
  return Object.hasOwn(INSTALLABLE_TOOLS, key) ? INSTALLABLE_TOOLS[key]! : null;
}

const runnable = (file: string): boolean => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } };
const brewOf = (brews: readonly string[] = BREWS): string | null => brews.find(runnable) ?? null;
const programAt = (one: Tool, path: string): string | null =>
  path.split(delimiter).filter(folder => folder.startsWith("/")).map(folder => join(folder, one.program)).find(runnable) ?? null;

/** Toolroll's own words for the option: what runs, or what the person does first where it can't run. */
function optionWords(one: Tool, canInstall: boolean): { label: string; consequence: string; reversible: true } {
  return canInstall
    ? { label: `Install ${one.name}`, consequence: `Toolroll runs \`brew install ${one.formula}\` on this computer, then continues. Every project can use it.`, reversible: true }
    : { label: `${one.name} is installed now`, consequence: `Install ${one.name} on the computer that builds first, then choose this to continue.`, reversible: true };
}

/** A question with each `install-<tool>` option in Toolroll's words, or the problem when it names one Toolroll doesn't know. */
export function withInstallOptions(decision: ParsedDecision, canInstall = brewOf() !== null): ParseResult {
  const problems = decision.options.flatMap((option, at): Problem[] => !option.id.startsWith(PREFIX) || toolOfOption(option.id) !== null ? []
    : [{ reason: "unknown-tool", message: `options[${at}].id ("${option.id}"): Toolroll can install only ${Object.keys(INSTALLABLE_TOOLS).join(", ")}; use another id and say what the person should install` }]);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, decision: { ...decision, options: decision.options.map(option => {
    const one = toolOfOption(option.id);
    return one === null ? option : { ...option, ...optionWords(one, canInstall) };
  }) } };
}

/** A parked question as every caller reads it: parseDecision, with Toolroll's own options in its own words. */
export function parseAsked(raw: string): ParseResult {
  const read = parseDecision(raw);
  return read.ok ? withInstallOptions(read.decision) : read;
}

/** What every agent that can ask is told. */
export const MISSING_TOOL_RULE: readonly string[] = [
  "If the work or its checks need a command-line program this computer doesn't",
  "have, don't install it, fake it or leave its check out. Ask, with one option",
  "whose id is `install-<tool>`; Toolroll words that option and installs it when",
  "the person picks it. Tools: " + Object.keys(INSTALLABLE_TOOLS).join(", ") + ".",
];

type Run = (file: string, args: readonly string[], options?: RunOptions) => Promise<ExecResult>;

/**
 * Install what the person chose, before the attempt their answer starts. Returns what to tell the agent, by question.
 * Only an approver's own answer to an option Toolroll worded counts; a tool already here is never installed again.
 */
export async function installChosenTools(store: Store, at: { runId: number; taskId: string; repo: string | null }, answers: readonly Decision[],
  deps: { run: Run; now: () => Date; env?: NodeJS.ProcessEnv; brews?: readonly string[]; beat?: () => void; owner?: string }): Promise<Map<number, string>> {
  const env = deps.env ?? process.env, said = new Map<number, string>();
  for (const answer of answers) {
    const one = answer.choice === null ? null : toolOfOption(answer.choice);
    if (one === null) continue;
    const here = () => programAt(one, env["PATH"] ?? "");
    const found = here();
    if (found !== null) { said.set(answer.id, `${one.name} is installed: ${found}`); continue; }
    const account = answer.answeredBy === null ? null : store.accountOf(answer.answeredBy);
    const brew = brewOf(deps.brews);
    const asked = answer.options.find(option => option.id === answer.choice)?.label === optionWords(one, true).label;
    if (brew === null || !asked || account === null || account.revokedAt !== null || account.role !== "approver") {
      said.set(answer.id, `${one.name} is not installed, and Toolroll didn't install it.`);
      continue;
    }
    // One yes is one try: an install that failed isn't run again for the same answer.
    const before = store.handle.prepare("SELECT 1 FROM action_ledger WHERE task_id = ? AND action = ? AND json_extract(detail, '$.decision') = ?").get(at.taskId, TOOL_INSTALL_ACTION, answer.id);
    if (before !== undefined) { said.set(answer.id, `${one.name} still isn't installed: the install the person chose didn't work.`); continue; }
    store.addRunNote(at.runId, "Toolroll", `Installing ${one.name} (brew install ${one.formula}).`, deps.now());
    const beat = deps.beat === undefined ? undefined : setInterval(deps.beat, 20_000);
    let done: ExecResult;
    try {
      done = await deps.run(brew, ["install", "--formula", `homebrew/core/${one.formula}`], { cwd: homedir(), timeoutMs: INSTALL_TIMEOUT_MS, processGroup: true, ...(deps.owner === undefined ? {} : { owner: deps.owner }),
        envAllowlist: [], env: { ...plainAgentEnv(env), HOME: homedir(), PATH: [dirname(brew), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter), NONINTERACTIVE: "1", HOMEBREW_NO_ASK: "1", HOMEBREW_NO_ENV_HINTS: "1" } });
    } finally { clearInterval(beat); }
    addKegFolders(env, deps.brews);
    const placed = here();
    const why = placed !== null ? null : done.timedOut ? "it took longer than 15 minutes" : (done.stderr || done.stdout).split("\n").map(line => line.replace(/[^\x20-\x7e]+/g, " ").trim()).filter(line => line !== "").at(-1)?.slice(0, 200) ?? "Homebrew didn't say why";
    recordActionWhole(store.handle, { at: deps.now().toISOString(), actor: answer.answeredBy!, repo: at.repo, taskId: at.taskId, runId: at.runId, action: TOOL_INSTALL_ACTION, outcome: placed === null ? "failed" : "installed", source: "work" },
      { v: 1, decision: answer.id, formula: one.formula, ...(why === null ? {} : { why }) });
    const words = placed !== null ? `${one.name} is installed: ${placed}` : `${one.name} couldn't be installed: ${why}`;
    store.addRunNote(at.runId, "Toolroll", words, deps.now());
    said.set(answer.id, words);
  }
  return said;
}

/** Homebrew keeps a few tools (PostgreSQL 17) off the usual folders: add the ones that are here after the rest. */
export function addKegFolders(env: NodeJS.ProcessEnv, brews?: readonly string[]): void {
  const brew = brewOf(brews);
  if (brew === null) return;
  const have = (env["PATH"] ?? "").split(delimiter).filter(one => one !== "");
  const more = [dirname(brew), ...Object.values(INSTALLABLE_TOOLS).filter(one => one.formula.includes("@")).map(one => join(dirname(dirname(brew)), "opt", one.formula, "bin"))];
  env["PATH"] = [...new Set([...have, ...more.filter(existsSync)])].join(delimiter);
}
