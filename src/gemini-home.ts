import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import type { ToolLaunchArgs } from "./project-tools.js";
import { provenFile } from "./provider-home.js";
import { ensurePrivateStateFolder } from "./runner-process.js";
import type { Store } from "./store.js";

// Use the same fenced launch folder even when there are no MCP servers.
export function geminiLaunch(tools: ToolLaunchArgs): ToolLaunchArgs {
  if (tools.privateDir !== undefined) return tools;
  const privateDir = mkdtempSync(join(tmpdir(), "so-tools-"));
  return { ...tools, privateDir, cleanup: () => {
    try { tools.cleanup(); } finally { rmSync(privateDir, { recursive: true, force: true }); }
  } };
}

export type GeminiHome = { dir: string; marker: string | null; session: string | null; keepTo: string | null };

function records(store: Store, root: string): string {
  const { id, recoveryGeneration } = store.workspaceIdentity();
  const tag = createHash("sha256").update(JSON.stringify([store.databaseFile(), id, recoveryGeneration])).digest("hex");
  return join(root, "gemini-" + tag);
}

// Only Toolroll can write these names, under the already fenced run-hosts root. No deletion target comes from
// a launch's contents. Keep an unsettled run (including a live host adopted by another worker) indefinitely.
export async function pruneGeminiHomes(store: Store, root: string, now: Date): Promise<void> {
  // Cleanup is best effort. prepareGeminiHome independently verifies both roots before any new launch.
  try { await pruneRecords(store, root, now); } catch { /* Retry an unavailable store or folder next time. */ }
}

async function pruneRecords(store: Store, root: string, now: Date): Promise<void> {
  const state = records(store, root);
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  ensurePrivateStateFolder(root, "run host");
  if (!lstatSync(state, { throwIfNoEntry: false })) return;
  ensurePrivateStateFolder(state, "Gemini");
  // External backends have no local task state. Keep their chat between turns of a live claim.
  const closedTask = store.handle.prepare(`SELECT r.backend FROM task_ref r LEFT JOIN task t ON r.backend='built-in' AND r.external_id=t.id
    WHERE r.id=? AND (t.id IS NULL OR t.state IN ('done','cancelled','expired'))
    AND NOT EXISTS (SELECT 1 FROM run WHERE task_ref=r.id AND finished_at IS NULL)`);
  for (const name of await readdir(state)) try {
    const chat = /^chat-(\d+)-[a-f0-9]{64}$/.exec(name);
    if (chat) {
      const ref = Number(chat[1]);
      const task = closedTask.get(ref);
      if (task && (task.backend === "built-in" || !store.hasLiveClaim(ref, now))) await rm(join(state, name), { recursive: true, force: true });
      continue;
    }
    const match = /^(\d+)-(so-tools-[a-zA-Z0-9]{6})-(\d+)-(\d+)$/.exec(name);
    if (!match) continue;
    const id = Number(match[1]);
    const run = store.getRun(id);
    if (run?.provider !== "gemini" || run.outcome === null || store.openRunProcessCount(id, now) !== 0) continue;
    const path = join(realpathSync(tmpdir()), match[2]!);
    const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    if (stat) {
      if (!stat.isDirectory() || String(stat.dev) !== match[3] || String(stat.ino) !== match[4]) continue;
      await rm(path, { recursive: true, force: true });
    }
    rmSync(join(state, name), { force: true });
  } catch { /* Keep the failed marker for retry and continue with the other folders. */ }
}

// 0.57 treats GEMINI_CLI_HOME as the parent of .gemini. Leave HOME, the workspace and the system MCP layer alone.
export function prepareGeminiHome(store: Store, root: string | null, runId: number, dir: string, session: string | null, resume: boolean): GeminiHome {
  const result: GeminiHome = { dir, marker: null, session, keepTo: null };
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || realpathSync(dir) !== dir || (stat.mode & 0o077n) !== 0n
    || (process.getuid && stat.uid !== BigInt(process.getuid()))) throw Error("Invalid launch folder");
  if (root !== null) {
    const state = records(store, root);
    ensurePrivateStateFolder(root, "run host");
    ensurePrivateStateFolder(state, "Gemini");
    if (dirname(dir) !== realpathSync(tmpdir()) || !/^so-tools-[a-zA-Z0-9]{6}$/.test(basename(dir))) throw Error("Invalid launch path");
    if (session !== null) {
      const task = store.getRun(runId)!.taskRef;
      result.keepTo = join(state, "chat-" + task + "-" + createHash("sha256").update(session).digest("hex"));
    }
    result.marker = join(state, [runId, basename(dir), stat.dev, stat.ino].join("-"));
    writeFileSync(result.marker, "", { mode: 0o600, flag: "wx" });
  }
  try {
    mkdirSync(join(dir, ".gemini"), { mode: 0o700 });
    if (resume && result.keepTo !== null) transferChat(result, true);
    return result;
  } catch (error) {
    if (result.marker) rmSync(result.marker, { force: true });
    throw error;
  }
}

// Never copy through a link, lift a read deny, or write a refreshed credential back into another session.
export function seedGeminiSignIn(dir: string, home: string, cached: boolean, denied: readonly string[]): void {
  const source = join(realpathSync(home), ".gemini");
  const folder = lstatSync(source, { throwIfNoEntry: false });
  if (!folder) return;
  if (!folder.isDirectory()) throw Error("Invalid Gemini folder");
  const files = ["settings.json", ".env", "policy_integrity.json", ...(cached ? ["oauth_creds.json", "google_accounts.json"] : [])];
  // Keep user policy rules in force alongside the unchanged system and project policy layers.
  const policies = join(source, "policies");
  const policyDir = lstatSync(policies, { throwIfNoEntry: false });
  if (policyDir) {
    if (!policyDir.isDirectory()) throw Error("Invalid Gemini policies");
    mkdirSync(join(dir, ".gemini", "policies"), { mode: 0o700 });
    for (const name of readdirSync(policies)) if (name.endsWith(".toml")) files.push(join("policies", name));
  }
  for (const name of files) {
    const file = join(source, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    const lower = file.toLowerCase();
    if (denied.some(path => lower === path.toLowerCase() || lower.startsWith(path.toLowerCase() + sep))) throw Error("Gemini file denied");
    const bytes = provenFile(source, file, 1024 * 1024);
    if (bytes === null) throw Error("Invalid Gemini file");
    writeFileSync(join(dir, ".gemini", name), bytes, { flag: "wx", mode: stat.mode & 0o600 });
  }
}

// Only the recorded session's top-level chat can follow a repair. Never carry the tmp tree (it includes bin/),
// projects.json, settings, or a credential. The archive is private to the task and recovery generation.
function transferChat(home: GeminiHome, restore: boolean): void {
  if (home.keepTo === null || home.session === null) return;
  const temp = join(home.dir, ".gemini", "tmp");
  const source = restore ? home.keepTo : temp;
  if (!lstatSync(source, { throwIfNoEntry: false })?.isDirectory() || realpathSync(source) !== source) return;
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const slug = entry.name;
    if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]+$/.test(slug) || slug === "bin") continue;
    const chats = join(source, slug, "chats");
    if (!lstatSync(chats, { throwIfNoEntry: false })?.isDirectory() || realpathSync(chats) !== chats) continue;
    for (const name of readdirSync(chats)) {
      if (!/^session-[\dT-]+-[a-zA-Z0-9_-]+\.jsonl$/.test(name) || !name.endsWith("-" + home.session.slice(0, 8) + ".jsonl")) continue;
      const bytes = provenFile(chats, join(chats, name), 16 * 1024 * 1024);
      if (!bytes || bytes.indexOf(10) < 0) continue;
      try {
        if (JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString("utf8"))?.sessionId !== home.session) continue;
      } catch { continue; }
      const to = join(restore ? temp : home.keepTo, slug, "chats");
      mkdirSync(to, { recursive: true, mode: 0o700 });
      const staging = join(to, randomUUID());
      writeFileSync(staging, bytes, { mode: 0o600, flag: "wx" });
      renameSync(staging, join(to, name));
      return;
    }
  }
}

export function keepGeminiChat(home: GeminiHome): void {
  try { transferChat(home, false); } catch { /* An unproven or damaged session cannot be carried. */ }
}
