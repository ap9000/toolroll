import type { Scope } from "./turbo-guardrails.js";

// The only substitution we recognize is a literal commit message. The first delimiter
// must end the substitution. Never skip ahead to a later delimiter to make it fit.
function commitLiteral(source: string) {
  const start = /^"\$\(cat <<'([a-zA-Z_]\w*)'\n/.exec(source);
  if (!start) return null;
  const end = "\n" + start[1] + "\n";
  const index = source.indexOf(end, start[0].length - 1);
  const after = index + end.length;
  if (index < 0 || !source.startsWith(')"', after) || !/^(?: |$|[;&|])/.test(source.slice(after + 2))) return null;
  const text = source.slice(start[0].length, index);
  // Shells differ on a line that only starts with the delimiter ("EOF)" ends it in some). Never guess which.
  if (text.split("\n").some(line => line.trimStart().startsWith(start[1]!))) return null;
  return { text, length: after + 2 };
}

// Unquoted * is only legal as part of a checked file operand, never an option,
// command name, pattern or literal. Keep it distinct from a quoted wildcard.
const star = "\u0001";
export function tokenize(source: string): string[][] | null {
  if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(source)) return null;
  const commands: string[][] = [];
  let words: string[] = [], word = "", quote = "", started = false, pipeline = false, changedDirectory = false, fallback = false;
  const finish = () => { if (started) words.push(word); started = false; word = ""; };
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else {
        if (quote === '"' && (c === "$" || c === "`" || (c === "\\" && /[$"\\\x60\n]/.test(source[i+1] ?? "")))) return null;
        if (c === "\n" && !(words[0] === "git" && words[1] === "commit")) return null;
        word += c;
      }
      continue;
    }
    if (!started && c === '"' && source[i+1] === "$" && words[0] === "git" && words[1] === "commit" &&
        ["-m","-am","--message"].includes(words.at(-1)!)) {
      const literal = commitLiteral(source.slice(i));
      if (!literal) return null;
      words.push(literal.text);
      i += literal.length - 1;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === " ") { finish(); continue; }
    if (c === "\t") return null;
    const and = source.startsWith("&&", i), or = source.startsWith("||", i);
    if (c === ";" || c === "|" || and) {
      finish();
      if (!words.length || (words[0] === "cd" && (pipeline || !and))) return null;
      // A failed or skipped cd leaves the working folder ambiguous after a list or fallback.
      if (words[0] === "cd") {
        if (fallback) return null;
        changedDirectory = true;
      }
      if (or) fallback = true;
      if (changedDirectory && (or || c === ";")) return null;
      pipeline = c === "|" && !or;
      commands.push(words); words = [];
      if (and || or) i++;
      continue;
    }
    if (!started) {
      const redirect = /^(?:2>&1|2?> *\/dev\/null)(?= |$|[;&|])/.exec(source.slice(i));
      if (redirect && words.length) { i += redirect[0].length - 1; continue; }
    }
    if (c === "~" && word === "HEAD" && words[0] === "git") { word += c; continue; }
    if ("&<>(){}?[]~!#$\\\n".includes(c) || c === "`") return null;
    word += c === "*" ? star : c;
    started = true;
  }
  finish();
  return quote || !words.length || (pipeline && words[0] === "cd") ? null : [...commands, words];
}

type Paths = {
  path: (value: string, edit?: boolean) => boolean;
  treePath: (value: string) => boolean;
  glob: (value: string) => boolean;
  search: (value: string, recursiveGrep: boolean) => boolean;
  unused: (value: string) => boolean;
  /** An existing regular file: a folder can hold protected names its own name doesn't show. */
  regular: (value: string) => boolean;
  localBin: (name: string) => boolean;
  /** Whether adding every file at once is safe. */
  stageAll: () => boolean;
};
const plain = (value: string) => !!value && !value.startsWith("-") && !value.includes(star);

function gitScope([sub, ...args]: string[], { path, treePath, regular, stageAll }: Paths): boolean {
  const [a = "", b = ""] = args;
  if (sub === "status") return args.every(v => /^(?:-s|-b|-sb|--short|--branch|--porcelain)$/.test(v));
  if (sub === "branch") return args.every(v => /^(?:-a|-v|-vv|--list|--show-current|--all)$/.test(v));
  if (sub === "switch" || sub === "checkout") return args.length === 2 && a === (sub === "switch" ? "-c" : "-b") &&
    /^[\w][\w./-]*$/.test(b) && !b.includes("..") && path(b, true);
  if (sub === "stash") return args.length === 1 && a === "list";
  if (sub === "rev-parse") return args.length === 1 && a === "HEAD";
  if (sub === "blame") return args.length === 1 && path(a);
  if (sub === "ls-files") return args.every(v => v === "--" || path(v));
  if (sub === "log" || sub === "show" || sub === "diff") {
    let pathsOnly = false;
    return args.every(v => {
      if (pathsOnly) return path(v);
      if (v === "--") { pathsOnly = true; return true; }
      if (/^(?:--stat|--shortstat|--oneline|--cached|--staged|--name-only|--name-status|--check|--color=never|--no-color|--graph|--decorate|--all|-p|-\d+|-n\d+|HEAD(?:~\d+)?|[a-f0-9]{7,40})$/.test(v)) return true;
      // A tree entry is relative to the repository root, even in a subdirectory.
      const entry = /^(?:HEAD(?:~\d+)?|[a-f0-9]{7,40}):(.+)$/.exec(v);
      return entry ? sub === "show" && treePath(entry[1]!) : path(v);
    });
  }
  if (sub === "add") return args.some(v => v !== "--") && args.every(v => /^(?:-u|--)$/.test(v) || (v === "-A" ? stageAll() : !v.includes("\\") && path(v,true) && (regular(v) || stageAll())));
  if (sub !== "commit" || !args.length) return false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag.includes(star)) return false;
    if (flag.startsWith("--message=") && flag.slice(10).trim()) continue;
    if (!["-m","-am","--message"].includes(flag)) return false;
    const message = args[++i];
    if (!message?.trim() || message.includes(star)) return false;
  }
  return true;
}

function checkCommand(name: string, args: string[], paths: Paths): boolean {
  const [a = "", b = "", c = ""] = args;
  const file = (v: string) => paths.path(v);
  const only = (re: RegExp) => args.length === 1 && re.test(a);
  if (name === "npx") return /^(vitest|tsc|eslint|prettier|jest)$/.test(a) &&
    checkCommand(a,args.slice(1),paths) && paths.localBin(a);
  if (["npm","pnpm","yarn","bun"].includes(name)) {
    const script = a === "run" ? b : a;
    if (a !== "run" && !(a === "test" || (name !== "npm" && /^(build|lint|check|typecheck)$/.test(a)))) return false;
    if (!/^(?:test|lint|typecheck|build|check|format:check|format-check|(?:test|lint|check|build):[\w][\w:.-]*)$/.test(script) ||
        /deploy|publish|release|push|prod|migrate|install|upload|network|fetch|merge|delete|clean/i.test(script)) return false;
    const rest = args.slice(a === "run" ? 2 : 1);
    return !rest.length || (rest.length > 1 && rest[0] === "--" && rest.slice(1).every(v => /^--shard=\d+\/\d+$/.test(v) || file(v)));
  }
  if (name === "vitest" || name === "jest") {
    if (name === "vitest" && a !== "run") return false;
    for (let i = name === "vitest" ? 1 : 0; i < args.length; i++) {
      if (args[i] === "-t") { if (!plain(args[++i] ?? "")) return false; }
      else if (!file(args[i]!)) return false;
    }
    return true;
  }
  if (name === "tsc") return a === "--noEmit" && (args.length === 1 || (args.length === 3 && b === "-p" && file(c)));
  if (name === "prettier") return a === "--check" && args.length > 1 && args.slice(1).every(file);
  if (name === "node") return only(/^--test$/);
  if (name === "cargo") return (args.length === 2 && a === "fmt" && b === "--check") ||
    (/^(test|build|check|clippy)$/.test(a) && (args.length === 1 || (args.length === 2 && b === "--workspace")));
  if (name === "swift") return only(/^(test|build)$/);
  if (name === "make") return only(/^(test|build|check|lint)$/);
  if (name === "go") return /^(test|build|vet)$/.test(a) && (args.length === 1 || (b === "./..." &&
    (args.length === 2 || (a === "test" && args.length === 4 && c === "-run" && plain(args[3]!)))));
  if (name === "python") return a === "-m" && b === "pytest" && checkCommand(b,args.slice(2),paths);
  return (name === "eslint" || name === "pytest") && args.every(v => (name === "pytest" && v === "-q") || file(v));
}

function searchCommand(name: string, args: string[], paths: Paths) {
  const rg = name === "rg";
  let namesOnly = false, pattern = false, recursiveGrep = false;
  const roots: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!;
    if (rg && v === "--files") { if (pattern) return false; namesOnly = true; continue; }
    if (rg && v === "--type") { if (!/^\w+$/.test(args[++i] ?? "")) return false; continue; }
    if (rg && v === "-g") { if (!/^(?:\*\*\/)?\*\.[a-zA-Z0-9]+$/.test(args[++i] ?? "")) return false; continue; }
    if (/^(?:--line-number|--fixed-strings)$/.test(v)) continue;
    if ((rg ? /^-[inwFcl]+$/ : /^-[rinwFclE]+$/).test(v)) {
      if (!rg && v.includes("r")) recursiveGrep = true;
      continue;
    }
    if (!plain(v)) return false;
    if (namesOnly || pattern) roots.push(v);
    else pattern = true;
  }
  if (namesOnly) return roots.every(v => paths.path(v));
  return pattern && (roots.length ? roots : ["."]).every(root => paths.search(root,recursiveGrep));
}

function findCommand(args: string[], paths: Paths) {
  if (!paths.path(args[0] ?? "")) return false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "-not") i++;
    const flag = args[i], value = args[++i] ?? "";
    if (flag === "-type" && /^[fd]$/.test(value)) continue;
    if (flag === "-maxdepth" && /^\d+$/.test(value)) continue;
    if ((flag === "-name" || flag === "-path") && plain(value)) continue;
    return false;
  }
  return true;
}

export function commandScope([name = "", ...args]: string[], paths: Paths): Scope | undefined {
  const [a = "", b = ""] = args;
  const file = (v: string) => v.includes(star) ? paths.glob(v.replaceAll(star,"*")) : paths.path(v);
  const files = (allowed: RegExp, rest = args) => rest.every(v => v.startsWith("-") ? allowed.test(v) : file(v));
  if (name === "git") return gitScope(args,paths) ? "git" : undefined;
  if (checkCommand(name,args,paths)) return "checks";
  if ((name === "mkdir" && a === "-p" && args.length === 2 && paths.path(b,true)) ||
      (name === "touch" && args.length === 1 && paths.path(a,true)) ||
      ((name === "cp" || name === "mv") && args.length === 2 && paths.path(a,name === "mv") && paths.regular(a) && paths.path(b,true) && paths.unused(b))) return "edit";
  if ((name === "pwd" || name === "true") && !args.length) return "read";
  if (name === "echo" && args.every(v => !v.includes(star))) return "read";
  if (name === "which" && args.length === 1 && /^\w[\w.-]*$/.test(a)) return "read";
  if (name === "ls" && files(/^-[alhAtrSd1]+$/)) return "read";
  if (name === "cat" && args.length && files(/^-[nbEsT]+$/)) return "read";
  if (name === "wc" && files(/^-[clwm]+$/)) return "read";
  if (name === "sort" && files(/^-[nru]+$/)) return "read";
  if (name === "uniq" && args.length === 1 && a === "-c") return "read";
  if (name === "diff" && args.length === 2 && [a,b].every(v => paths.path(v) && paths.regular(v))) return "read";
  if (name === "cut" && /^-d[^*]$/.test(a) && !a.includes(star) && /^-f\d+$/.test(b) && args.slice(2).every(file)) return "read";
  if (name === "tr" && args.length === 2 && args.every(plain)) return "read";
  if (name === "jq" && a === "." && args.slice(1).every(file)) return "read";
  if (name === "head" || name === "tail") {
    const rest = a === "-n" && /^\d+$/.test(b) ? args.slice(2) : args;
    if (files(name === "tail" ? /^(?:-f|-\d+)$/ : /^-\d+$/, rest)) return "read";
  }
  if (name === "sed" && a === "-n" && /^\d+(?:,\d+)?p$/.test(b) && args.slice(2).every(file)) return "read";
  if ((name === "rg" || name === "grep") && searchCommand(name,args,paths)) return "read";
  if (name === "find" && findCommand(args,paths)) return "read";
}
