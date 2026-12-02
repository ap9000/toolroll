/**
 * Native RPC & JSONL driver for the Pi coding agent (`@mariozechner/pi-coding-agent`).
 *
 * Implements Pi's `pi --mode rpc` stdin/stdout JSONL protocol (as used by Paseo & Orca)
 * and shared JSONL event parsing for both RPC mode (`--mode rpc`) and headless JSON
 * mode (`--mode json`), with strict frame bounds and secret redaction.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { TextDecoder } from "node:util";
import { plainAgentEnv } from "./agent-fence.js";
import { resolveExecutable } from "./attest.js";
import { cleanLiveText, HIDDEN_LINE, liveSecretHit } from "./live-records.js";

/** Maximum byte length of a single incoming Pi JSONL line. */
export const MAX_PI_RPC_LINE_BYTES = 8 * 1024 * 1024;
/** Maximum byte length of a single outgoing Pi RPC command frame. */
export const MAX_PI_RPC_COMMAND_BYTES = 4 * 1024 * 1024;
/** Maximum concurrent in-flight RPC command acknowledgements. */
export const MAX_PI_RPC_PENDING = 64;
const DEFAULT_STOP_GRACE_MS = 1_500;
const MAX_RESULT_PREVIEW_CHARS = 2_000;

export type PiRpcCommand =
  | { id: string; type: "prompt"; message: string; streamingBehavior?: "steer" | "followUp" }
  | { id: string; type: "steer"; message: string }
  | { id: string; type: "follow_up"; message: string }
  | { id: string; type: "abort" }
  | { id: string; type: "get_state" };

export type PiRpcUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  thinkingTokens: number;
  contextTokens: number;
  costUsd: number | null;
};

export type PiRpcEvent =
  | { kind: "session"; sessionId: string }
  | { kind: "text_delta"; delta: string }
  | { kind: "thinking_delta"; delta: string }
  | { kind: "tool_execution_start"; toolCallId: string; toolName: string; detail: string; args: Record<string, unknown> }
  | { kind: "tool_execution_update"; toolCallId: string; toolName: string; partialResult: string }
  | { kind: "tool_execution_end"; toolCallId: string; toolName: string; isError: boolean; result: string }
  | { kind: "turn_end"; usage: PiRpcUsage | null; stopReason: string | null; hasToolResults: boolean; errorMessage: string | null; assistantText: string | null }
  | { kind: "agent_end"; usage: PiRpcUsage | null }
  | { kind: "response"; id: string | null; command: string | null; success: boolean; data: Record<string, unknown> | null; error: string | null }
  | { kind: "error"; message: string }
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null };

export type PiRpcArgsOptions = {
  sessionId?: string | null;
  noSession?: boolean;
  modelId?: string | null;
  thinking?: string | null;
};

export type PiRpcSpawnOptions = PiRpcArgsOptions & {
  cwd: string;
  binary?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stopGraceMs?: number;
  spawnFn?: (binary: string, args: string[], options: SpawnOptions) => ChildProcess;
};

const PI_SIGN_IN_ENV = ["PI_CODING_AGENT_DIR"] as const;

function sanitizePiDisplay(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map(line => {
      const cleaned = cleanLiveText(line);
      return liveSecretHit(cleaned) ? HIDDEN_LINE : cleaned;
    })
    .join("\n");
}

function sanitizePiLine(raw: string): string {
  const cleaned = cleanLiveText(raw).replace(/\s+/g, " ").trim();
  return cleaned === "" ? "" : liveSecretHit(cleaned) ? HIDDEN_LINE : cleaned;
}

const objOrNull = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const finiteNonNeg = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
const nonNegFloat = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

function summarizePiToolArgs(args: Record<string, unknown> | null, homeDir = homedir()): string {
  if (!args) return "";
  for (const key of [
    "command",
    "CommandLine",
    "path",
    "file_path",
    "filePath",
    "file",
    "target",
    "pattern",
    "query",
    "url",
    "description",
  ]) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      let compact = val.split(homeDir).join("~");
      if (compact.startsWith("~/") || compact.startsWith("/")) {
        const parts = compact.split("/").filter(Boolean);
        if (parts.length > 3) compact = parts.slice(-2).join("/");
      }
      return sanitizePiLine(compact.slice(0, 120));
    }
  }
  return "";
}

function stringifyPiResult(raw: unknown): string {
  if (typeof raw === "string") return sanitizePiDisplay(raw.slice(0, MAX_RESULT_PREVIEW_CHARS));
  const obj = objOrNull(raw);
  if (!obj) return "";
  const content = obj["content"];
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      const b = objOrNull(item);
      if (b && typeof b["text"] === "string") texts.push(b["text"]);
    }
    if (texts.length > 0) return sanitizePiDisplay(texts.join("\n").slice(0, MAX_RESULT_PREVIEW_CHARS));
  }
  if (typeof obj["text"] === "string") return sanitizePiDisplay(obj["text"].slice(0, MAX_RESULT_PREVIEW_CHARS));
  if (typeof obj["output"] === "string") return sanitizePiDisplay(obj["output"].slice(0, MAX_RESULT_PREVIEW_CHARS));
  try {
    return sanitizePiDisplay(JSON.stringify(obj).slice(0, MAX_RESULT_PREVIEW_CHARS));
  } catch {
    return "";
  }
}

function extractMessageText(message: Record<string, unknown> | null): string | null {
  if (!message) return null;
  if (typeof message["text"] === "string" && message["text"] !== "") {
    return sanitizePiDisplay(message["text"]);
  }
  const content = message["content"];
  if (typeof content === "string" && content !== "") return sanitizePiDisplay(content);
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const b = objOrNull(block);
      if (b && b["type"] === "text" && typeof b["text"] === "string" && b["text"] !== "") {
        parts.push(b["text"]);
      }
    }
    if (parts.length > 0) return sanitizePiDisplay(parts.join("\n"));
  }
  return null;
}

/** Normalize a Pi usage object into Toolroll's standard token/cost accounting fields. */
export function extractPiUsage(raw: unknown): PiRpcUsage | null {
  const u = objOrNull(raw);
  if (!u) return null;
  const inputTokens = finiteNonNeg(u["input"] ?? u["inputTokens"] ?? u["input_tokens"]);
  const outputTokens = finiteNonNeg(u["output"] ?? u["outputTokens"] ?? u["output_tokens"]);
  const cacheReadTokens = finiteNonNeg(u["cacheRead"] ?? u["cacheReadTokens"] ?? u["cache_read_input_tokens"]);
  const cacheCreationTokens = finiteNonNeg(u["cacheWrite"] ?? u["cacheCreationTokens"] ?? u["cache_creation_input_tokens"]);
  const thinkingTokens = finiteNonNeg(u["thinking"] ?? u["thinkingTokens"] ?? u["thinking_tokens"]);
  const totalTokens = finiteNonNeg(u["totalTokens"] ?? u["total_tokens"]);
  const contextTokens = totalTokens > 0 ? totalTokens : inputTokens + cacheReadTokens + cacheCreationTokens;
  const costObj = objOrNull(u["cost"]);
  const costUsd = nonNegFloat(costObj?.["total"] ?? u["costUsd"] ?? u["total_cost_usd"]);
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0 && thinkingTokens === 0 && costUsd === null) {
    return null;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, thinkingTokens, contextTokens, costUsd };
}

/** Build CLI arguments for spawning `pi --mode rpc`. */
export function buildPiRpcArgs(options: PiRpcArgsOptions = {}): string[] {
  const args = ["--mode", "rpc"];
  const sid = typeof options.sessionId === "string" ? options.sessionId.trim() : "";
  if (sid !== "") {
    args.push("--session", sid);
  } else if (options.noSession === true) {
    args.push("--no-session");
  }
  const model = typeof options.modelId === "string" ? options.modelId.trim() : "";
  if (model !== "" && model !== "default") {
    args.push("--model", model);
  }
  const thinking = typeof options.thinking === "string" ? options.thinking.trim() : "";
  if (thinking !== "") {
    args.push("--thinking", thinking);
  }
  return args;
}

/** Build a sanitized environment for a Pi child process (`PI_CODING_AGENT_DIR` + `HOME`, no Toolroll secrets). */
export function buildPiChildEnv(baseEnv: NodeJS.ProcessEnv = process.env, homeDir = homedir()): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...plainAgentEnv(baseEnv), HOME: baseEnv["HOME"] ?? homeDir };
  for (const name of ["TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", ...PI_SIGN_IN_ENV]) {
    const val = baseEnv[name];
    if (val) out[name] = val;
  }
  const extra = `${homeDir}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  out["PATH"] = out["PATH"] ? `${extra}:${out["PATH"]}` : extra;
  out["GIT_TERMINAL_PROMPT"] = "0";
  return out;
}

/** Serialize and validate one Pi RPC command as a bounded JSONL line. */
export function formatPiRpcCommand(cmd: PiRpcCommand): string {
  const payload: Record<string, unknown> = { id: cmd.id, type: cmd.type };
  if (cmd.type === "prompt") {
    payload["message"] = cmd.message;
    if (cmd.streamingBehavior !== undefined) payload["streamingBehavior"] = cmd.streamingBehavior;
  } else if (cmd.type === "steer" || cmd.type === "follow_up") {
    payload["message"] = cmd.message;
  }
  const line = `${JSON.stringify(payload)}\n`;
  if (Buffer.byteLength(line, "utf8") > MAX_PI_RPC_COMMAND_BYTES) {
    throw new Error(`Pi RPC command exceeds the ${MAX_PI_RPC_COMMAND_BYTES}-byte frame limit.`);
  }
  return line;
}

/**
 * Parse one JSONL stdout line emitted by Pi (`--mode rpc` or `--mode json`)
 * into normalized, secret-scrubbed events.
 */
export function parsePiJsonlLine(line: string, homeDir = homedir()): PiRpcEvent[] {
  const trimmed = line.trim();
  if (trimmed === "" || Buffer.byteLength(trimmed, "utf8") > MAX_PI_RPC_LINE_BYTES) return [];
  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    json = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const events: PiRpcEvent[] = [];
  const type = typeof json["type"] === "string" ? json["type"] : "";

  if (type === "session") {
    const sid = nonEmptyStr(json["id"]) ?? nonEmptyStr(json["sessionId"]) ?? nonEmptyStr(json["session_id"]);
    if (sid) events.push({ kind: "session", sessionId: sid });
    return events;
  }

  if (type === "response") {
    const id = nonEmptyStr(json["id"]);
    const command = nonEmptyStr(json["command"]);
    const success = json["success"] === true;
    const data = objOrNull(json["data"]);
    const rawError = nonEmptyStr(json["error"]);
    const error = rawError ? sanitizePiDisplay(rawError) : null;
    const dataSid = nonEmptyStr(data?.["sessionId"]) ?? nonEmptyStr(data?.["session_id"]);
    if (dataSid) events.push({ kind: "session", sessionId: dataSid });
    events.push({ kind: "response", id, command, success, data, error });
    if (!success && error) {
      events.push({ kind: "error", message: error });
    }
    return events;
  }

  if (type === "message_update") {
    const ame = objOrNull(json["assistantMessageEvent"]);
    const subType = typeof ame?.["type"] === "string" ? ame["type"] : "";
    if (subType === "text_delta") {
      const delta = nonEmptyStr(ame?.["delta"]) ?? nonEmptyStr(ame?.["text"]);
      if (delta !== null) events.push({ kind: "text_delta", delta: sanitizePiDisplay(delta) });
    } else if (subType === "thinking_delta") {
      const delta = nonEmptyStr(ame?.["delta"]) ?? nonEmptyStr(ame?.["thinking"]) ?? nonEmptyStr(ame?.["text"]);
      if (delta !== null) events.push({ kind: "thinking_delta", delta: sanitizePiDisplay(delta) });
    } else if (subType === "error") {
      const errMsg = nonEmptyStr(ame?.["error"]) ?? nonEmptyStr(ame?.["message"]) ?? nonEmptyStr(objOrNull(ame?.["error"])?.["message"]) ?? "Pi returned an error.";
      events.push({ kind: "error", message: sanitizePiDisplay(errMsg) });
    }
    return events;
  }

  if (type === "tool_execution_start") {
    const toolCallId = nonEmptyStr(json["toolCallId"]) ?? nonEmptyStr(json["id"]) ?? randomBytes(8).toString("hex");
    const toolName = sanitizePiLine(nonEmptyStr(json["toolName"]) ?? nonEmptyStr(json["name"]) ?? "Tool") || "Tool";
    const args = objOrNull(json["args"]) ?? objOrNull(json["input"]) ?? {};
    events.push({
      kind: "tool_execution_start",
      toolCallId,
      toolName,
      detail: summarizePiToolArgs(args, homeDir),
      args,
    });
    return events;
  }

  if (type === "tool_execution_update") {
    const toolCallId = nonEmptyStr(json["toolCallId"]) ?? nonEmptyStr(json["id"]) ?? "";
    const toolName = sanitizePiLine(nonEmptyStr(json["toolName"]) ?? nonEmptyStr(json["name"]) ?? "Tool") || "Tool";
    events.push({
      kind: "tool_execution_update",
      toolCallId,
      toolName,
      partialResult: stringifyPiResult(json["partialResult"] ?? json["output"]),
    });
    return events;
  }

  if (type === "tool_execution_end") {
    const toolCallId = nonEmptyStr(json["toolCallId"]) ?? nonEmptyStr(json["id"]) ?? "";
    const toolName = sanitizePiLine(nonEmptyStr(json["toolName"]) ?? nonEmptyStr(json["name"]) ?? "Tool") || "Tool";
    const isError = json["isError"] === true;
    events.push({
      kind: "tool_execution_end",
      toolCallId,
      toolName,
      isError,
      result: stringifyPiResult(json["result"]),
    });
    return events;
  }

  if (type === "turn_end") {
    const msg = objOrNull(json["message"]);
    const usage = extractPiUsage(json["usage"]) ?? extractPiUsage(msg?.["usage"]);
    const stopReason = nonEmptyStr(msg?.["stopReason"]) ?? nonEmptyStr(json["stopReason"]);
    const toolResults = Array.isArray(json["toolResults"]) ? json["toolResults"] : [];
    const rawError = nonEmptyStr(msg?.["errorMessage"]) ?? nonEmptyStr(json["error"]);
    const errorMessage = rawError ? sanitizePiDisplay(rawError) : null;
    events.push({
      kind: "turn_end",
      usage,
      stopReason,
      hasToolResults: toolResults.length > 0,
      errorMessage,
      assistantText: extractMessageText(msg),
    });
    return events;
  }

  if (type === "agent_end") {
    let usage = extractPiUsage(json["usage"]);
    if (usage === null && Array.isArray(json["messages"])) {
      for (let i = json["messages"].length - 1; i >= 0; i -= 1) {
        const msg = objOrNull(json["messages"][i]);
        if (msg && msg["role"] === "assistant") {
          usage = extractPiUsage(msg["usage"]);
          if (usage !== null) break;
        }
      }
    }
    events.push({ kind: "agent_end", usage });
    return events;
  }

  if (type === "error" || type === "extension_error") {
    const errObj = objOrNull(json["error"]);
    const rawMsg =
      nonEmptyStr(json["message"]) ??
      nonEmptyStr(json["error"]) ??
      nonEmptyStr(errObj?.["message"]) ??
      "Pi agent error.";
    events.push({ kind: "error", message: sanitizePiDisplay(rawMsg) });
    return events;
  }

  return events;
}

/**
 * Stateful driver for a live `pi --mode rpc` subprocess.
 * Supports `prompt`, `steer`, `follow_up`, `abort`, and `get_state` over stdin JSONL,
 * and emits secret-scrubbed normalized `PiRpcEvent`s from stdout JSONL.
 */
export class PiRpcClient {
  private readonly options: PiRpcSpawnOptions;
  private readonly listeners = new Set<(event: PiRpcEvent) => void>();
  private readonly pending = new Map<string, { resolve: (data: Record<string, unknown> | null) => void; reject: (err: Error) => void }>();
  private readonly decoder = new TextDecoder("utf-8");
  private child: ChildProcess | null = null;
  private lineBuf = "";
  private activeDeltaLine = "";
  private nextSeq = 1;
  private closing = false;
  private exited = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: PiRpcSpawnOptions) {
    this.options = options;
  }

  onEvent(listener: (event: PiRpcEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  start(): void {
    if (this.child !== null) return;
    if (this.closing) throw new Error("Pi RPC client is already closed.");
    const binary = this.options.binary ?? resolveExecutable("pi");
    if (!binary) throw new Error("pi CLI is not installed on this computer.");
    const args = buildPiRpcArgs(this.options);
    const env = buildPiChildEnv(this.options.env ?? process.env, this.options.homeDir ?? homedir());
    const spawnImpl = this.options.spawnFn ?? spawn;
    const child = spawnImpl(binary, args, {
      cwd: this.options.cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.exited = false;

    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.consumeStdout(typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true }));
    });
    child.stdout?.once("end", () => {
      const tail = this.decoder.decode();
      if (tail !== "") this.consumeStdout(tail);
      if (this.lineBuf.trim() !== "") {
        this.processLine(this.lineBuf);
        this.lineBuf = "";
      }
    });
    child.stderr?.on("data", () => {
      // Drained to prevent backpressure; diagnostics live on structured JSONL error events.
    });
    child.stdin?.on("error", () => {
      this.rejectAllPending(new Error("Pi RPC stdin closed unexpectedly."));
    });
    child.once("error", err => {
      const msg = sanitizePiDisplay(`Pi RPC process error: ${err.message}`);
      this.rejectAllPending(new Error(msg));
      this.emit({ kind: "error", message: msg });
    });
    child.once("exit", (code, signal) => {
      this.exited = true;
      this.rejectAllPending(new Error(`Pi RPC exited (code=${String(code)}, signal=${String(signal)}).`));
      this.emit({ kind: "exit", code, signal });
    });
  }

  private nextId(prefix: string): string {
    return `${prefix}-${this.nextSeq++}`;
  }

  sendCommand(cmd: PiRpcCommand): Promise<Record<string, unknown> | null> {
    if (this.closing) return Promise.reject(new Error("Pi RPC client is closed."));
    if (this.child === null) this.start();
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || this.exited) {
      return Promise.reject(new Error("Pi RPC process is not running."));
    }
    if (this.pending.size >= MAX_PI_RPC_PENDING) {
      return Promise.reject(new Error("Too many pending Pi RPC commands."));
    }
    const frame = formatPiRpcCommand(cmd);
    return new Promise((resolve, reject) => {
      this.pending.set(cmd.id, { resolve, reject });
      try {
        stdin.write(frame, err => {
          if (err) {
            const waiter = this.pending.get(cmd.id);
            if (waiter) {
              this.pending.delete(cmd.id);
              waiter.reject(new Error(`Failed to write Pi RPC command: ${err.message}`));
            }
          }
        });
      } catch (err) {
        this.pending.delete(cmd.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  prompt(message: string, opts?: { id?: string; streamingBehavior?: "steer" | "followUp" }): Promise<Record<string, unknown> | null> {
    const id = opts?.id ?? this.nextId("prompt");
    return this.sendCommand({
      id,
      type: "prompt",
      message,
      ...(opts?.streamingBehavior !== undefined ? { streamingBehavior: opts.streamingBehavior } : {}),
    });
  }

  steer(message: string, id = this.nextId("steer")): Promise<Record<string, unknown> | null> {
    return this.sendCommand({ id, type: "steer", message });
  }

  followUp(message: string, id = this.nextId("follow_up")): Promise<Record<string, unknown> | null> {
    return this.sendCommand({ id, type: "follow_up", message });
  }

  abort(id = this.nextId("abort")): Promise<Record<string, unknown> | null> {
    return this.sendCommand({ id, type: "abort" });
  }

  getState(id = this.nextId("get_state")): Promise<Record<string, unknown> | null> {
    return this.sendCommand({ id, type: "get_state" });
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closing = true;
    this.rejectAllPending(new Error("Pi RPC client closed."));
    const child = this.child;
    if (!child || this.exited) {
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    const graceMs = this.options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    this.closePromise = new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve();
      };
      child.once("exit", done);
      child.once("close", done);
      try { child.stdin?.end(); } catch { /* ignore */ }
      try { child.kill("SIGTERM"); } catch { done(); return; }
      const killTimer = setTimeout(() => {
        if (!this.exited) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
        done();
      }, graceMs);
      killTimer.unref?.();
    });
    return this.closePromise;
  }

  private consumeStdout(chunk: string): void {
    this.lineBuf += chunk;
    if (Buffer.byteLength(this.lineBuf, "utf8") > MAX_PI_RPC_LINE_BYTES) {
      this.lineBuf = "";
      this.emit({ kind: "error", message: "Pi RPC output line exceeded the maximum frame limit." });
      return;
    }
    let idx = this.lineBuf.indexOf("\n");
    while (idx !== -1) {
      const line = this.lineBuf.slice(0, idx);
      this.lineBuf = this.lineBuf.slice(idx + 1);
      this.processLine(line);
      idx = this.lineBuf.indexOf("\n");
    }
  }

  private processLine(line: string): void {
    const events = parsePiJsonlLine(line, this.options.homeDir ?? homedir());
    for (const ev of events) {
      if (ev.kind === "response" && ev.id !== null) {
        const waiter = this.pending.get(ev.id);
        if (waiter) {
          this.pending.delete(ev.id);
          if (ev.success) waiter.resolve(ev.data);
          else waiter.reject(new Error(ev.error ?? `Pi RPC command "${ev.command ?? "unknown"}" failed.`));
        }
      }
      if (ev.kind === "text_delta") {
        // Also check rolling line buffer so credentials split across deltas are redacted.
        const combined = this.activeDeltaLine + ev.delta;
        const nl = combined.lastIndexOf("\n");
        this.activeDeltaLine = nl >= 0 ? combined.slice(nl + 1).slice(-512) : combined.slice(-512);
        if (liveSecretHit(this.activeDeltaLine)) {
          this.emit({ kind: "text_delta", delta: HIDDEN_LINE });
          continue;
        }
      } else if (ev.kind === "turn_end" || ev.kind === "agent_end") {
        this.activeDeltaLine = "";
      }
      this.emit(ev);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
  }

  private emit(event: PiRpcEvent): void {
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch { /* listener error isolated */ }
    }
  }
}

export function createPiRpcClient(options: PiRpcSpawnOptions): PiRpcClient {
  return new PiRpcClient(options);
}
