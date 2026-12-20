/** Shared helpers for Direct Chat views: agent labels, step formatting, attachment parsing/upload, and draft keys. */
import type {
  BrowserDirectChatAgent,
  BrowserDirectChatArtifact,
  BrowserDirectChatDetailView,
  BrowserDirectChatModelItem,
  BrowserDirectChatTool,
} from "../views/extra-types.js";
import { liveStatusLabel, workTime } from "../lead-work.js";
import { keyed } from "../mutation-key.js";

export const MAX_DIRECT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const DIRECT_ATTACHMENT_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,text/plain,text/markdown,application/json,.png,.jpg,.jpeg,.webp,.gif,.txt,.md,.json";

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const TEXT_MIMES = new Set(["text/plain", "text/markdown", "application/json"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
};

const TRUSTED_ARTIFACT_URL = /^\/engine\/direct-chats\/[a-f0-9]{32}\/artifacts\/[a-f0-9]{32}$/;

export function isTrustedArtifactUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && TRUSTED_ARTIFACT_URL.test(url);
}

export const HEX32_RE = /^[0-9a-f]{32}$/;

export function pendingPromptHeadline(kind: string, agent: string): string {
  const subject = agent.trim() || "Claude";
  switch (kind) {
    case "permission": return `${subject} is asking for permission`;
    case "question": return `${subject} is asking a question`;
    case "menu": return `${subject} is asking for a choice`;
    case "trust": return `${subject} is asking to trust this folder`;
    default: return `${subject} needs your answer`;
  }
}

export const directDraftKey = (threadId: string): string => "toolroll.direct-draft:" + threadId;
export const directPrompt = (text: string): string => text.replace(/\r\n/g, "\n").trim();

/** 32 lowercase hex characters for idempotent Direct Chat send requests. */
export function makeHex32RequestId(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

/** The agents a picker offers: the server's inventory, or one per agent its models name. */
export function chatAgentsOf(
  agents: readonly BrowserDirectChatAgent[] | undefined,
  models: readonly BrowserDirectChatModelItem[],
): readonly BrowserDirectChatAgent[] {
  if (agents !== undefined && agents.length > 0) return agents;
  return [...new Set(models.map(m => m.provider))].map(id => ({
    id,
    label: id.charAt(0).toUpperCase() + id.slice(1),
    ready: true,
    mark: null,
    reason: null,
    fix: null,
  }));
}

/** An effort level as a person reads it: "Extra high", never "xhigh". */
export function effortWords(effort: string): string {
  return effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

export function agentLabel(agents: readonly BrowserDirectChatAgent[], id: string): string {
  return agents.find(a => a.id === id)?.label ?? id;
}

/** Format a provider capacity / connection error plainly without repeating raw internals. */
export function capacityProblem(provider: string, message: string): string | null {
  if (/failed to fetch|networkerror|network request failed|connection timed out/i.test(message)) {
    return "Couldn’t reach " + provider + ". Check your connection and try again.";
  }
  const limit = /rate.?limit|usage limit|too many requests|\b429\b/i.test(message);
  if (!limit && !/overloaded|server busy|provider busy|temporarily unavailable|at capacity/i.test(message)) return null;
  const delay = /(?:retry|try again) (?:after|in) (\d+(?:\.\d+)? ?(?:seconds?|minutes?|hours?|ms|s|m|h))\b/i.exec(message)?.[1];
  return provider + (limit ? " reached its usage limit." : " was busy.") + (delay ? " It suggested waiting " + delay + "." : " Try again later.");
}

export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export function isWebSearchTool(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "web search" || lower === "websearch" || lower === "web_search" || lower === "google_web_search" || lower === "search_web";
}

/** Plain-English step row text, both finished ("Read src/checkout/tax.js") and live ("Reading src/checkout/tax.js"). */
export function formatToolStep(tool: Pick<BrowserDirectChatTool, "name" | "detail">, active = false): string {
  const name = tool.name.trim();
  const lower = name.toLowerCase();
  const detail = tool.detail.replace(/\s+/g, " ").trim();

  if (isWebSearchTool(name)) {
    if (active) {
      const m = /^Searched the web for (.+)$/i.exec(detail);
      if (m) return `Searching the web for ${m[1]}`;
      if (/^Searched the web$/i.test(detail) || detail === "") return "Searching the web";
      return `Searching the web for ${detail}`;
    }
    if (/^Searched the web\b/i.test(detail)) return detail;
    return detail === "" ? "Searched the web" : `Searched the web for ${detail}`;
  }

  switch (lower) {
    case "read":
    case "view_file":
    case "read_file":
      return active ? (detail ? `Reading ${detail}` : "Reading a file") : (detail ? `Read ${detail}` : "Read a file");
    case "edit":
    case "multiedit":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "sed_file":
      return active ? (detail ? `Editing ${detail}` : "Editing files") : (detail ? `Edited ${detail}` : "Edited files");
    case "write":
    case "write_to_file":
      return active ? (detail ? `Writing ${detail}` : "Writing a file") : (detail ? `Wrote ${detail}` : "Wrote a file");
    case "run":
    case "bash":
    case "run_command":
    case "command_execution":
      return active ? (detail ? `Running ${detail}` : "Running a command") : (detail ? `Ran ${detail}` : "Ran a command");
    case "webfetch":
    case "fetch":
    case "web_fetch":
    case "read_url_content":
      return active ? (detail ? `Fetching ${detail}` : "Fetching a page") : (detail ? `Fetched ${detail}` : "Fetched a page");
    case "search":
    case "grep":
    case "grep_search":
      return active ? (detail ? `Searching ${detail}` : "Searching code") : (detail ? `Searched ${detail}` : "Searched code");
    case "glob":
    case "browse":
    case "list_dir":
    case "find_by_name":
      return active ? (detail ? `Listing ${detail}` : "Listing files") : (detail ? `Listed ${detail}` : "Listed files");
    case "todowrite":
    case "plan":
      return active ? "Updating the plan" : "Updated the plan";
    case "note":
      return detail || name || "Note";
    default:
      if (active) return detail ? `Using ${name || "tool"} (${detail})` : `Using ${name || "tool"}`;
      return detail ? `${name || "Tool"} ${detail}` : (name || "Used a tool");
  }
}

export type DirectChatTurnItem = BrowserDirectChatDetailView["turns"][number];

/** Duration of a finished turn in milliseconds, or null when timestamps are missing or invalid. */
export function turnDurationMs(turn: Pick<DirectChatTurnItem, "createdAt" | "finishedAt">): number | null {
  if (!turn.createdAt || !turn.finishedAt) return null;
  const start = Date.parse(turn.createdAt);
  const end = Date.parse(turn.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

/** Folded summary row for finished work: "Worked for 16s, 7 steps". */
export function workFoldLabel(stepCount: number, durationMs: number | null): string {
  const steps = stepCount === 1 ? "1 step" : `${stepCount} steps`;
  if (durationMs === null) return `Worked, ${steps}`;
  return `Worked for ${workTime(durationMs)}, ${steps}`;
}

/** Live status line while a turn is running: names the actual current step, never "Working on it". */
export function liveActivityForTurn(turn: Pick<DirectChatTurnItem, "tools" | "assistantText" | "liveActivity">): string {
  const tools = turn.tools ?? [];
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    if (tools[i]!.status === "running") return formatToolStep(tools[i]!, true);
  }
  if (turn.assistantText.trim() !== "") return "Writing";
  const raw = liveStatusLabel(turn.liveActivity, "Thinking");
  if (/^(?:working|wrote an update)\.?$/i.test(raw)) return "Thinking";
  return raw;
}

// ---- Attachment parsing (for sent bubbles) and uploading (for composer) ----

export type ParsedPromptAttachment = {
  id: string;
  filename: string;
  path: string;
  isImage: boolean;
  url: string | null;
  mimeType: string | null;
  byteSize: number | null;
};

function extOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function basenameOf(path: string): string {
  const clean = path.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function isImageAttachment(mimeType: string | null | undefined, filename: string): boolean {
  if (mimeType && IMAGE_MIMES.has(mimeType.split(";")[0]!.trim().toLowerCase())) return true;
  return IMAGE_EXTS.has(extOf(filename));
}

function matchArtifact(
  path: string,
  filenameHint: string | null,
  artifacts: readonly BrowserDirectChatArtifact[],
): BrowserDirectChatArtifact | null {
  const norm = path.replace(/\\/g, "/").trim();
  const exact = artifacts.find(a => a.sourcePath === norm);
  if (exact) return exact;
  if (norm.startsWith(".toolroll-attachments/")) {
    const base = basenameOf(norm);
    const byBase = artifacts.find(a => a.sourcePath !== null && basenameOf(a.sourcePath) === base);
    if (byBase) return byBase;
    const prefix = /^([a-f0-9]{8})-/.exec(base)?.[1];
    if (prefix) {
      const byPrefix = artifacts.find(a => a.id.startsWith(prefix));
      if (byPrefix) return byPrefix;
    }
  }
  if (filenameHint) {
    const byName = artifacts.find(a => a.filename === filenameHint && a.kind === "attachment");
    if (byName) return byName;
  }
  return null;
}

function buildParsedAttachment(
  path: string,
  filenameHint: string | null,
  artifacts: readonly BrowserDirectChatArtifact[],
  seenIndex: number,
): ParsedPromptAttachment {
  const matched = matchArtifact(path, filenameHint, artifacts);
  const filename = matched?.filename ?? (filenameHint && filenameHint.trim() !== "" ? filenameHint.trim() : basenameOf(path));
  const safeUrl = matched && isTrustedArtifactUrl(matched.url) ? matched.url : null;
  const mimeType = matched?.mimeType ?? null;
  return {
    id: matched?.id ?? `ref-${seenIndex}-${path}`,
    filename,
    path,
    isImage: safeUrl !== null && isImageAttachment(mimeType, filename),
    url: safeUrl,
    mimeType,
    byteSize: matched?.byteSize ?? null,
  };
}

/**
 * Extract attachment references from a user prompt so the sent bubble renders uploaded images/chips instead of raw
 * `[Attachment: ...](.toolroll-attachments/...)`, `Attached images in this workspace:`, or `Attached context:` text.
 * Only trusted `.toolroll-attachments/...` paths (or paths matching server-saved artifacts) are ever resolved to image
 * URLs — arbitrary external or javascript: URLs are left as plain text and never turned into images or links.
 */
export function parseUserPromptAttachments(
  prompt: string,
  artifacts: readonly BrowserDirectChatArtifact[] = [],
): { text: string; attachments: ParsedPromptAttachment[] } {
  const found: ParsedPromptAttachment[] = [];
  const seenPaths = new Set<string>();
  const addRef = (path: string, filenameHint: string | null): void => {
    const clean = path.trim();
    if (clean === "" || seenPaths.has(clean)) return;
    seenPaths.add(clean);
    found.push(buildParsedAttachment(clean, filenameHint, artifacts, found.length));
  };

  // 1. Inline `[Attachment: filename](.toolroll-attachments/...)` references.
  let working = prompt.replace(/\r\n?/g, "\n").replace(
    /\[Attachment:\s*([^\]\n]+)\]\((\.toolroll-attachments\/[^)\s]+)\)/g,
    (_full, rawName: string, relPath: string) => {
      addRef(relPath, rawName.trim());
      return "";
    },
  );

  // 2. `Attached images in this workspace:\n- .toolroll-attachments/...` (WorkbenchStore.swift format).
  working = working.replace(
    /(?:^|\n\n?)Attached images in this workspace:\n((?:- \.toolroll-attachments\/[^\n]+\n?)+)/g,
    (_full, listBlock: string) => {
      for (const line of listBlock.split("\n")) {
        const m = /^-\s+(\.toolroll-attachments\/.+)$/.exec(line.trim());
        if (m) addRef(m[1]!, null);
      }
      return "";
    },
  );

  // 3. `Attached context:\n- Image: ... / - File: ...` (ComposerAttachmentStore format).
  const lines = working.split("\n");
  let markerIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i]!.trim() === "Attached context:") { markerIdx = i; break; }
  }
  if (markerIdx >= 0) {
    const tail = lines.slice(markerIdx + 1);
    const parsedTail: Array<{ path: string; isLocalAttachment: boolean }> = [];
    let validBlock = true;
    for (const rawLine of tail) {
      const trimmed = rawLine.trim();
      if (trimmed === "") continue;
      const m = /^-\s+(Image|File|Folder):\s+(.+)$/.exec(trimmed);
      if (!m) {
        validBlock = false;
        break;
      }
      const rawTarget = m[2]!.trim().replace(/\s+\(\d+\s*[×x]\s*\d+\)$/, "").trim();
      if (rawTarget === "") {
        validBlock = false;
        break;
      }
      parsedTail.push({
        path: rawTarget,
        isLocalAttachment: rawTarget.startsWith(".toolroll-attachments/") || artifacts.some(a => a.sourcePath === rawTarget),
      });
    }
    if (validBlock && parsedTail.length > 0 && parsedTail.every(item => item.isLocalAttachment)) {
      for (const item of parsedTail) addRef(item.path, null);
      working = lines.slice(0, markerIdx).join("\n");
    }
  }

  return {
    text: working.replace(/\n{3,}/g, "\n\n").trim(),
    attachments: found,
  };
}

export type UploadedDirectAttachment = {
  id: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  url: string;
  cloneRelativePath: string;
  previewUrl?: string;
};

/** Exact prompt text sent to the agent when files/images are attached (matches mac/Sources/ToolrollApp/WorkbenchStore.swift). */
export function composeDirectChatPrompt(text: string, attachments: readonly UploadedDirectAttachment[]): string {
  const trimmed = text.trim();
  const images = attachments.filter(a => isImageAttachment(a.mimeType, a.filename));
  const files = attachments.filter(a => !isImageAttachment(a.mimeType, a.filename));
  const parts: string[] = [];
  if (trimmed !== "") parts.push(trimmed);
  if (images.length > 0) {
    parts.push("Attached images in this workspace:\n" + images.map(a => `- ${a.cloneRelativePath}`).join("\n"));
  }
  if (files.length > 0) {
    parts.push("Attached context:\n" + files.map(a => `- File: ${a.cloneRelativePath}`).join("\n"));
  }
  return parts.join("\n\n");
}

function resolveDirectMime(file: Pick<File, "name" | "type">): string {
  const raw = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (IMAGE_MIMES.has(raw) || TEXT_MIMES.has(raw)) return raw;
  return EXT_TO_MIME[extOf(file.name)] ?? raw;
}

export function validateDirectChatFile(file: Pick<File, "name" | "type" | "size">): string | null {
  if (file.size <= 0) return "That file is empty.";
  if (file.size > MAX_DIRECT_ATTACHMENT_BYTES) return "Files must be 10 MB or smaller.";
  const mime = resolveDirectMime(file);
  if (IMAGE_MIMES.has(mime) || TEXT_MIMES.has(mime)) return null;
  return "Attach a PNG, JPEG, WebP, GIF image, or a plain text, Markdown, or JSON file.";
}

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

export type DirectUploadResult =
  | { ok: true; attachment: UploadedDirectAttachment }
  | { ok: false; error: string };

/** Upload one picture or file to POST /engine/direct-chats/<id>/attachments. */
export async function uploadDirectChatAttachment(
  threadId: string,
  file: File,
  csrf: string,
  fetcher: typeof fetch = fetch,
): Promise<DirectUploadResult> {
  const problem = validateDirectChatFile(file);
  if (problem !== null) return { ok: false, error: problem };
  let dataBase64: string;
  try {
    dataBase64 = bytesToBase64(await readFileBytes(file));
  } catch {
    return { ok: false, error: "Couldn’t read that file." };
  }
  const filename = file.name.trim() || "attachment";
  const mimeType = resolveDirectMime(file);
  try {
    const body = new URLSearchParams({ csrf, filename, mimeType, dataBase64 });
    const res = await fetcher(`/engine/direct-chats/${encodeURIComponent(threadId)}/attachments`, {
      method: "POST",
      credentials: "same-origin",
      headers: keyed({ "content-type": "application/x-www-form-urlencoded", accept: "application/json" }),
      body: body.toString(),
    });
    const data = await res.json().catch(() => null) as {
      ok?: unknown;
      error?: unknown;
      cloneRelativePath?: unknown;
      artifact?: Partial<BrowserDirectChatArtifact>;
    } | null;
    if (
      !res.ok
      || data?.ok !== true
      || !data.artifact
      || typeof data.artifact.id !== "string"
      || typeof data.cloneRelativePath !== "string"
      || data.cloneRelativePath === ""
    ) {
      const reason = typeof data?.error === "string" ? data.error : "Couldn’t upload that file. Try again.";
      return { ok: false, error: reason };
    }
    const url = typeof data.artifact.url === "string" && isTrustedArtifactUrl(data.artifact.url)
      ? data.artifact.url
      : `/engine/direct-chats/${encodeURIComponent(threadId)}/artifacts/${encodeURIComponent(data.artifact.id)}`;
    return {
      ok: true,
      attachment: {
        id: data.artifact.id,
        filename: typeof data.artifact.filename === "string" ? data.artifact.filename : filename,
        mimeType: typeof data.artifact.mimeType === "string" ? data.artifact.mimeType : mimeType,
        byteSize: typeof data.artifact.byteSize === "number" ? data.artifact.byteSize : file.size,
        url,
        cloneRelativePath: data.cloneRelativePath,
      },
    };
  } catch {
    return { ok: false, error: "Couldn’t upload that file. Check your connection and try again." };
  }
}
