/**
 * Lead chat attachment helpers: validation (images, PDFs, text/code up to 10 MiB),
 * base64 encoding, formatting, and immediate upload via POST /chat/attachments.
 */
import { keyed } from "./mutation-key.js";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const ATTACHMENT_ACCEPT = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/*",
  ".md", ".txt", ".log", ".csv", ".json", ".yaml", ".yml", ".toml", ".xml",
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".rs", ".swift", ".go",
  ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".rb", ".php", ".sh", ".zsh",
  ".css", ".scss", ".html", ".sql", ".graphql", ".diff", ".patch", ".ini", ".cfg",
].join(",");

const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const ALLOWED_EXACT_MIMES = new Set([
  "application/pdf",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-javascript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "application/graphql",
]);
const ALLOWED_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".pdf",
  ".txt", ".md", ".markdown", ".log", ".csv", ".tsv", ".json", ".jsonl",
  ".yaml", ".yml", ".toml", ".xml", ".svg", ".ini", ".cfg", ".conf", ".env",
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rs", ".swift", ".go", ".java", ".kt", ".scala",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb", ".php",
  ".sh", ".bash", ".zsh", ".fish", ".ps1",
  ".css", ".scss", ".less", ".html", ".htm", ".sql", ".graphql", ".gql",
  ".diff", ".patch", ".dockerfile", ".makefile",
]);

const EXTENSION_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".html": "text/html",
  ".css": "text/css",
  ".xml": "application/xml",
};

type UploadedAttachment = {
  id: string;
  filename: string;
  mime: string;
  bytes: number;
};

function extOf(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? filename;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Infer a clean MIME type when the browser leaves `file.type` empty (common for code files). */
function resolveAttachmentMime(file: Pick<File, "name" | "type">): string {
  const raw = file.type.trim().toLowerCase();
  if (raw !== "" && raw !== "application/octet-stream") return raw;
  return EXTENSION_MIMES[extOf(file.name)] ?? "text/plain";
}

/** Validate an attachment before reading or uploading. Returns null when accepted, or a plain-language problem. */
export function validateAttachmentFile(file: Pick<File, "name" | "type" | "size">): string | null {
  if (file.size <= 0) return "That file is empty.";
  if (file.size > MAX_ATTACHMENT_BYTES) return "Files must be 10 MiB or smaller.";
  const mime = file.type.trim().toLowerCase();
  const ext = extOf(file.name);
  if (ALLOWED_IMAGE_MIMES.has(mime) || ALLOWED_EXACT_MIMES.has(mime) || mime.startsWith("text/")) return null;
  if (ext !== "" && ALLOWED_EXTENSIONS.has(ext)) return null;
  return "Attach an image (PNG, JPEG, WebP, GIF), PDF, or text/code file.";
}

/** Human-readable byte size for attachment pills ("420 B", "12 KB", "1.4 MB"). */
export function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Encode raw bytes as standard base64 in chunks so large files never hit call-stack limits. */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    const slice = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length));
    let part = "";
    for (let i = 0; i < slice.length; i += 1) part += String.fromCharCode(slice[i]!);
    binary += part;
  }
  return btoa(binary);
}

async function readFileBytes(file: Blob): Promise<Uint8Array> {
  if (typeof file.arrayBuffer === "function") return new Uint8Array(await file.arrayBuffer());
  return await new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read file."));
    reader.readAsArrayBuffer(file);
  });
}

export type UploadAttachmentResult =
  | { ok: true; attachment: UploadedAttachment }
  | { ok: false; error: string };

/** Upload one file immediately to POST /chat/attachments using JSON + CSRF header/token. */
export async function uploadChatAttachment(
  file: File,
  csrf: string,
  fetcher: typeof fetch = fetch,
): Promise<UploadAttachmentResult> {
  const problem = validateAttachmentFile(file);
  if (problem !== null) return { ok: false, error: problem };
  let dataBase64: string;
  try {
    dataBase64 = bytesToBase64(await readFileBytes(file));
  } catch {
    return { ok: false, error: "Could not read that file." };
  }
  const filename = file.name.trim() || "attachment";
  const mime = resolveAttachmentMime(file);
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (csrf !== "") headers["x-csrf-token"] = csrf;
    const response = await fetcher("/chat/attachments", {
      method: "POST",
      credentials: "same-origin",
      headers: keyed(headers),
      body: JSON.stringify({ ...(csrf !== "" ? { csrf } : {}), filename, mime, dataBase64 }),
    });
    const payload = await response.json().catch(() => null) as {
      ok?: unknown;
      said?: unknown;
      error?: unknown;
      attachment?: Partial<UploadedAttachment>;
    } | null;
    if (!response.ok || payload?.ok !== true || !payload.attachment || typeof payload.attachment.id !== "string") {
      const reason = typeof payload?.said === "string" ? payload.said
        : typeof payload?.error === "string" ? payload.error
        : "Couldn't upload that file. Try again.";
      return { ok: false, error: reason };
    }
    return {
      ok: true,
      attachment: {
        id: payload.attachment.id,
        filename: typeof payload.attachment.filename === "string" ? payload.attachment.filename : filename,
        mime: typeof payload.attachment.mime === "string" ? payload.attachment.mime : mime,
        bytes: typeof payload.attachment.bytes === "number" ? payload.attachment.bytes : file.size,
      },
    };
  } catch {
    return { ok: false, error: "Couldn't upload that file. Check your connection and try again." };
  }
}
