/**
 * Permission prompts for Direct Chats in Turbo mode. "Run tests and builds" runs the project's own code, and nothing
 * contains that code: it can use the home folder and the internet like any program the person starts, but for the few
 * places the guard closes (docs/guide/security.md, "What an agent can reach"; none on Windows). Allowing the scope trusts the project. A command classification is never a grant.
 */
import { relative, resolve, isAbsolute, dirname, basename } from "node:path";
import { PROTECTED_DIRS, PROTECTED_FILES } from "./agent-fence.js";
import { commandScope, tokenize } from "./turbo-shell.js";
import { scanForSecrets } from "./evidence.js";

export const scopeLabels = { read: "Read files", edit: "Edit files", checks: "Run tests and builds", git: "Local git" };
export type Scope = keyof typeof scopeLabels;
export const scopes = Object.keys(scopeLabels) as Scope[];
export type Context = {
  clone: string; scopes: readonly Scope[]; paused: boolean;
  cwd: string | null;
  isDirectory: (absolute: string) => boolean;
  isFile?: (absolute: string) => boolean;
  hasSecretFile?: (absolute: string, recursiveGrep?: boolean) => boolean;
  globMatches?: (directory: string, suffix: string) => string[];
  localBin?: (name: string) => boolean;
  resolvePath: (absolute: string) => string | null;
  /** A whole-file Write can only create a file. Changes to existing text use Edit. */
  isNewFile?: (absolute: string) => boolean;
};
type Verdict = { verdict: "auto"; scope: Scope | null; summary: string } | { verdict: "ask"; reason: string; summary: string };
const unknown = "Toolroll couldn't verify this step.";
const push = "This would send work off this computer. Use Ship to open a pull request.";
const secretFolder = /^\.(?:ssh|aws|gnupg|kube|docker)$/i;
const secretFile = /^(?:\.env(?:\..*)?|\.envrc|\.netrc|\.npmrc|\.yarnrc.*|\.pypirc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa)(?:_sk)?(?:\..*)?|.*\.(?:key|pem|p12|pfx|keystore|jks|kdbx|crt|cer|der|p7b|p7c|p8|ppk)|(?:credentials?|secrets?|service[-_]account)(?:\.(?:json|ya?ml|toml|ini|env|txt))?)$/i;
export function secretName(name: string, directory = false) {
  return secretFolder.test(name) || (!directory && secretFile.test(name) && !/^\.env\.(example|sample|template)$/i.test(name));
}
export const readSettings = /^(?:\.git|\.claude(?:\.json)?|\.codex|\.gemini|\.husky|\.agents|\.cursor|\.toolroll|\.envrc)$/i;
const protectedPaths = [...PROTECTED_FILES,...PROTECTED_DIRS,".github/workflows"].map(name => "/" + name.toLowerCase() + "/");
const editSettings = /^(?:\.pi|\.bash_login|\.bash_logout|\.zshenv|\.zlogin|\.zlogout|\.kshrc|\.cshrc|\.tcshrc|\.login|\.logout|config\.fish|(?:agents|claude|gemini)(?:\.[\w-]+)*\.md|\.gitattributes|\.gitignore)$/i;
const safeExtension = /^(?:\*\*\/)?\*\.(?:tsx?|jsx?|css|rs|go|swift|py|md|html)$/;
export const searchRisk = "This search could show a file that may contain secrets.";
export function insideClone(clone: string, value: string) {
  const rel = relative(clone, value);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith("../");
}
// Characters that change or hide what a person reads. Tabs, line breaks and Windows line endings are ordinary text.
const unsafeText = /[\p{Cf}\p{Cs}\u2028\u2029\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/u;

export function stepDetail(tool: string, input: unknown) {
  const detail = JSON.stringify({ tool, input });
  if (detail.length > 4000) return { hidden: true, detail: "The input is too long to show in full." };
  let unsafe = unsafeText.test(tool);
  JSON.stringify(input,(key,value) => { unsafe ||= unsafeText.test(key) || (typeof value === "string" && unsafeText.test(value)); return value; });
  if (unsafe)
    return { hidden: true, detail: "The input contains hidden characters." };
  const credentialArgument = tool === "Bash" && /(?:--(?:password|token|api[-_]?key|secret)(?:\s+|=)|(?:-H|--header)\s+["'\\]*Authorization:\s*)\S/i.test(detail);
  if (scanForSecrets(detail).length || credentialArgument || /:\/\/[^/ ]+:[^/ ]+@/i.test(detail))
    return { hidden: true, detail: "The input may contain a secret." };
  return { hidden: false, detail };
}

export function classifyStep(tool: string, input: unknown, ctx: Context): Verdict {
  try { return classify(tool,input,ctx); }
  catch { return { verdict:"ask",reason:unknown,summary:"Requested a tool" }; }
}

function classify(tool: string, input: unknown, ctx: Context): Verdict {
  // A description is untrusted commentary. Keep the full request bound to the
  // digest and checked for display, but classify only what Bash can execute.
  const action = tool === "Bash" && input && typeof input === "object" && !Array.isArray(input)
    ? Object.fromEntries(Object.entries(input).filter(([key]) => key !== "description")) : input;
  const shown = stepDetail(tool, action);
  let summary = "Requested a tool";
  const ask = (reason = unknown): Verdict => ({ verdict: "ask", reason, summary:summary.replace(/^Ran /,"").replace(/^Edited /,"Edit ") });
  if (shown.hidden) return ask(shown.detail);
  if (!action || typeof action !== "object" || Array.isArray(action)) return ask();
  const data = action as Record<string, unknown>;
  const keys = (...allowed: string[]) => Object.keys(data).every(k => allowed.includes(k));
  const allows = (scope: Scope): Verdict => ctx.scopes.includes(scope)
    ? { verdict: "auto", scope, summary } : ask(`“${scopeLabels[scope]}” is off for this project.`);
  let cwd = ctx.clone, reason = unknown;
  function safe(value: string, edit: boolean) {
    if (!insideClone(ctx.clone,value)) { reason = "This path is outside the chat’s copy."; return false; }
    const local = relative(ctx.clone,value), parts = local.split("/");
    if (parts.some((part,i) => secretName(part,i < parts.length - 1) &&
      (secretFolder.test(part) || !ctx.isDirectory(value)))) { reason = "This file may contain secrets."; return false; }
    const lower = "/" + local.toLowerCase() + "/";
    if (parts.some(part => readSettings.test(part)) ||
        (edit && (protectedPaths.some(name => lower.includes(name)) || parts.some(part => editSettings.test(part))))) {
      reason = "This could affect Git or agent settings."; return false;
    }
    return true;
  }
  const resolved = (v: string, edit = false): string | null => {
    if (!v || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(v) || v.split("/").includes("..")) return null;
    const absolute = resolve(cwd,v);
    if (!safe(absolute,edit)) return null;
    const real = ctx.resolvePath(absolute);
    return real && safe(real,edit) ? real : null;
  };
  const path = (v: string, edit = false) => !v.startsWith("-") && /^[\w./+@ $\\-]+$/.test(v) && !!resolved(v,edit);
  const treePath = (v: string) => !isAbsolute(v) && !v.startsWith("-") && /^[\w./+@ -]+$/.test(v) && !!resolved(ctx.clone + "/" + v);
  const unused = (v: string) => {
    if (ctx.isNewFile?.(resolve(cwd,v))) return true;
    reason = "This could overwrite an existing file.";
    return false;
  };
  const regular = (v: string) => ctx.isFile?.(resolve(cwd,v)) === true;
  const search = (v: string, recursiveGrep = false) => {
    if (!path(v)) return false;
    const root = resolve(cwd,v);
    try {
      if ((!recursiveGrep && ctx.isFile?.(root)) || ctx.hasSecretFile?.(root,recursiveGrep) === false) return true;
    } catch { /* An unreadable search root needs the same warning. */ }
    reason = searchRisk;
    return false;
  };
  // Adding everything at once must not put a secret file into a commit or a later diff.
  const stageAll = () => {
    if (ctx.hasSecretFile?.(ctx.clone) === false) return true;
    reason = "This could include a file that may contain secrets.";
    return false;
  };
  const glob = (v: string) => {
    const dir = dirname(v), leaf = basename(v);
    if (!safeExtension.test(leaf) || !path(dir) || v.startsWith("-") || !ctx.globMatches) return false;
    const matches = ctx.globMatches(resolve(cwd,dir),leaf.slice(1));
    return matches.every(match => (v.includes("/") || !basename(match).startsWith("-")) && !!resolved(match));
  };
  const localBin = (name: string) => {
    try { if (ctx.localBin?.(name)) return true; } catch { /* Missing and inaccessible both need consent. */ }
    reason = "This could install a package.";
    return false;
  };
  if (typeof ctx.cwd !== "string" || !isAbsolute(ctx.cwd)) return ask();
  const start = resolved(ctx.cwd);
  if (!start || !ctx.isDirectory(start)) return ask(reason);
  cwd = start;
  const internal = (summary: string): Verdict => ({ verdict:"auto",scope:null,summary });
  if (tool === "TodoWrite" && Array.isArray(data["todos"]) && keys("todos")) return internal("Updated the task list");
  if (tool === "EnterPlanMode" && keys()) return internal("Started planning");
  if (tool === "ExitPlanMode" && keys("plan","allowedPrompts") && (!("plan" in data) || typeof data["plan"] === "string") &&
      (!("allowedPrompts" in data) || (Array.isArray(data["allowedPrompts"]) && !data["allowedPrompts"].length))) return internal("Finished planning");
  if (tool === "Skill") return ask(); // Skills can run commands outside the requested tool input.
  if (tool === "ToolSearch" && typeof data["query"] === "string" && keys("query","max_results") &&
      (!("max_results" in data) || Number.isSafeInteger(data["max_results"]))) return internal("Looked up available tools");
  if (tool === "KillShell" && keys("shell_id") && typeof data["shell_id"] === "string" && data["shell_id"])
    return internal("Stopped a background command");
  if (tool === "BashOutput" && keys("bash_id","filter") && typeof data["bash_id"] === "string" && data["bash_id"] &&
      (!("filter" in data) || typeof data["filter"] === "string")) return internal("Read background output");
  const paused = "Turbo mode is paused.";
  if ((tool === "Agent" || tool === "Task") && typeof data["prompt"] === "string" && data["prompt"] &&
      Object.entries(data).every(([k,v]) => k === "run_in_background" ? typeof v === "boolean" : k === "max_turns" ? Number.isSafeInteger(v) : typeof v === "string") &&
      keys("prompt","description","subagent_type","model","run_in_background","resume","name","team_name","max_turns")) {
    summary = "Started a subagent";
    return ctx.paused ? ask(paused) : internal(summary);
  }
  const notebook = tool === "NotebookEdit" || tool === "NotebookRead";
  const file = data[notebook ? "notebook_path" : "file_path"], command = data["command"];
  if (tool === "Bash" && typeof command === "string") {
    const line = command.replaceAll(ctx.clone + "/", "").replaceAll(ctx.clone,".").replace(/\s+/g," ");
    summary = /(?:^|[\s'"])(?:\/[^\s]+)/.test(line.replaceAll("/dev/null","")) ? "Ran a shell command" : ("Ran " + line).slice(0,150);
    if (!keys("command","timeout","run_in_background") ||
        ("timeout" in data && !Number.isSafeInteger(data["timeout"])) ||
        ("run_in_background" in data && typeof data["run_in_background"] !== "boolean")) return ask();
    const commands = tokenize(command);
    if (!commands) return ask();
    let strictest: Scope = "read";
    let paths = { path, treePath, search, unused, glob, localBin, regular, stageAll };
    const no = () => false, nothing = { ...paths, path:no, treePath:no, search:no, glob:no, regular:no };
    let mayHaveWritten = false, moved = false;
    for (const words of commands) {
      if (words[0] === "git" && words[1] === "push") return ask(push);
      if (ctx.paused) return ask(paused);
      // Every path was checked before the chain runs. A copy or move changes what a later path means, so later
      // paths need consent. Checks may change files too, but nothing here contains their code anyway.
      if (moved) paths = nothing;
      if (words[0] === "cd" && moved) return ask();
      if (words[0] === "cd" && words.length === 2 && path(words[1]!)) {
        const next = resolve(cwd, words[1]!);
        try { if (ctx.resolvePath(next) !== next) return ask(); } catch { return ask(); }
        cwd = next;
        continue;
      }
      // Earlier writes can invalidate the destination check before cp or mv starts.
      if (mayHaveWritten && (words[0] === "cp" || words[0] === "mv")) return ask();
      const scope = commandScope(words, paths);
      if (!scope) return ask(reason);
      if (scope !== "read") mayHaveWritten = true;
      if (words[0] === "cp" || words[0] === "mv") moved = true;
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
    const root = data["path"] ?? ".";
    if (typeof root !== "string" || !path(root)) return ask(reason);
    const restricted = typeof glob === "string" && safeExtension.test(glob);
    if (tool === "Grep" && !search(root)) return ask(reason);
    cwd = resolve(cwd,root);
    if (glob !== undefined && !restricted && (typeof glob !== "string" || !path(glob))) return ask(reason);
    return ctx.paused ? ask(paused) : allows("read");
  }
  if (typeof file === "string" && (notebook || ["Read","Write","Edit"].includes(tool))) {
    const read = tool === "Read" || tool === "NotebookRead";
    const absolute = resolve(cwd,file);
    summary = ((read ? "Read " : "Edited ") + (insideClone(ctx.clone,absolute) ? relative(ctx.clone,absolute) || "." : "a file outside the chat’s copy")).slice(0,150);
    if (notebook) {
      if (Object.values(data).some(v => typeof v !== "string")) return ask();
      if (read ? !keys("notebook_path","cell_id") :
        !keys("notebook_path","cell_id","cell_type","edit_mode","new_source") || typeof data["new_source"] !== "string" ||
        ("edit_mode" in data && !["replace","insert"].includes(String(data["edit_mode"])))) return ask();
    } else if (!(read ? keys("file_path","offset","limit","pages") : tool === "Write" ? keys("file_path","content") && typeof data["content"] === "string" :
      keys("file_path","old_string","new_string","replace_all") && typeof data["old_string"] === "string" && typeof data["new_string"] === "string")) return ask();
    if (["offset","limit"].some(k => k in data && !Number.isSafeInteger(data[k])) ||
        ("pages" in data && typeof data["pages"] !== "string") ||
        ("replace_all" in data && typeof data["replace_all"] !== "boolean")) return ask();
    if (!resolved(file,!read) || (tool === "Write" && !unused(file))) return ask(reason);
    return ctx.paused ? ask(paused) : allows(read ? "read" : "edit");
  }
  return ask();
}
