/**
 * A Direct Chat's own provider folder (docs/every-agent-plan.md step 3, the fix round after Codex's review): Codex,
 * OpenRouter (Codex on the OpenRouter key) and Pi chats keep their sign-in copy and their sessions in a folder of the
 * chat's own under Toolroll's state, never in the person's `~/.codex` or `~/.pi`, so their turns can run inside the
 * fence (which denies those) and still resume their session from turn to turn.
 *
 * - Where: `<state>/direct-chat/homes/<thread>/<codex|openrouter|pi>`, inside the Direct Chat folder every chat's fence
 *   denies; a chat's fence gives back its own folder only (fence.ts planDirectChatFence `home`), as it does its clone.
 * - What: written by Toolroll right before each turn, while no agent of that chat runs: Codex's sign-in (the exact bytes
 *   of the person's `auth.json`, checked again where the agent will read them: direct-host.ts), nothing for OpenRouter
 *   (its key rides the turn's environment), and for Pi the one sign-in its model uses, from the pin its billing was read
 *   from (chat-spend.ts directChatPiPin). Nothing else of the person's configuration. A renewed Pi sign-in is carried
 *   back by the turn after its processes are gone (chat-turn.ts, pi-build.ts carryBackPiRenewal).
 * - Each write goes into the folder only as the real folder Toolroll made (never through a link the agent left), the
 *   old entry removed first and the new one made exclusively, so nothing the agent planted there redirects it.
 * - Only its sessions carry from one turn to the next: before each turn everything else the agent (or its CLI) left
 *   there goes (a config.toml naming servers or another provider, Pi's settings or instructions, a link), so nothing a
 *   turn writes there is loaded by the next one but the conversation it resumes.
 */
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PI_BUILD_ENV, piHomeFiles, type PiCredentialSnapshot } from "../pi-build.js";
import { signInBytes } from "../provider-home.js";
import type { DirectChatProvider } from "./providers.js";

export type ChatHomeKind = "codex" | "openrouter" | "pi";

/** The provider folder a chat's agent keeps of its own, or null for one that keeps none here. */
export const chatHomeKindOf = (provider: DirectChatProvider): ChatHomeKind | null =>
  provider === "codex" || provider === "openrouter" || provider === "pi" ? provider : null;

const homesRoot = (stateRoot: string) => join(stateRoot, "direct-chat", "homes");

/** A chat's folder of provider homes (its thread id is Toolroll's own: 32 hex). */
export const chatHomesOf = (stateRoot: string, threadId: string): string => join(homesRoot(stateRoot), threadId);

/** A folder at `path` as Toolroll made it: a real folder (never a link) whose real path is where it was asked for. */
function realFolder(path: string, expected: string): boolean {
  try { const held = lstatSync(path); return held.isDirectory() && !held.isSymbolicLink() && realpathSync(path) === expected; } catch { return false; }
}

/**
 * A chat's provider folder, made if it isn't there (0700). `created`: this chat had no provider folders before, so a
 * session it saved earlier lives in the person's own folder, out of this one's reach.
 */
export function ensureChatHome(stateRoot: string, threadId: string, kind: ChatHomeKind): { dir: string; created: boolean } {
  if (!/^[0-9a-f]{32}$/.test(threadId)) throw new Error("not a chat id");
  const root = homesRoot(stateRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(root), chat = join(realRoot, threadId), dir = join(chat, kind);
  let created = false;
  try { mkdirSync(chat, { mode: 0o700 }); created = true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!realFolder(chat, chat) || !realFolder(dir, dir)) throw new Error("the chat's provider folder isn't the one Toolroll made");
  return { dir, created };
}

/** Everything in a chat's provider folder but its sessions (a real folder, never a link), removed before a turn. */
function pruneHome(dir: string): void {
  const expected = resolve(dir);
  if (!realFolder(dir, expected)) throw new Error("the chat's provider folder isn't the one Toolroll made");
  for (const name of readdirSync(expected)) {
    const path = join(expected, name);
    if (name === "sessions" && realFolder(path, path)) continue;
    rmSync(path, { recursive: true, force: true });
  }
}

/** One file of a chat's provider folder, written (or removed, for null) only into the real folder Toolroll made. */
function writeHomeFile(dir: string, name: string, bytes: string | Buffer | null): void {
  const expected = resolve(dir);
  if (!realFolder(dir, expected)) throw new Error("the chat's provider folder isn't the one Toolroll made");
  const path = join(expected, name);
  // A link, a folder or a file the agent left there goes first; the new file is made exclusively (never followed).
  rmSync(path, { recursive: true, force: true });
  if (bytes !== null) writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
}

/**
 * A Codex chat's folder before its turn: the person's Codex sign-in as it is now (`auth.json`, read as a plain file from
 * `source`, their Codex home), or none for OpenRouter, whose key rides the turn's environment. A sessions folder of its
 * own (kept from earlier turns). Returns the bytes written (null: none), which the caller checks again as the agent will read them.
 */
export function seedCodexHome(dir: string, source: string | null): Buffer | null {
  pruneHome(dir);
  const auth = source === null ? null : signInBytes(join(source, "auth.json"));
  writeHomeFile(dir, "auth.json", auth);
  try { mkdirSync(join(dir, "sessions"), { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return auth;
}

/** A Pi chat's folder before its turn: exactly the sign-in its pin read (and its provider's model settings), or why not. */
export function seedPiHome(dir: string, snapshot: PiCredentialSnapshot): string | null {
  const files = piHomeFiles(snapshot);
  if ("problem" in files) return files.problem;
  pruneHome(dir);
  writeHomeFile(dir, "auth.json", files.auth);
  writeHomeFile(dir, "models.json", files.models);
  return null;
}

/** What a chat's agent is told about its own folder: Codex's home, or Pi's agent folder (and Pi's quiet start). */
export function chatHomeEnv(kind: ChatHomeKind, dir: string): Record<string, string> {
  return kind === "pi" ? { PI_CODING_AGENT_DIR: dir, ...PI_BUILD_ENV } : { CODEX_HOME: dir };
}
