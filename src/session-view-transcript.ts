/**
 * Live Claude JSONL transcript follower for Direct Chat session views.
 *
 * Follows `<configDir>/projects/<slug>/<sessionId>.jsonl` safely (refusing
 * symlinks, hardlinks, FIFOs, and path traversal on every open), survives
 * partial lines, file rotation/truncation, compacted or resumed sessions, and
 * Toolroll restarts, deduplicates strictly by line `uuid` (backed by both
 * persisted cursor state and SQLite unique constraints with zero DB schema
 * changes), redacts secrets on every stored field, and maps entries into the
 * exact `direct_chat_turn`, `direct_chat_tool`, and `direct_chat_thread` rows
 * a Direct Chat already shows.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { claudeProjectFolder } from "./agent-fence.js";
import {
  defaultContextWindowFor,
  emptyUsage,
  parseUsageJson,
  sanitizeDisplay,
  sanitizeLine,
  type DirectChatToolStatus,
  type DirectChatUsage,
} from "./agent-thread/providers.js";
import { threadUsage } from "./agent-thread/thread-usage.js";
import { HIDDEN_LINE } from "./live-records.js";
import type { SessionViewPendingPrompt } from "./contracts/session-view.js";
import { ANSWER_IN_TERMINAL_WORDS } from "./session-view-pty.js";
import type { Store } from "./store.js";

export const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_SEEN_UUIDS = 20_000;
const MAX_ASSISTANT_CHARS = 2_000_000;

const INTERRUPTED_NOTE_RE = /^\[Request interrupted by user(?: for tool use)?\]$/;
const INTERNAL_USER_WRAPPER_RE = /^\s*<(?:local-command-caveat|command-name|command-message|command-args|local-command-stdout|system-reminder)\b/i;

/** Additional variable-length provider token prefixes redacted on top of Toolroll's standard secret scanner. */
const EXTRA_TRANSCRIPT_SECRET_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,})\b/;

function redactTranscriptDisplay(text: string): string {
  return sanitizeDisplay(text)
    .split("\n")
    .map(line => (EXTRA_TRANSCRIPT_SECRET_RE.test(line) ? HIDDEN_LINE : line))
    .join("\n");
}

function redactTranscriptLine(line: string): string {
  const cleaned = sanitizeLine(line);
  return EXTRA_TRANSCRIPT_SECRET_RE.test(cleaned) ? HIDDEN_LINE : cleaned;
}

export type TranscriptOpenResult =
  | { ok: true; fd: number; filePath: string; dev: number; ino: number; size: number }
  | { ok: false; reason: "missing" | "unsafe"; detail: string };

/**
 * Verify a directory is a real directory owned safely with no user-owned
 * symlinks at the folder itself or along its path (system root-owned aliases
 * like /var -> /private/var or /tmp -> /private/tmp remain allowed).
 */
function verifyRealDir(dir: string): { ok: true; real: string } | { ok: false; detail: string } {
  if (!isAbsolute(dir)) return { ok: false, detail: "Folder path is not absolute." };
  const uid = process.getuid?.();
  try {
    const held = lstatSync(dir);
    if (held.isSymbolicLink()) return { ok: false, detail: `Refused symlinked folder: ${basename(dir)}.` };
    if (!held.isDirectory()) return { ok: false, detail: `Expected a directory: ${basename(dir)}.` };
    if (uid !== undefined && held.uid !== uid && held.uid !== 0) {
      return { ok: false, detail: `Folder ${basename(dir)} is owned by another user.` };
    }
    for (let up = dirname(resolve(dir)); up !== dirname(up); up = dirname(up)) {
      const st = lstatSync(up);
      if (st.isSymbolicLink() && (uid === undefined || st.uid === uid)) {
        return { ok: false, detail: `Refused user-owned symlink ancestor: ${basename(up)}.` };
      }
    }
    const real = realpathSync(dir);
    if (real !== join(realpathSync(dirname(dir)), basename(dir))) {
      return { ok: false, detail: `Folder ${basename(dir)} resolved through a link.` };
    }
    return { ok: true, real };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: false, detail: "missing" };
    }
    return { ok: false, detail: "Could not inspect transcript folder." };
  }
}

/**
 * Resolve Claude's project transcript directory `<configDir>/projects/<slug>`
 * for `realClone` without ever following a user-owned symlink.
 */
export function resolveClaudeProjectDir(
  configDir: string,
  realClone: string,
  sessionId?: string,
): { ok: true; projectDir: string } | { ok: false; reason: "missing" | "unsafe"; detail: string } {
  const cfg = verifyRealDir(configDir);
  if (!cfg.ok) return { ok: false, reason: cfg.detail === "missing" ? "missing" : "unsafe", detail: cfg.detail };
  const projectsDir = join(cfg.real, "projects");
  const proj = verifyRealDir(projectsDir);
  if (!proj.ok) return { ok: false, reason: proj.detail === "missing" ? "missing" : "unsafe", detail: proj.detail };

  const named = claudeProjectFolder("/", realClone);
  const slug = basename(named.path);
  if (!named.byPrefix) {
    const candidate = join(proj.real, slug);
    const checked = verifyRealDir(candidate);
    if (!checked.ok) return { ok: false, reason: checked.detail === "missing" ? "missing" : "unsafe", detail: checked.detail };
    return { ok: true, projectDir: checked.real };
  }

  // Long checkout path (>200 chars): Claude appends `-<hash>` to the 200-char prefix.
  let entries: string[];
  try {
    entries = readdirSync(proj.real);
  } catch {
    return { ok: false, reason: "missing", detail: "Could not list Claude projects folder." };
  }
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`^${escaped}-[a-z0-9]+$`);
  for (const name of entries) {
    if (!pattern.test(name)) continue;
    const candidate = join(proj.real, name);
    const checked = verifyRealDir(candidate);
    if (!checked.ok) continue;
    if (sessionId === undefined || !SAFE_SESSION_ID.test(sessionId)) {
      return { ok: true, projectDir: checked.real };
    }
    try {
      lstatSync(join(checked.real, `${sessionId}.jsonl`));
      return { ok: true, projectDir: checked.real };
    } catch {
      /* keep looking */
    }
  }
  return { ok: false, reason: "missing", detail: "Transcript folder not created yet." };
}

/**
 * Safely open `<configDir>/projects/<slug>/<sessionId>.jsonl`:
 * - validates sessionId (no path separators or traversal)
 * - verifies configDir, projects, and project slug folder are real non-symlink directories
 * - opens file with O_NOFOLLOW | O_NONBLOCK (refuses symlinks & FIFO hangs)
 * - verifies fstat is a regular file with nlink === 1 and owned by this user
 * - re-checks lstat after open to guard against TOCTOU swaps
 */
export function safeOpenTranscript(configDir: string, realClone: string, sessionId: string): TranscriptOpenResult {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    return { ok: false, reason: "unsafe", detail: "Invalid Claude session id." };
  }
  const resolved = resolveClaudeProjectDir(configDir, realClone, sessionId);
  if (!resolved.ok) return resolved;
  const filePath = join(resolved.projectDir, `${sessionId}.jsonl`);
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, reason: "missing", detail: "Transcript file not created yet." };
    if (code === "ELOOP" || code === "EMLINK") {
      return { ok: false, reason: "unsafe", detail: "Transcript file is a symbolic link and was refused." };
    }
    return { ok: false, reason: "unsafe", detail: `Transcript file could not be opened safely (${code ?? "error"}).` };
  }
  try {
    const held = fstatSync(fd);
    if (!held.isFile()) {
      closeSync(fd);
      return { ok: false, reason: "unsafe", detail: "Transcript path is not a regular file." };
    }
    if (held.nlink !== 1) {
      closeSync(fd);
      return { ok: false, reason: "unsafe", detail: "Transcript file is a hard link and was refused." };
    }
    const uid = process.getuid?.();
    if (uid !== undefined && held.uid !== uid) {
      closeSync(fd);
      return { ok: false, reason: "unsafe", detail: "Transcript file is owned by another user." };
    }
    const there = lstatSync(filePath);
    if (
      there.isSymbolicLink()
      || !there.isFile()
      || there.nlink !== 1
      || there.ino !== held.ino
      || there.dev !== held.dev
      || realpathSync(dirname(filePath)) !== resolved.projectDir
    ) {
      closeSync(fd);
      return { ok: false, reason: "unsafe", detail: "Transcript path changed while opening." };
    }
    return { ok: true, fd, filePath, dev: held.dev, ino: held.ino, size: held.size };
  } catch {
    try { closeSync(fd); } catch { /* already closed */ }
    return { ok: false, reason: "unsafe", detail: "Transcript path verification failed." };
  }
}

const HEAD_BYTES = 256;
/** The transcript's first bytes (up to HEAD_BYTES), as "<length>:<sha256>"; null for an empty file. */
function headOf(opened: { fd: number; size: number }): string | null {
  const length = Math.min(opened.size, HEAD_BYTES);
  if (length === 0) return null;
  const bytes = Buffer.alloc(length);
  const read = readSync(opened.fd, bytes, 0, length, 0);
  return `${read}:${createHash("sha256").update(bytes.subarray(0, read)).digest("hex")}`;
}
/** Whether the file's start no longer matches the bytes recorded at `head` (only its recorded length is compared, so a
 * file still growing past a short first read isn't mistaken for a new one). */
function replacedInPlace(opened: { fd: number; size: number }, head: string | null | undefined): boolean {
  if (head == null) return false;
  const length = Number(head.slice(0, head.indexOf(":")));
  if (!Number.isInteger(length) || length <= 0 || opened.size < length) return false;
  const bytes = Buffer.alloc(length);
  const read = readSync(opened.fd, bytes, 0, length, 0);
  return `${read}:${createHash("sha256").update(bytes.subarray(0, read)).digest("hex")}` !== head;
}

export type PersistedTranscriptState = {
  version: 1;
  threadId: string;
  sessionId: string;
  configDir: string;
  realClone: string;
  dev: number | null;
  ino: number | null;
  /** The file's first bytes when last read ("<length>:<sha256>"): a file replaced under the same inode number (Linux
   * reuses one at once) whose start changed is read again from the start; `seenUuids` keeps it from duplicating. */
  head?: string | null;
  byteOffset: number;
  seenUuids: string[];
  activeTurnId: string | null;
  activeAssistantMessageId: string | null;
  pendingToolUseIds: string[];
  pendingQuestionToolId: string | null;
};

export function transcriptStatePath(stateRoot: string, threadId: string): string {
  return join(stateRoot, "direct-chat", "session-views", `${threadId}.json`);
}

function readPersistedState(filePath: string): PersistedTranscriptState | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedTranscriptState> | null;
    if (!raw || raw.version !== 1 || typeof raw.threadId !== "string" || typeof raw.sessionId !== "string") return null;
    if (typeof raw.configDir !== "string" || typeof raw.realClone !== "string") return null;
    return {
      version: 1,
      threadId: raw.threadId,
      sessionId: raw.sessionId,
      configDir: raw.configDir,
      realClone: raw.realClone,
      dev: typeof raw.dev === "number" ? raw.dev : null,
      ino: typeof raw.ino === "number" ? raw.ino : null,
      head: typeof raw.head === "string" ? raw.head : null,
      byteOffset: typeof raw.byteOffset === "number" && raw.byteOffset >= 0 ? raw.byteOffset : 0,
      seenUuids: Array.isArray(raw.seenUuids) ? raw.seenUuids.filter((u): u is string => typeof u === "string") : [],
      activeTurnId: typeof raw.activeTurnId === "string" ? raw.activeTurnId : null,
      activeAssistantMessageId: typeof raw.activeAssistantMessageId === "string" ? raw.activeAssistantMessageId : null,
      pendingToolUseIds: Array.isArray(raw.pendingToolUseIds) ? raw.pendingToolUseIds.filter((x): x is string => typeof x === "string") : [],
      pendingQuestionToolId: typeof raw.pendingQuestionToolId === "string" ? raw.pendingQuestionToolId : null,
    };
  } catch {
    return null;
  }
}

function writePersistedState(filePath: string, state: PersistedTranscriptState): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, filePath);
}

const objOrNull = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const finiteNonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

function summarizeToolInput(input: Record<string, unknown> | null, homeDir = homedir()): string {
  if (!input) return "";
  for (const key of [
    "CommandLine", "command", "TargetFile", "AbsolutePath", "DirectoryPath", "SearchDirectory",
    "SearchPath", "Path", "file_path", "path", "Query", "Pattern", "pattern", "query", "Url", "url", "description", "question",
  ]) {
    const val = input[key];
    if (typeof val === "string" && val.trim() !== "") {
      let c = val.split(homeDir).join("~");
      if (c.startsWith("~/") || c.startsWith("/")) {
        const parts = c.split("/").filter(Boolean);
        if (parts.length > 3) c = parts.slice(-2).join("/");
      }
      return redactTranscriptLine(c.slice(0, 120));
    }
  }
  return "";
}

function extractUserText(content: unknown): { text: string; toolResults: Array<{ id: string; isError: boolean }> } {
  const toolResults: Array<{ id: string; isError: boolean }> = [];
  if (typeof content === "string") {
    return { text: content, toolResults };
  }
  if (!Array.isArray(content)) return { text: "", toolResults };
  const textParts: string[] = [];
  for (const rawBlock of content) {
    if (typeof rawBlock === "string") {
      if (rawBlock !== "") textParts.push(rawBlock);
      continue;
    }
    const b = objOrNull(rawBlock);
    if (!b) continue;
    if (b["type"] === "tool_result") {
      const id = nonEmptyStr(b["tool_use_id"]);
      if (id !== null) toolResults.push({ id, isError: b["is_error"] === true });
    } else if (b["type"] === "text") {
      const txt = nonEmptyStr(b["text"]);
      if (txt !== null) textParts.push(txt);
    }
  }
  return { text: textParts.join("\n"), toolResults };
}

type TranscriptMatchFn = (rawText: string, sanitizedText: string) => { turnId: string; requestId: string } | null;

export type ClaudeTranscriptFollowerOptions = {
  store: Store;
  stateRoot: string;
  threadId: string;
  configDir: string;
  realClone: string;
  sessionId: string;
  now?: () => Date;
  matchOutboundChat?: TranscriptMatchFn;
  onChanged?: (turnId: string | null, event: "turn" | "change") => void;
  onFilesMayHaveChanged?: () => void;
  onTurnSettled?: () => void;
};

export type TranscriptPollResult = {
  advanced: boolean;
  removed: boolean;
  unsafeDetail: string | null;
  turnsTouched: number;
};

/**
 * Follows one Direct Chat thread's Claude JSONL transcript into SQLite.
 */
export class ClaudeTranscriptFollower {
  private readonly store: Store;
  private readonly threadId: string;
  private readonly stateFile: string;
  private readonly now: () => Date;
  private readonly seenSet = new Set<string>();
  private state: PersistedTranscriptState;
  private lastUnsafeDetail: string | null = null;
  private readonly assistantTextByTurnMsg = new Map<string, string>();

  constructor(private readonly options: ClaudeTranscriptFollowerOptions) {
    this.store = options.store;
    this.threadId = options.threadId;
    this.stateFile = transcriptStatePath(options.stateRoot, options.threadId);
    this.now = options.now ?? (() => new Date());

    const loaded = readPersistedState(this.stateFile);
    if (loaded !== null && loaded.threadId === options.threadId) {
      this.state = {
        ...loaded,
        // Follow updated session id if caller resumed a newer one.
        sessionId: loaded.sessionId === options.sessionId ? loaded.sessionId : options.sessionId,
        configDir: options.configDir,
        realClone: options.realClone,
      };
      if (loaded.sessionId !== options.sessionId) {
        this.state.dev = null;
        this.state.ino = null;
        this.state.head = null;
        this.state.byteOffset = 0;
      }
      for (const uuid of this.state.seenUuids) this.seenSet.add(uuid);
    } else {
      this.state = {
        version: 1,
        threadId: options.threadId,
        sessionId: options.sessionId,
        configDir: options.configDir,
        realClone: options.realClone,
        dev: null,
        ino: null,
        byteOffset: 0,
        seenUuids: [],
        activeTurnId: null,
        activeAssistantMessageId: null,
        pendingToolUseIds: [],
        pendingQuestionToolId: null,
      };
    }
  }

  /** Whether persisted state already existed on disk (e.g. across a restart). */
  hasPersistedState(): boolean {
    return readPersistedState(this.stateFile) !== null;
  }

  /** True when the transcript shows an unfinished turn or running tool. */
  isBusy(): boolean {
    if (this.state.pendingToolUseIds.length > 0) return true;
    if (this.state.activeTurnId === null) return false;
    const row = this.store.handle.prepare("SELECT status FROM direct_chat_turn WHERE id = ?").get(this.state.activeTurnId) as { status?: string } | undefined;
    return row?.status === "running";
  }

  /** Pending AskUserQuestion detected from transcript, if any. */
  pendingQuestionPrompt(): SessionViewPendingPrompt | null {
    if (this.state.pendingQuestionToolId === null) return null;
    return {
      kind: "question",
      answerIn: "terminal",
      message: ANSWER_IN_TERMINAL_WORDS,
      toolUseId: this.state.pendingQuestionToolId,
    };
  }

  /** Latest security/symlink refusal detail, if any. */
  unsafeDetail(): string | null {
    return this.lastUnsafeDetail;
  }

  /** Current session id being followed. */
  sessionId(): string {
    return this.state.sessionId;
  }

  /**
   * Synchronize cursor before spawning a new interactive terminal for this chat:
   * - If `claude -p` ran turns on this session since the last terminal session
   *   (or this is the first terminal attach on a resumed chat), mark existing
   *   transcript lines as seen without re-inserting turns already stored by
   *   DirectChatHost.
   * - Otherwise, drain any un-ingested lines normally so nothing written just
   *   before a restart is lost.
   */
  syncBeforeTerminalAttach(hasUnseededChatTurns: boolean): { ok: boolean; unsafeDetail: string | null } {
    if (!hasUnseededChatTurns && this.hasPersistedState()) {
      const polled = this.poll();
      return { ok: polled.unsafeDetail === null, unsafeDetail: polled.unsafeDetail };
    }
    const opened = safeOpenTranscript(this.state.configDir, this.state.realClone, this.state.sessionId);
    if (!opened.ok) {
      if (opened.reason === "unsafe") {
        this.lastUnsafeDetail = opened.detail;
        return { ok: false, unsafeDetail: opened.detail };
      }
      this.persist();
      return { ok: true, unsafeDetail: null };
    }
    this.lastUnsafeDetail = null;
    try {
      const rotated = this.state.ino !== null && (opened.ino !== this.state.ino || opened.dev !== this.state.dev || replacedInPlace(opened, this.state.head));
      const truncated = opened.size < this.state.byteOffset;
      let offset = rotated || truncated || this.state.ino === null ? 0 : this.state.byteOffset;
      const chunk = Buffer.allocUnsafe(Math.min(Math.max(opened.size - offset, 1), MAX_READ_BYTES));
      while (offset < opened.size) {
        const toRead = Math.min(opened.size - offset, chunk.length);
        const bytesRead = readSync(opened.fd, chunk, 0, toRead, offset);
        if (bytesRead <= 0) break;
        const slice = chunk.subarray(0, bytesRead);
        const lastNl = slice.lastIndexOf(0x0a);
        const consumed = lastNl >= 0 ? lastNl + 1 : 0;
        if (consumed === 0) break;
        for (const line of slice.subarray(0, consumed).toString("utf8").split("\n")) {
          const trimmed = line.trim();
          if (trimmed === "" || Buffer.byteLength(trimmed, "utf8") > MAX_LINE_BYTES) continue;
          try {
            const json = JSON.parse(trimmed) as Record<string, unknown>;
            const uuid = this.lineKey(json, trimmed);
            if (uuid !== null) this.markSeen(uuid);
          } catch { /* ignore malformed line */ }
        }
        offset += consumed;
      }
      this.state.dev = opened.dev;
      this.state.ino = opened.ino;
      this.state.head = headOf(opened);
      this.state.byteOffset = offset;
      this.persist();
      return { ok: true, unsafeDetail: null };
    } finally {
      closeSync(opened.fd);
    }
  }

  /**
   * Pre-seed `seenUuids` and byte cursor from an existing resumed transcript
   * before spawning the terminal so turns already recorded by `claude -p` are
   * never duplicated (including across future rotations).
   */
  seedExisting(): { ok: boolean; unsafeDetail: string | null } {
    return this.syncBeforeTerminalAttach(true);
  }

  /** Poll the transcript file once and ingest all new complete JSONL lines. */
  poll(): TranscriptPollResult {
    if (this.store.isClosed) return { advanced: false, removed: true, unsafeDetail: null, turnsTouched: 0 };
    const threadRow = this.store.handle
      .prepare("SELECT id, model_id, provider, provider_session_id, title, archived_at FROM direct_chat_thread WHERE id = ?")
      .get(this.threadId) as Record<string, unknown> | undefined;
    if (threadRow === undefined || threadRow["archived_at"] != null) {
      return { advanced: false, removed: true, unsafeDetail: null, turnsTouched: 0 };
    }

    const opened = safeOpenTranscript(this.state.configDir, this.state.realClone, this.state.sessionId);
    if (!opened.ok) {
      if (opened.reason === "unsafe") {
        this.lastUnsafeDetail = opened.detail;
        return { advanced: false, removed: false, unsafeDetail: opened.detail, turnsTouched: 0 };
      }
      return { advanced: false, removed: false, unsafeDetail: null, turnsTouched: 0 };
    }
    this.lastUnsafeDetail = null;

    let advanced = false;
    let turnsTouched = 0;
    let filesChanged = false;
    let settledAny = false;
    let lastTurnId: string | null = null;

    try {
      // Detect rotation (inode/device changed, or the same inode number with a different start) or truncation (size shrank).
      const rotated = this.state.ino !== null && (opened.ino !== this.state.ino || opened.dev !== this.state.dev || replacedInPlace(opened, this.state.head));
      const truncated = opened.size < this.state.byteOffset;
      if (rotated || truncated || this.state.ino === null) {
        this.state.dev = opened.dev;
        this.state.ino = opened.ino;
        if (rotated || truncated) {
          this.state.byteOffset = 0;
          advanced = true;
        }
      }
      if (this.state.head == null || rotated || truncated) this.state.head = headOf(opened);

      if (opened.size <= this.state.byteOffset) {
        if (advanced) this.persist();
        return { advanced, removed: false, unsafeDetail: null, turnsTouched: 0 };
      }

      const len = Math.min(opened.size - this.state.byteOffset, MAX_READ_BYTES);
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = readSync(opened.fd, buf, 0, len, this.state.byteOffset);
      if (bytesRead <= 0) return { advanced, removed: false, unsafeDetail: null, turnsTouched: 0 };

      const slice = buf.subarray(0, bytesRead);
      const lastNl = slice.lastIndexOf(0x0a);
      // Partial line without newline: wait for the rest unless it exceeded MAX_LINE_BYTES.
      const consumed = lastNl >= 0 ? lastNl + 1 : bytesRead >= MAX_LINE_BYTES ? bytesRead : 0;
      if (consumed === 0) return { advanced, removed: false, unsafeDetail: null, turnsTouched: 0 };

      const lines = slice.subarray(0, consumed).toString("utf8").split("\n");
      // One save: a busy database stops it before its first line, and the next look reads the same lines.
      this.store.transact(() => {
        this.state.byteOffset += consumed;
        advanced = true;
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (trimmed === "" || Buffer.byteLength(trimmed, "utf8") > MAX_LINE_BYTES) continue;
          let parsed: unknown;
          try { parsed = JSON.parse(trimmed); } catch { continue; }
          const json = objOrNull(parsed);
          if (json === null) continue;
          const outcome = this.ingestLine(json, trimmed, threadRow);
          if (outcome.turnId !== null) {
            turnsTouched += 1;
            lastTurnId = outcome.turnId;
          }
          if (outcome.filesMayHaveChanged) filesChanged = true;
          if (outcome.settled) settledAny = true;
        }
      });

      this.persist();
    } finally {
      closeSync(opened.fd);
    }

    if (filesChanged) this.options.onFilesMayHaveChanged?.();
    if (turnsTouched > 0 || settledAny) {
      this.options.onChanged?.(lastTurnId, settledAny ? "change" : "turn");
    }
    if (settledAny) this.options.onTurnSettled?.();
    return { advanced, removed: false, unsafeDetail: null, turnsTouched };
  }

  /**
   * Mark any currently active running turn as interrupted when the terminal
   * exits or is killed mid-answer, preserving all assistant text captured so far.
   */
  interruptActiveTurn(reason = "The terminal closed before the answer finished."): boolean {
    if (this.store.isClosed) return false;
    const stamp = this.now().toISOString();
    const targetIds = new Set<string>();
    if (this.state.activeTurnId !== null) targetIds.add(this.state.activeTurnId);
    for (const row of this.store.handle
      .prepare("SELECT id FROM direct_chat_turn WHERE thread_id = ? AND status = 'running' AND pid IS NULL")
      .all(this.threadId) as Array<{ id: string }>) {
      targetIds.add(row.id);
    }
    let interrupted = false;
    for (const turnId of targetIds) {
      const updated = this.store.handle
        .prepare("UPDATE direct_chat_turn SET status = 'interrupted', error_text = CASE WHEN log_path = 'session-view:pending' THEN ? WHEN error_text IS NULL OR error_text = '' THEN ? ELSE error_text END, finished_at = ? WHERE id = ? AND status = 'running'")
        .run("The terminal closed before this message was sent. Send it again.", sanitizeDisplay(reason), stamp, turnId);
      if (Number(updated.changes) > 0) {
        this.store.handle
          .prepare("UPDATE direct_chat_tool SET status = 'done', updated_at = ? WHERE turn_id = ? AND status = 'running'")
          .run(stamp, turnId);
        interrupted = true;
      }
    }
    this.state.activeTurnId = null;
    this.state.activeAssistantMessageId = null;
    this.state.pendingToolUseIds = [];
    this.state.pendingQuestionToolId = null;
    this.persist();
    if (interrupted) {
      this.store.handle.prepare("UPDATE direct_chat_thread SET updated_at = ? WHERE id = ?").run(stamp, this.threadId);
      this.options.onFilesMayHaveChanged?.();
      this.options.onChanged?.(null, "change");
    }
    return interrupted;
  }

  private lineKey(json: Record<string, unknown>, rawLine: string): string | null {
    const uuid = nonEmptyStr(json["uuid"]);
    if (uuid !== null) return uuid.slice(0, 200);
    const type = nonEmptyStr(json["type"]);
    if (type === "user" || type === "assistant") {
      return `hash:${createHash("sha256").update(rawLine, "utf8").digest("hex").slice(0, 32)}`;
    }
    return null;
  }

  private markSeen(uuid: string): void {
    if (this.seenSet.has(uuid)) return;
    this.seenSet.add(uuid);
    this.state.seenUuids.push(uuid);
    if (this.state.seenUuids.length > MAX_SEEN_UUIDS) {
      const drop = this.state.seenUuids.length - MAX_SEEN_UUIDS;
      const dropped = this.state.seenUuids.splice(0, drop);
      for (const old of dropped) this.seenSet.delete(old);
    }
  }

  private ingestLine(
    json: Record<string, unknown>,
    rawLine: string,
    threadRow: Record<string, unknown>,
  ): { turnId: string | null; filesMayHaveChanged: boolean; settled: boolean } {
    // Ignore subagent sidechain records so main conversation turns stay clean.
    if (json["isSidechain"] === true) return { turnId: null, filesMayHaveChanged: false, settled: false };
    const key = this.lineKey(json, rawLine);
    if (key !== null && this.seenSet.has(key)) return { turnId: null, filesMayHaveChanged: false, settled: false };

    const stamp = nonEmptyStr(json["timestamp"]) ?? this.now().toISOString();
    const announcedSid = nonEmptyStr(json["sessionId"]) ?? nonEmptyStr(json["session_id"]);
    if (announcedSid !== null && SAFE_SESSION_ID.test(announcedSid) && announcedSid !== this.state.sessionId) {
      this.state.sessionId = announcedSid;
      this.store.handle
        .prepare("UPDATE direct_chat_thread SET provider_session_id = ?, updated_at = ? WHERE id = ?")
        .run(announcedSid, stamp, this.threadId);
    }

    const type = nonEmptyStr(json["type"]) ?? "";
    let result: { turnId: string | null; filesMayHaveChanged: boolean; settled: boolean } = {
      turnId: null,
      filesMayHaveChanged: false,
      settled: false,
    };

    if (type === "user") {
      result = this.handleUserLine(json, key, stamp, threadRow);
    } else if (type === "assistant") {
      result = this.handleAssistantLine(json, key, stamp, threadRow);
    } else if (type === "system") {
      const subtype = nonEmptyStr(json["subtype"]) ?? "";
      if (subtype === "turn_duration" || subtype === "stop_hook_summary") {
        const settledTurnId = this.completeActiveTurn(stamp);
        result = { turnId: settledTurnId, filesMayHaveChanged: settledTurnId !== null, settled: settledTurnId !== null };
      }
      // compact_boundary: preserved cleanly; prior uuids remain in seenSet so nothing duplicates.
    } else if (type === "file-history-snapshot") {
      result = { turnId: this.state.activeTurnId, filesMayHaveChanged: true, settled: false };
    }

    if (key !== null) this.markSeen(key);
    return result;
  }

  private handleUserLine(
    json: Record<string, unknown>,
    key: string | null,
    stamp: string,
    threadRow: Record<string, unknown>,
  ): { turnId: string | null; filesMayHaveChanged: boolean; settled: boolean } {
    const msg = objOrNull(json["message"]);
    if (msg === null) return { turnId: null, filesMayHaveChanged: false, settled: false };
    const { text: rawText, toolResults } = extractUserText(msg["content"]);
    let filesMayHaveChanged = false;
    let touchedTurnId: string | null = null;

    if (toolResults.length > 0 && this.state.activeTurnId !== null) {
      touchedTurnId = this.state.activeTurnId;
      for (const tr of toolResults) {
        const status: DirectChatToolStatus = tr.isError ? "error" : "done";
        this.store.handle
          .prepare("UPDATE direct_chat_tool SET status = ?, updated_at = ? WHERE turn_id = ? AND id = ?")
          .run(status, stamp, this.state.activeTurnId, tr.id);
        this.state.pendingToolUseIds = this.state.pendingToolUseIds.filter(id => id !== tr.id);
        if (this.state.pendingQuestionToolId === tr.id) {
          this.state.pendingQuestionToolId = null;
        }
        filesMayHaveChanged = true;
      }
      this.store.handle.prepare("UPDATE direct_chat_thread SET updated_at = ? WHERE id = ?").run(stamp, this.threadId);
    }

    if (json["isMeta"] === true) return { turnId: touchedTurnId, filesMayHaveChanged, settled: false };
    const trimmedRaw = rawText.trim();
    if (trimmedRaw === "" || INTERNAL_USER_WRAPPER_RE.test(trimmedRaw)) {
      return { turnId: touchedTurnId, filesMayHaveChanged, settled: false };
    }

    // Claude's own note that the person pressed Esc, written as a user line: the turn is over, and nobody said this.
    if (INTERRUPTED_NOTE_RE.test(trimmedRaw)) {
      const ended = this.state.activeTurnId;
      if (ended !== null) {
        this.store.handle
          .prepare("UPDATE direct_chat_turn SET status = 'interrupted', error_text = COALESCE(NULLIF(error_text, ''), ?), finished_at = ? WHERE id = ? AND status IN ('running', 'completed')")
          .run("You stopped this answer.", stamp, ended);
        this.store.handle.prepare("UPDATE direct_chat_tool SET status = 'done', updated_at = ? WHERE turn_id = ? AND status = 'running'").run(stamp, ended);
      }
      this.state.activeTurnId = null;
      this.state.activeAssistantMessageId = null;
      this.state.pendingToolUseIds = [];
      this.state.pendingQuestionToolId = null;
      return { turnId: ended ?? touchedTurnId, filesMayHaveChanged, settled: true };
    }

    const sanitizedPrompt = redactTranscriptDisplay(trimmedRaw);
    const txTag = key !== null ? `tx:${key}` : null;

    // Database-level deduplication: never insert a turn for the same uuid twice even after crash/restart.
    if (txTag !== null) {
      const existing = this.store.handle
        .prepare("SELECT id FROM direct_chat_turn WHERE thread_id = ? AND (request_id = ? OR log_path = ?) LIMIT 1")
        .get(this.threadId, txTag, txTag) as { id?: string } | undefined;
      if (existing?.id !== undefined) {
        this.state.activeTurnId = existing.id;
        return { turnId: existing.id, filesMayHaveChanged, settled: false };
      }
    }

    // Check if this user line matches a chat-originated bracketed paste we already recorded.
    const matched = this.options.matchOutboundChat?.(trimmedRaw, sanitizedPrompt) ?? null;
    if (matched !== null) {
      // Settle any OTHER earlier running turn before activating the matched one.
      if (this.state.activeTurnId !== null && this.state.activeTurnId !== matched.turnId) {
        this.completeActiveTurn(stamp);
      }
      if (txTag !== null) {
        this.store.handle
          .prepare("UPDATE direct_chat_turn SET log_path = ? WHERE id = ?")
          .run(txTag, matched.turnId);
      }
      this.state.activeTurnId = matched.turnId;
      this.state.activeAssistantMessageId = null;
      this.state.pendingToolUseIds = [];
      this.state.pendingQuestionToolId = null;
      return { turnId: matched.turnId, filesMayHaveChanged, settled: false };
    }

    // Message typed directly in the terminal: settle any prior open turn, then create a new turn row.
    if (this.state.activeTurnId !== null) {
      this.completeActiveTurn(stamp);
    }

    const turnId = randomBytes(16).toString("hex");
    this.store.transact(() => {
      const seqRow = this.store.handle
        .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM direct_chat_turn WHERE thread_id = ?")
        .get(this.threadId) as { max_seq?: number } | undefined;
      const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
      this.store.handle
        .prepare(
          "INSERT INTO direct_chat_turn (id, thread_id, seq, request_id, user_prompt, switched_from_provider, log_path, stderr_path, byte_offset, pid, start_identity, pgid, boot_id, status, stop_requested_at, assistant_text, error_text, created_at, finished_at) VALUES (?, ?, ?, ?, ?, NULL, ?, '', 0, NULL, NULL, NULL, NULL, 'running', NULL, '', NULL, ?, NULL)",
        )
        .run(turnId, this.threadId, nextSeq, txTag, sanitizedPrompt, txTag ?? "", stamp);
      const currentTitle = typeof threadRow["title"] === "string" ? threadRow["title"] : "";
      if (currentTitle === "" || currentTitle === "New chat") {
        const nextTitle = sanitizeLine(sanitizedPrompt.split(/\r?\n/)[0]?.trim() ?? sanitizedPrompt).slice(0, 72) || "New chat";
        this.store.handle.prepare("UPDATE direct_chat_thread SET title = ?, updated_at = ? WHERE id = ?").run(nextTitle, stamp, this.threadId);
      } else {
        this.store.handle.prepare("UPDATE direct_chat_thread SET updated_at = ? WHERE id = ?").run(stamp, this.threadId);
      }
    });

    this.state.activeTurnId = turnId;
    this.state.activeAssistantMessageId = null;
    this.state.pendingToolUseIds = [];
    this.state.pendingQuestionToolId = null;
    return { turnId, filesMayHaveChanged, settled: false };
  }

  private handleAssistantLine(
    json: Record<string, unknown>,
    key: string | null,
    stamp: string,
    threadRow: Record<string, unknown>,
  ): { turnId: string | null; filesMayHaveChanged: boolean; settled: boolean } {
    const msg = objOrNull(json["message"]);
    if (msg === null) return { turnId: null, filesMayHaveChanged: false, settled: false };

    let turnId = this.state.activeTurnId;
    if (turnId === null) {
      // Reuse an existing running turn if one exists; otherwise create a turn so assistant output is never lost.
      const open = this.store.handle
        .prepare("SELECT id FROM direct_chat_turn WHERE thread_id = ? AND status = 'running' AND log_path != 'session-view:pending' ORDER BY seq DESC LIMIT 1")
        .get(this.threadId) as { id?: string } | undefined;
      if (open?.id !== undefined) {
        turnId = open.id;
      } else {
        const txTag = key !== null ? `tx:${key}` : null;
        if (txTag !== null) {
          const dup = this.store.handle
            .prepare("SELECT id FROM direct_chat_turn WHERE thread_id = ? AND (request_id = ? OR log_path = ?) LIMIT 1")
            .get(this.threadId, txTag, txTag) as { id?: string } | undefined;
          if (dup?.id !== undefined) return { turnId: dup.id, filesMayHaveChanged: false, settled: false };
        }
        turnId = randomBytes(16).toString("hex");
        const seqRow = this.store.handle
          .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM direct_chat_turn WHERE thread_id = ?")
          .get(this.threadId) as { max_seq?: number } | undefined;
        const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
        this.store.handle
          .prepare(
            "INSERT INTO direct_chat_turn (id, thread_id, seq, request_id, user_prompt, switched_from_provider, log_path, stderr_path, byte_offset, pid, start_identity, pgid, boot_id, status, stop_requested_at, assistant_text, error_text, created_at, finished_at) VALUES (?, ?, ?, ?, '', NULL, ?, '', 0, NULL, NULL, NULL, NULL, 'running', NULL, '', NULL, ?, NULL)",
          )
          .run(turnId, this.threadId, nextSeq, txTag, txTag ?? "", stamp);
      }
      this.state.activeTurnId = turnId;
    }

    const content = msg["content"];
    const textParts: string[] = [];
    const tools: Array<{ id: string; name: string; detail: string }> = [];
    if (typeof content === "string" && content !== "") {
      textParts.push(content);
    } else if (Array.isArray(content)) {
      let blockIdx = 0;
      for (const rawBlock of content) {
        blockIdx += 1;
        const b = objOrNull(rawBlock);
        if (!b) continue;
        if (b["type"] === "text") {
          const txt = nonEmptyStr(b["text"]);
          if (txt !== null) textParts.push(txt);
        } else if (b["type"] === "tool_use") {
          const id = nonEmptyStr(b["id"]) ?? `${key ?? turnId}-${blockIdx}`;
          const name = sanitizeLine(typeof b["name"] === "string" ? b["name"] : "Tool") || "Tool";
          const detail = summarizeToolInput(objOrNull(b["input"]));
          tools.push({ id, name, detail });
        }
      }
    }

    const currentRow = this.store.handle
      .prepare("SELECT assistant_text, usage_json, status FROM direct_chat_turn WHERE id = ?")
      .get(turnId) as { assistant_text?: string; usage_json?: string | null; status?: string } | undefined;
    if (currentRow === undefined) return { turnId: null, filesMayHaveChanged: false, settled: false };

    let nextAssistantText = String(currentRow.assistant_text ?? "");
    const messageId = nonEmptyStr(msg["id"]);
    if (textParts.length > 0) {
      const sanitizedChunk = redactTranscriptDisplay(textParts.join("\n"));
      if (sanitizedChunk !== "") {
        const msgKey = `${turnId}:${messageId ?? ""}`;
        const prevChunk = messageId !== null ? this.assistantTextByTurnMsg.get(msgKey) : undefined;
        if (prevChunk !== undefined && sanitizedChunk.startsWith(prevChunk)) {
          // Cumulative snapshot of the same assistant message id: replace the tail rather than duplicate.
          const tailPos = nextAssistantText.lastIndexOf(prevChunk);
          nextAssistantText = tailPos >= 0
            ? `${nextAssistantText.slice(0, tailPos)}${sanitizedChunk}`
            : sanitizedChunk;
        } else if (nextAssistantText === "") {
          nextAssistantText = sanitizedChunk;
        } else if (!nextAssistantText.endsWith(sanitizedChunk)) {
          nextAssistantText = `${nextAssistantText}\n\n${sanitizedChunk}`;
        }
        if (nextAssistantText.length > MAX_ASSISTANT_CHARS) {
          nextAssistantText = nextAssistantText.slice(0, MAX_ASSISTANT_CHARS);
        }
        if (messageId !== null) this.assistantTextByTurnMsg.set(msgKey, sanitizedChunk);
      }
    }
    this.state.activeAssistantMessageId = messageId;

    // Upsert tool rows.
    if (tools.length > 0) {
      const maxOrdRow = this.store.handle
        .prepare("SELECT COALESCE(MAX(ordinal), 0) AS m FROM direct_chat_tool WHERE turn_id = ?")
        .get(turnId) as { m?: number } | undefined;
      let ord = Number(maxOrdRow?.m ?? 0);
      for (const tool of tools) {
        const existingTool = this.store.handle
          .prepare("SELECT ordinal FROM direct_chat_tool WHERE turn_id = ? AND id = ?")
          .get(turnId, tool.id) as { ordinal?: number } | undefined;
        const ordinal = typeof existingTool?.ordinal === "number" ? existingTool.ordinal : ++ord;
        this.store.handle
          .prepare(
            "INSERT INTO direct_chat_tool (id, turn_id, ordinal, name, detail, status, updated_at) VALUES (?, ?, ?, ?, ?, 'running', ?) ON CONFLICT(turn_id, id) DO UPDATE SET name = excluded.name, detail = excluded.detail, status = excluded.status, updated_at = excluded.updated_at",
          )
          .run(tool.id, turnId, ordinal, tool.name, tool.detail, stamp);
        if (!this.state.pendingToolUseIds.includes(tool.id)) {
          this.state.pendingToolUseIds.push(tool.id);
        }
        if (tool.name === "AskUserQuestion") {
          this.state.pendingQuestionToolId = tool.id;
        }
      }
    }

    // Usage tracking.
    let nextUsageJson = currentRow.usage_json ?? null;
    const rawUsage = objOrNull(msg["usage"]);
    if (rawUsage !== null) {
      const modelId = typeof threadRow["model_id"] === "string" ? threadRow["model_id"] : "opus";
      const window = defaultContextWindowFor("claude", modelId);
      const base: DirectChatUsage = parseUsageJson(nextUsageJson) ?? emptyUsage(window);
      const inputTokens = finiteNonNeg(rawUsage["input_tokens"]);
      const outputTokens = finiteNonNeg(rawUsage["output_tokens"]);
      const cacheReadTokens = finiteNonNeg(rawUsage["cache_read_input_tokens"]);
      const cacheCreationTokens = finiteNonNeg(rawUsage["cache_creation_input_tokens"]);
      if (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens > 0) {
        base.inputTokens += inputTokens;
        base.outputTokens += outputTokens;
        base.cacheReadTokens = Math.max(base.cacheReadTokens, cacheReadTokens);
        base.cacheCreationTokens += cacheCreationTokens;
        base.contextTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
        if (base.contextWindow === null) base.contextWindow = window;
        nextUsageJson = JSON.stringify(base);
      }
    }

    const stopReason = nonEmptyStr(msg["stop_reason"]);
    const turnDone = stopReason === "end_turn" && tools.length === 0 && this.state.pendingToolUseIds.length === 0;

    this.store.transact(() => {
      if (turnDone) {
        this.store.handle
          .prepare("UPDATE direct_chat_turn SET assistant_text = ?, usage_json = ?, status = 'completed', finished_at = ? WHERE id = ?")
          .run(nextAssistantText, nextUsageJson, stamp, turnId);
        this.store.handle
          .prepare("UPDATE direct_chat_tool SET status = 'done', updated_at = ? WHERE turn_id = ? AND status = 'running'")
          .run(stamp, turnId);
      } else {
        this.store.handle
          .prepare("UPDATE direct_chat_turn SET assistant_text = ?, usage_json = ? WHERE id = ?")
          .run(nextAssistantText, nextUsageJson, turnId);
      }
      const threadUsageJson = this.recomputeThreadUsageJson(typeof threadRow["model_id"] === "string" ? threadRow["model_id"] : "opus");
      if (threadUsageJson !== null) {
        this.store.handle.prepare("UPDATE direct_chat_thread SET usage_json = ?, updated_at = ? WHERE id = ?").run(threadUsageJson, stamp, this.threadId);
      } else {
        this.store.handle.prepare("UPDATE direct_chat_thread SET updated_at = ? WHERE id = ?").run(stamp, this.threadId);
      }
    });

    if (turnDone) {
      this.state.activeTurnId = null;
      this.state.activeAssistantMessageId = null;
      this.state.pendingToolUseIds = [];
      this.state.pendingQuestionToolId = null;
    }

    return {
      turnId,
      filesMayHaveChanged: turnDone,
      settled: turnDone,
    };
  }

  private completeActiveTurn(stamp: string): string | null {
    const turnId = this.state.activeTurnId;
    if (turnId === null) return null;
    this.store.transact(() => {
      this.store.handle
        .prepare("UPDATE direct_chat_turn SET status = 'completed', finished_at = ? WHERE id = ? AND status = 'running'")
        .run(stamp, turnId);
      this.store.handle
        .prepare("UPDATE direct_chat_tool SET status = 'done', updated_at = ? WHERE turn_id = ? AND status = 'running'")
        .run(stamp, turnId);
      this.store.handle.prepare("UPDATE direct_chat_thread SET updated_at = ? WHERE id = ?").run(stamp, this.threadId);
    });
    this.state.activeTurnId = null;
    this.state.activeAssistantMessageId = null;
    this.state.pendingToolUseIds = [];
    this.state.pendingQuestionToolId = null;
    return turnId;
  }

  private recomputeThreadUsageJson(modelId: string): string | null {
    const rows = this.store.handle
      .prepare(
        `SELECT t.usage_json, s.agent, s.tokens_in, s.tokens_out, s.session_id, s.resumed_session,
          s.session_in, s.state, s.settled_microusd FROM direct_chat_turn t LEFT JOIN direct_chat_spend s ON s.turn_id = t.id
          WHERE t.thread_id = ? ORDER BY t.seq`,
      )
      .all(this.threadId) as Record<string, unknown>[];
    const total = threadUsage(rows, defaultContextWindowFor("claude", modelId));
    return total ? JSON.stringify(total) : null;
  }

  private persist(): void {
    try {
      writePersistedState(this.stateFile, this.state);
    } catch {
      /* best effort; DB unique constraints still prevent duplicates */
    }
  }
}

/** List all persisted session-view transcript states under `<stateRoot>/direct-chat/session-views/`. */
export function listPersistedSessionViews(stateRoot: string): PersistedTranscriptState[] {
  const dir = join(stateRoot, "direct-chat", "session-views");
  const checked = verifyRealDir(dir);
  if (!checked.ok) return [];
  const out: PersistedTranscriptState[] = [];
  let names: string[];
  try { names = readdirSync(checked.real); } catch { return []; }
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    const loaded = readPersistedState(join(checked.real, name));
    if (loaded !== null) out.push(loaded);
  }
  return out;
}
