/** Safe image/attachment sniffing, storage, and workspace artifact capture for `agent-thread`. */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import type { Store } from "../store.js";
import { assertManagedClonePath } from "./git-workspace.js";
import type { DirectChatProvider } from "./providers.js";

const MAX_ARTIFACT_BYTES = 10 * 1024 * 1024, MAX_ARTIFACTS_PER_TURN = 20;
const ALLOWED_IMAGE_MIMES = Object.freeze({ "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" } as const);
const ALLOWED_ATTACHMENT_TEXT_MIMES = Object.freeze({ "text/plain": ".txt", "text/markdown": ".md", "application/json": ".json" } as const);
export type SafeImageMime = keyof typeof ALLOWED_IMAGE_MIMES;
type AllowedArtifactMime = SafeImageMime | keyof typeof ALLOWED_ATTACHMENT_TEXT_MIMES;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const SKIPPED_SCAN_DIRS = new Set([".git", "node_modules", ".toolroll-attachments", ".next", ".turbo", ".venv", "venv", "dist", "build", "target"]);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);

export type DirectChatArtifactRow = {
  id: string; threadId: string; turnId: string | null; kind: "output" | "attachment";
  filename: string; mimeType: string; byteSize: number; sha256: string;
  storagePath: string; sourcePath: string | null; createdAt: string;
};

export function detectSafeImageMime(b: Buffer): SafeImageMime | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

export function sanitizeArtifactFilename(raw: string, fallbackExt: string): string {
  const base = basename(raw.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 96);
  return base === "" ? `artifact${fallbackExt}` : extname(base) === "" ? `${base}${fallbackExt}` : base;
}

function ensureAttachmentsExcludedFromGit(clonePath: string, gitDir?: string | null): void {
  const targetGitDir = gitDir && existsSync(gitDir) ? gitDir : join(clonePath, ".git"), excludePath = join(targetGitDir, "info", "exclude");
  try {
    mkdirSync(join(targetGitDir, "info"), { recursive: true });
    const existing = existsSync(excludePath) ? readFileSync(excludePath, "utf8") : "";
    if (!existing.split(/\r?\n/).includes(".toolroll-attachments/")) appendFileSync(excludePath, `${existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""}.toolroll-attachments/\n`, "utf8");
  } catch { /* best-effort */ }
}

export function saveDirectChatArtifact(store: Store, input: {
  stateRoot: string; threadId: string; turnId: string | null; kind: "output" | "attachment";
  filename: string; mimeType?: string | undefined; bytes: Buffer;
  sourcePath?: string | null | undefined; clonePath?: string | null | undefined; gitDir?: string | null | undefined; now?: Date | undefined;
}): { ok: true; artifact: DirectChatArtifactRow; cloneRelativePath: string | null } | { ok: false; status: number; error: string } {
  if (input.bytes.length === 0) return { ok: false, status: 400, error: "Empty artifact or attachment." };
  if (input.bytes.length > MAX_ARTIFACT_BYTES) return { ok: false, status: 413, error: "Attachment exceeds the 10 MB limit." };
  let resolvedMime: AllowedArtifactMime | null = detectSafeImageMime(input.bytes);
  if (resolvedMime === null && input.kind === "attachment") {
    const req = (input.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (req in ALLOWED_ATTACHMENT_TEXT_MIMES) {
      if (input.bytes.includes(0)) return { ok: false, status: 400, error: "Text attachments cannot contain binary NUL bytes." };
      resolvedMime = req as keyof typeof ALLOWED_ATTACHMENT_TEXT_MIMES;
    }
  }
  if (resolvedMime === null) return { ok: false, status: 415, error: "Unsupported file type. Allowed: PNG, JPEG, WebP, GIF (and plain text, Markdown, JSON for attachments)." };
  if (input.turnId !== null && Number((store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_artifact WHERE turn_id = ?").get(input.turnId) as Record<string, unknown> | undefined)?.["n"] ?? 0) >= MAX_ARTIFACTS_PER_TURN) {
    return { ok: false, status: 429, error: "Artifact cap reached for this turn." };
  }
  const ext = resolvedMime in ALLOWED_IMAGE_MIMES ? ALLOWED_IMAGE_MIMES[resolvedMime as SafeImageMime] : ALLOWED_ATTACHMENT_TEXT_MIMES[resolvedMime as keyof typeof ALLOWED_ATTACHMENT_TEXT_MIMES];
  const id = randomBytes(16).toString("hex"), safeName = sanitizeArtifactFilename(input.filename, ext), sha256 = createHash("sha256").update(input.bytes).digest("hex");
  const subdir = input.kind === "attachment" ? "attachments" : "artifacts", storageRel = join(subdir, input.threadId, `${id}${ext}`);
  mkdirSync(join(input.stateRoot, "direct-chat", subdir, input.threadId), { recursive: true, mode: 0o700 });
  writeFileSync(join(input.stateRoot, "direct-chat", storageRel), input.bytes, { mode: 0o600 });
  let cloneRelativePath: string | null = null;
  if (input.kind === "attachment" && input.clonePath) {
    const managed = assertManagedClonePath(input.stateRoot, input.clonePath); if (!managed.ok) return { ok: false, status: 409, error: managed.error };
    ensureAttachmentsExcludedFromGit(managed.realClone, input.gitDir);
    const attDir = join(managed.realClone, ".toolroll-attachments"), cloneFilename = `${id.slice(0, 8)}-${safeName}`;
    mkdirSync(attDir, { recursive: true, mode: 0o700 }); writeFileSync(join(attDir, cloneFilename), input.bytes, { mode: 0o600 });
    cloneRelativePath = `.toolroll-attachments/${cloneFilename}`;
  }
  const createdAt = (input.now ?? new Date()).toISOString(), sourcePath = input.sourcePath ?? cloneRelativePath;
  store.handle.prepare("INSERT INTO direct_chat_artifact (id, thread_id, turn_id, kind, filename, mime_type, byte_size, sha256, storage_path, source_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, input.threadId, input.turnId, input.kind, safeName, resolvedMime, input.bytes.length, sha256, storageRel, sourcePath, createdAt);
  return { ok: true, cloneRelativePath, artifact: { id, threadId: input.threadId, turnId: input.turnId, kind: input.kind, filename: safeName, mimeType: resolvedMime, byteSize: input.bytes.length, sha256, storagePath: storageRel, sourcePath, createdAt } };
}

/** Removes the files of a message that won't be sent, unless another message in the chat names them. */
export function dropUnusedAttachments(store: Store, input: { stateRoot: string; threadId: string; clonePath: string; left: string; waiting: string }): void {
  const managed = assertManagedClonePath(input.stateRoot, input.clonePath);
  for (const { id, kind, turnId, sourcePath, storagePath } of listArtifactsForThread(store, input.threadId)) {
    if (kind !== "attachment" || turnId !== null || !sourcePath || !/^\.toolroll-attachments\/[^/]+$/.test(sourcePath) || !input.left.includes(sourcePath) || input.waiting.includes(sourcePath)
      || store.handle.prepare("SELECT 1 FROM direct_chat_turn WHERE thread_id = ? AND instr(user_prompt, ?) > 0 LIMIT 1").get(input.threadId, sourcePath)) continue;
    const kept = join(input.stateRoot, "direct-chat", "attachments", input.threadId);
    if (storagePath === join("attachments", input.threadId, basename(storagePath))) rmSync(join(kept, basename(storagePath)), { force: true });
    // The agent can write to its copy, so the folder must still be the one Toolroll made.
    try {
      const folder = managed.ok ? join(managed.realClone, ".toolroll-attachments") : "";
      if (folder && realpathSync(folder) === folder) rmSync(join(folder, basename(sourcePath)), { force: true });
    } catch { /* Already gone, or not a file. */ }
    store.handle.prepare("DELETE FROM direct_chat_artifact WHERE id = ? AND thread_id = ?").run(id, input.threadId);
  }
}

export const listArtifactsForThread = (store: Store, threadId: string): DirectChatArtifactRow[] =>
  (store.handle.prepare("SELECT * FROM direct_chat_artifact WHERE thread_id = ? ORDER BY created_at ASC").all(threadId) as Record<string, unknown>[]).map(mapArtifactRow);

export function getDirectChatArtifact(store: Store, stateRoot: string, threadId: string, artifactId: string): { row: DirectChatArtifactRow; bytes: Buffer } | null {
  if (!/^[0-9a-f]{32}$/.test(threadId) || !/^[0-9a-f]{32}$/.test(artifactId)) return null;
  const raw = store.handle.prepare("SELECT * FROM direct_chat_artifact WHERE id = ? AND thread_id = ?").get(artifactId, threadId) as Record<string, unknown> | undefined;
  if (!raw) return null;
  const row = mapArtifactRow(raw), root = join(stateRoot, "direct-chat"), abs = join(root, row.storagePath);
  try {
    const realRoot = realpathSync(root), realFile = realpathSync(abs), rel = relative(realRoot, realFile);
    return rel === ".." || rel.startsWith("../") || isAbsolute(rel) ? null : { row, bytes: readFileSync(realFile) };
  } catch { return null; }
}

const mapArtifactRow = (raw: Record<string, unknown>): DirectChatArtifactRow => ({
  id: String(raw["id"]), threadId: String(raw["thread_id"]), turnId: strOrNull(raw["turn_id"]),
  kind: raw["kind"] === "attachment" ? "attachment" : "output", filename: String(raw["filename"]), mimeType: String(raw["mime_type"]),
  byteSize: Number(raw["byte_size"]), sha256: String(raw["sha256"]), storagePath: String(raw["storage_path"]),
  sourcePath: strOrNull(raw["source_path"]), createdAt: String(raw["created_at"]),
});

export type WorkspaceImageSnapshot = Map<string, { size: number; mtimeMs: number }>;

export function snapshotWorkspaceImages(clonePath: string, maxFiles = 20_000): WorkspaceImageSnapshot {
  const snap: WorkspaceImageSnapshot = new Map();
  if (!existsSync(clonePath)) return snap;
  let rootReal: string; try { rootReal = realpathSync(clonePath); } catch { return snap; }
  let visited = 0; const stack = [rootReal];
  while (stack.length > 0 && visited < maxFiles) {
    const dir = stack.pop()!; let entries: string[]; try { entries = readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (++visited > maxFiles) break;
      if (SKIPPED_SCAN_DIRS.has(name)) continue;
      const full = join(dir, name); let st; try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) stack.push(full);
      else if (st.isFile() && IMAGE_EXTENSIONS.has(extname(name).toLowerCase()) && st.size > 0 && st.size <= MAX_ARTIFACT_BYTES) snap.set(relative(rootReal, full).replace(/\\/g, "/"), { size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return snap;
}

export function captureNewWorkspaceArtifacts(store: Store, input: {
  stateRoot: string; threadId: string; turnId: string; clonePath: string; before?: WorkspaceImageSnapshot | undefined; sinceMs?: number | undefined; now?: Date | undefined;
}): DirectChatArtifactRow[] {
  const after = snapshotWorkspaceImages(input.clonePath), captured: DirectChatArtifactRow[] = [];
  let rootReal: string; try { rootReal = realpathSync(input.clonePath); } catch { return captured; }
  // A settle that a busy database cut short comes through here again: what it saved is listed once.
  const listed = store.handle.prepare("SELECT 1 FROM direct_chat_artifact WHERE turn_id = ? AND kind = 'output' AND source_path = ?");
  for (const [relPath, meta] of after) {
    if (captured.length >= MAX_ARTIFACTS_PER_TURN) break;
    if (listed.get(input.turnId, relPath) !== undefined) continue;
    if (input.before !== undefined) { const prev = input.before.get(relPath); if (prev && prev.size === meta.size && prev.mtimeMs === meta.mtimeMs) continue; }
    else if (input.sinceMs === undefined || meta.mtimeMs < input.sinceMs) continue;
    try {
      const st = lstatSync(join(rootReal, relPath)); if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_ARTIFACT_BYTES) continue;
      const bytes = readFileSync(join(rootReal, relPath)); if (detectSafeImageMime(bytes) === null) continue;
      const saved = saveDirectChatArtifact(store, { stateRoot: input.stateRoot, threadId: input.threadId, turnId: input.turnId, kind: "output", filename: basename(relPath), bytes, sourcePath: relPath, now: input.now });
      if (saved.ok) captured.push(saved.artifact);
    } catch { continue; }
  }
  return captured;
}

export function extractBase64ImagesFromLine(line: string, _provider: DirectChatProvider): Array<{ filename: string; bytes: Buffer }> {
  const trimmed = line.trim(); if (trimmed === "" || !trimmed.includes("base64")) return [];
  let parsed: unknown; try { parsed = JSON.parse(trimmed); } catch { return []; }
  const out: Array<{ filename: string; bytes: Buffer }> = [];
  const walk = (node: unknown, depth: number): void => {
    if (depth > 8 || out.length >= MAX_ARTIFACTS_PER_TURN || !node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    const obj = node as Record<string, unknown>;
    if (obj["type"] === "image" && obj["source"] && typeof obj["source"] === "object") {
      const src = obj["source"] as Record<string, unknown>;
      if (src["type"] === "base64" && typeof src["data"] === "string" && src["data"].length > 16) {
        try { const bytes = Buffer.from(src["data"], "base64"), mime = detectSafeImageMime(bytes); if (mime !== null && bytes.length <= MAX_ARTIFACT_BYTES) out.push({ filename: `tool-capture-${out.length + 1}${ALLOWED_IMAGE_MIMES[mime]}`, bytes }); } catch { /* ignore */ }
      }
      return;
    }
    for (const val of Object.values(obj)) walk(val, depth + 1);
  };
  walk(parsed, 0); return out;
}

export const imageContentHeaders = (row: DirectChatArtifactRow): Record<string, string> => ({
  "content-type": row.mimeType, "content-disposition": `inline; filename="${row.filename.replace(/"/g, "")}"`,
  "x-content-type-options": "nosniff", "cache-control": "no-store", "content-security-policy": "sandbox; default-src 'none'; img-src 'self'",
});
