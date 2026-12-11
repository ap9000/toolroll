/**
 * Grok Bot principal & private credential file (`toolroll grok connect|disconnect|status`).
 *
 * A person proves themselves behind their password (`toolroll grok connect`), and Toolroll mints a scoped,
 * revocable `gb_` credential in the shared `credential` table (kind 'grok') for principal "Grok Bot via <person>".
 * The secret is written only to a private 0600 file inside `.toolroll-secrets/` (which every agent fence already
 * denies whole) and is never printed to stdout, stderr, or JSON.
 *
 * When invoked with `--as grok` or `TOOLROLL_AS=grok`, the CLI reads that file, proves it against the store,
 * and confines execution strictly to the closed allowlist below (READ, FILE into Inbox/queued, STEER/SEND BACK
 * attributed to "Grok Bot via <person>"). Approvals, acceptance, closing findings, releases, settings/sandbox/network
 * changes, terminal starts, spending, and secret reads are refused at both this boundary and the inner authority layer.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseGrokToken } from "./api-tokens.js";
import { ensureSecretsDir, secretsDirOf, UntrustedSecretsFolder } from "./login-secrets.js";
import { envValue } from "./names.js";
import { withTaskAlias } from "./task-aliases.js";

/** File name inside `.toolroll-secrets/` beside the database. */
export const GROK_TOKEN_FILE_NAME = "grok-token";
const GROK_TOKEN_MAX_BYTES = 512;

export const GROK_ACTOR_NAME = "Grok Bot";
export const grokActorLabel = (owner: string): string => `${GROK_ACTOR_NAME} via ${owner}`;

export const GROK_SCOPE_SUMMARY = Object.freeze({
  read: ["status", "needs", "brief", "task list", "task show", "task review", "roadmap schema", "roadmap list", "roadmap show", "spend", "release status", "grok status"] as const,
  file: ["task add", "roadmap add"] as const,
  steer: ["task steer", "task revise"] as const,
  forbidden: [
    "approve",
    "accept",
    "complete",
    "merge",
    "land",
    "close-findings",
    "release",
    "settings",
    "sandbox",
    "network",
    "terminals",
    "spend-money",
    "secrets",
  ] as const,
});

/** Closed allowlist of command invocations Grok Bot may run. Everything else is refused fail-closed. */
export const GROK_ALLOWED_INVOCATIONS: ReadonlySet<string> = new Set([
  ...GROK_SCOPE_SUMMARY.read,
  ...GROK_SCOPE_SUMMARY.file,
  ...GROK_SCOPE_SUMMARY.steer,
]);

/** Top-level CLI verbs that may even reach the Grok command boundary (every other top-level verb is refused up front). */
export const GROK_ALLOWED_ROOTS: ReadonlySet<string> = new Set([
  "status",
  "needs",
  "brief",
  "task",
  "roadmap",
  "spend",
  "release",
  "grok",
]);

/** Where the Grok Bot token file lives for `databaseFile` (`<stateDir>/.toolroll-secrets/grok-token`). */
export function grokTokenFilePath(databaseFile: string): string | null {
  if (databaseFile === ":memory:") return null;
  return join(secretsDirOf(dirname(databaseFile)), GROK_TOKEN_FILE_NAME);
}

const fsyncFolder = (folder: string): void => {
  let fd: number | null = null;
  try {
    fd = openSync(folder, fsConstants.O_RDONLY);
    fsyncSync(fd);
  } catch {
    // Some filesystems refuse directory fsync; the file's own fsync stands.
  } finally {
    if (fd !== null) closeSync(fd);
  }
};

/**
 * Atomically write `token` to `<stateDir>/.toolroll-secrets/grok-token` with mode 0600,
 * refusing symlinks on both the directory and the file. Never logs or returns the secret.
 */
export function writeGrokTokenFile(databaseFile: string, token: string): string {
  if (databaseFile === ":memory:") throw new Error("Grok Bot credentials require a database file on disk.");
  if (parseGrokToken(token) === null) throw new Error("Refusing to write a malformed Grok Bot credential.");
  const stateDir = dirname(databaseFile);
  const folder = ensureSecretsDir(stateDir);
  const target = join(folder, GROK_TOKEN_FILE_NAME);
  try {
    const existing = lstatSync(target);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new UntrustedSecretsFolder("Grok Bot credential path is not a regular file; refusing to overwrite it.");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temp = join(folder, `.${GROK_TOKEN_FILE_NAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = openSync(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, `${token}\n`, undefined, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32") chmodSync(temp, 0o600);
    renameSync(temp, target);
    fsyncFolder(folder);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* already gone */ }
    throw error;
  }
  return join(secretsDirOf(stateDir), GROK_TOKEN_FILE_NAME);
}

export type ReadGrokTokenResult =
  | { ok: true; token: string; path: string }
  | { ok: false; reason: "missing" | "insecure-permissions" | "invalid-file" | "invalid-token"; message: string; path: string | null };

/**
 * Read and verify `<stateDir>/.toolroll-secrets/grok-token`:
 * - parent folder must be a real, owner-only (0700), symlink-free `.toolroll-secrets` folder
 * - file must be opened with `O_NOFOLLOW | O_NONBLOCK`, be a regular file owned by this user,
 *   have mode 0600 (no group or other permissions), and contain a valid `gb_` credential.
 */
export function readGrokTokenFile(databaseFile: string): ReadGrokTokenResult {
  const path = grokTokenFilePath(databaseFile);
  if (path === null) {
    return { ok: false, reason: "missing", message: "Grok Bot is not connected for an in-memory database.", path: null };
  }
  const stateDir = dirname(databaseFile);
  let dirReal: string;
  try {
    dirReal = realpathSync(stateDir);
  } catch {
    return { ok: false, reason: "missing", message: "Grok Bot is not connected. Run `toolroll grok connect` first.", path };
  }
  const folder = join(dirReal, ".toolroll-secrets");
  let folderStat;
  try {
    folderStat = lstatSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, reason: "missing", message: "Grok Bot is not connected. Run `toolroll grok connect` first.", path };
    }
    return { ok: false, reason: "invalid-file", message: "Could not inspect the Grok Bot credential folder.", path };
  }
  if (
    !folderStat.isDirectory()
    || folderStat.isSymbolicLink()
    || (process.platform !== "win32" && (folderStat.mode & 0o077) !== 0)
    || (process.getuid !== undefined && folderStat.uid !== process.getuid())
    || realpathSync(folder) !== resolve(folder)
  ) {
    return { ok: false, reason: "insecure-permissions", message: "The credential folder is not private (expected mode 0700, no symlinks). Run `toolroll grok connect` to recreate it.", path };
  }

  const target = join(folder, GROK_TOKEN_FILE_NAME);
  let fd: number | null = null;
  try {
    fd = openSync(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, reason: "invalid-file", message: "The Grok Bot credential file is not a regular file.", path };
    }
    if (process.getuid !== undefined && stat.uid !== process.getuid()) {
      return { ok: false, reason: "insecure-permissions", message: "The Grok Bot credential file is not owned by this user.", path };
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      return { ok: false, reason: "insecure-permissions", message: "The Grok Bot credential file permissions are too open; expected mode 0600.", path };
    }
    if (stat.size > GROK_TOKEN_MAX_BYTES) {
      return { ok: false, reason: "invalid-file", message: "The Grok Bot credential file is unexpectedly large.", path };
    }
    const raw = readFileSync(fd, "utf8").trim();
    if (parseGrokToken(raw) === null) {
      return { ok: false, reason: "invalid-token", message: "The Grok Bot credential file does not hold a valid credential. Re-run `toolroll grok connect`.", path };
    }
    return { ok: true, token: raw, path };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { ok: false, reason: "missing", message: "Grok Bot is not connected. Run `toolroll grok connect` first.", path };
    }
    if (code === "ELOOP") {
      return { ok: false, reason: "invalid-file", message: "The Grok Bot credential file must be a regular private file, not a symlink.", path };
    }
    return { ok: false, reason: "invalid-file", message: "Could not read the Grok Bot credential file.", path };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Safely remove `<stateDir>/.toolroll-secrets/grok-token` if it is a real regular file under a trusted folder. */
export function removeGrokTokenFile(databaseFile: string): boolean {
  const path = grokTokenFilePath(databaseFile);
  if (path === null) return false;
  const stateDir = dirname(databaseFile);
  let dirReal: string;
  try { dirReal = realpathSync(stateDir); } catch { return false; }
  const folder = join(dirReal, ".toolroll-secrets");
  try {
    const folderStat = lstatSync(folder);
    if (!folderStat.isDirectory() || folderStat.isSymbolicLink()) return false;
    if (process.getuid !== undefined && folderStat.uid !== process.getuid()) return false;
    const target = join(folder, GROK_TOKEN_FILE_NAME);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (process.getuid !== undefined && stat.uid !== process.getuid()) return false;
    unlinkSync(target);
    fsyncFolder(folder);
    return true;
  } catch {
    return false;
  }
}

/** Non-secret file inspection for `toolroll grok status`. */
export function inspectGrokTokenFile(databaseFile: string): { path: string | null; present: boolean; mode: string | null; valid: boolean; problem: string | null } {
  const path = grokTokenFilePath(databaseFile);
  if (path === null) return { path: null, present: false, mode: null, valid: false, problem: "in-memory database" };
  let mode: string | null = null;
  let present = false;
  try {
    const stat = lstatSync(path);
    present = true;
    mode = stat.isSymbolicLink() ? "symlink" : `0${(stat.mode & 0o777).toString(8).padStart(3, "0")}`;
  } catch {
    present = false;
  }
  const read = readGrokTokenFile(databaseFile);
  return { path, present, mode, valid: read.ok, problem: read.ok ? null : read.message };
}

export type GrokRequestState =
  | { requested: false }
  | { requested: true; conflict?: string };

/** Extract any explicit `--as <val>` / `--as=<val>` from raw CLI argv before `--`. */
export function explicitAsFromArgv(argv: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") break;
    if (arg === "--as") {
      if (i + 1 < argv.length) found = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--as=")) {
      found = arg.slice("--as=".length);
    }
  }
  return found;
}

/** Whether raw argv or `TOOLROLL_AS` selects Grok Bot mode. Also catches `TOOLROLL_AS=grok` + `--as <other>` escalation. */
export function grokRequestedFromArgv(argv: readonly string[], env: Record<string, string | undefined> = process.env): GrokRequestState {
  const envAs = envValue(env, "AS")?.trim();
  const flagAs = explicitAsFromArgv(argv)?.trim();
  if (envAs === "grok") {
    if (flagAs !== undefined && flagAs !== "grok") {
      return { requested: true, conflict: "TOOLROLL_AS=grok is active; --as cannot switch to another account." };
    }
    return { requested: true };
  }
  if (flagAs === "grok") return { requested: true };
  return { requested: false };
}

/** Same check over already-parsed `operate.ts` flags. */
export function grokRequestedFromFlags(flags: ReadonlyMap<string, string | true>, env: Record<string, string | undefined> = process.env): GrokRequestState {
  const envAs = envValue(env, "AS")?.trim();
  const rawFlag = flags.get("as");
  const flagAs = typeof rawFlag === "string" ? rawFlag.trim() : undefined;
  if (envAs === "grok") {
    if (flagAs !== undefined && flagAs !== "grok") {
      return { requested: true, conflict: "TOOLROLL_AS=grok is active; --as cannot switch to another account." };
    }
    return { requested: true };
  }
  if (flagAs === "grok") return { requested: true };
  return { requested: false };
}

/** Map an operate command + positionals to its canonical Grok invocation key (after task aliases). */
export function grokInvocationOf(command: string, positional: readonly string[]): string {
  const normalized = command === "task" ? withTaskAlias(["task", ...positional]).slice(1) : positional;
  const sub = normalized[0];
  if (command === "task" || command === "roadmap" || command === "grok" || command === "release") {
    if (command === "roadmap" && sub === undefined) return "roadmap list";
    return sub === undefined ? command : `${command} ${sub}`;
  }
  return command;
}

const GROK_FORBIDDEN_CREDENTIAL_FLAGS: ReadonlySet<string> = new Set(["token", "token-file", "token-env", "password", "password-stdin", "key-file", "credentials"]);

/**
 * Check whether Grok Bot is allowed to run `(command, positional, flags)`.
 * Enforces the closed allowlist AND refuses credential smuggling or spend/safety-weakening flags.
 */
export function checkGrokPolicy(
  command: string,
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
): { ok: true; invocation: string } | { ok: false; reason: string; message: string } {
  for (const name of flags.keys()) {
    if (GROK_FORBIDDEN_CREDENTIAL_FLAGS.has(name)) {
      return { ok: false, reason: "grok-forbidden", message: `Grok Bot authenticates only from its private credential file; --${name} is not allowed.` };
    }
  }
  const invocation = grokInvocationOf(command, positional);
  if (!GROK_ALLOWED_INVOCATIONS.has(invocation)) {
    return {
      ok: false,
      reason: "grok-forbidden",
      message: `Grok Bot cannot run \`toolroll ${invocation}\`. Approvals, acceptance, closing findings, releases, settings, terminals, spending, and secrets require a person.`,
    };
  }
  if (invocation === "spend" && flags.has("live")) {
    return { ok: false, reason: "grok-forbidden", message: "Grok Bot can only read saved spend summaries; --live is not allowed." };
  }
  if (invocation === "task add") {
    for (const forbidden of ["backend", "checks", "replaces", "builder", "reviewer"] as const) {
      if (flags.has(forbidden)) {
        return { ok: false, reason: "grok-forbidden", message: `Grok Bot cannot pass --${forbidden} when filing tasks.` };
      }
    }
  }
  if (invocation === "task steer" && flags.has("now")) {
    return { ok: false, reason: "grok-forbidden", message: "Grok Bot can leave steering notes, not pause running builds (--now)." };
  }
  if (invocation === "task review" && !flags.has("brief")) {
    // Both --brief and run-id reads are read-only, so allow read-only `task review`.
    return { ok: true, invocation };
  }
  return { ok: true, invocation };
}
