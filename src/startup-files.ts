import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { PI_AGENT } from "./acp-agents.js";

/** Names that run code or reconfigure tools for whoever opens the project next: files that can persist when made
 * after a launch starts (`.envrc`, package-manager and Claude settings). */
export const PROTECTED_FILES: readonly string[] = [".gitconfig", ".gitmodules", ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".ripgreprc", ".mcp.json",
  ".envrc", ".npmrc", ".yarnrc", ".yarnrc.yml", ".claude/settings.json", ".claude/settings.local.json", ".git/config"];
/** Folders protected whole, wherever they are (the runtime's dangerous directories, with Git's hooks). */
export const PROTECTED_DIRS: readonly string[] = [".vscode", ".idea", ".claude/commands", ".claude/agents", ".git/hooks"];

/** The home folder's own persistence points beyond the protected names (login items, systemd user units and autostart,
 * Git's, gh's, pip's and fish's configuration, the shells' other startup files, SSH and GnuPG, and the folders on a
 * login PATH). Under `.config/` each also stands under $XDG_CONFIG_HOME. */
export const HOME_PERSISTENCE: readonly string[] = ["Library/LaunchAgents", ".config/systemd/user", ".config/autostart", ".config/git", ".config/gh", ".config/pip",
  ".config/fish", ".pip", ".zshenv", ".zlogin", ".bash_login", ".ssh", ".gnupg", ".local/bin", "bin"];
/** Startup files only the guard names: sourced at sign-in or sign-out, or by a Linux desktop session, and what opens an address there. */
const MORE_STARTUP: readonly string[] = [".local/share/applications", ".config/mimeapps.list", ".bash_logout", ".zlogout", ".pam_environment", ".xprofile", ".xsessionrc", ".xinitrc", ".xsession", ".local/share/systemd/user"];
/** Where Node looks, from Toolroll's own program up, for a package that isn't installed with it. */
function strayPackages(home: string): string[] {
  const found = [".node_modules", ".node_libraries", "node_modules"].map(name => join(home, name));
  for (let at = dirname(resolvedPath(process.execPath)); at.startsWith(home + "/"); at = dirname(at)) found.push(join(at, "node_modules"));
  return found;
}
/** What the person's ssh settings load or run from elsewhere, because Toolroll's own fetches use ssh. */
function sshNames(home: string, file = join(home, ".ssh/config"), seen = new Set<string>()): string[] {
  if (seen.has(file) || seen.size > 32) return [];
  seen.add(file);
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  return text.split("\n").flatMap(line => {
    const [, word = "", rest = ""] = /^\s*(include|match|proxycommand|knownhostscommand|localcommand)[\s=]+(.*)$/i.exec(line) ?? [];
    const include = word.toLowerCase() === "include";
    return (rest.match(/[^\s"']+/g) ?? []).map(path => path.replace(/^(?:~|%d|\$\{?HOME\}?)(?=\/)/, home)).map(path => include && !isAbsolute(path) ? join(home, ".ssh", path) : path)
      .filter(path => path.startsWith(home + "/")).flatMap(path => {
        // A pattern takes in whatever is put in its folder.
        const plain = path.split(/[*?[]/)[0]!, name = plain === path ? path : dirname(plain + "x");
        return [name, ...(include && plain === path ? sshNames(home, path, seen) : [])];
      });
  });
}
/** Settings that make an agent's next start run something (hooks, tool servers, extensions). Held whichever agent starts:
 * builds and chats have settings of their own. Claude alone must save its account, in the file that also names its tool servers, and keeps its plugins up to date. */
const AGENT_STARTUP: readonly string[] = [".config/opencode", ".codex/config.toml", ".codex/hooks.json", ".gemini/settings.json", ".gemini/extensions", ...PI_AGENT.home];
const CLAUDE_ACCOUNT = [".claude.json", ".claude/plugins"];
/** Codex builds and chats sign in with a copy. Only a terminal the person opened renews the original. */
const CODEX_ACCOUNT = ".codex/auth.json";

/** `path` as it resolves now: through every link above it (and at it), however much of it exists. */
export function resolvedPath(path: string): string {
  let head = path;
  const rest: string[] = [];
  while (head !== dirname(head)) {
    try { return join(realpathSync(head), ...rest.reverse()); } catch { rest.push(basename(head)); head = dirname(head); }
  }
  return path;
}

/** Every name a write could change `path` through: each link on the way to it, one part at a time, and where it leads.
 * Links that lead in a circle lead to the last of them. */
export function namesOf(path: string): string[] {
  const names: string[] = [];
  let at = "/";
  const rest = path.split("/").filter(Boolean).reverse();
  for (let links = 0; rest.length > 0;) {
    const part = rest.pop()!;
    if (part === "..") { at = dirname(at); continue; }
    if (part === ".") continue;
    const next = join(at, part);
    let to: string | null = null;
    try { if (lstatSync(next).isSymbolicLink()) to = readlinkSync(next); } catch { /* absent */ }
    if (to === null) { at = next; continue; }
    if (++links > 40) return [...new Set(names), next];
    names.push(next);
    if (isAbsolute(to)) at = "/";
    rest.push(...to.split("/").filter(Boolean).reverse());
  }
  return [...names, at];
}

/** What runs for the person after a launch ends, so no launch writes it. `agent` is the one starting. */
export function startupFiles(home: string, config: string, agent: string | null, personal = false): string[] {
  const inHome = (name: string) => !name.startsWith(".git/");
  const names = [...PROTECTED_FILES.filter(inHome), ...PROTECTED_DIRS.filter(inHome), ...HOME_PERSISTENCE, ...MORE_STARTUP,
    ...AGENT_STARTUP, ...(agent === "claude" ? [] : CLAUDE_ACCOUNT), ...(agent === "codex" && personal ? [] : [CODEX_ACCOUNT])];
  // Where the person moved a program's settings to, and Toolroll's own programs read them.
  const moved = ["GIT_CONFIG_GLOBAL", "GH_CONFIG_DIR", "NPM_CONFIG_USERCONFIG", "npm_config_userconfig"].flatMap(name => process.env[name] ?? []).filter(path => isAbsolute(path) && resolve(path).startsWith(home + "/"));
  const paths = names.flatMap(name => [join(home, name), ...(name.startsWith(".config/") && isAbsolute(config) ? [join(config, name.slice(".config/".length))] : [])]);
  return [...new Set([...paths, ...moved, ...strayPackages(home), ...sshNames(home)].flatMap(path => namesOf(resolve(path))))].sort();
}
