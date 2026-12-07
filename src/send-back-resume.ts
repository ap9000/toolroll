/**
 * A review send-back resumes the same agent session (Alex, 2026-12-07; decision 71, carry-session). An automatic review
 * that finds a HIGH files an ordinary revision task (build-review.ts sendBack), which builds on its own branch in a new
 * folder. Rebuilding a 20–47 file change from scratch in a fresh session is why review rounds multiplied, so when the
 * revision runs on the same provider as its source build and that build's session still exists, the builder resumes
 * it there: Toolroll (outside the sandbox, before the spawn) carries the session's saved file into the place the new
 * folder's agent reads it from, and the HIGH findings arrive as the revision's brief. Anything that stops a resume
 * starts fresh and says why on the task. Revisions a person asked for, and repair drafts, never come here.
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { claudeProjectFolder, codexSessionsFolder, grantFolder } from "./agent-fence.js";
import { withCodexSessionsLock } from "./provider-home.js";
import { RELIABLE_RESTART_RESUME_PROVIDERS, type Run, type Store } from "./store.js";

/** The note a send-back revision carries when it builds in a fresh session. */
export function freshSessionNote(reason: string): string {
  return `This send-back started a fresh session: ${reason}.`;
}

/** What a send-back revision's attempt may resume, or why it can't; null when the task isn't a send-back revision. */
export type SendBackResume = { sourceRun: Run; sessionId: string } | { refused: string };

/** A session id Toolroll will put in a file name: what Claude and Codex mint (UUIDs), nothing path-shaped. */
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/** The build run an automatic review sent back as this task, or null when no review did. */
export function sendBackSourceRun(store: Store, taskId: string): number | null {
  const row = store.handle.prepare("SELECT run FROM build_review WHERE sent_back_as = ? ORDER BY run DESC LIMIT 1").get(taskId);
  return row === undefined ? null : Number(row["run"]);
}

/**
 * Whether this send-back revision's attempt may resume its source build's session. Null for every task an automatic
 * review didn't send back (a person's revision, a repair draft, a first build): nothing about them changes.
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
  if (!RELIABLE_RESTART_RESUME_PROVIDERS.has(provider)) return { refused: `${provider} can't resume a session` };
  const sessionId = source.sessionId?.trim() ?? "";
  if (sessionId === "") return { refused: "the earlier build recorded no session" };
  if (!SESSION_ID.test(sessionId)) return { refused: "the earlier build's session id isn't one Toolroll can resume" };
  const tried = store.handle.prepare("SELECT 1 AS hit FROM run WHERE task_ref = ? AND parent_run = ? AND role = 'builder' AND id <> ? LIMIT 1").get(taskRef, reviewed, runId);
  if (tried !== undefined) return { refused: "resuming the earlier session was already tried once" };
  return { sourceRun: source, sessionId };
}

/** Claude's own folder: CLAUDE_CONFIG_DIR when set, else `<home>/.claude` (as invoke.ts reads it). */
export function claudeConfigDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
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
  let fd: number;
  try { fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "the session couldn't be copied into the new folder";
    const there = plainFile(path, limit);
    return there !== null && there.equals(bytes) ? null : "a different session file is already in the new folder";
  }
  try {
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
  try { mkdirSync(dirname(to.path), { recursive: true, mode: 0o700 }); } catch { /* checked below */ }
  const folder = grantFolder(to.path);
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
 * Codex keeps each task's sessions in a folder of Toolroll's own (invoke.ts keptCodexSessions, by task), copied into
 * every launch's private home: a revision is a new task, so the source build's saved session is copied from its
 * task's kept folder into the revision's, under the kept folders' lock, the same way (no link followed, a new file,
 * 0600). Null when it is in place; a reason when it can't be.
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
      if (into === null || !into.startsWith(target)) return "the revision's Codex session folder isn't a real folder";
      return writeNew(join(into, basename(rel)), bytes, TRANSCRIPT_MAX_BYTES);
    });
  } catch {
    return "the Codex sessions folder was busy";
  }
}

/** One send-back revision build in the measurement. */
export type SendBackRevisionMeasure = { taskId: string; run: number; sourceRun: number; startedAt: string; finishedAt: string; ms: number; session: "resumed" | "new" };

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
