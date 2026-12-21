/**
 * Unified local memory snapshot (.toolroll/memory.md) and bounded managed
 * profile block sync (AGENTS.md, CLAUDE.md, GEMINI.md).
 *
 * Writes are atomic (temp file + rename), deterministic (sorted by id so git
 * diffs stay clean with zero volatile timestamps), and fail-safe (never crash
 * a SQLite memory write if a repo path is synthetic or unwritable).
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Store } from "./store.js";

export const MEMORY_SNAPSHOT_REL = ".toolroll/memory.md";
export const MANAGED_MEMORY_START = "<!-- toolroll:memory:start -->";
export const MANAGED_MEMORY_END = "<!-- toolroll:memory:end -->";
export const MANAGED_MEMORY_MAX_BYTES = 2048;
export const AGENT_PROFILE_FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;

const MAX_READ_SNAPSHOT_BYTES = 256 * 1024;

type SnapshotDecision = {
  id: number;
  claim: string;
  why: string;
  decidedBy: string;
  decidedAt: string;
  sourceKind: string;
  supersedes: number | null;
};

type SnapshotLesson = {
  id: number;
  observation: string;
  action: string;
};

type SnapshotKnowledge = {
  instructions: string | null;
  references: { id: string; title: string }[];
};

function readSnapshotState(store: Store, repo: string): {
  decisions: SnapshotDecision[];
  lessons: SnapshotLesson[];
  knowledge: SnapshotKnowledge;
} {
  const decisions: SnapshotDecision[] = store.handle
    .prepare(
      "SELECT id, claim, why, decided_by, decided_at, source_kind, supersedes FROM project_decision WHERE repo = ? AND status = 'active' ORDER BY id ASC",
    )
    .all(repo)
    .map(row => ({
      id: Number(row["id"]),
      claim: String(row["claim"]),
      why: String(row["why"]),
      decidedBy: String(row["decided_by"]),
      decidedAt: String(row["decided_at"]),
      sourceKind: String(row["source_kind"]),
      supersedes: row["supersedes"] === null ? null : Number(row["supersedes"]),
    }));

  const lessons: SnapshotLesson[] = [];
  for (const row of store.handle
    .prepare("SELECT id, payload FROM project_lesson WHERE repo = ? AND status = 'adopted' ORDER BY id ASC")
    .all(repo)) {
    try {
      const parsed = JSON.parse(String(row["payload"])) as { observation?: unknown; action?: unknown };
      const observation = typeof parsed.observation === "string" ? parsed.observation.trim() : "";
      const action = typeof parsed.action === "string" ? parsed.action.trim() : "";
      if (observation || action) {
        lessons.push({ id: Number(row["id"]), observation, action });
      }
    } catch {
      /* skip malformed lesson payload */
    }
  }

  let instructions: string | null = null;
  const references: { id: string; title: string }[] = [];
  const knowledgeRow = store.handle.prepare("SELECT payload FROM project_knowledge WHERE repo = ?").get(repo) as
    | Record<string, unknown>
    | undefined;
  if (knowledgeRow) {
    try {
      const parsed = JSON.parse(String(knowledgeRow["payload"])) as {
        instructions?: unknown;
        references?: { id?: unknown; title?: unknown }[];
      };
      if (typeof parsed.instructions === "string" && parsed.instructions.trim()) {
        instructions = parsed.instructions.trim();
      }
      if (Array.isArray(parsed.references)) {
        for (const ref of parsed.references) {
          if (typeof ref?.id === "string" && typeof ref?.title === "string") {
            references.push({ id: ref.id, title: ref.title });
          }
        }
        references.sort((a, b) => a.id.localeCompare(b.id));
      }
    } catch {
      /* skip malformed knowledge payload */
    }
  }

  return { decisions, lessons, knowledge: { instructions, references } };
}

const singleLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  if (maxBytes <= 1) return "";
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(`${text.slice(0, end)}…`, "utf8") > maxBytes) {
    end -= 1;
  }
  return end > 0 ? `${text.slice(0, end)}…` : "";
}

/** Deterministic, diff-friendly markdown snapshot of active project memory. */
export function renderMemorySnapshot(store: Store, repo: string): string {
  const { decisions, lessons, knowledge } = readSnapshotState(store, repo);
  const lines: string[] = [
    "# Toolroll Project Memory",
    "",
    "<!-- Auto-generated from local Toolroll project memory. Edit via Toolroll; manual edits may be overwritten. -->",
    "",
  ];

  lines.push("## Active Decisions", "");
  if (decisions.length === 0) {
    lines.push("_No active decisions recorded._", "");
  } else {
    for (const d of decisions) {
      const meta = [
        `id:D-${d.id}`,
        `decided:${d.decidedAt}`,
        `by:${d.decidedBy}`,
        `source:${d.sourceKind}`,
        ...(d.supersedes !== null ? [`supersedes:D-${d.supersedes}`] : []),
      ].join(" | ");
      lines.push(`- **[D-${d.id}]** ${singleLine(d.claim)}`);
      lines.push(`  - Why: ${singleLine(d.why)}`);
      lines.push(`  - Meta: ${meta}`);
    }
    lines.push("");
  }

  lines.push("## Adopted Lessons", "");
  if (lessons.length === 0) {
    lines.push("_No adopted lessons recorded._", "");
  } else {
    for (const lesson of lessons) {
      const obs = singleLine(lesson.observation);
      const act = singleLine(lesson.action);
      lines.push(`- **[L-${lesson.id}]** ${obs || act}`);
      if (obs && act) lines.push(`  - Action: ${act}`);
    }
    lines.push("");
  }

  lines.push("## Preferences & Instructions", "");
  if (!knowledge.instructions && knowledge.references.length === 0) {
    lines.push("_No project instructions or references recorded._", "");
  } else {
    if (knowledge.instructions) {
      lines.push(knowledge.instructions, "");
    }
    if (knowledge.references.length > 0) {
      lines.push("### References", "");
      for (const ref of knowledge.references) {
        lines.push(`- ${singleLine(ref.title)} (\`${ref.id}\`)`);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

function isRealDirectory(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A path that exists and is a symlink. Writes never go through or replace a link. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `.toolroll` must be a real folder (or absent), never a link that leads outside the repo. */
function snapshotFolderSafe(repo: string): boolean {
  const folder = join(repo, ".toolroll");
  try {
    const held = lstatSync(folder);
    return held.isDirectory() && !held.isSymbolicLink();
  } catch {
    return true;
  }
}

/** Atomic write via temp file in the target directory + rename. Skips if unchanged. */
function atomicWriteIfChanged(filePath: string, content: string): { written: boolean; unchanged: boolean } {
  if (existsSync(filePath)) {
    try {
      const existing = readFileSync(filePath, "utf8");
      if (existing === content) return { written: false, unchanged: true };
    } catch {
      /* proceed to overwrite */
    }
  }
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.toolroll-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, filePath);
    return { written: true, unchanged: false };
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      /* best effort cleanup */
    }
    throw error;
  }
}

/** Read .toolroll/memory.md if present on disk and within size limits. */
export function readMemorySnapshotFile(repo: string): { content: string; updatedAt: string } | null {
  try {
    const target = join(repo, MEMORY_SNAPSHOT_REL);
    if (!existsSync(target) || !snapshotFolderSafe(repo) || isLink(target)) return null;
    const st = statSync(target);
    if (!st.isFile() || st.size === 0 || st.size > MAX_READ_SNAPSHOT_BYTES) return null;
    const content = readFileSync(target, "utf8");
    if (!content.trim()) return null;
    return { content, updatedAt: st.mtime.toISOString() };
  } catch {
    return null;
  }
}

/** Atomically write .toolroll/memory.md inside repo. Never throws. */
export function writeMemorySnapshot(store: Store, repo: string): { written: boolean; path: string; bytes: number; reason?: string } {
  const target = join(repo, MEMORY_SNAPSHOT_REL);
  if (!isRealDirectory(repo)) {
    return { written: false, path: target, bytes: 0, reason: "repo-not-found" };
  }
  if (!snapshotFolderSafe(repo) || isLink(target)) {
    return { written: false, path: target, bytes: 0, reason: "symlink-refused" };
  }
  try {
    const content = renderMemorySnapshot(store, repo);
    const bytes = Buffer.byteLength(content, "utf8");
    const result = atomicWriteIfChanged(target, content);
    return { written: result.written, path: target, bytes, ...(result.unchanged ? { reason: "unchanged" } : {}) };
  } catch (error) {
    return { written: false, path: target, bytes: 0, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** Compact managed block strictly within maxBytes (default 2048 UTF-8 bytes) including markers. */
export function renderManagedMemoryBlock(store: Store, repo: string, maxBytes = MANAGED_MEMORY_MAX_BYTES): string {
  const budget = Math.max(Buffer.byteLength(`${MANAGED_MEMORY_START}\n${MANAGED_MEMORY_END}`, "utf8"), maxBytes);
  const { decisions, lessons } = readSnapshotState(store, repo);
  const header = [
    MANAGED_MEMORY_START,
    "## Toolroll Memory (Managed)",
    `_Auto-synced from local project memory. Full snapshot: \`${MEMORY_SNAPSHOT_REL}\`._`,
  ];
  const footer = [MANAGED_MEMORY_END];
  const bodyLines: string[] = [];

  const fits = (candidate: string[]): boolean =>
    Buffer.byteLength([...header, ...candidate, ...footer].join("\n"), "utf8") <= budget;

  if (decisions.length === 0 && lessons.length === 0) {
    const emptyLine = "_No active project decisions or adopted lessons yet._";
    if (fits([emptyLine])) bodyLines.push(emptyLine);
  } else {
    // Newest active decisions first inside the compact block.
    const newestDecisions = [...decisions].sort((a, b) => b.id - a.id);
    if (newestDecisions.length > 0 && fits(["", "### Decisions"])) {
      bodyLines.push("", "### Decisions");
      let omitted = 0;
      for (let i = 0; i < newestDecisions.length; i += 1) {
        const d = newestDecisions[i]!;
        const line = `- [D-${d.id}] ${clipUtf8(singleLine(d.claim), 180)}`;
        const remaining = newestDecisions.length - i - 1;
        const moreNote = remaining > 0 ? `_…and ${remaining} more in ${MEMORY_SNAPSHOT_REL}_` : null;
        const probe = moreNote ? [...bodyLines, line, moreNote] : [...bodyLines, line];
        if (fits(probe)) {
          bodyLines.push(line);
        } else {
          omitted = newestDecisions.length - i;
          break;
        }
      }
      if (omitted > 0) {
        const note = `_…and ${omitted} more decision${omitted === 1 ? "" : "s"} in ${MEMORY_SNAPSHOT_REL}_`;
        if (fits([...bodyLines, note])) bodyLines.push(note);
      }
    }

    const newestLessons = [...lessons].sort((a, b) => b.id - a.id);
    if (newestLessons.length > 0 && fits([...bodyLines, "", "### Lessons"])) {
      const withSection = [...bodyLines, "", "### Lessons"];
      const addedLessons: string[] = [];
      for (const lesson of newestLessons) {
        const summary = singleLine(lesson.action || lesson.observation);
        const line = `- [L-${lesson.id}] ${clipUtf8(summary, 160)}`;
        if (fits([...withSection, ...addedLessons, line])) {
          addedLessons.push(line);
        } else {
          break;
        }
      }
      if (addedLessons.length > 0) {
        bodyLines.push("", "### Lessons", ...addedLessons);
      }
    }
  }

  const rendered = [...header, ...bodyLines, ...footer].join("\n");
  if (Buffer.byteLength(rendered, "utf8") <= budget) return rendered;
  return `${MANAGED_MEMORY_START}\n${MANAGED_MEMORY_END}`;
}

/**
 * Update or append a managed memory block while preserving every byte of
 * surrounding user prose outside the markers.
 */
export function updateManagedBlock(existing: string, block: string): string {
  const startIdx = existing.indexOf(MANAGED_MEMORY_START);
  const endIdx = startIdx === -1 ? -1 : existing.indexOf(MANAGED_MEMORY_END, startIdx + MANAGED_MEMORY_START.length);
  if (startIdx !== -1 && endIdx !== -1) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + MANAGED_MEMORY_END.length);
    return `${before}${block}${after}`;
  }
  if (existing.length === 0) return `${block}\n`;
  const sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return `${existing}${sep}${block}\n`;
}

/**
 * Sync the bounded managed memory block into existing AGENTS.md, CLAUDE.md,
 * and GEMINI.md files. Never creates a file, and never writes through a symlink.
 */
export function syncAgentProfileBlocks(
  store: Store,
  repo: string,
  options: { files?: readonly string[]; maxBytes?: number } = {},
): { updated: string[]; skipped: string[]; failed: string[] } {
  const updated: string[] = [];
  const skipped: string[] = [];
  const failed: string[] = [];
  const targets = options.files ?? AGENT_PROFILE_FILES;
  if (!isRealDirectory(repo)) {
    return { updated, skipped: [...targets], failed };
  }
  const block = renderManagedMemoryBlock(store, repo, options.maxBytes ?? MANAGED_MEMORY_MAX_BYTES);
  for (const rel of targets) {
    const filePath = join(repo, rel);
    let regular = false;
    try {
      regular = lstatSync(filePath).isFile();
    } catch {
      regular = false;
    }
    if (!regular) {
      skipped.push(rel);
      continue;
    }
    try {
      const existing = readFileSync(filePath, "utf8");
      const next = updateManagedBlock(existing, block);
      const res = atomicWriteIfChanged(filePath, next);
      if (res.written) updated.push(rel);
      else skipped.push(rel);
    } catch {
      failed.push(rel);
    }
  }
  return { updated, skipped, failed };
}

const pendingSync = new WeakMap<Store, Set<string>>();
const scheduledSync = new WeakSet<Store>();

function inTransaction(store: Store): boolean {
  return (store.handle as { isTransaction?: unknown }).isTransaction === true;
}

function syncNow(store: Store, repo: string): void {
  writeMemorySnapshot(store, repo);
  syncAgentProfileBlocks(store, repo);
}

/**
 * Write every snapshot deferred while an outer transaction was open, once that
 * transaction has committed or rolled back. Reads the committed state, so a
 * rolled-back change is never left on disk. Never throws.
 */
export function flushProjectMemoryFiles(store: Store): void {
  const repos = pendingSync.get(store);
  if (repos === undefined || repos.size === 0) return;
  try {
    if (inTransaction(store)) return;
  } catch {
    pendingSync.delete(store);
    return;
  }
  pendingSync.delete(store);
  for (const repo of repos) {
    try {
      syncNow(store, repo);
    } catch {
      /* best effort: a snapshot never fails the memory write that caused it */
    }
  }
}

/**
 * Best-effort sync of .toolroll/memory.md and existing agent profile files after a memory write.
 * Inside an outer transaction (a merge, a tidy review, an accepted proposal) the write waits
 * until that transaction ends, so the files show the committed state. Never throws.
 */
export function syncProjectMemoryFiles(store: Store, repo: string): void {
  try {
    if (inTransaction(store)) {
      let repos = pendingSync.get(store);
      if (repos === undefined) {
        repos = new Set();
        pendingSync.set(store, repos);
      }
      repos.add(repo);
      if (!scheduledSync.has(store)) {
        scheduledSync.add(store);
        queueMicrotask(() => {
          scheduledSync.delete(store);
          flushProjectMemoryFiles(store);
        });
      }
      return;
    }
    syncNow(store, repo);
    flushProjectMemoryFiles(store);
  } catch {
    /* best effort: a snapshot never fails the memory write that caused it */
  }
}
