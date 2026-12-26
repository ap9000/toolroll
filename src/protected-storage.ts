/**
 * Protected storage (docs/plans/chat-management.md §1.1): where the person's chat apps, browser profiles and password
 * managers keep their sessions, denied to every launch Toolroll fences, read and write, under both fence policies and
 * on every backend. A linked chat account is not proof of a person: whatever holds the Slack desktop's token, Telegram
 * Desktop's `tdata` or a browser's cookies can press the bot's buttons as them. So no build, check, flow or tool server
 * may read those, whatever its project's settings say.
 *
 * The list is outside HOME_CONFIGURATION (agent-fence.ts), which only version-1 fences read: `agentFence` adds these to
 * every fence it makes, as paths no grant can reopen, and `taskBoundary` names them for both policies.
 *
 * Each root is denied by its name, present or not (a build can't make the folder now and swap in a link later), and by
 * its resolved path. macOS private stores are denied whole without entering them. Only an explicit Settings check
 * enters them and saves outward destinations for future launches. Elsewhere a bounded walk that
 * never follows a link finds links leading outward and denies where they lead. The overrides Toolroll can know are read
 * from the plane's own environment at each launch, never from a checkout: XDG_CONFIG_HOME and XDG_DATA_HOME (Linux),
 * OP_CONFIG_DIR, BITWARDENCLI_APPDATA_DIR, and the profiles Firefox's (and Zen's) profiles.ini places elsewhere.
 * Storage Toolroll doesn't know about (a browser started with its own --user-data-dir, a portable app) isn't covered.
 *
 * Each launch's check is its own and finishes before the launch (prepareProtectedStorage): on a Mac it runs in a child
 * process. Only a launch with OS-enforced denies can proceed when the check skips a private root.
 *
 * The chat and vault variables (SLACK_*, TELEGRAM_*, DISCORD_*, TEAMS_*, OP_*, BW_*, BITWARDENCLI_*) are kept out of
 * every launch's environment (`withoutProtectedEnv`, exec.ts).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, constants as fsConstants, readSync, readdirSync, readlinkSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Store } from "./store.js";
import { macPrivateBoundary, storagePath } from "./storage-path.js";
import { isLeadTokenEnvName, withoutLeadTokenEnv } from "./names.js";

/** One app's storage, relative to the home folder, per platform. */
export type ProtectedApp = { app: string; darwin: readonly string[]; linux: readonly string[] };

const AS = "Library/Application Support";
const CONTAINERS = "Library/Containers";
const GROUPS = "Library/Group Containers";

/**
 * Every listed root. Checked against a real Mac (2026-10-25): existence only, never a file's contents. The 1Password
 * containers and the extra Chrome, Edge and other browsers' folders below were found there and added.
 */
export const PROTECTED_STORAGE: readonly ProtectedApp[] = [
  { app: "Slack", darwin: [`${AS}/Slack`, `${CONTAINERS}/com.tinyspeck.slackmacgap`], linux: [".config/Slack", "snap/slack", ".var/app/com.slack.Slack"] },
  { app: "Telegram", darwin: [`${AS}/Telegram Desktop`, `${CONTAINERS}/org.telegram.desktop`, `${GROUPS}/6N38VWS5BX.ru.keepcoder.Telegram`, `${CONTAINERS}/ru.keepcoder.Telegram`],
    linux: [".local/share/TelegramDesktop", "snap/telegram-desktop", ".var/app/org.telegram.desktop"] },
  { app: "Discord", darwin: [`${AS}/discord`, `${AS}/discordptb`, `${AS}/discordcanary`],
    linux: [".config/discord", ".config/discordptb", ".config/discordcanary", "snap/discord", ".var/app/com.discordapp.Discord"] },
  // New Teams keeps its sign-in in Microsoft's shared sign-in cache (OneAuth) too.
  { app: "Teams", darwin: [`${CONTAINERS}/com.microsoft.teams2`, `${GROUPS}/UBF8T346G9.com.microsoft.teams`, `${AS}/Microsoft/Teams`, `${GROUPS}/UBF8T346G9.com.microsoft.oneauth`],
    linux: [".config/Microsoft/Microsoft Teams", ".config/teams-for-linux"] },
  { app: "WhatsApp", darwin: [`${CONTAINERS}/net.whatsapp.WhatsApp`, `${GROUPS}/group.net.whatsapp.WhatsApp.shared`, `${GROUPS}/group.net.whatsapp.WhatsApp.private`, `${GROUPS}/group.net.whatsapp.family`], linux: [] },
  { app: "1Password",
    darwin: [`${GROUPS}/2BUA8C4S2C.com.1password`, `${GROUPS}/group.2BUA8C4S2C.com.1password`, `${GROUPS}/2BUA8C4S2C.com.agilebits`, `${CONTAINERS}/com.1password.1password`,
      `${CONTAINERS}/com.1password.1password-launcher`, `${CONTAINERS}/com.1password.browser-support`, `${CONTAINERS}/2BUA8C4S2C.com.1password.browser-helper`,
      `${CONTAINERS}/com.1password.1password.autofill-extension`, `${AS}/1Password`, ".config/1Password", ".config/op", ".op"],
    linux: [".config/1Password", "snap/1password", ".var/app/com.onepassword.OnePassword", ".config/op", ".op"] },
  { app: "Bitwarden", darwin: [`${AS}/Bitwarden`, `${CONTAINERS}/com.bitwarden.desktop`, `${GROUPS}/LTZ2PFU5D6.com.bitwarden.desktop`, `${AS}/Bitwarden CLI`],
    linux: [".config/Bitwarden", "snap/bitwarden", ".var/app/com.bitwarden.desktop", ".config/Bitwarden CLI"] },
  // The browser extensions of both password managers live inside the browser profiles below.
  { app: "Chrome", darwin: [`${AS}/Google/Chrome`, `${AS}/Google/Chrome Beta`, `${AS}/Google/Chrome Canary`, `${AS}/Google/Chrome Dev`],
    linux: [".config/google-chrome", ".config/google-chrome-beta", ".config/google-chrome-unstable", ".var/app/com.google.Chrome"] },
  { app: "Chromium", darwin: [`${AS}/Chromium`], linux: [".config/chromium", "snap/chromium", ".var/app/org.chromium.Chromium"] },
  { app: "Brave", darwin: [`${AS}/BraveSoftware`], linux: [".config/BraveSoftware", "snap/brave", ".var/app/com.brave.Browser"] },
  { app: "Edge", darwin: [`${AS}/Microsoft Edge`, `${AS}/Microsoft Edge Beta`, `${AS}/Microsoft Edge Dev`, `${AS}/Microsoft Edge Canary`],
    linux: [".config/microsoft-edge", ".config/microsoft-edge-beta", ".config/microsoft-edge-dev", ".var/app/com.microsoft.Edge"] },
  { app: "Arc", darwin: [`${AS}/Arc`], linux: [] },
  { app: "Firefox", darwin: [`${AS}/Firefox`], linux: [".mozilla/firefox", "snap/firefox", ".var/app/org.mozilla.firefox"] },
  { app: "Zen", darwin: [`${AS}/zen`], linux: [".zen", ".var/app/app.zen_browser.zen"] },
  { app: "Vivaldi", darwin: [`${AS}/Vivaldi`, `${AS}/Vivaldi Snapshot`], linux: [".config/vivaldi", ".config/vivaldi-snapshot"] },
  { app: "Opera", darwin: [`${AS}/com.operasoftware.Opera`], linux: [".config/opera"] },
  // Toolroll's own shared browser (ADR 0007): its profiles hold the sessions a person signed in to.
  { app: "Toolroll shared browser", darwin: [".local/share/toolroll/browser-profiles"], linux: [".local/share/toolroll/browser-profiles"] },
  { app: "Orion", darwin: [`${AS}/Orion`], linux: [] },
  { app: "Safari", darwin: ["Library/Safari", `${CONTAINERS}/com.apple.Safari`, `${CONTAINERS}/com.apple.Safari.WebApp`, "Library/Cookies", "Library/HTTPStorages", "Library/WebKit"], linux: [] },
];

/** The roots whose profiles.ini may place a profile anywhere (Firefox and its forks). */
const PROFILE_INDEXES: Readonly<Record<"darwin" | "linux", readonly string[]>> = {
  darwin: [`${AS}/Firefox`, `${AS}/zen`],
  linux: [".mozilla/firefox", "snap/firefox/common/.mozilla/firefox", ".var/app/org.mozilla.firefox/.mozilla/firefox", ".zen"],
};

/** The chat and vault variables no launch gets. */
const PROTECTED_ENV_PREFIXES: readonly string[] = ["SLACK_", "TELEGRAM_", "DISCORD_", "TEAMS_", "OP_", "BW_", "BITWARDENCLI_"];

export function isProtectedEnvName(name: string): boolean {
  if (isLeadTokenEnvName(name)) return true;
  const upper = name.toUpperCase();
  return PROTECTED_ENV_PREFIXES.some(prefix => upper.startsWith(prefix));
}

/** `env` without a chat or vault variable. */
export function withoutProtectedEnv<T extends Record<string, string | undefined>>(env: T): T {
  const out = { ...env };
  for (const name of Object.keys(out)) if (isProtectedEnvName(name)) delete out[name];
  return out;
}

/** How far the link walk goes in each present root. */
const PROTECTED_WALK = { depth: 4, entries: 5_000 } as const;

const within = (child: string, parent: string): boolean => { const rel = relative(parent, child); return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel); };
const platformOf = (platform: NodeJS.Platform): "darwin" | "linux" | null => platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;

/** A path the fence can't deny without denying the machine: `/`, the home folder or a folder above it. */
function tooWide(path: string, home: string): boolean {
  return !isAbsolute(path) || path === dirname(path) || path === home || within(home, path);
}

/** The static roots by name (no filesystem reads, safe on any thread): listed apps + plane env overrides. */
function staticProtectedStorageNames(base: string, env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string[] {
  const os = platformOf(platform);
  if (os === null) return [];
  const names = new Set<string>();
  const add = (path: string) => { if (!tooWide(path, base)) names.add(path); };
  const relatives = PROTECTED_STORAGE.flatMap(row => row[os]);
  for (const one of relatives) add(join(base, one));
  if (os === "darwin") {
    // Deny the entire container namespaces in addition to every individual app name.
    add(join(base, CONTAINERS));
    add(join(base, GROUPS));
  }
  if (os === "linux") {
    const absolute = (name: string): string | null => { const value = env[name]; return value !== undefined && isAbsolute(value) ? value : null; };
    const config = absolute("XDG_CONFIG_HOME"), data = absolute("XDG_DATA_HOME");
    for (const one of relatives) {
      if (config !== null && one.startsWith(".config/")) add(join(config, one.slice(".config/".length)));
      if (data !== null && one.startsWith(".local/share/")) add(join(data, one.slice(".local/share/".length)));
    }
  }
  for (const name of ["OP_CONFIG_DIR", "BITWARDENCLI_APPDATA_DIR"]) {
    const value = env[name];
    if (value !== undefined && isAbsolute(value)) add(resolve(value));
  }
  return [...names].sort();
}

/** The roots by name, under the (real) home folder and the overrides the plane's environment names. */
export function protectedStorageNames(home: string = homedir(), env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform, deep = false): string[] {
  const os = platformOf(platform);
  if (os === null) return [];
  const base = storagePath(home, home, platform).path;
  const names = new Set<string>(staticProtectedStorageNames(base, env, platform));
  const add = (path: string) => { if (!tooWide(path, base)) names.add(path); };
  for (const index of PROFILE_INDEXES[os]) {
    const root = storagePath(join(base, index), base, platform, deep);
    if (!root.private && !root.error && !tooWide(root.path, base)) for (const profile of profilesElsewhere(root.path)) add(profile);
  }
  return [...names].sort();
}

/** The browsers a person signs in to Toolroll with. */
const SIGN_IN_BROWSERS: ReadonlySet<string> = new Set(["Chrome", "Chromium", "Brave", "Edge", "Arc", "Firefox", "Safari"]);
/** Safari's own part of folders that every app on a Mac keeps something in. */
const SAFARI_SHARED: Readonly<Record<string, readonly string[]>> = {
  "Library/Cookies": ["Library/Cookies/Cookies.binarycookies"], "Library/HTTPStorages": ["Library/HTTPStorages/com.apple.Safari"], "Library/WebKit": ["Library/WebKit/com.apple.Safari"],
};

/**
 * Where those browsers keep their profiles. A profile holds what acts as the signed-in person: the session cookie, and
 * the key beside it in the page's storage (server/mutation-key.ts). Named, never opened but for Firefox's own list of
 * profiles, which may put one anywhere.
 */
export function browserStorageNames(home: string, env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): string[] {
  const os = platformOf(platform);
  if (os === null) return [];
  const config = env["XDG_CONFIG_HOME"], names = PROTECTED_STORAGE.filter(row => SIGN_IN_BROWSERS.has(row.app)).flatMap(row => row[os]).flatMap(name => SAFARI_SHARED[name] ?? [name])
    .flatMap(name => [join(home, name), ...(os === "linux" && name.startsWith(".config/") && config !== undefined && isAbsolute(config) ? [join(config, name.slice(".config/".length))] : [])]);
  const listed = PROFILE_INDEXES[os].filter(name => /firefox/i.test(name)).flatMap(name => profilesElsewhere(join(home, name)));
  return [...new Set([...names, ...listed].map(name => storagePath(name, home, platform).path))].filter(path => !tooWide(path, home)).sort();
}

/** The `Path=` entries of a profiles.ini in `root` that lead out of it, read only as the plain file it is, bounded. On a Mac this
 * runs only inside the storage check's child process (prepareProtectedStorage), where an open that waits on macOS
 * holds up nothing else. */
function profilesElsewhere(root: string): string[] {
  const text = profilesIniHere(join(root, "profiles.ini"));
  return (text ?? "").split(/\r?\n/)
    .map(line => /^\s*Path\s*=\s*(.+?)\s*$/i.exec(line)?.[1] ?? null)
    .flatMap(path => path === null ? [] : [resolve(root, path)]).filter(path => !within(path, resolve(root)) && path !== resolve(root));
}

function profilesIniHere(file: string): string | null {
  try { lstatSync(file); } catch { return null; }
  let fd: number;
  try { fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); } catch { return null; }
  try {
    const held = fstatSync(fd);
    if (!held.isFile()) return null;
    const buffer = Buffer.alloc(Math.min(held.size, 64 * 1024));
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
  } catch { return null; }
  finally { closeSync(fd); }
}

const unwalkedSaid = new Set<string>();

/** What one launch keeps out: every root by name (`names`), and every protected path it denies (`denies`). */
export type ProtectedStorage = { names: string[]; denies: string[] };

/** One root's walk result reported by `protectedStorageHere` / `protected-storage-look.ts`. */
export type ProtectedRootWalk = {
  name: string;
  root: string;
  status: "walked" | "bounded" | "absent" | "unreadable" | "unfinished" | "skipped";
  denies: string[];
  detail?: string;
};

/**
 * The storage check, run right here: every root by name and by real path, every link inside a present root that leads
 * outward (where it leads, by real path and as spelled), and the overrides. `unfinished` names each present root whose
 * walk met an error other than "not there" or "not allowed": its links aren't all known.
 * On macOS the child reports private roots as skipped before checking existence. The parent retains the whole deny
 * when sandboxed and refuses incomplete walks without sandbox enforcement.
 * `at` is told each root before its walk starts, so a check that runs out of time can name the app it was waiting on.
 */
export function protectedStorageHere(home: string = homedir(), env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform,
  say: (line: string) => void = () => {}, list: (path: string) => import("node:fs").Dirent[] = path => readdirSync(path, { withFileTypes: true }),
  at: (root: string) => void = () => {}, options?: { deep?: boolean; skipRoots?: ReadonlySet<string>; onRoot?: (entry: ProtectedRootWalk) => void }): ProtectedStorage & { unfinished: string[] } {
  const base = storagePath(home, home, platform).path;
  const deep = platform === "darwin" && options?.deep === true;
  const names = protectedStorageNames(base, env, platform, deep);
  const out = new Set<string>();
  const add = (path: string) => { if (!tooWide(path, base)) out.add(path); };
  const unfinished: string[] = [];
  for (const name of names) {
    add(name);
    const rootDenies = new Set<string>();
    const addRoot = (path: string) => {
      if (!tooWide(path, base)) {
        out.add(path);
        rootDenies.add(path);
      }
    };
    addRoot(name);
    const location = storagePath(name, base, platform, deep);
    const root = location.path;
    addRoot(root);
    if (location.private || tooWide(root, base)) {
      unfinished.push(root);
      options?.onRoot?.({ name, root, status: "skipped", denies: [...rootDenies].sort() });
      continue;
    }
    try {
      if (location.error) throw location.error;
      lstatSync(root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      if (code === "EPERM" || code === "EACCES") {
        if (!unfinished.includes(name)) unfinished.push(name);
        options?.onRoot?.({ name, root: name, status: "unreadable", denies: [...rootDenies].sort(), detail: code });
      } else if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "") {
        if (!unfinished.includes(name)) unfinished.push(name);
        options?.onRoot?.({ name, root: name, status: "unfinished", denies: [...rootDenies].sort(), detail: code });
      } else {
        options?.onRoot?.({ name, root: name, status: "absent", denies: [...rootDenies].sort() });
      }
      continue; /* denied by name only */
    }
    if (options?.skipRoots?.has(root) || options?.skipRoots?.has(name)) {
      options?.onRoot?.({ name, root, status: "skipped", denies: [...rootDenies].sort() });
      continue;
    }
    at(root);
    const walked: OutwardWalkState = { complete: true, errored: false, unreadable: false, unreadableRoot: false, bounded: false };
    for (const target of outwardLinks(name, root, base, platform, say, list, walked, deep ? names : undefined)) addRoot(target);
    if ((!walked.complete || walked.unreadableRoot) && !unfinished.includes(root)) unfinished.push(root);
    const status: ProtectedRootWalk["status"] = walked.errored
      ? "unfinished"
      : walked.unreadable
        ? "unreadable"
        : walked.bounded
          ? "bounded"
          : "walked";
    options?.onRoot?.({
      name,
      root,
      status,
      denies: [...rootDenies].sort(),
      ...(walked.detail === undefined ? {} : { detail: walked.detail }),
    });
  }
  return { names, denies: [...out].sort(), unfinished };
}

/** Every protected path, checked right here (protectedStorageHere), for a caller that has no prepared check. */
export function protectedStorageDenies(home: string = homedir(), env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform,
  say?: (line: string) => void, list?: (path: string) => import("node:fs").Dirent[]): string[] {
  return protectedStorageHere(home, env, platform, say, list).denies;
}

type OutwardWalkState = {
  complete: boolean;
  errored: boolean;
  unreadable: boolean;
  unreadableRoot: boolean;
  bounded: boolean;
  detail?: string;
};

/** Never descend through a link. Launch walks have depth and entry caps. The on-demand pass visits every
 * depth, with the same overall child deadline and output cap. */
function outwardLinks(name: string, root: string, home: string, platform: NodeJS.Platform, say: (line: string) => void, list: (path: string) => import("node:fs").Dirent[], walked: OutwardWalkState, deepRoots?: readonly string[]): string[] {
  const deep = deepRoots !== undefined;
  const namespace = name === join(home, CONTAINERS) || name === join(home, GROUPS);
  const found: string[] = [];
  let seen = 0;
  const queue: { path: string; depth: number }[] = [{ path: root, depth: 0 }];
  while (queue.length > 0) {
    const { path, depth } = deep ? queue.pop()! : queue.shift()!;
    let entries: import("node:fs").Dirent[];
    try { entries = list(path); } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      if (code === "EPERM" || code === "EACCES") {
        walked.unreadable = true;
        if (depth === 0) walked.unreadableRoot = true;
        walked.detail ??= code;
      } else if (!ANSWERED.has(code)) {
        walked.complete = false;
        walked.errored = true;
        walked.detail ??= code || "error";
      }
      continue;
    }
    for (const entry of entries) {
      if (!deep && ++seen > PROTECTED_WALK.entries) {
        if (!unwalkedSaid.has(root)) { unwalkedSaid.add(root); say(`toolroll: fence: ${name} holds more than ${PROTECTED_WALK.entries.toLocaleString("en-US")} entries; links past that weren't checked (not fully walked)`); }
        walked.complete = false;
        walked.bounded = true;
        walked.detail ??= `entry limit: ${PROTECTED_WALK.entries.toLocaleString("en-US")}`;
        return found;
      }
      const child = join(path, entry.name);
      if (entry.isSymbolicLink()) {
        let spelled: string;
        try { spelled = resolve(dirname(child), readlinkSync(child)); } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code ?? "";
          if (code === "EPERM" || code === "EACCES") {
            walked.unreadable = true;
            walked.detail ??= code;
          } else if (!ANSWERED.has(code) && code !== "") {
            walked.complete = false;
            walked.errored = true;
            walked.detail ??= code;
          }
          continue;
        }
        if (deep && systemMirror(child, spelled, home)) continue;
        const resolved = storagePath(spelled, home, platform, deep);
        if (deep && resolved.error && !["ENOENT", "ENOTDIR"].includes(resolved.error.code ?? "")) {
          walked.unreadable = true;
          walked.detail ??= resolved.error.code ?? "error";
        }
        const target = resolved.path;
        if (target === root || within(target, root)) continue;
        found.push(target);
        if (spelled !== target) found.push(spelled);
      } else if (entry.isDirectory()) {
        // The named apps have their own walks. Visit the other containers only once.
        if (namespace && depth === 0 && deepRoots?.includes(join(name, entry.name))) continue;
        if (!deep && platform === "darwin" && macPrivateBoundary(child, home)) { found.push(child); continue; }
        if (deep || depth + 1 < PROTECTED_WALK.depth) {
          queue.push({ path: child, depth: depth + 1 });
        } else {
          walked.complete = false;
          walked.bounded = true;
          walked.detail ??= `depth limit: ${PROTECTED_WALK.depth}`;
        }
      }
    }
  }
  return found;
}

/** The links macOS makes in every sandboxed app's container (`Data/X` → `~/X`), as found on a real Mac (2026-10-26). */
const CONTAINER_MIRRORS: ReadonlySet<string> = new Set([".CFUserTextEncoding", "Desktop", "Downloads", "Movies", "Music", "Pictures",
  ...["Audio", "Calendars", "ColorPickers", "ColorSync", "Colors", "Components", "Compositions", "Dictionaries", "Favorites", "Filters", "FontCollections", "Fonts",
    "Input Methods", "KeyBindings", "Keyboard Layouts", "Keychains", "Mail", "PDF Services", "QuickLook", "Sounds", "Spelling", "Images/People",
    "Application Support/AddressBook", "Application Support/iCloud", "Application Support/SyncServices",
    "Preferences/com.apple.security.plist", "Preferences/com.apple.security_common.plist"].map(one => `Library/${one}`)]);

/**
 * The system's own redirect in a sandboxed app's container, and nothing else: the root is an app container (its links
 * under `Data/`) or a group container, directly in the home folder's Library, and the link is one macOS makes there
 * (CONTAINER_MIRRORS, or the app's own Application Scripts folder) leading to the same place under the home folder.
 * Any other outward link — in a browser profile, a password manager's folder, or an unknown name in a container — is
 * where that app's data was moved, and is denied.
 */
function systemMirror(link: string, target: string, home: string): boolean {
  const [library, kind, app, ...parts] = relative(home, link).split("/");
  if (library !== "Library" || !app) return false;
  if (kind === "Containers") {
    if (parts.shift() !== "Data") return false;
  } else if (kind !== "Group Containers") return false;
  const named = parts.join("/");
  const known = CONTAINER_MIRRORS.has(named) || named === `Library/Application Scripts/${app}`;
  return known && target === join(home, ...parts);
}

/** The answers a walk takes as complete: the folder isn't there, or macOS refused it outright. */
const ANSWERED: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "EPERM", "EACCES"]);

// ---- the check, off the thread ---------------------------------------------------------------------------------

/** How long the storage check may take before the launch is refused (or whole-root denied when sandboxed). 10 s
 * refused 39 launches on a busy Mac on 2026-12-07 (protected storage, Safari): a busy machine needs longer. */
const STORAGE_LOOK_MS = 30_000;
/** Timeout for follow-up passes walking remaining roots after a root timed out. */
const STORAGE_FOLLOWUP_LOOK_MS = 10_000;
/** Maximum follow-up child passes in one launch after a root hangs. */
const MAX_FOLLOWUP_PASSES = 2;
/** How long an unwalkable/hung root is remembered per holder program before re-checking (10 min). */
export const STORAGE_UNWALKED_TTL_MS = 10 * 60_000;
/** At most this much of the check's answer is read. */
const LOOK_OUTPUT_MAX = 8 * 1024 * 1024;
/** Maximum bytes read from the persisted diagnostic snapshot (`protected-storage-state.json`). */
const STATE_FILE_MAX_BYTES = 512 * 1024;
/** The plane's own variables the check reads (protectedStorageNames), handed to its child as they are here. */
const STORAGE_ENV = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "OP_CONFIG_DIR", "BITWARDENCLI_APPDATA_DIR"] as const;
function storageEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(STORAGE_ENV.flatMap(name => env[name] === undefined ? [] : [[name, env[name]!]]));
}

/** What the check asked of its child, and how the child's run ended. */
type StorageLookRequest = { home: string; env: Record<string, string>; platform: NodeJS.Platform; deep?: boolean; skipRoots?: string[] };
export type StorageLookResult =
  | { kind: "done"; storage: ProtectedStorage; unfinished: string[]; roots?: ProtectedRootWalk[] }
  | { kind: "timed-out"; at: string | null; completed?: ProtectedRootWalk[] }
  | { kind: "failed"; detail: string; completed?: ProtectedRootWalk[] };
export type StorageLook = (request: StorageLookRequest) => Promise<StorageLookResult>;

type AppFolderResult = { status: "complete" | "partial" | "failed"; targets: string[] };
type AppFolderCheck = AppFolderResult & { checkedAt: string; added: string[] };
const APP_FOLDER_CHECK = "app-folder-check";

/** A separate, one-shot child. No automatic retries, shared in-flight look or unwalked-root memory. */
export async function deepCheckAppFolders(home = homedir(), env: NodeJS.ProcessEnv = process.env, look: StorageLook = lookInChild): Promise<AppFolderResult> {
  const base = storagePath(home, home, "darwin").path;
  const storageEnv = storageEnvironment(env);
  const answer = await look({ home: base, env: storageEnv, platform: "darwin", deep: true });
  const roots = answer.kind === "done" ? answer.roots : answer.completed;
  if (!roots?.length) return { status: "failed", targets: [] };
  const names = new Set(staticProtectedStorageNames(base, storageEnv, "darwin"));
  const targets = new Set<string>();
  const collect = (paths: readonly string[]) => {
    for (const path of paths) {
      const normalized = resolve(path);
      if (!names.has(normalized) && !tooWide(normalized, base)) targets.add(normalized);
    }
  };
  let complete = answer.kind === "done" && answer.unfinished.length === 0;
  const seen = new Set<string>();
  for (const entry of roots) {
    seen.add(entry.name);
    if (entry.status !== "walked" && entry.status !== "absent") complete = false;
    // Include redirects of the root itself, profile overrides and both spellings of outward links.
    collect(entry.denies);
  }
  if (answer.kind === "done") {
    for (const name of [...names, ...answer.storage.names]) if (!seen.has(name)) complete = false;
    collect(answer.storage.denies);
  }
  return { status: complete ? "complete" : "partial", targets: [...targets].sort() };
}

/** The diagnostic file is best-effort and overwritten at launch. Only the installation's own record supplies denies. */
export function appFolderCheck(store: Pick<Store, "installationFact">): AppFolderCheck | null {
  const value = store.installationFact(APP_FOLDER_CHECK);
  if (value === null) return null;
  const invalid = () => new ProtectedStorageRefusal([], "failed", "Toolroll couldn't read the saved app folder check. Run it again in Settings → Storage.");
  let check: AppFolderCheck;
  try { check = JSON.parse(value) as AppFolderCheck; } catch { throw invalid(); }
  const paths = (list: unknown): list is string[] => Array.isArray(list) && list.every(path =>
    typeof path === "string" && isAbsolute(path) && path !== "/" && resolve(path) === path && !path.includes("\0"));
  if (!check || typeof check.checkedAt !== "string" || !Number.isFinite(Date.parse(check.checkedAt))
    || !["complete", "partial", "failed"].includes(check.status) || !paths(check.targets) || !paths(check.added)) throw invalid();
  return check;
}

/** The caller checks the operator and session again in the same transaction. A partial pass can only add denies. */
export function recordAppFolderCheck(store: Store, result: AppFolderResult, actor: string, now: Date): AppFolderCheck {
  return store.transact(() => {
    let previous: AppFolderCheck | null;
    try { previous = appFolderCheck(store); } catch (error) {
      // A complete, operator-requested replacement can repair an unreadable snapshot. Never discard it on error.
      if (!(error instanceof ProtectedStorageRefusal) || result.status !== "complete") throw error;
      previous = null;
    }
    const prior = new Set(previous?.targets);
    const targets = result.status === "complete" ? result.targets : [...new Set([...prior, ...result.targets])].sort();
    const added = targets.filter(path => !prior.has(path));
    const check = { status: result.status, targets, added, checkedAt: now.toISOString() };
    store.handle.prepare("INSERT OR REPLACE INTO installation_fact (key, value, created_at) VALUES (?, ?, ?)").run(APP_FOLDER_CHECK, JSON.stringify(check), check.checkedAt);
    store.recordAction({ at: check.checkedAt, actor, action: "deep check app folders", outcome: check.status,
      repo: null, taskId: null, runId: null, source: "policy", detail: `${added.length} added, ${targets.length} blocked` });
    return check;
  });
}

type ProtectedRootStatus = "walked" | "bounded" | "absent" | "unreadable" | "unfinished" | "timed-out" | "failed";
export type ProtectedRootState = {
  app: string;
  name: string;
  root: string;
  status: ProtectedRootStatus;
  wholeRootDenied: boolean;
  checkedAt: string;
  expiresAt: string | null;
  detail?: string;
};
export type ProtectedStorageState = {
  version: 1;
  checkedAt: string;
  holder: string;
  platform: NodeJS.Platform;
  home: string;
  denyingWholeRoots: boolean;
  wholeRootApps: string[];
  roots: ProtectedRootState[];
};

type WholeRootDenyNotice = { apps: string[]; holder: string; message: string };
type ProtectedStorageStore = Pick<Store, "installationFact"> & {
  enqueueNotification?: (
    notification: {
      source: { installation: true };
      dedupeKey: string;
      kind: "protected-storage";
      pushClass: "attention";
      link: string;
      subject: string;
      body: string;
    },
    now: Date,
  ) => boolean;
  resolveEpisode?: (dedupeKey: string, now: Date) => void;
};
type PrepareProtectedStorageOptions = {
  /**
   * Whether this launch runs inside an OS sandbox that enforces the read-deny list.
   * Defaults to false (fail closed): when false, any root that cannot be walked throws ProtectedStorageRefusal.
   * When true, roots that cannot be fully walked are denied whole (name + realpath) in `denies` and remembered
   * per root for a bounded window keyed to `holder`.
   */
  sandboxEnforced?: boolean;
  /** Clock for bounded per-root memory and notifications (tests override for deterministic timing). */
  now?: () => Date;
  /** How long an unwalked root is remembered before re-checking (default STORAGE_UNWALKED_TTL_MS = 10 min). */
  rememberMs?: number;
  /** Database path: persists the latest diagnostic snapshot beside it for `toolroll doctor`. */
  databaseFile?: string | null;
  /** Installation records supply the last manual check and, on launch paths with notifications, whole-root notices. */
  store?: ProtectedStorageStore | null;
  /** Optional callback when builds deny whole roots. */
  onWholeRootDeny?: (notice: WholeRootDenyNotice) => void;
};

/** Why a launch didn't start: the storage check couldn't finish. Its words survive every catch (storageRefusalOf). */
export class ProtectedStorageRefusal extends Error {
  readonly code = "protected-storage" as const;
  constructor(readonly apps: readonly string[], readonly why: "timed-out" | "unfinished" | "failed", message: string) {
    super(message);
    this.name = "ProtectedStorageRefusal";
  }
}

/** The storage refusal inside a caught error, when it is one. */
export function storageRefusalOf(error: unknown): ProtectedStorageRefusal | null {
  return error instanceof ProtectedStorageRefusal ? error : null;
}

/** The app behind one root path (matched against listed paths or falling back to basename). */
function appOfRoot(root: string, name: string, home: string, platform: NodeJS.Platform): string {
  const os = platformOf(platform);
  if (os === null) return basename(root);
  const named = PROTECTED_STORAGE.find(row => row[os].some(one => {
    const path = join(home, one);
    return path === name || path === root;
  }));
  if (named || name !== root) return named?.app ?? basename(root);
  // A timeout may only have the resolved name of a relocated root.
  return PROTECTED_STORAGE.find(row => row[os].some(one => storagePath(join(home, one), home, platform).path === root))?.app ?? basename(root);
}

/** The apps behind these roots, by name, for the words a person reads. */
function appsOf(roots: readonly string[], home: string, platform: NodeJS.Platform): string[] {
  const names = roots.map(root => appOfRoot(root, root, home, platform));
  return [...new Set(names)];
}

/** Which program macOS must allow: the one this plane runs as. A launchd service is its program itself; a plane started
 * from a terminal asks as that terminal app. */
export function storageAccessHolder(env: Readonly<Record<string, string | undefined>> = process.env, execPath: string = process.execPath, versions: NodeJS.ProcessVersions = process.versions): string {
  if (versions["electron"] !== undefined) return "the Toolroll app";
  const service = env["XPC_SERVICE_NAME"];
  if (service !== undefined && service !== "" && service !== "0") return `the program that keeps Toolroll running (${execPath})`;
  const terminal = env["TERM_PROGRAM"];
  if (terminal !== undefined && terminal !== "") return `the terminal app Toolroll was started from (${terminal.replace(/\.app$/, "")})`;
  return `the program Toolroll runs as (${execPath})`;
}

/** Why nothing was launched, and what the person does about it. Never says macOS is asking: that isn't known. */
export function storageRefusalWords(apps: readonly string[], why: ProtectedStorageRefusal["why"], holder: string): string {
  const named = apps.length === 0 ? "other apps" : apps.length === 1 ? apps[0]! : `${apps.slice(0, -1).join(", ")} and ${apps.at(-1)!}`;
  const reason = why === "timed-out" ? ` (the check didn't finish within ${STORAGE_LOOK_MS / 1000} seconds)` : why === "unfinished" ? " (some of its folders couldn't be read)" : " (the check stopped with an error)";
  return `Nothing was started: Toolroll couldn't finish checking ${apps.length === 0 ? "other apps'" : `${named}'s`} data for links to keep out of the build${reason}. `
    + `macOS may need to let ${holder} read it: in System Settings → Privacy & Security → Full Disk Access, turn it on for ${holder}, then try again.`;
}

/** Plain explanation when builds keep running with whole-root denies: names which program needs Full Disk Access
 * if the owner wants finer-grained outward-link checks instead; never claims macOS is asking. */
export function storageWholeRootWords(apps: readonly string[], holder: string): string {
  const named = apps.length === 0 ? "other apps'" : apps.length === 1 ? `${apps[0]!}'s` : `${apps.slice(0, -1).join(", ")} and ${apps.at(-1)!}'s`;
  return `Builds are still running, with ${named} whole data folders denied in the sandbox because Toolroll couldn't walk inside them for outward links. `
    + `If you want finer-grained link checks instead of whole-root deny, turn on Full Disk Access for ${holder} in System Settings → Privacy & Security → Full Disk Access.`;
}

/** Plain explanation when whole-root denies are solely due to traversal limits (depth or entry cap). */
export function storageBoundedWords(apps: readonly string[]): string {
  const named = apps.length === 0 ? "other apps'" : apps.length === 1 ? `${apps[0]!}'s` : `${apps.slice(0, -1).join(", ")} and ${apps.at(-1)!}'s`;
  return `Builds are still running, with ${named} whole data folders denied in the sandbox because the walk reached Toolroll's traversal limit.`;
}

const WHOLE_ROOT_NOTICE_PREFIX = "protected-storage-whole-root:";
function wholeRootDedupeKey(holder: string): string {
  return `${WHOLE_ROOT_NOTICE_PREFIX}${createHash("sha256").update(holder).digest("hex").slice(0, 16)}`;
}

type RememberedRoot = {
  root: string;
  status: "timed-out" | "unfinished" | "unreadable" | "failed";
  checkedAt: number;
  expiresAt: number;
  detail?: string;
};

const inFlight = new Map<string, Promise<StorageLookResult>>();
/** Per-holder bounded memory of roots that hung or couldn't be walked. Kept strictly in plane memory (never loaded
 * from untrusted disk state) so a hung root isn't retried on every dispatch tick. Other roots are checked each time. */
const rememberedUnwalked = new Map<string, Map<string, RememberedRoot>>();

/** Clear the in-process per-root unwalked memory (used by tests for isolation). */
export function clearProtectedStorageMemory(): void {
  rememberedUnwalked.clear();
}

/** Path to the diagnostic protected-storage state file beside the database (read-only input for `toolroll doctor`). */
export function protectedStorageStateFile(databaseFile: string): string {
  return join(dirname(databaseFile), "protected-storage-state.json");
}

function writeProtectedStorageState(databaseFile: string | null | undefined, state: ProtectedStorageState): void {
  if (typeof databaseFile !== "string" || databaseFile === "" || databaseFile === ":memory:") return;
  const target = protectedStorageStateFile(databaseFile);
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
  try {
    const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, `${JSON.stringify(state, null, 2)}\n`, 0, "utf8"); } finally { closeSync(fd); }
    renameSync(tmp, target);
  } catch {
    try { unlinkSync(tmp); } catch { /* best-effort diagnostic cleanup */ }
  }
}

const VALID_ROOT_STATUS: ReadonlySet<string> = new Set(["walked", "bounded", "absent", "unreadable", "unfinished", "timed-out", "failed"]);

/** Read the persisted diagnostic protected-storage state for `toolroll doctor`. Never throws; returns null if missing or malformed. */
export function readProtectedStorageState(databaseFile: string | null | undefined): ProtectedStorageState | null {
  if (typeof databaseFile !== "string" || databaseFile === "" || databaseFile === ":memory:") return null;
  const file = protectedStorageStateFile(databaseFile);
  let fd: number;
  try { fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); } catch { return null; }
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > STATE_FILE_MAX_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    const read = readSync(fd, buf, 0, buf.length, 0);
    raw = buf.subarray(0, read).toString("utf8");
  } catch { return null; }
  finally { closeSync(fd); }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed["version"] !== 1 || typeof parsed["checkedAt"] !== "string" || typeof parsed["holder"] !== "string"
      || typeof parsed["platform"] !== "string" || typeof parsed["home"] !== "string"
      || typeof parsed["denyingWholeRoots"] !== "boolean" || !Array.isArray(parsed["wholeRootApps"]) || !Array.isArray(parsed["roots"])) return null;
    const wholeRootApps = parsed["wholeRootApps"].filter((one): one is string => typeof one === "string");
    const roots: ProtectedRootState[] = [];
    for (const item of parsed["roots"]) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
      const row = item as Record<string, unknown>;
      if (typeof row["app"] !== "string" || typeof row["name"] !== "string" || typeof row["root"] !== "string"
        || typeof row["status"] !== "string" || !VALID_ROOT_STATUS.has(row["status"])
        || typeof row["wholeRootDenied"] !== "boolean" || typeof row["checkedAt"] !== "string"
        || (row["expiresAt"] !== null && typeof row["expiresAt"] !== "string")) return null;
      roots.push({
        app: row["app"],
        name: row["name"],
        root: row["root"],
        status: row["status"] as ProtectedRootStatus,
        wholeRootDenied: row["wholeRootDenied"],
        checkedAt: row["checkedAt"],
        expiresAt: row["expiresAt"],
        ...(typeof row["detail"] === "string" ? { detail: row["detail"] } : {}),
      });
    }
    return {
      version: 1,
      checkedAt: parsed["checkedAt"],
      holder: parsed["holder"],
      platform: parsed["platform"] as NodeJS.Platform,
      home: parsed["home"],
      denyingWholeRoots: parsed["denyingWholeRoots"],
      wholeRootApps,
      roots,
    };
  } catch { return null; }
}

function activeMemoryFor(holderKey: string, nowMs: number): Map<string, RememberedRoot> {
  const existing = rememberedUnwalked.get(holderKey);
  if (existing === undefined) return new Map();
  for (const [key, entry] of existing) {
    if (entry.expiresAt <= nowMs) existing.delete(key);
  }
  if (existing.size === 0) {
    rememberedUnwalked.delete(holderKey);
    return new Map();
  }
  return existing;
}

function rememberRootOutcome(
  holderKey: string,
  root: string,
  status: RememberedRoot["status"],
  nowMs: number,
  rememberMs: number,
  detail?: string,
): void {
  let bucket = rememberedUnwalked.get(holderKey);
  if (bucket === undefined) {
    bucket = new Map();
    rememberedUnwalked.set(holderKey, bucket);
  }
  bucket.set(root, {
    root,
    status,
    checkedAt: nowMs,
    expiresAt: nowMs + rememberMs,
    ...(detail === undefined ? {} : { detail }),
  });
}

/** Build whole-root denies from static root names + their realpaths (if stat'able) + any additional verified denies. */
function buildWholeRootStorage(base: string, env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform, extraNames: Iterable<string>, extraDenies: Iterable<string>): ProtectedStorage {
  const names = new Set<string>(staticProtectedStorageNames(base, env, platform));
  const denies = new Set<string>();
  const addDeny = (path: string) => { if (!tooWide(path, base)) denies.add(path); };
  for (const name of extraNames) if (!tooWide(name, base)) names.add(name);
  for (const name of names) {
    addDeny(name);
    addDeny(storagePath(name, base, platform).path);
  }
  for (const deny of extraDenies) addDeny(deny);
  return { names: [...names].sort(), denies: [...denies].sort() };
}

/** App folders are outside the native guard. Windows retains its existing launcher. */
export function launchStorage(...args: Parameters<typeof prepareProtectedStorage>): Promise<ProtectedStorage> {
  return process.platform === "win32" ? prepareProtectedStorage(...args) : Promise.resolve({ names: [], denies: [] });
}

/**
 * On macOS a child reads eligible profile indexes and walks non-private roots. The parent also reconstructs the
 * static denies independently, including when that child fails or times out.
 *
 * Trust boundary:
 * - When `options?.sandboxEnforced !== true` (default: fail closed, or sandbox unavailable), a check that doesn't finish
 *   within STORAGE_LOOK_MS, fails, or leaves a present root's walk unfinished refuses the launch (ProtectedStorageRefusal).
 * - When `options?.sandboxEnforced === true`, any root that times out, fails, or cannot be walked is denied WHOLE
 *   (both its name and its realpath) in the sandbox's read-deny list rather than stopping all work. Unwalked roots are
 *   remembered per root for a bounded time (default 10 min) keyed to `holder` so hung roots aren't retried on every tick
 *   while healthy roots are checked each time. Intentional privacy skips never request Full Disk Access.
 */
export async function prepareProtectedStorage(home: string = homedir(), env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform,
  look: StorageLook = lookInChild, holder: string = storageAccessHolder(env), options?: PrepareProtectedStorageOptions): Promise<ProtectedStorage> {
  const base = storagePath(home, home, platform).path;
  const storageEnv = storageEnvironment(env);
  const sandboxEnforced = options?.sandboxEnforced === true;
  // Read after the child finishes, including the timeout and remembered-failure paths.
  const withSavedTargets = (storage: ProtectedStorage): ProtectedStorage => {
    if (platform !== "darwin" || !options?.store) return storage;
    const saved = appFolderCheck(options.store);
    if (!saved?.targets.length) return storage;
    return { names: storage.names, denies: [...new Set([...storage.denies, ...saved.targets])].sort() };
  };

  // Fail-closed path when sandbox enforcement is not proven (or unavailable).
  if (!sandboxEnforced) {
    const request: StorageLookRequest = { home: base, env: storageEnv, platform };
    let answer: StorageLookResult;
    if (platform !== "darwin") {
      // No privacy prompt can hold a listing here: the check runs as it is.
      const roots: ProtectedRootWalk[] = [];
      const here = protectedStorageHere(base, env, platform, line => process.stderr.write(`${line}\n`), undefined, () => {}, {
        onRoot: entry => roots.push(entry),
      });
      answer = { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
    } else {
      const key = JSON.stringify(request);
      let pending = inFlight.get(key);
      if (pending === undefined) {
        pending = look(request).finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      answer = await pending;
    }
    if (answer.kind === "timed-out") {
      const apps = answer.at === null ? [] : appsOf([answer.at], base, platform);
      throw new ProtectedStorageRefusal(apps, "timed-out", storageRefusalWords(apps, "timed-out", holder));
    }
    if (answer.kind === "failed") throw new ProtectedStorageRefusal([], "failed", storageRefusalWords([], "failed", holder));
    const incomplete = new Set<string>(answer.unfinished);
    for (const entry of answer.roots ?? []) {
      if (entry.status === "unreadable" || entry.status === "unfinished" || entry.status === "bounded" || entry.status === "skipped") {
        incomplete.add(entry.root);
      }
    }
    if (incomplete.size > 0) {
      // Report actual walk errors first. A policy skip alone still refuses an unenforced launch.
      const skipped = new Set(answer.roots?.filter(entry => entry.status === "skipped").map(entry => entry.root));
      const errors = [...incomplete].filter(root => !skipped.has(root));
      if (errors.length === 0 && platform === "darwin") {
        throw new ProtectedStorageRefusal([], "unfinished", "Nothing was started. Toolroll needs the macOS sandbox to keep private app folders out of this launch.");
      }
      const apps = appsOf(errors.length > 0 ? errors : [...incomplete], base, platform);
      throw new ProtectedStorageRefusal(apps, "unfinished", storageRefusalWords(apps, "unfinished", holder));
    }
    return withSavedTargets(answer.storage);
  }

  // Sandboxed path: whole-root deny for any root that can't be walked; bounded per-root memory keyed to `holder`.
  const clock = options?.now ?? (() => new Date());
  const now = clock();
  const nowMs = now.getTime();
  const rememberMs = options?.rememberMs ?? STORAGE_UNWALKED_TTL_MS;
  const holderKey = JSON.stringify({ holder, home: base, platform, env: storageEnv });
  const active = activeMemoryFor(holderKey, nowMs);

  const finalize = (storage: ProtectedStorage, rootRecords: ProtectedRootState[], wholeWalkEntry: RememberedRoot | null): ProtectedStorage => {
    const sortedRoots = [...rootRecords].sort((a, b) => a.app.localeCompare(b.app) || a.root.localeCompare(b.root));
    const denyingWholeRoots = wholeWalkEntry !== null || sortedRoots.some(one => one.wholeRootDenied);
    const wholeRootApps = [...new Set(sortedRoots.filter(one => one.wholeRootDenied).map(one => one.app))].sort();
    const accessDeniedApps = [...new Set(sortedRoots.filter(one => one.wholeRootDenied && one.status !== "bounded").map(one => one.app))].sort();
    const accessBlocked = wholeWalkEntry !== null || sortedRoots.some(one => one.wholeRootDenied && one.status !== "bounded");
    const state: ProtectedStorageState = {
      version: 1,
      checkedAt: now.toISOString(),
      holder,
      platform,
      home: base,
      denyingWholeRoots,
      wholeRootApps,
      roots: sortedRoots,
    };
    writeProtectedStorageState(options?.databaseFile, state);
    const dedupeKey = wholeRootDedupeKey(holder);
    if (accessBlocked) {
      const message = storageWholeRootWords(accessDeniedApps, holder);
      if (options?.store?.enqueueNotification !== undefined) {
        try {
          options.store.enqueueNotification(
            {
              source: { installation: true },
              dedupeKey,
              kind: "protected-storage",
              pushClass: "attention",
              link: "/system",
              subject: "Builds are denying whole app folders",
              body: message,
            },
            now,
          );
        } catch { /* notification is best-effort; sandbox deny still stands */ }
      }
      options?.onWholeRootDeny?.({ apps: wholeRootApps, holder, message });
    } else {
      if (options?.store?.resolveEpisode !== undefined) {
        try { options.store.resolveEpisode(dedupeKey, now); } catch { /* best-effort */ }
      }
      if (denyingWholeRoots) {
        options?.onWholeRootDeny?.({ apps: wholeRootApps, holder, message: storageBoundedWords(wholeRootApps) });
      }
    }
    return withSavedTargets(storage);
  };

  // Whole-walk timeout/failure remembered within TTL: deny all roots whole immediately, no per-tick spawn.
  const wholeRemembered = active.get("*") ?? null;
  if (wholeRemembered !== null) {
    const storage = buildWholeRootStorage(base, env, platform, [], []);
    const rootRecords: ProtectedRootState[] = [];
    for (const name of storage.names) {
      const { path: root, private: hidden, error } = storagePath(name, base, platform);
      if (hidden || error) continue;
      try { lstatSync(root); } catch { continue; }
      rootRecords.push({
        app: appOfRoot(root, name, base, platform),
        name,
        root,
        status: wholeRemembered.status,
        wholeRootDenied: true,
        checkedAt: new Date(wholeRemembered.checkedAt).toISOString(),
        expiresAt: new Date(wholeRemembered.expiresAt).toISOString(),
        ...(wholeRemembered.detail === undefined ? {} : { detail: wholeRemembered.detail }),
      });
    }
    return finalize(storage, rootRecords, wholeRemembered);
  }

  const initialSkip = new Set<string>(active.keys());
  const runOnce = async (skip: ReadonlySet<string>, timeoutMs?: number): Promise<StorageLookResult> => {
    const skipList = [...skip].sort();
    const request: StorageLookRequest = { home: base, env: storageEnv, platform, ...(skipList.length > 0 ? { skipRoots: skipList } : {}) };
    if (platform !== "darwin") {
      const roots: ProtectedRootWalk[] = [];
      const here = protectedStorageHere(base, env, platform, line => process.stderr.write(`${line}\n`), undefined, () => {}, {
        skipRoots: skip,
        onRoot: entry => roots.push(entry),
      });
      return { kind: "done", storage: { names: here.names, denies: here.denies }, unfinished: here.unfinished, roots };
    }
    if (timeoutMs !== undefined && look === lookInChild) {
      return lookInChildWithLimit(request, timeoutMs);
    }
    const key = JSON.stringify(request);
    let pending = inFlight.get(key);
    if (pending === undefined) {
      pending = look(request).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return pending;
  };

  const completedByRoot = new Map<string, ProtectedRootWalk>();
  const extraNames = new Set<string>();
  const extraDenies = new Set<string>();
  const addWalks = (walks: readonly ProtectedRootWalk[] | undefined): void => {
    for (const entry of walks ?? []) {
      completedByRoot.set(entry.root, entry);
      extraNames.add(entry.name);
      for (const deny of entry.denies) extraDenies.add(deny);
    }
  };

  const recordDone = (done: Extract<StorageLookResult, { kind: "done" }>): void => {
    addWalks(done.roots);
    for (const name of done.storage.names) extraNames.add(name);
    for (const deny of done.storage.denies) extraDenies.add(deny);
    const rootByPath = new Map<string, ProtectedRootWalk>();
    for (const entry of done.roots ?? []) {
      rootByPath.set(entry.root, entry);
      rootByPath.set(entry.name, entry);
      if (entry.status === "unfinished" || entry.status === "unreadable") {
        rememberRootOutcome(holderKey, entry.root, entry.status, nowMs, rememberMs, entry.detail);
      }
    }
    for (const unfinishedRoot of done.unfinished) {
      if (rootByPath.has(unfinishedRoot)) continue;
      rememberRootOutcome(holderKey, unfinishedRoot, "unfinished", nowMs, rememberMs);
    }
  };

  const answer = await runOnce(initialSkip);
  let wholeWalkEntry: RememberedRoot | null = null;

  if (answer.kind === "timed-out" && answer.at !== null) {
    addWalks(answer.completed);
    rememberRootOutcome(holderKey, answer.at, "timed-out", nowMs, rememberMs, "timed out");
    extraDenies.add(answer.at);
    extraDenies.add(storagePath(answer.at, base, platform).path);
    // With the real child helper, finish walking the remaining roots past the hung one so healthy apps still get
    // full outward-link protection (bounded to MAX_FOLLOWUP_PASSES so a launch never stalls).
    if (look === lookInChild) {
      for (let pass = 0; pass < MAX_FOLLOWUP_PASSES; pass++) {
        const memNow = activeMemoryFor(holderKey, nowMs);
        const nextSkip = new Set<string>([...initialSkip, ...memNow.keys(), ...completedByRoot.keys()]);
        const next = await runOnce(nextSkip, STORAGE_FOLLOWUP_LOOK_MS);
        if (next.kind === "done") {
          recordDone(next);
          break;
        }
        if (next.kind === "timed-out" && next.at !== null) {
          addWalks(next.completed);
          rememberRootOutcome(holderKey, next.at, "timed-out", nowMs, rememberMs, "timed out");
          extraDenies.add(next.at);
          extraDenies.add(storagePath(next.at, base, platform).path);
          if (nextSkip.has(next.at)) break;
        } else {
          addWalks(next.completed);
          break;
        }
      }
    }
  } else if (answer.kind === "timed-out" || answer.kind === "failed") {
    addWalks(answer.completed);
    const status = answer.kind === "timed-out" ? "timed-out" : "failed";
    const detail = answer.kind === "failed" ? answer.detail : "timed out";
    rememberRootOutcome(holderKey, "*", status, nowMs, rememberMs, detail);
    wholeWalkEntry = activeMemoryFor(holderKey, nowMs).get("*") ?? null;
  } else {
    recordDone(answer);
  }

  // Ensure every root (by name and realpath) and every discovered outward link is denied.
  const storage = buildWholeRootStorage(base, env, platform, extraNames, extraDenies);
  const currentMem = activeMemoryFor(holderKey, nowMs);
  const stateByRoot = new Map<string, ProtectedRootState>();

  for (const entry of completedByRoot.values()) {
    if (entry.status === "absent") continue;
    const remembered = currentMem.get(entry.root) ?? currentMem.get(entry.name);
    if (entry.status === "skipped" && remembered !== undefined) {
      stateByRoot.set(entry.root, {
        app: appOfRoot(entry.root, entry.name, base, platform),
        name: entry.name,
        root: entry.root,
        status: remembered.status,
        wholeRootDenied: true,
        checkedAt: new Date(remembered.checkedAt).toISOString(),
        expiresAt: new Date(remembered.expiresAt).toISOString(),
        ...(remembered.detail === undefined ? {} : { detail: remembered.detail }),
      });
    } else if (entry.status === "unfinished" || entry.status === "unreadable") {
      stateByRoot.set(entry.root, {
        app: appOfRoot(entry.root, entry.name, base, platform),
        name: entry.name,
        root: entry.root,
        status: entry.status,
        wholeRootDenied: true,
        checkedAt: now.toISOString(),
        expiresAt: new Date(nowMs + rememberMs).toISOString(),
        ...(entry.detail === undefined ? {} : { detail: entry.detail }),
      });
    } else if (entry.status === "bounded") {
      stateByRoot.set(entry.root, {
        app: appOfRoot(entry.root, entry.name, base, platform),
        name: entry.name,
        root: entry.root,
        status: "bounded",
        wholeRootDenied: true,
        checkedAt: now.toISOString(),
        expiresAt: null,
        ...(entry.detail === undefined ? {} : { detail: entry.detail }),
      });
    } else if (entry.status === "walked") {
      stateByRoot.set(entry.root, {
        app: appOfRoot(entry.root, entry.name, base, platform),
        name: entry.name,
        root: entry.root,
        status: "walked",
        wholeRootDenied: false,
        checkedAt: now.toISOString(),
        expiresAt: null,
      });
    }
  }

  for (const [key, remembered] of currentMem) {
    if (key === "*" || stateByRoot.has(remembered.root)) continue;
    const matchedName = storage.names.find(n => n === remembered.root || storagePath(n, base, platform).path === remembered.root) ?? remembered.root;
    stateByRoot.set(remembered.root, {
      app: appOfRoot(remembered.root, matchedName, base, platform),
      name: matchedName,
      root: remembered.root,
      status: remembered.status,
      wholeRootDenied: true,
      checkedAt: new Date(remembered.checkedAt).toISOString(),
      expiresAt: new Date(remembered.expiresAt).toISOString(),
      ...(remembered.detail === undefined ? {} : { detail: remembered.detail }),
    });
  }

  if (wholeWalkEntry !== null) {
    for (const name of storage.names) {
      const { path: root, private: hidden, error } = storagePath(name, base, platform);
      if (hidden || error) continue;
      try { lstatSync(root); } catch { continue; }
      if (stateByRoot.has(root)) continue;
      stateByRoot.set(root, {
        app: appOfRoot(root, name, base, platform),
        name,
        root,
        status: wholeWalkEntry.status,
        wholeRootDenied: true,
        checkedAt: new Date(wholeWalkEntry.checkedAt).toISOString(),
        expiresAt: new Date(wholeWalkEntry.expiresAt).toISOString(),
        ...(wholeWalkEntry.detail === undefined ? {} : { detail: wholeWalkEntry.detail }),
      });
    }
  }

  return finalize(storage, [...stateByRoot.values()], wholeWalkEntry);
}

/** Where the check's child script is: beside this module once built, else the built copy (a run from source). */
export function storageLookScript(): string {
  const beside = fileURLToPath(new URL("./protected-storage-look.js", import.meta.url));
  return existsSync(beside) ? beside : fileURLToPath(new URL("../dist/protected-storage-look.js", import.meta.url));
}

const VALID_WALK_STATUS: ReadonlySet<string> = new Set(["walked", "bounded", "absent", "unreadable", "unfinished", "skipped"]);

/** Parse per-root `root\t<json>` progress lines written by `protected-storage-look.ts`. */
function parseRootLines(stdout: string): ProtectedRootWalk[] {
  const roots: ProtectedRootWalk[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("root\t")) continue;
    try {
      const value = JSON.parse(line.slice(5)) as Record<string, unknown>;
      if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
      const name = value["name"], root = value["root"], status = value["status"], denies = value["denies"];
      if (typeof name !== "string" || !isAbsolute(name) || typeof root !== "string" || !isAbsolute(root)) continue;
      if (typeof status !== "string" || !VALID_WALK_STATUS.has(status)) continue;
      if (!Array.isArray(denies) || !denies.every(one => typeof one === "string" && isAbsolute(one))) continue;
      roots.push({
        name,
        root,
        status: status as ProtectedRootWalk["status"],
        denies: denies as string[],
        ...(typeof value["detail"] === "string" ? { detail: value["detail"] } : {}),
      });
    } catch { /* ignore malformed progress line */ }
  }
  return roots;
}

async function lookInChildWithLimit(request: StorageLookRequest, limitMs: number): Promise<StorageLookResult> {
  const ran = await spawnLook(process.execPath, [storageLookScript(), JSON.stringify(request), String(process.pid)], limitMs);
  const parsed = readLook(ran);
  const roots = parseRootLines(ran.stdout);
  if (parsed.kind === "done") return roots.length > 0 ? { ...parsed, roots } : parsed;
  return roots.length > 0 ? { ...parsed, completed: roots } : parsed;
}

/** The default check: node (or Electron as node) runs protected-storage-look.js, killed at STORAGE_LOOK_MS. */
async function lookInChild(request: StorageLookRequest): Promise<StorageLookResult> {
  return lookInChildWithLimit(request, STORAGE_LOOK_MS);
}

/** A finished child's lines as the check's answer: `at\t<root>` before each walk, `done\t<answer>` once at the end. */
export function readLook(ran: SpawnedLook): StorageLookResult {
  const lines = ran.stdout.split("\n");
  const last = [...lines].reverse().find(line => line.startsWith("at\t"));
  const at = last === undefined ? null : (() => { try { const root = JSON.parse(last.slice(3)) as unknown; return typeof root === "string" && isAbsolute(root) ? root : null; } catch { return null; } })();
  if (ran.outcome === "timed-out") return { kind: "timed-out", at };
  if (ran.outcome === "failed") return { kind: "failed", detail: ran.detail };
  const done = lines.find(line => line.startsWith("done\t"));
  if (done === undefined) return { kind: "failed", detail: "the check gave no answer" };
  try {
    const value = JSON.parse(done.slice(5)) as Record<string, unknown>;
    const paths = (one: unknown): string[] | null => Array.isArray(one) && one.every(path => typeof path === "string" && isAbsolute(path)) ? one as string[] : null;
    const names = paths(value["names"]), denies = paths(value["denies"]), unfinished = paths(value["unfinished"]);
    if (names === null || denies === null || unfinished === null) return { kind: "failed", detail: "the check's answer can't be read" };
    return { kind: "done", storage: { names, denies }, unfinished };
  } catch { return { kind: "failed", detail: "the check's answer can't be read" }; }
}

/** How a child ran: everything it wrote, and whether it finished, ran out of time (killed) or failed some other way. */
export type SpawnedLook = { stdout: string; outcome: "done" | "timed-out" | "failed"; detail: string };

/** Run a child without waiting on this thread: its output, bounded, and how it ended. Killed at `limitMs`. */
export function spawnLook(command: string, args: readonly string[], limitMs: number): Promise<SpawnedLook> {
  return new Promise(settle => {
    let child: ReturnType<typeof spawn>;
    const grouped = process.platform !== "win32";
    try {
      child = spawn(command, [...args], {
        detached: grouped, stdio: ["ignore", "pipe", "ignore"],
        env: withoutLeadTokenEnv({ ...process.env, ELECTRON_RUN_AS_NODE: "1" }),
      });
    } catch (error) { settle({ stdout: "", outcome: "failed", detail: error instanceof Error ? error.message : String(error) }); return; }

    let stdout = "", exited = false, settled = false;
    let stopped: Pick<SpawnedLook, "outcome" | "detail"> | undefined;
    // detached creates a private process group on POSIX. Keep the child, pipe and timer referenced. The exit
    // hook also covers an explicit process.exit during shutdown, which would otherwise leave this group behind.
    const killGroup = () => {
      if (grouped && child.pid !== undefined && child.pid > 1) {
        try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* try the direct child */ }
      }
      if (!exited) try { child.kill("SIGKILL"); } catch { /* already gone */ }
    };
    const finish = (outcome: SpawnedLook["outcome"], detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off("exit", killGroup);
      settle({ stdout, outcome, detail });
    };
    const stop = (outcome: SpawnedLook["outcome"], detail: string) => {
      if (settled || stopped !== undefined) return;
      stopped = { outcome, detail };
      clearTimeout(timer);
      killGroup();
      // Wait for Node to reap the child, but never for a descendant holding the pipe to send EOF.
      child.stdout?.destroy();
      if (exited) finish(outcome, detail);
    };
    process.once("exit", killGroup);
    const timer = setTimeout(() => stop("timed-out", ""), limitMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length + chunk.length > LOOK_OUTPUT_MAX) stop("failed", "the check said too much");
      else if (stopped === undefined) stdout += chunk;
    });
    child.once("error", error => {
      if (child.pid === undefined) finish("failed", error.message);
      else stop("failed", error.message);
    });
    child.once("exit", () => {
      exited = true;
      if (stopped !== undefined) finish(stopped.outcome, stopped.detail);
    });
    child.once("close", (code, signal) => {
      if (stopped !== undefined) finish(stopped.outcome, stopped.detail);
      else if (code === 0 && signal === null) finish("done", "");
      else finish("failed", signal === null ? `the check exited with ${code}` : `the check was stopped (${signal})`);
    });
  });
}
