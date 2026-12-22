/**
 * Permission prompts for Claude Direct Chats. A check runs the project's own code.
 * Only the sandbox contains that code. A command classification is never a grant.
 */
import { relative, resolve, isAbsolute } from "node:path";
import { scanForSecrets } from "./evidence.js";

export const scopeLabels = { read: "Read files", edit: "Edit files", checks: "Run tests and builds", git: "Local git" };
export type Scope = keyof typeof scopeLabels;
export const scopes = Object.keys(scopeLabels) as Scope[];
export type Context = {
  clone: string; scopes: readonly Scope[]; paused: boolean;
  resolvePath: (absolute: string) => string | null;
  /** A whole-file Write can only create a file. Changes to existing text use Edit. */
  isNewFile?: (absolute: string) => boolean;
};
type Verdict = { verdict: "auto"; scope: Scope | null; summary: string } | { verdict: "ask"; reason: string; summary: string };
const unknown = "Toolroll couldn't verify this step.";
const push = "This would send work off this computer. The chat has no connection to GitHub; use Ship instead.";
const secret = /^(?:\.env.*|\.ssh|\.gnupg|\.aws|\.config|\.netrc|\.npmrc|\.pypirc|\.docker|\.kube|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa).*|.*(?:secret|credential|password|token|private[-_]?key|api[-_]?key).*|keys?|.*[-_.]keys?(?:\..*)?|.*\.(?:key|pem|p12|pfx|keystore|jks|kdbx))$/i;
const settings = /^(?:\.git.*|\.claude(?:\.json)?|\.codex|\.husky|\.agents|\.cursor|\.toolroll|\.vscode|hooks|(?:agents|claude|gemini)\.md|\.mcp\.json|\.envrc)$/i;
const unsafeText = /[\p{Cf}\p{Cs}\u2028\u2029]/u;

export function stepDetail(tool: string, input: unknown) {
  const detail = JSON.stringify({ tool, input });
  if (detail.length > 4000) return { hidden: true, detail: "The input is too long to show in full." };
  if (unsafeText.test(detail) || /\\u(?:00[01]|d[89a-f])/i.test(detail))
    return { hidden: true, detail: "The input contains hidden characters." };
  if (scanForSecrets(detail).length || /--(?:password|token|api[-_]?key|secret)\s/i.test(detail) || /(?:password|token|api[_-]?key|authorization|secret)["']?\s*[:=]|:\/\/[^/ ]+:[^/ ]+@/i.test(detail))
    return { hidden: true, detail: "The input may contain a secret." };
  return { hidden: false, detail };
}

// Quotes group literal words. Expansions, escapes and shell grammar outside this subset never reach an option parser.
function tokenize(source: string): string[][] | null {
  if (/[^ -~]|[$`\\]/.test(source)) return null;
  const commands: string[][] = [];
  let words: string[] = [], word = "", quote = "", started = false, pipeline = false, changedDirectory = false;
  const finish = () => { if (started) words.push(word); started = false; word = ""; };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quote) { if (c === quote) quote = ""; else word += c; continue; }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === " ") { finish(); continue; }
    if (c === ";" || c === "|" || source.startsWith("&&", i)) {
      finish();
      if (!words.length || (words[0] === "cd" && (pipeline || c !== "&"))) return null;
      // A failed cd can skip the rest of its && chain. A subsequent list might run in either folder.
      if (words[0] === "cd") changedDirectory = true;
      if (changedDirectory && c === ";") return null;
      pipeline = c === "|";
      commands.push(words); words = [];
      if (c === "&") i++;
      continue;
    }
    if (!started) {
      const redirect = /^(?:2>&1|> *\/dev\/null)(?= |$)/.exec(source.slice(i));
      if (redirect && words.length) { i += redirect[0].length - 1; continue; }
    }
    if ("&<>(){}*?[]~!#".includes(c)) return null;
    word += c; started = true;
  }
  finish();
  return quote || !words.length || (pipeline && words[0] === "cd") ? null : [...commands, words];
}

type PathCheck = (value: string) => boolean;
function commandScope([name, ...args]: string[], path: PathCheck): Scope | undefined {
  const [a = "", b = "", c = ""] = args;
  const flags = (allowed: RegExp, rest = args) => rest.every(v => allowed.test(v));
  const files = (allowed: RegExp, rest = args) => rest.every(v => v.startsWith("-") ? allowed.test(v) : path(v));
  const only = (re: RegExp) => args.length === 1 && re.test(a);
  if (name === "git") {
    const more = args.slice(1);
    if (a === "status" && flags(/^(?:-s|-b|-sb|--short|--branch|--porcelain)$/, more)) return "git";
    if (a === "branch" && flags(/^(?:-a|-v|-vv|--list|--show-current|--all)$/, more)) return "git";
    if (["log","show","diff"].includes(a) && more.every(v =>
      /^(?:--stat|--shortstat|--oneline|--cached|--staged|--name-only|--name-status|--check|--color=never|--no-color|--graph|--decorate|--all|-p|-\d+|-n\d+|--|HEAD(?:~\d+)?|[a-f0-9]{7,40})$/.test(v) || path(v))) return "git";
    if (a === "add" && more.length && more.some(v => v !== "--") && files(/^(?:-A|-u|--)$/, more)) return "git";
    if (a === "commit" && args.length === 2 && /^--message=.+/.test(b)) return "git";
    if (a === "commit" && args.length === 3 && ["-m","-am","--message"].includes(b) && c.trim()) return "git";
    return;
  }
  if (["npm","pnpm","yarn","bun"].includes(name!) && args.length === 2 && a === "run" &&
    /^(?:test|lint|typecheck|build|check|format:check|format-check|(?:test|lint|check|build):[\w][\w:.-]*)$/.test(b) &&
    !/deploy|publish|release|push|prod|migrate|install|upload|network|fetch|merge|delete|clean/i.test(b)) return "checks";
  if ((name === "npm" && only(/^test$/)) || (name === "vitest" && only(/^run$/)) ||
      (name === "tsc" && only(/^--noEmit$/)) || (name === "cargo" && only(/^(test|build|check|clippy)$/)) ||
      (name === "swift" && only(/^(test|build)$/)) || (name === "make" && only(/^(test|build|check)$/)) ||
      (name === "go" && /^(test|build|vet)$/.test(a) && (args.length === 1 || (args.length === 2 && b === "./..."))) ||
      (["eslint","pytest"].includes(name!) && files(/^-q$/))) return "checks";
  if (name === "pwd" && !args.length) return "read";
  if (name === "ls" && files(/^-[alhAtrSd1]+$/)) return "read";
  if (name === "cat" && args.length && files(/^-[nbEsT]+$/)) return "read";
  if (name === "wc" && files(/^-[clwm]+$/)) return "read";
  if (name === "sort" && files(/^-[nru]+$/)) return "read";
  if (name === "head" || name === "tail") {
    const rest = a === "-n" && /^\d+$/.test(b) ? args.slice(2) : args;
    if (files(name === "tail" ? /^(?:-f|-\d+)$/ : /^-\d+$/, rest)) return "read";
  }
  if (name === "sed" && a === "-n" && /^\d+(?:,\d+)?p$/.test(b) && args.slice(2).every(path)) return "read";
  if (name === "rg" || name === "grep") {
    const rest = [...args];
    while (rest.length && /^(?:-[inwFcl]+|--line-number|--fixed-strings)$/.test(rest[0]!)) rest.shift();
    const pattern = rest.shift();
    if (pattern && ((name === "rg" && pattern === "--files") || !pattern.startsWith("-")) && rest.every(path)) return "read";
  }
  if (name === "find" && path(a) && (args.length === 1 || (args.length === 3 && b === "-type" && /^[fd]$/.test(c)))) return "read";
  return;
}

export function classifyStep(tool: string, input: unknown, ctx: Context): Verdict {
  const shown = stepDetail(tool, input);
  let summary = "Requested a tool";
  const ask = (reason = unknown): Verdict => ({ verdict: "ask", reason, summary:summary.replace(/^Ran /,"").replace(/^Edited /,"Edit ") });
  if (shown.hidden) return ask(shown.detail);
  if (!input || typeof input !== "object" || Array.isArray(input)) return ask();
  const data = input as Record<string, unknown>;
  const keys = (...allowed: string[]) => Object.keys(data).every(k => allowed.includes(k));
  const allows = (scope: Scope): Verdict => ctx.scopes.includes(scope)
    ? { verdict: "auto", scope, summary } : ask(`“${scopeLabels[scope]}” is off for this project.`);
  if ((tool === "TodoWrite" && Array.isArray(data["todos"]) && keys("todos")) ||
      (tool === "EnterPlanMode" && keys())) return { verdict: "auto", scope: null, summary: tool === "TodoWrite" ? "Updated the task list" : "Started planning" };
  let cwd = ctx.clone, reason = unknown;
  function safe(value: string) {
    const rel = relative(ctx.clone, value);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith("../")) { reason = "This path is outside the chat’s copy."; return false; }
    const parts = rel.split("/");
    if (parts.some(v => secret.test(v))) { reason = "This file may contain secrets."; return false; }
    if (parts.some(v => settings.test(v))) { reason = "This could affect Git or agent settings."; return false; }
    return true;
  }
  const path = (v: string): boolean => {
    if (!v || v.startsWith("-") || !/^[\w./+@ -]+$/.test(v) || v.split("/").includes("..")) return false;
    const absolute = resolve(cwd, v);
    if (!safe(absolute)) return false;
    try {
      const real = ctx.resolvePath(absolute);
      return !!real && safe(real);
    } catch { return false; }
  };
  const paused = "Turbo mode is paused.";
  const file = data["file_path"], command = data["command"];
  if (tool === "Bash" && typeof command === "string") {
    summary = ("Ran " + command.replace(/\s+/g, " ")).slice(0, 150);
    if (!keys("command","description","timeout","run_in_background") ||
        ("description" in data && typeof data["description"] !== "string") ||
        ("timeout" in data && !Number.isSafeInteger(data["timeout"])) ||
        ("run_in_background" in data && data["run_in_background"] !== false)) return ask();
    const commands = tokenize(command);
    if (!commands) return ask();
    let strictest: Scope = "read";
    for (const words of commands) {
      if (words[0] === "git" && words[1] === "push") return ask(push);
      if (ctx.paused) return ask(paused);
      if (words[0] === "cd" && words.length === 2 && path(words[1]!)) {
        const next = resolve(cwd, words[1]!);
        try { if (ctx.resolvePath(next) !== next) return ask(); } catch { return ask(); }
        cwd = next;
        continue;
      }
      const scope = commandScope(words, path);
      if (!scope) return ask(reason);
      if (!ctx.scopes.includes(scope)) return allows(scope);
      if (scopes.indexOf(scope) > scopes.indexOf(strictest)) strictest = scope;
    }
    return allows(strictest);
  }
  if (tool === "Glob" || tool === "Grep") {
    summary = "Searched files";
    const pattern = data["pattern"];
    const glob = tool === "Glob" ? pattern : data["glob"];
    if (typeof pattern !== "string" || !pattern || pattern.startsWith("-") || !(tool === "Glob" ? keys("path","pattern") :
      keys("path","pattern","glob","type","output_mode","-i","-n","-A","-B","-C","context","head_limit","offset","multiline"))) return ask();
    if (Object.entries(data).some(([k,v]) => ["head_limit","offset","-A","-B","-C","context"].includes(k) ? !Number.isSafeInteger(v) :
      ["-n","-i","multiline"].includes(k) ? typeof v !== "boolean" : typeof v !== "string")) return ask();
    if (typeof data["type"] === "string" && !/^[a-zA-Z0-9_]+$/.test(data["type"])) return ask();
    if ("output_mode" in data && !["content","files_with_matches","count"].includes(String(data["output_mode"]))) return ask();
    if (typeof data["path"] === "string") {
      if (!path(data["path"])) return ask(reason);
      cwd = resolve(ctx.clone, data["path"]);
    }
    if (glob !== undefined && (typeof glob !== "string" ||
        (!/^(?:\*\*\/)?\*\.(?:tsx?|jsx?|css|rs|go|swift|py|md|html)$/.test(glob) && !path(glob)))) return ask(reason);
    return ctx.paused ? ask(paused) : allows("read");
  }
  if (typeof file === "string" && ["Read","Write","Edit"].includes(tool)) {
    const read = tool === "Read";
    summary = ((read ? "Read " : "Edited ") + file.replace(/\s+/g, " ")).slice(0, 150);
    if (!(read ? keys("file_path","offset","limit","pages") : tool === "Write" ? keys("file_path","content") && typeof data["content"] === "string" :
      keys("file_path","old_string","new_string","replace_all") && typeof data["old_string"] === "string" && typeof data["new_string"] === "string")) return ask();
    if (["offset","limit"].some(k => k in data && !Number.isSafeInteger(data[k])) ||
        ("pages" in data && typeof data["pages"] !== "string") ||
        ("replace_all" in data && typeof data["replace_all"] !== "boolean")) return ask();
    if (!path(file)) return ask(reason);
    if (tool === "Write") {
      try {
        if (!ctx.isNewFile?.(resolve(cwd, file))) return ask("This could overwrite an existing file.");
      } catch { return ask(); }
    }
    return ctx.paused ? ask(paused) : allows(read ? "read" : "edit");
  }
  return ask();
}
