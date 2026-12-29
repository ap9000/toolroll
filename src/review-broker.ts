/**
 * Dedicated read-only review broker (plan-v2 §2.3).
 *
 * Serves a fixed, bounded, checkout-confined MCP toolset over loopback HTTP with a per-launch
 * Bearer token (timingSafeEqual, revocable on close). Every path read or listed is validated
 * against `repoPath()`, walked segment-by-segment with `lstatSync` to reject symlinks and `.git`,
 * verified as a regular file via `O_NOFOLLOW` + `fstatSync`, and proven inside `realpathSync(checkout)`.
 *
 * Extra broker tools (such as Slice 4's `run_review_check`) attach explicitly via `extraTools`;
 * unknown methods and tools fail closed with JSON-RPC `-32601`.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fence } from "./brief-fence.js";
import { readBoundedHttpBody } from "./broker-body.js";
import { reviewText } from "./review-diff.js";
import { redactSecretLines, scanForSecrets } from "./evidence.js";
import type { ToolSpec } from "./contracts/integration-metadata.js";
import { toolLauncherPath, type ToolLaunchArgs } from "./project-tools.js";
import type { ProviderId } from "./provider.js";

const BODY_LIMIT = 512 * 1024;
const MAX_READ_FILE_BYTES = 64 * 1024;
const MAX_READ_LINES = 400;
// Bound filesystem work even when a large file yields a single short line.
const MAX_READ_CALLS = 256;
const MAX_TOTAL_READ_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_OUTPUT_BYTES = 24 * 1024;
const MAX_SEARCH_FILES_SCANNED = 2_000;

const REVIEW_BROKER_SERVER_NAME = "toolroll-review";
const REVIEW_BROKER_TOKEN_ENV = "TOOLROLL_TOOL_TOKEN";

type RpcMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
type ToolContent = { type: "text"; text: string };
type ReviewBrokerToolResult = { content: ToolContent[]; isError?: boolean };
export type ReviewBrokerToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call: (args: Record<string, unknown>) => Promise<ReviewBrokerToolResult> | ReviewBrokerToolResult;
};

export type ReviewLimit = "reads" | "checks";

export type ReviewBrokerOptions = {
  onLimit?: (kind: ReviewLimit) => void;
  /** The detached read-only candidate checkout root (must exist and be a real directory). */
  checkout: string;
  /** The candidate commit SHA bound to this review broker. */
  head: string;
  /** Toolroll's verified, redacted full candidate diff (exposed read-only via `read_review_patch`). */
  fullPatch?: string;
  /** Controller-verified source slices, keyed by inventory ID, never a checkout path. */
  contextItems?: ReadonlyMap<string, string>;
  /** Additional broker-authored tools (e.g. Slice 4's `run_review_check`). */
  extraTools?: readonly ReviewBrokerToolDef[];
};

export type ReviewBroker = {
  token: string;
  port: number;
  url: string;
  head: string;
  checkout: string;
  toolNames: readonly string[];
  close: () => void;
};

/**
 * Validate a repo-relative POSIX path for read/list/target operations.
 * Refuses empty paths, absolute paths, Windows drive letters, NUL/control characters,
 * `..` segments, empty segments, and `.git` anywhere in the path.
 */
export function repoPath(raw: unknown, options: { allowDot?: boolean; forbidLeadingDash?: boolean } = {}): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > 512) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (options.forbidLeadingDash === true && trimmed.startsWith("-")) return null;
  if (trimmed.includes("\\")) return null;
  if (trimmed === ".") return options.allowDot === true ? "." : null;
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) return null;
  const cleaned = trimmed.replace(/\/+$/, "");
  if (cleaned === "" || cleaned === ".") return options.allowDot === true ? "." : null;
  const parts = cleaned.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || part === ".git") return null;
  }
  return parts.join("/");
}

function insideRoot(child: string, root: string): boolean {
  const rel = relative(root, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * Walk every path segment from `realRoot` down with `lstatSync`, refusing any symlink
 * on any intermediate directory or on the leaf itself. Returns the canonical path only
 * when every component is real and stays strictly inside `realRoot` (or equals `realRoot`
 * when `rel === "."`).
 */
function resolveConfinedPath(
  realRoot: string,
  rel: string,
  expect: "file" | "dir",
): { ok: true; fullPath: string } | { ok: false; reason: string } {
  if (rel === ".") {
    if (expect !== "dir") return { ok: false, reason: "Expected a file path, not the checkout root." };
    try {
      const stat = lstatSync(realRoot);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, reason: "Checkout root is not a real directory." };
      return { ok: true, fullPath: realRoot };
    } catch {
      return { ok: false, reason: "Checkout root is unreadable." };
    }
  }
  const parts = rel.split("/");
  let cursor = realRoot;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "" || part === "." || part === ".." || part === ".git") {
      return { ok: false, reason: `Path segment "${part}" is not allowed.` };
    }
    cursor = join(cursor, part);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      return { ok: false, reason: `Path "${rel}" does not exist in the candidate checkout.` };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: `Path "${rel}" traverses or names a symbolic link, which is refused.` };
    }
    const isLast = i === parts.length - 1;
    if (!isLast) {
      if (!stat.isDirectory()) return { ok: false, reason: `Path "${rel}" has a non-directory ancestor.` };
    } else if (expect === "file") {
      if (!stat.isFile()) return { ok: false, reason: `Path "${rel}" is not a regular file.` };
      if (stat.nlink !== 1) return { ok: false, reason: `Path "${rel}" is a hard-linked file, which is refused.` };
    } else {
      if (!stat.isDirectory()) return { ok: false, reason: `Path "${rel}" is not a directory.` };
    }
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(cursor);
  } catch {
    return { ok: false, reason: `Path "${rel}" could not be canonicalized.` };
  }
  if (!insideRoot(realTarget, realRoot)) {
    return { ok: false, reason: `Path "${rel}" resolves outside the candidate checkout.` };
  }
  return { ok: true, fullPath: realTarget };
}

function readRegularBounded(fullPath: string, realRoot: string, maxBytes: number): { ok: true; bytes: Buffer; truncated: boolean } | { ok: false; reason: string } {
  let fd: number | null = null;
  try {
    fd = openSync(fullPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return { ok: false, reason: "Target is not a single-link regular file." };
    const canonical = realpathSync(fullPath);
    if (!insideRoot(canonical, realRoot)) return { ok: false, reason: "Target resolves outside the candidate checkout." };
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return { ok: true, bytes: buf.subarray(0, offset), truncated: stat.size > maxBytes };
  } catch {
    return { ok: false, reason: "File could not be opened safely." };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function redactAndFence(text: string): string {
  const hits = scanForSecrets(text);
  const clean = hits.length > 0 ? redactSecretLines(text, hits) : text;
  return fence(clean);
}

const okText = (text: string): ReviewBrokerToolResult => ({ content: [{ type: "text", text }] });
const errText = (text: string): ReviewBrokerToolResult => ({ content: [{ type: "text", text }], isError: true });

type ReadTool = Omit<ReviewBrokerToolDef, "call"> & {
  call: (args: Record<string, unknown>) => ReviewBrokerToolResult;
};

function directoryNames(path: string, limit: number): string[] {
  const dir = opendirSync(path);
  const names: string[] = [];
  try {
    while (names.length < limit) {
      const next = dir.readSync();
      if (next === null) break;
      names.push(next.name);
    }
  } finally {
    dir.closeSync();
  }
  return names.sort();
}

function boundedReply(text: string, cap: number): string {
  if (Buffer.byteLength(text) <= cap) return text;
  const note = " [output truncated]";
  const bytes = Buffer.from(text);
  let end = cap - Buffer.byteLength(note);
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end) + note;
}

export function builtInReadTools(
  realRoot: string, fullPatch?: string, contextItems?: ReadonlyMap<string, string>, onLimit?: (kind: ReviewLimit) => void,
): ReviewBrokerToolDef[] {
  let remaining = MAX_TOTAL_READ_BYTES;
  let calls = 0;
  const exhausted = () => {
    remaining = 0;
    onLimit?.("reads");
    return errText(`Toolroll limits each review part to ${MAX_READ_CALLS} reads and 2 MiB of returned text. This part has reached its limit.`);
  };

  const readRepoFile: ReadTool = {
    name: "read_repo_file",
    description: "Read a bounded slice of a regular file inside the read-only candidate checkout.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Repo-relative POSIX file path." },
        startLine: { type: "integer", minimum: 1, description: "1-based start line (default 1)." },
        maxLines: { type: "integer", minimum: 1, maximum: MAX_READ_LINES, description: `Maximum lines to return (default 200, max ${MAX_READ_LINES}).` },
      },
      required: ["path"],
      additionalProperties: false,
    },
    call: args => {
      const rel = repoPath(args["path"]);
      if (rel === null) return errText("Invalid path: supply a repo-relative path without .., symlinks, or .git.");
      const resolved = resolveConfinedPath(realRoot, rel, "file");
      if (!resolved.ok) return errText(resolved.reason);
      const startLine = typeof args["startLine"] === "number" && Number.isInteger(args["startLine"]) && args["startLine"] >= 1
        ? args["startLine"] : 1;
      const maxLines = typeof args["maxLines"] === "number" && Number.isInteger(args["maxLines"]) && args["maxLines"] >= 1
        ? Math.min(args["maxLines"], MAX_READ_LINES) : 200;
      const read = readRegularBounded(resolved.fullPath, realRoot, MAX_READ_FILE_BYTES);
      if (!read.ok) return errText(read.reason);
      if (read.bytes.includes(0)) return errText(`"${rel}" appears to be a binary file.`);
      const allLines = reviewText(read.bytes.toString("utf8")).split("\n");
      const slice = allLines.slice(startLine - 1, startLine - 1 + maxLines);
      const numbered = slice.map((line, idx) => `${startLine + idx}: ${line}`).join("\n");
      const note = read.truncated || startLine - 1 + maxLines < allLines.length
        ? `\n[showing lines ${startLine}-${startLine + slice.length - 1}${read.truncated ? " (file truncated at 64 KiB)" : ` of ${allLines.length}`}]`
        : "";
      return okText(redactAndFence(`${numbered}${note}`));
    },
  };

  const listRepoFiles: ReadTool = {
    name: "list_repo_files",
    description: "List regular files and real directories inside a directory of the read-only candidate checkout (skips symlinks and .git).",
    inputSchema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Optional repo-relative directory path (default '.')." },
        maxEntries: { type: "integer", minimum: 1, maximum: MAX_LIST_ENTRIES, description: `Maximum entries (default ${MAX_LIST_ENTRIES}).` },
      },
      additionalProperties: false,
    },
    call: args => {
      const rel = args["dir"] === undefined ? "." : repoPath(args["dir"], { allowDot: true });
      if (rel === null) return errText("Invalid directory path.");
      const maxEntries = typeof args["maxEntries"] === "number" && Number.isInteger(args["maxEntries"]) && args["maxEntries"] >= 1
        ? Math.min(args["maxEntries"], MAX_LIST_ENTRIES) : MAX_LIST_ENTRIES;
      const resolved = resolveConfinedPath(realRoot, rel, "dir");
      if (!resolved.ok) return errText(resolved.reason);
      let rawEntries: string[];
      try {
        rawEntries = directoryNames(resolved.fullPath, MAX_SEARCH_FILES_SCANNED);
      } catch {
        return errText(`Directory "${rel}" could not be listed.`);
      }
      const listed: string[] = [];
      for (const name of rawEntries) {
        if (listed.length >= maxEntries) break;
        if (name === ".git") continue;
        const child = join(resolved.fullPath, name);
        try {
          const st = lstatSync(child);
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) listed.push(`${name}/`);
          else if (st.isFile() && st.nlink === 1) listed.push(name);
        } catch {
          continue;
        }
      }
      return okText(fence(listed.join("\n") || "(empty)"));
    },
  };

  const searchRepo: ReadTool = {
    name: "search_repo",
    description: "Search plain-text regular files inside the read-only candidate checkout for a literal substring (skips symlinks, .git, and node_modules).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200, description: "Case-sensitive literal substring to search for." },
        dir: { type: "string", description: "Optional repo-relative subdirectory (default '.')." },
        maxMatches: { type: "integer", minimum: 1, maximum: MAX_SEARCH_MATCHES, description: `Maximum matches (default ${MAX_SEARCH_MATCHES}).` },
      },
      required: ["query"],
      additionalProperties: false,
    },
    call: args => {
      const query = args["query"];
      if (typeof query !== "string" || query.length === 0 || query.length > 200 || /[\u0000-\u001f]/.test(query)) {
        return errText("Query must be a non-empty single-line string of at most 200 characters.");
      }
      const rel = args["dir"] === undefined ? "." : repoPath(args["dir"], { allowDot: true });
      if (rel === null) return errText("Invalid directory path.");
      const maxMatches = typeof args["maxMatches"] === "number" && Number.isInteger(args["maxMatches"]) && args["maxMatches"] >= 1
        ? Math.min(args["maxMatches"], MAX_SEARCH_MATCHES) : MAX_SEARCH_MATCHES;
      const resolved = resolveConfinedPath(realRoot, rel, "dir");
      if (!resolved.ok) return errText(resolved.reason);

      const matches: string[] = [];
      let outBytes = 0;
      let entriesLeft = MAX_SEARCH_FILES_SCANNED;
      const stack: string[] = [resolved.fullPath];
      while (stack.length > 0 && matches.length < maxMatches && outBytes < MAX_SEARCH_OUTPUT_BYTES) {
        const current = stack.pop()!;
        let entries: string[];
        try {
          if (entriesLeft === 0) break;
          entries = directoryNames(current, entriesLeft);
          entriesLeft -= entries.length;
        } catch {
          continue;
        }
        for (const name of entries) {
          if (matches.length >= maxMatches || outBytes >= MAX_SEARCH_OUTPUT_BYTES) break;
          if (name === ".git" || name === "node_modules") continue;
          const child = join(current, name);
          let st;
          try {
            st = lstatSync(child);
          } catch {
            continue;
          }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) {
            stack.push(child);
            continue;
          }
          if (!st.isFile() || st.nlink !== 1 || st.size > MAX_SEARCH_FILE_BYTES) continue;
          const read = readRegularBounded(child, realRoot, MAX_SEARCH_FILE_BYTES);
          if (!read.ok || read.bytes.includes(0)) continue;
          const text = read.bytes.toString("utf8");
          if (!text.includes(query)) continue;
          const relPath = relative(realRoot, child).split(sep).join("/");
          const lines = reviewText(text).split("\n");
          for (let i = 0; i < lines.length && matches.length < maxMatches && outBytes < MAX_SEARCH_OUTPUT_BYTES; i++) {
            const line = lines[i]!;
            if (!line.includes(query)) continue;
            const entry = `${relPath}:${i + 1}: ${line.slice(0, 300)}`;
            outBytes += Buffer.byteLength(entry, "utf8") + 1;
            matches.push(entry);
          }
        }
      }
      return okText(redactAndFence(matches.join("\n") || "(no matches)"));
    },
  };

  const tools: ReadTool[] = [readRepoFile, listRepoFiles, searchRepo];
  if (fullPatch !== undefined) {
    const patchSha256 = createHash("sha256").update(fullPatch, "utf8").digest("hex");
    const patchLines = fullPatch === "" ? [] : fullPatch.split("\n");
    const readReviewPatch: ReadTool = {
      name: "read_review_patch",
      description: "Read a bounded slice of Toolroll's verified full candidate diff (including sections omitted from the inlined brief).",
      inputSchema: {
        type: "object",
        properties: {
          ...(contextItems === undefined ? {} : { contextId: { type: "string", description: "Use index to list sealed sources or ctx-N for one item. Omit for the diff." } }),
          startLine: { type: "integer", minimum: 1, description: "1-based start line (default 1)." },
          maxLines: { type: "integer", minimum: 1, maximum: MAX_READ_LINES, description: `Maximum lines to return (default 200, max ${MAX_READ_LINES}).` },
        },
        additionalProperties: false,
      },
      call: args => {
        const startLine = typeof args["startLine"] === "number" && Number.isInteger(args["startLine"]) && args["startLine"] >= 1
          ? args["startLine"] : 1;
        const maxLines = typeof args["maxLines"] === "number" && Number.isInteger(args["maxLines"]) && args["maxLines"] >= 1
          ? Math.min(args["maxLines"], MAX_READ_LINES) : 200;
        const id = args["contextId"];
        const item = typeof id === "string" ? contextItems?.get(id) : undefined;
        if (id !== undefined && item === undefined) return errText("Unknown review context item.");
        const lines = item === undefined ? patchLines : item.split("\n");
        const digest = item === undefined ? patchSha256 : createHash("sha256").update(item).digest("hex");
        if (lines.length === 0) {
          return okText(redactAndFence(`(empty diff)\n[sha256=${patchSha256}]`));
        }
        const budget = MAX_READ_FILE_BYTES;
        const slice = lines.slice(startLine - 1, startLine - 1 + maxLines);
        const outLines: string[] = [];
        let bytes = 0;
        let truncated = false;
        for (let idx = 0; idx < slice.length; idx++) {
          const line = `${startLine + idx}: ${slice[idx]!}`;
          const lineBytes = Buffer.byteLength(line, "utf8") + 1;
          if (bytes + lineBytes > budget) {
            if (outLines.length === 0) return errText("This line exceeds the 64 KiB limit for a single read.");
            truncated = true;
            break;
          }
          bytes += lineBytes;
          outLines.push(line);
        }
        const endLine = outLines.length === 0 ? startLine - 1 : startLine + outLines.length - 1;
        const note = `\n[showing lines ${startLine}-${endLine} of ${lines.length}${truncated ? " (slice truncated at 64 KiB)" : ""}; sha256=${digest}]`;
        return okText(redactAndFence(`${outLines.join("\n")}${note}`));
      },
    };
    tools.push(readReviewPatch);
  }
  // Account synchronously after redaction, line numbering and fencing. Even a batch cannot overdraw the part.
  return tools.map(tool => ({
    ...tool,
    call: args => {
      if (calls >= MAX_READ_CALLS || remaining === 0) return exhausted();
      calls++;
      const result = tool.call(args);
      if (result.isError) return result;
      const text = boundedReply(result.content[0]!.text, tool === searchRepo ? MAX_SEARCH_OUTPUT_BYTES : MAX_READ_FILE_BYTES);
      const size = Buffer.byteLength(text);
      if (size > remaining) return exhausted();
      remaining -= size;
      return okText(text);
    },
  }));
}

const rpcError = (id: unknown, message: string, code = -32000) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const isRequest = (m: RpcMessage) => typeof m.method === "string" && m.id !== undefined && m.id !== null;

/** Start a dedicated, revocable, read-only review MCP broker bound to one canonical checkout + head. */
export async function startReviewBroker(options: ReviewBrokerOptions): Promise<ReviewBroker> {
  const realRoot = realpathSync(options.checkout);
  const rootStat = lstatSync(realRoot);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Review broker checkout must be a real directory.");
  }
  const allTools: ReviewBrokerToolDef[] = [...builtInReadTools(realRoot, options.fullPatch, options.contextItems, options.onLimit), ...(options.extraTools ?? [])];
  const byName = new Map(allTools.map(tool => [tool.name, tool]));
  const token = randomBytes(32).toString("base64url");
  const expected = Buffer.from(`Bearer ${token}`);
  let revoked = false;

  const authorized = (request: IncomingMessage): boolean => {
    const given = Buffer.from(String(request.headers["authorization"] ?? ""));
    return !revoked && given.length === expected.length && timingSafeEqual(given, expected);
  };
  const sendJson = (response: ServerResponse, status: number, payload: unknown): void => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(payload));
  };

  const dispatchOne = async (msg: RpcMessage): Promise<Record<string, unknown> | null> => {
    const method = String(msg.method ?? "");
    if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
    if (!isRequest(msg)) return null;
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: REVIEW_BROKER_SERVER_NAME, version: "1.0.0" },
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id: msg.id, result: {} };
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: allTools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        },
      };
    }
    if (method === "tools/call") {
      const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
      const name = typeof params?.name === "string" ? params.name : "";
      const tool = byName.get(name);
      if (tool === undefined) {
        return rpcError(msg.id, `Unknown or disallowed review tool "${name}".`, -32601);
      }
      const rawArgs = params?.arguments;
      const args = rawArgs !== null && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>) : {};
      try {
        const result = await tool.call(args);
        return { jsonrpc: "2.0", id: msg.id, result };
      } catch (error) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: errText(error instanceof Error ? error.message.slice(0, 300) : "Review tool failed."),
        };
      }
    }
    return rpcError(msg.id, `Method "${method}" is not allowed on the review broker.`, -32601);
  };

  const server = createServer((request, response) => {
    void (async () => {
      if (!authorized(request)) {
        sendJson(response, 401, { error: "Review broker access refused." });
        return;
      }
      if (request.url !== `/mcp/${REVIEW_BROKER_SERVER_NAME}`) {
        sendJson(response, 404, { error: "Unknown review broker endpoint." });
        return;
      }
      if (request.method === "GET") {
        response.writeHead(405, { "content-type": "text/plain" });
        response.end("");
        return;
      }
      if (request.method === "DELETE") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("");
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405, { "content-type": "text/plain" });
        response.end("");
        return;
      }
      const body = await readBoundedHttpBody(request, BODY_LIMIT);
      if (body === null) {
        sendJson(response, 413, rpcError(null, "Request body too large."));
        return;
      }
      let parsed: RpcMessage | RpcMessage[];
      try {
        parsed = JSON.parse(body) as RpcMessage | RpcMessage[];
      } catch {
        sendJson(response, 400, rpcError(null, "Parse error", -32700));
        return;
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      if (messages.length === 0 || messages.some(m => m === null || typeof m !== "object" || Array.isArray(m) || typeof m.method !== "string")) {
        sendJson(response, 400, rpcError(null, "Invalid request", -32600));
        return;
      }
      const replies: Record<string, unknown>[] = [];
      for (const message of messages) {
        if (revoked) return;
        const one = await dispatchOne(message);
        if (one !== null) replies.push(one);
      }
      if (replies.length === 0) {
        response.writeHead(202, { "content-type": "text/plain" });
        response.end("");
        return;
      }
      sendJson(response, 200, Array.isArray(parsed) ? replies : replies[0]);
    })().catch(() => {
      if (!response.headersSent) sendJson(response, 500, rpcError(null, "Review broker error."));
      else response.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    token,
    port,
    url: `http://127.0.0.1:${port}/mcp/${REVIEW_BROKER_SERVER_NAME}`,
    head: options.head,
    checkout: realRoot,
    toolNames: allTools.map(t => t.name),
    close: () => {
      revoked = true;
      server.close();
      server.closeAllConnections();
    },
  };
}

const toml = (value: string): string => JSON.stringify(value);
const tomlList = (values: readonly string[]): string => `[${values.map(toml).join(", ")}]`;

/**
 * Package a running ReviewBroker into provider-specific CLI tool args inside a private `0700` `so-tools-` folder.
 * Claude receives `--mcp-config <file>`; Codex/OpenRouter receive `-c mcp_servers.toolroll-review.*` through
 * `tool-launcher.js` with `enabled_tools` pinned to the broker's exact tool names.
 */
export function prepareReviewBrokerArgs(
  broker: ReviewBroker,
  provider: ProviderId,
  options: { launcher?: string; node?: string } = {},
): ToolLaunchArgs {
  const dir = mkdtempSync(join(tmpdir(), "so-tools-"));
  chmodSync(dir, 0o700);
  const cleanup = () => {
    rmSync(dir, { recursive: true, force: true });
  };
  if (provider === "claude") {
    const file = join(dir, "mcp.json");
    writeFileSync(
      file,
      JSON.stringify({
        mcpServers: {
          [REVIEW_BROKER_SERVER_NAME]: {
            type: "http",
            url: broker.url,
            headers: { Authorization: `Bearer ${broker.token}` },
          },
        },
      }),
      { mode: 0o600 },
    );
    return {
      argv: ["--mcp-config", file],
      env: { MCP_TIMEOUT: "60000" },
      omitEnv: [],
      cleanup,
      privateDir: dir,
      brokerPort: broker.port,
    };
  }
  if (provider === "codex" || provider === "openrouter") {
    const file = join(dir, `${REVIEW_BROKER_SERVER_NAME}.json`);
    const relay: ToolSpec = {
      name: REVIEW_BROKER_SERVER_NAME,
      about: "Toolroll dedicated read-only review broker",
      transport: "http",
      command: null,
      args: [],
      url: broker.url,
      secrets: [{ name: REVIEW_BROKER_TOKEN_ENV, optional: false }],
      bearer: REVIEW_BROKER_TOKEN_ENV,
      headerSecrets: {},
    };
    writeFileSync(file, JSON.stringify({ spec: relay, values: { [REVIEW_BROKER_TOKEN_ENV]: broker.token } }), { mode: 0o600 });
    const key = `mcp_servers.${REVIEW_BROKER_SERVER_NAME}`;
    const launcher = options.launcher ?? toolLauncherPath(dir);
    const node = options.node ?? process.execPath;
    return {
      argv: [
        "-c", `${key}.command=${toml(node)}`,
        "-c", `${key}.args=${tomlList([launcher, file])}`,
        "-c", `${key}.startup_timeout_sec=60`,
        "-c", `${key}.default_tools_approval_mode="approve"`,
        "-c", `${key}.enabled_tools=${tomlList(broker.toolNames)}`,
      ],
      env: {},
      omitEnv: [],
      cleanup,
      privateDir: dir,
      brokerPort: broker.port,
    };
  }
  return { argv: [], env: {}, omitEnv: [], cleanup, privateDir: dir, brokerPort: broker.port };
}
