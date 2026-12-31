/**
 * A review send-back resumes the same agent session (Alex, 2026-12-07; decision 71, carry-session). An automatic review
 * that finds a HIGH files an ordinary revision task (build-review.ts sendBack), which builds on its own branch in a new
 * folder. Rebuilding a 20–47 file change from scratch in a fresh session is why review rounds multiplied, so when the
 * revision runs on the same provider as its source build and that build's session still exists, the builder resumes
 * it there: Toolroll (outside the sandbox, before the spawn) carries the session's saved file into the place the new
 * folder's agent reads it from, and the HIGH findings arrive as the revision's brief. Anything that stops a resume
 * starts fresh and says why on the task. Revisions a person asked for, and repair drafts, never come here.
 */
import { requireAnswers } from "./asked-first.js";
import { createdInSave, makeSaveFolder } from "./save-files.js";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { isAcpProvider } from "./acp-agents.js";
import { claudeProjectFolder, codexSessionsFolder, grantFolder, piSessionsFolder } from "./agent-fence.js";
import { PI_SESSION_NAME, withCodexSessionsLock } from "./provider-home.js";
import {
  bindHandBackResume,
  bindPersonRevisionResume,
  bindRepairResume,
  bindSendBackResume,
  BUILDER_SESSION_ID,
  clearUnstartedResume,
  lostBuilder,
  RELIABLE_RESTART_RESUME_PROVIDERS,
  runAcpCapabilities,
  supportsCrossWorktreeResume,
  type Run,
  type Store,
} from "./store.js";

/** The note a send-back revision carries when it builds in a fresh session. */
export function freshSessionNote(reason: string): string {
  return `This send-back started a fresh session: ${reason}.`;
}

/** What a send-back revision's attempt may resume, or why it can't; null when the task isn't a send-back revision. */
export type SendBackResume = { sourceRun: Run; sessionId: string } | { refused: string };

/** A session id Toolroll will put in a file name: UUIDs, Pi/ACP ids, nothing path-shaped. */
const SESSION_ID = BUILDER_SESSION_ID;

/** The build run an automatic review sent back as this task, or null when no review did. */
function sendBackSourceRun(store: Store, taskId: string): number | null {
  const row = store.handle.prepare("SELECT run FROM build_review WHERE sent_back_as = ? ORDER BY run DESC LIMIT 1").get(taskId);
  return row === undefined ? null : Number(row["run"]);
}

/**
 * Whether this send-back revision's attempt may resume its source build's session. Null for every task an automatic
 * review didn't send back (a person's revision, a repair draft, a first build).
 */
export function sendBackResumeOf(store: Store, taskRef: number, provider: string, runId: number): SendBackResume | null {
  const taskId = store.externalIdFor(taskRef);
  if (taskId === null) return null;
  const reviewed = sendBackSourceRun(store, taskId);
  if (reviewed === null) return null;
  const lineage = store.revisionSourceOf(taskRef);
  const source = store.getRun(reviewed);
  if (lineage === null || lineage.sourceRun !== reviewed || source === null || source.role !== "builder") return { refused: "the earlier build couldn't be found" };
  if (source.provider !== provider) return { refused: `this revision runs on ${provider}, the earlier build ran on ${source.provider}` };
  if (!supportsCrossWorktreeResume(provider)) return { refused: `${provider} can't resume a session` };
  const sessionId = source.sessionId?.trim() ?? "";
  if (sessionId === "") return { refused: "the earlier build recorded no session" };
  if (!SESSION_ID.test(sessionId)) return { refused: "the earlier build's session id isn't one Toolroll can resume" };
  const tried = store.handle.prepare(
    "SELECT 1 AS hit FROM run r LEFT JOIN run_tool rt ON rt.run = r.id WHERE r.task_ref = ? AND r.role = 'builder' AND r.id <> ? AND (r.parent_run = ? OR json_extract(rt.tools_json, '$.resumeConsumedSource') = ?) LIMIT 1",
  ).get(taskRef, runId, reviewed, reviewed);
  if (tried !== undefined) return { refused: "resuming the earlier session was already tried once" };
  return { sourceRun: source, sessionId };
}

/** Claude's own folder: CLAUDE_CONFIG_DIR when set, else `<home>/.claude` (as invoke.ts reads it). */
function claudeConfigDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const set = env["CLAUDE_CONFIG_DIR"];
  return set !== undefined && set.trim() !== "" ? set : join(home, ".claude");
}

/** A working folder as Claude names it: its real path when it still exists, as recorded otherwise. */
function realOr(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** One regular file read without following a link, single-named, bounded; null when it isn't such a file. */
function plainFile(path: string, limit: number): Buffer | null {
  let fd: number;
  try { fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); } catch { return null; }
  try {
    const held = fstatSync(fd);
    if (!held.isFile() || held.nlink !== 1 || held.size > limit) return null;
    const bytes = Buffer.alloc(held.size);
    let read = 0;
    while (read < held.size) { const got = readSync(fd, bytes, read, held.size - read, read); if (got === 0) break; read += got; }
    return bytes.subarray(0, read);
  } catch { return null; } finally { closeSync(fd); }
}

/** Write `bytes` as a new file (never over one, never through a link, 0600). An identical file already there counts:
 * a carry that was made before a crash isn't refused on the retry. A reason when it can't. */
function writeNew(path: string, bytes: Buffer, limit: number): string | null {
  requireAnswers();
  let fd: number;
  try { fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "the session couldn't be copied into the new folder";
    const there = plainFile(path, limit);
    return there !== null && there.equals(bytes) ? null : "a different session file is already in the new folder";
  }
  try {
    createdInSave(path, fd);
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    return null;
  } catch { return "the session couldn't be copied into the new folder"; } finally { closeSync(fd); }
}

const TRANSCRIPT_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Claude keys its sessions by working folder (`<config>/projects/<folder name>/<session>.jsonl`), so `--resume` in the
 * revision's folder reads only that folder's transcripts. Copies the source build's transcript there: the source read
 * without following a link, the copy made new (never over another file), 0600. Refuses, with a reason, when either
 * folder is one Claude names by a shortened prefix (never a guess at its hashed name), the source is missing or isn't
 * a plain file, or the target folder isn't a real folder. Null when the transcript is in place.
 */
export function carryClaudeTranscript(configDir: string, fromCwd: string, toCwd: string, sessionId: string): string | null {
  if (!SESSION_ID.test(sessionId)) return "the earlier build's session id isn't one Toolroll can resume";
  // claudeProjectFolder names `<home>/.claude/projects/<slug>`; the slug alone is placed under the config folder.
  const folderOf = (cwd: string) => {
    const named = claudeProjectFolder("/", cwd);
    return { path: join(configDir, "projects", basename(named.path)), byPrefix: named.byPrefix };
  };
  const from = folderOf(realOr(fromCwd));
  const to = folderOf(realOr(toCwd));
  if (from.byPrefix || to.byPrefix) return "a checkout path is too long for Claude's session folder";
  const file = `${sessionId}.jsonl`;
  // The source folder only as the real folder it is (never a link, nor reached through one), then the file in it.
  const readIn = (folder: string): Buffer | null => {
    const held = grantFolder(folder, false);
    return held === null ? null : plainFile(join(held, file), TRANSCRIPT_MAX_BYTES);
  };
  let bytes = readIn(from.path);
  if (bytes === null && realOr(fromCwd) !== fromCwd) {
    const asRecorded = folderOf(fromCwd);
    if (!asRecorded.byPrefix) bytes = readIn(asRecorded.path);
  }
  if (bytes === null) return "the earlier session's transcript is gone";
  try { makeSaveFolder(to.path); } catch { requireAnswers(); /* checked below */ }
  const folder = grantFolder(to.path, false);
  if (folder === null) return "the new folder's Claude session folder isn't a real folder";
  return writeNew(join(folder, file), bytes, TRANSCRIPT_MAX_BYTES);
}

/** A file name Codex gives a saved session (`rollout-<time>-<session id>.jsonl`), or its date folders. */
const CODEX_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

/** The relative path of `<…>-<sessionId>.jsonl` under a kept Codex sessions folder (date folders, bounded), or null. */
function findCodexSession(root: string, sessionId: string): string | null {
  const suffix = `${sessionId}.jsonl`;
  const walk = (rel: string, depth: number): string | null => {
    if (depth > 4) return null;
    let names: string[];
    try { names = readdirSync(join(root, rel)).sort(); } catch { return null; }
    for (const name of names) {
      if (!CODEX_NAME.test(name)) continue;
      const path = join(rel, name);
      let held: import("node:fs").Stats;
      try { held = lstatSync(join(root, path)); } catch { continue; }
      if (held.isFile() && name.endsWith(suffix)) return path;
      if (held.isDirectory() && !held.isSymbolicLink()) { const found = walk(path, depth + 1); if (found !== null) return found; }
    }
    return null;
  };
  return walk("", 0);
}

/**
 * Codex and OpenRouter keep each task's sessions in a folder of Toolroll's own (invoke.ts keptCodexSessions, by task),
 * copied into every launch's private home: a revision or repair is a new task, so only the single authorized source
 * session file is copied from its task's kept folder into the child task's, under the kept folders' lock, after
 * transactional proof (no link followed, single hard link, a new file, 0600). Null when in place; a reason otherwise.
 */
export function carryCodexSession(store: Store, sourceTaskRef: number, revisionTaskRef: number, sessionId: string): string | null {
  if (!SESSION_ID.test(sessionId)) return "the earlier build's session id isn't one Toolroll can resume";
  let identity: { id: string; recoveryGeneration: string };
  try { identity = store.workspaceIdentity(); } catch { return "this workspace keeps no Codex sessions"; }
  const from = codexSessionsFolder(store.databaseFile(), identity, sourceTaskRef);
  const to = codexSessionsFolder(store.databaseFile(), identity, revisionTaskRef);
  if (from === null || to === null) return "this workspace keeps no Codex sessions";
  try {
    return withCodexSessionsLock(dirname(from), () => {
      let root: string;
      try { root = realpathSync(from); } catch { return "the earlier session's saved files are gone"; }
      if (root !== join(realpathSync(dirname(from)), basename(from))) return "the earlier session's saved files are gone";
      const rel = findCodexSession(root, sessionId);
      const bytes = rel === null ? null : plainFile(join(root, rel), TRANSCRIPT_MAX_BYTES);
      if (rel === null || bytes === null) return "the earlier session's saved files are gone";
      const target = grantFolder(to);
      if (target === null) return "the revision's Codex session folder isn't a real folder";
      const into = grantFolder(join(target, dirname(rel)));
      if (into === null || (into !== target && !into.startsWith(`${target}${sep}`))) return "the revision's Codex session folder isn't a real folder";
      return writeNew(join(into, basename(rel)), bytes, TRANSCRIPT_MAX_BYTES);
    });
  } catch {
    return "the Codex sessions folder was busy";
  }
}

/** First-line Pi session header check: returns its `id` when the line is a `{"type":"session","id":"…"}` record, else null. */
function piHeaderSessionId(bytes: Buffer): string | null {
  const nl = bytes.indexOf(0x0a);
  const first = (nl < 0 ? bytes : bytes.subarray(0, Math.min(nl, 8192))).toString("utf8").trim();
  if (!first.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(first) as Record<string, unknown>;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && parsed["type"] === "session" && typeof parsed["id"] === "string"
      ? parsed["id"].trim()
      : null;
  } catch {
    return null;
  }
}

/** Locate the ONE Pi session `.jsonl` file matching `sessionId` under a task's kept Pi sessions root (bounded). */
function findPiSession(root: string, sessionId: string): { rel: string; bytes: Buffer } | null {
  const exact = `${sessionId}.jsonl`;
  const under = `_${sessionId}.jsonl`;
  const dash = `-${sessionId}.jsonl`;
  const candidates: string[] = [];
  const walk = (rel: string, depth: number): void => {
    if (depth > 4 || candidates.length >= 500) return;
    let names: string[];
    try { names = readdirSync(join(root, rel)).sort(); } catch { return; }
    for (const name of names) {
      if (!PI_SESSION_NAME.test(name)) continue;
      const path = join(rel, name);
      let held: import("node:fs").Stats;
      try { held = lstatSync(join(root, path)); } catch { continue; }
      if (held.isFile() && name.endsWith(".jsonl")) {
        candidates.push(path);
        if (candidates.length >= 500) return;
      } else if (held.isDirectory() && !held.isSymbolicLink()) {
        walk(path, depth + 1);
      }
    }
  };
  walk("", 0);
  // First pass: filename matches `<sessionId>.jsonl`, `<…>_<sessionId>.jsonl`, or `<…>-<sessionId>.jsonl`.
  for (const rel of candidates) {
    const name = basename(rel);
    if (name !== exact && !name.endsWith(under) && !name.endsWith(dash)) continue;
    const bytes = plainFile(join(root, rel), TRANSCRIPT_MAX_BYTES);
    if (bytes === null) continue;
    const headerId = piHeaderSessionId(bytes);
    if (headerId !== null && headerId !== sessionId) continue;
    return { rel, bytes };
  }
  // Second pass: inspect regular `.jsonl` files for an exact `{"type":"session","id":sessionId}` header.
  for (const rel of candidates) {
    const bytes = plainFile(join(root, rel), TRANSCRIPT_MAX_BYTES);
    if (bytes === null) continue;
    if (piHeaderSessionId(bytes) === sessionId) return { rel, bytes };
  }
  return null;
}

/**
 * Pi keeps each task's sessions in its own task-scoped folder (invoke.ts keptPiSessions — never family-keyed, so
 * siblings cannot read one another's transcripts). Copies ONLY the single authorized predecessor session file from
 * `sourceTaskRef`'s kept folder into `targetTaskRef`'s, under the kept folders' lock, after transactional proof (no
 * link followed, single hard link, O_EXCL new file, 0600). Null when in place; a reason otherwise.
 */
export function carryPiSession(store: Store, sourceTaskRef: number, targetTaskRef: number, sessionId: string): string | null {
  if (!SESSION_ID.test(sessionId)) return "the earlier build's session id isn't one Toolroll can resume";
  let identity: { id: string; recoveryGeneration: string };
  try { identity = store.workspaceIdentity(); } catch { return "this workspace keeps no Pi sessions"; }
  const from = piSessionsFolder(store.databaseFile(), identity, sourceTaskRef);
  const to = piSessionsFolder(store.databaseFile(), identity, targetTaskRef);
  if (from === null || to === null) return "this workspace keeps no Pi sessions";
  try {
    return withCodexSessionsLock(dirname(from), () => {
      let root: string;
      try { root = realpathSync(from); } catch { return "the earlier session's saved files are gone"; }
      if (root !== join(realpathSync(dirname(from)), basename(from))) return "the earlier session's saved files are gone";
      const found = findPiSession(root, sessionId);
      if (found === null) return "the earlier session's saved files are gone";
      const target = grantFolder(to);
      if (target === null) return "the revision's Pi session folder isn't a real folder";
      const into = grantFolder(join(target, dirname(found.rel)));
      if (into === null || (into !== target && !into.startsWith(`${target}${sep}`))) return "the revision's Pi session folder isn't a real folder";
      return writeNew(join(into, basename(found.rel)), found.bytes, TRANSCRIPT_MAX_BYTES);
    });
  } catch {
    return "the Pi sessions folder was busy";
  }
}

/** Copy the single authorized predecessor session file for cross-worktree resume (after transactional proof). */
function carryBuilderSessionFile(
  store: Store,
  args: {
    provider: string;
    sourceTaskRef: number;
    targetTaskRef: number;
    sourceWorktree: string | null;
    targetWorktree: string;
    sessionId: string;
    claudeHome?: string;
  },
): string | null {
  if (args.provider === "claude") {
    if (args.sourceWorktree === null) return "the earlier build's folder isn't recorded";
    return carryClaudeTranscript(claudeConfigDir(args.claudeHome ?? homedir()), args.sourceWorktree, args.targetWorktree, args.sessionId);
  }
  if (args.provider === "codex" || args.provider === "openrouter") {
    return carryCodexSession(store, args.sourceTaskRef, args.targetTaskRef, args.sessionId);
  }
  if (args.provider === "pi") {
    return carryPiSession(store, args.sourceTaskRef, args.targetTaskRef, args.sessionId);
  }
  return `${args.provider} can't resume a session`;
}

export type BuilderResumeCause = "park" | "hand-back" | "repair" | "send-back" | "person-revision";

export type BuilderResumeSelection =
  | {
      kind: "resumed";
      cause: BuilderResumeCause;
      sourceRun: Run;
      sessionId: string;
      folderNote: string;
    }
  | {
      kind: "cold";
      repairTranscriptFallbackRun: number | null;
      note: string | null;
    };

function newCheckoutNote(worktree: string, branch: string, fromWorktree: string | null, briefWhat: string): string {
  return `This session now continues in a new checkout, ${worktree}, on branch ${branch}. Work only there; the earlier folder${fromWorktree === null ? "" : ` (${fromWorktree})`} is no longer yours to change. The brief below carries ${briefWhat}.\n\n`;
}

/**
 * Shared builder resume selector (plan-v2 §2.5): deduplicates the five resume gates (park, hand-back, repair draft,
 * automatic review send-back, and same-scope person revision) behind cause-specific transactional proofs. Every
 * cross-worktree file carry runs ONLY AFTER transactional proof, and any carry failure rolls back the unstarted
 * binding via `clearUnstartedResume` so the attempt starts fresh cleanly.
 */
export function selectBuilderResume(args: SelectBuilderResumeArgs): BuilderResumeSelection {
  // A lost attempt holds the newest conversation, so it's tried before older parks and revision sources.
  const lost = resumeLostBuilder(args);
  if (lost !== null && typeof lost !== "string") return lost;
  const other = selectOtherResume(args);
  if (lost === null || other.kind === "resumed" || other.note !== null) return other;
  return { ...other, note: `Using a fresh session because ${lost}.` };
}

type SelectBuilderResumeArgs = {
  store: Store;
  taskId: string;
  taskRef: number;
  runId: number;
  provider: string;
  branch: string;
  worktree: string;
  baseRevision: string;
  scopeDigest: string;
  profileDigest: string;
  answersCount: number;
  recoveredDraftRun?: number | undefined;
  claudeHome?: string;
};

/** Continue the conversation of an attempt Toolroll lost (a restart, a crash, a lapsed claim): the resume, why it can't
 * be resumed, or null when nothing was lost. Binding proves the same facts again under the write lock. */
function resumeLostBuilder(args: SelectBuilderResumeArgs): BuilderResumeSelection | string | null {
  const { store, taskId, taskRef, runId, provider, branch, worktree, baseRevision, scopeDigest, profileDigest, recoveredDraftRun } = args;
  const lost = lostBuilder(store, taskRef, runId);
  if (lost === null) return null;
  if (lost === "tried") return "the last attempt to resume failed";
  if (store.getScope(taskId)?.computerUse) return "computer use needs a new session";
  if (lost.provider !== provider) return "the agent changed";
  if (!RELIABLE_RESTART_RESUME_PROVIDERS.has(provider)) return "this agent cannot safely resume after a restart";
  if (!lost.sessionId || !SESSION_ID.test(lost.sessionId)) return "the previous run saved no usable session ID";
  if (lost.branch !== branch || lost.worktree !== worktree || lost.baseRevision !== baseRevision ||
      (recoveredDraftRun !== undefined && lost.id !== recoveredDraftRun)) return "the checkout changed";
  if (lost.scopeDigest !== scopeDigest || lost.profileDigest !== profileDigest) return "the task or build settings changed";
  if (!bindHandBackResume(store, runId, lost.id, lost.sessionId).ok) return "the previous session is no longer available";
  return { kind: "resumed", cause: "hand-back", sourceRun: lost, sessionId: lost.sessionId, folderNote: "" };
}

/** Every other conversation an attempt may continue: an answered park, a failed-check repair, a send-back, a revision. */
function selectOtherResume(args: SelectBuilderResumeArgs): BuilderResumeSelection {
  const { store, taskId, taskRef, runId, provider, branch, worktree, baseRevision, scopeDigest, profileDigest, answersCount, claudeHome } = args;

  // Decide before copying a single session file or recording a resume.
  if (store.getScope(taskId)?.computerUse) return { kind: "cold", repairTranscriptFallbackRun: null, note: null };

  // ACP sessions have no isolated copy: every repair attempt must start fresh (session/new) carrying the source
  // build's transcript and handoff, never resuming a persistent ACP session (including parked retries).
  const repairChain = store.repairChainForDraft(taskId);
  if (isAcpProvider(provider) && repairChain !== null) {
    const repairSource = store.revisionSourceOf(taskRef);
    let repairTranscriptFallbackRun: number | null = null;
    if (repairSource !== null && repairSource.sourceRun === repairChain.sourceRun) {
      const sourceRun = store.getRun(repairChain.sourceRun);
      if (sourceRun !== null && sourceRun.role === "builder" && sourceRun.provider === provider) {
        const sourceRepo = store.handle.prepare("SELECT repo FROM task_ref WHERE id = ?").get(sourceRun.taskRef) as { repo: string | null } | undefined;
        const attemptRepo = store.handle.prepare("SELECT repo FROM task_ref WHERE id = ?").get(taskRef) as { repo: string | null } | undefined;
        if (sourceRepo?.repo != null && sourceRepo.repo === attemptRepo?.repo) {
          repairTranscriptFallbackRun = sourceRun.id;
        }
      }
    }
    return { kind: "cold", repairTranscriptFallbackRun, note: null };
  }

  // 1. Warm park resume (same task, same branch, same base, same scope/profile, answers attached, one try per park).
  if (answersCount > 0) {
    const candidate = store.resumeCandidate(taskRef, provider, branch);
    if (
      candidate !== null &&
      !candidate.tried &&
      candidate.run.sessionId !== null &&
      SESSION_ID.test(candidate.run.sessionId) &&
      candidate.run.baseRevision === baseRevision &&
      candidate.run.scopeDigest === scopeDigest &&
      candidate.run.profileDigest === profileDigest &&
      (!isAcpProvider(provider) || runAcpCapabilities(store, candidate.run.id)?.loadSession !== false)
    ) {
      const bound = store.bindWarmResume(runId, candidate.run.id, candidate.run.sessionId);
      if (bound.ok) {
        return { kind: "resumed", cause: "park", sourceRun: candidate.run, sessionId: candidate.run.sessionId, folderNote: "" };
      }
    }
  }

  // 3. Failed-check repair draft resume (isolated-copy providers only).
  if (repairChain !== null) {
    const repairSource = store.revisionSourceOf(taskRef);
    if (repairSource !== null && repairSource.sourceRun === repairChain.sourceRun) {
      const sourceRun = store.getRun(repairChain.sourceRun);
      const sid = sourceRun?.sessionId?.trim() ?? "";
      if (sourceRun !== null && sourceRun.role === "builder" && sourceRun.provider === provider && sid !== "" && SESSION_ID.test(sid) && supportsCrossWorktreeResume(provider)) {
        const bound = bindRepairResume(store, runId, sourceRun.id, sid);
        if (bound.ok) {
          const carryProblem = carryBuilderSessionFile(store, {
            provider,
            sourceTaskRef: sourceRun.taskRef,
            targetTaskRef: taskRef,
            sourceWorktree: sourceRun.worktree,
            targetWorktree: worktree,
            sessionId: sid,
            ...(claudeHome === undefined ? {} : { claudeHome }),
          });
          if (carryProblem === null) {
            const folderNote = sourceRun.worktree === worktree
              ? ""
              : newCheckoutNote(worktree, branch, sourceRun.worktree, "the failed checks to fix");
            return { kind: "resumed", cause: "repair", sourceRun, sessionId: sid, folderNote };
          }
          clearUnstartedResume(store, runId);
          return { kind: "cold", repairTranscriptFallbackRun: null, note: `This repair started a fresh session: ${carryProblem}.` };
        }
      }
    }
    return { kind: "cold", repairTranscriptFallbackRun: null, note: null };
  }

  // 4. Automatic review send-back revision resume (isolated-copy providers only: Claude, Codex, OpenRouter, Pi — never ACP or Gemini).
  const sendBack = sendBackResumeOf(store, taskRef, provider, runId);
  if (sendBack !== null) {
    if ("refused" in sendBack) {
      return { kind: "cold", repairTranscriptFallbackRun: null, note: freshSessionNote(sendBack.refused) };
    }
    if (isAcpProvider(provider) && runAcpCapabilities(store, sendBack.sourceRun.id)?.loadSession === false) {
      return { kind: "cold", repairTranscriptFallbackRun: null, note: freshSessionNote("this agent does not support resuming sessions") };
    }
    // Transactional proof BEFORE copying any session file into this task's folder.
    const bound = bindSendBackResume(store, runId, sendBack.sourceRun.id, sendBack.sessionId);
    if (!bound.ok) {
      const why = bound.problem.includes("profile")
        ? "the build settings changed"
        : bound.problem.includes("scope")
          ? "the task's scope changed"
          : "the earlier session couldn't be bound to this attempt";
      return { kind: "cold", repairTranscriptFallbackRun: null, note: freshSessionNote(why) };
    }
    const carryProblem = carryBuilderSessionFile(store, {
      provider,
      sourceTaskRef: sendBack.sourceRun.taskRef,
      targetTaskRef: taskRef,
      sourceWorktree: sendBack.sourceRun.worktree,
      targetWorktree: worktree,
      sessionId: sendBack.sessionId,
      ...(claudeHome === undefined ? {} : { claudeHome }),
    });
    if (carryProblem !== null) {
      clearUnstartedResume(store, runId);
      return { kind: "cold", repairTranscriptFallbackRun: null, note: freshSessionNote(carryProblem) };
    }
    return {
      kind: "resumed",
      cause: "send-back",
      sourceRun: sendBack.sourceRun,
      sessionId: sendBack.sessionId,
      folderNote: newCheckoutNote(worktree, branch, sendBack.sourceRun.worktree, "the review's findings to fix"),
    };
  }

  // 5. Person-requested revision resume (direct parent, same repo, unchanged scope/profile, one try).
  const lineage = store.revisionSourceOf(taskRef);
  if (lineage !== null && supportsCrossWorktreeResume(provider)) {
    const sourceRun = store.getRun(lineage.sourceRun);
    const sid = sourceRun?.sessionId?.trim() ?? "";
    if (
      sourceRun !== null &&
      sourceRun.role === "builder" &&
      sourceRun.provider === provider &&
      sid !== "" &&
      SESSION_ID.test(sid) &&
      (!isAcpProvider(provider) || runAcpCapabilities(store, sourceRun.id)?.loadSession !== false)
    ) {
      const bound = bindPersonRevisionResume(store, runId, sourceRun.id, sid);
      if (bound.ok) {
        const carryProblem = carryBuilderSessionFile(store, {
          provider,
          sourceTaskRef: sourceRun.taskRef,
          targetTaskRef: taskRef,
          sourceWorktree: sourceRun.worktree,
          targetWorktree: worktree,
          sessionId: sid,
          ...(claudeHome === undefined ? {} : { claudeHome }),
        });
        if (carryProblem === null) {
          return {
            kind: "resumed",
            cause: "person-revision",
            sourceRun,
            sessionId: sid,
            folderNote: newCheckoutNote(worktree, branch, sourceRun.worktree, "the requested revision"),
          };
        }
        clearUnstartedResume(store, runId);
      }
    }
  }

  return { kind: "cold", repairTranscriptFallbackRun: null, note: null };
}

/** One send-back revision build in the measurement. */
type SendBackRevisionMeasure = { taskId: string; run: number; sourceRun: number; startedAt: string; finishedAt: string; ms: number; session: "resumed" | "new" };

/** The measurement: review rounds per task family and the build time of each send-back revision, by session kind. */
export type SendBackMeasures = {
  since: string; until: string;
  families: { root: string; sendBacks: number }[];
  revisions: SendBackRevisionMeasure[];
  summary: Record<"resumed" | "new", { builds: number; medianMs: number | null; meanMs: number | null }>;
  meanSendBacksPerFamily: number | null;
};

/** The minimum a measurement reads: a read-only SQLite handle (the script opens the database with readOnly). */
export type MeasureDatabase = { handle: { prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] } } };

/**
 * Read-only, from the store alone: within [since, until), every automatic send-back (build_review rows that sent a
 * build back, by when the review finished), counted per task family (the root a revision chain grows from), and every
 * finished builder run on a send-back revision task (by when it started), with its time from start to finish and
 * whether it resumed the source build's session (its parent run is that build) or started a new one.
 */
export function sendBackMeasures(db: MeasureDatabase, range: { since: Date; until: Date }): SendBackMeasures {
  const since = range.since.toISOString(), until = range.until.toISOString();
  const rootOf = (taskId: string): string => {
    let at = taskId;
    const seen = new Set([at]);
    for (let depth = 0; depth < 64; depth++) {
      const row = db.handle.prepare("SELECT revision_of FROM task_ref WHERE external_id = ? AND revision_of IS NOT NULL LIMIT 1").all(at)[0];
      const parent = row === undefined ? null : String(row["revision_of"]);
      if (parent === null || seen.has(parent)) break;
      seen.add(parent);
      at = parent;
    }
    return at;
  };
  const rounds = new Map<string, number>();
  for (const row of db.handle.prepare("SELECT sent_back_as FROM build_review WHERE sent_back_as IS NOT NULL AND finished_at >= ? AND finished_at < ? ORDER BY finished_at, run").all(since, until)) {
    const root = rootOf(String(row["sent_back_as"]));
    rounds.set(root, (rounds.get(root) ?? 0) + 1);
  }
  const revisions: SendBackRevisionMeasure[] = db.handle.prepare(`SELECT b.sent_back_as AS task_id, b.run AS source_run, r.id, r.parent_run, r.started_at, r.finished_at
      FROM build_review b JOIN task_ref t ON t.external_id = b.sent_back_as JOIN run r ON r.task_ref = t.id AND r.role = 'builder'
      WHERE b.sent_back_as IS NOT NULL AND r.finished_at IS NOT NULL AND r.started_at >= ? AND r.started_at < ?
      ORDER BY r.started_at, r.id`).all(since, until).map(row => {
    const startedAt = String(row["started_at"]), finishedAt = String(row["finished_at"]);
    return {
      taskId: String(row["task_id"]), run: Number(row["id"]), sourceRun: Number(row["source_run"]), startedAt, finishedAt,
      ms: Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)),
      session: row["parent_run"] !== null && Number(row["parent_run"]) === Number(row["source_run"]) ? "resumed" as const : "new" as const,
    };
  });
  const stats = (kind: "resumed" | "new") => {
    const times = revisions.filter(one => one.session === kind).map(one => one.ms).sort((a, b) => a - b);
    if (times.length === 0) return { builds: 0, medianMs: null, meanMs: null };
    const mid = Math.floor(times.length / 2);
    return { builds: times.length, medianMs: times.length % 2 === 1 ? times[mid]! : Math.round((times[mid - 1]! + times[mid]!) / 2), meanMs: Math.round(times.reduce((n, one) => n + one, 0) / times.length) };
  };
  const families = [...rounds].map(([root, sendBacks]) => ({ root, sendBacks })).sort((a, b) => b.sendBacks - a.sendBacks || a.root.localeCompare(b.root));
  return {
    since, until, families, revisions,
    summary: { resumed: stats("resumed"), new: stats("new") },
    meanSendBacksPerFamily: families.length === 0 ? null : Math.round((families.reduce((n, one) => n + one.sendBacks, 0) / families.length) * 100) / 100,
  };
}
