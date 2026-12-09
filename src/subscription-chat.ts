/**
 * Subscription-backed transport for the lead.
 *
 * The direct API transport owns dollar reservations and native function
 * calls. A cached Codex or Claude login has neither an API key nor a
 * truthful dollar meter, so this adapter runs the local harness in a clean
 * temporary directory and asks for the same tool-call envelope as strict
 * structured JSON. The harness receives no repository path, no project
 * instructions, no MCP servers, and no executable tool surface. Tool calls
 * are still interpreted and executed by lead.ts, where every act remains a
 * proposal that needs a human confirmation card.
 */
import { takeEvalDispatch } from "./eval-gate.js";
import { deterministicJson } from "./canonical-json.js";
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LEAD_MAX_CALLS_PER_STEP,
  LEAD_STEP_TEXT_CAP_BYTES,
  LEAD_TOOL_CALL_CAP_BYTES,
  LEAD_TOOL_CALL_ID_CAP_BYTES,
  strictJsonParse,
  tokenCount,
  type LeadHistoryMessage,
  type LeadImageAttachment,
  type LeadProviderAnswer,
  type LeadToolCall,
  type LeadToolSchema,
} from "./converse.js";
import { run } from "./exec.js";
import { CLAUDE_NO_TOOLS_ARGS, claudeModelArgs, ensureFixedEmptyDir, ensureStaticPromptFile, type CommandRunner } from "./claude-print.js";
import { claudeStreamReader } from "./lead-progress.js";
import { resolveExecutable } from "./attest.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import type { SubscriptionChatProviderId } from "./store.js";
import { claudeLimitsOf, noteLimits } from "./provider-limits.js";
import { claudeBillingFrom } from "./spend.js";
import { primaryResultEvent, topLevelEvent } from "./stream-scope.js";
import { claudeResultReport, codexUsageReport, reportedModelOf, type ClaudeInitModel, type ProviderReport } from "./reported-usage.js";

export type SubscriptionLeadEffort = "low" | "medium" | "high";

export type SubscriptionLeadRequest = {
  provider: SubscriptionChatProviderId;
  /** `default` lets the authenticated harness choose its current default. */
  model: string;
  system: string;
  /** Active global + project Standing Directions injected whole right after the static system prefix (never truncated). */
  standingDirections?: string;
  dataDocument: string;
  history: readonly LeadHistoryMessage[];
  tools: readonly LeadToolSchema[];
  /** Number of leading static core tools in `tools` (placed in the cached system prompt); trailing tools found mid-reply ride in the user message so the static system prefix never invalidates. */
  coreToolsCount?: number;
  /** A structured answer of another shape (the memory pass's verdict): this JSON Schema is the harness's
   * `--json-schema` (Codex's `--output-schema`) in place of the lead envelope, and its JSON text comes back as the
   * answer's text, unread, for the caller's own schema to parse. */
  outputSchema?: Record<string, unknown>;
  /** Thinking effort for Claude subscription turns (`low` for wake/status/one-shot turns, `medium` for operator turns). */
  effort?: SubscriptionLeadEffort;
  /** Optional Claude prompt-cache TTL override (`5m` for one-shot helpers whose prefix never repeats). */
  cacheTtl?: "5m" | "1h";
  timeoutMs: number;
  /** The turn's own deadline: aborting it ends the harness's whole process group. */
  signal?: AbortSignal;
  /** The reply as it is written, cumulative, when the harness can stream it
   * (Claude). Display only: the finished answer is still parsed whole. */
  onText?: (text: string) => void;
  /** Validated user-attached images for the current turn (passed via native multimodal input). */
  images?: readonly LeadImageAttachment[];
  /** Per-step budget & time remaining stamp (appended to userMessage, never mutating the static cached system prompt). */
  stepBudget?: string;
};

export type SubscriptionLeadRunner = (
  request: SubscriptionLeadRequest,
) => Promise<{ ok: true; answer: LeadProviderAnswer } | { ok: false; problem: string; quiet?: boolean }>;


const RESPONSE_CAP_BYTES = 65_536;

export function subscriptionLeadOutputSchema(tools: readonly LeadToolSchema[]): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      text: { type: "string", maxLength: LEAD_STEP_TEXT_CAP_BYTES },
      // With no tools offered there is nothing to name: an empty enum is not
      // a valid schema, so the calls array is simply required to be empty.
      calls: tools.length === 0 ? { type: "array", maxItems: 0 } : {
        type: "array",
        maxItems: LEAD_MAX_CALLS_PER_STEP,
        items: {
          type: "object",
          properties: {
            id: { type: "string", minLength: 1, maxLength: LEAD_TOOL_CALL_ID_CAP_BYTES },
            name: { type: "string", enum: tools.map(tool => tool.name).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) },
            argumentsJson: { type: "string", maxLength: LEAD_TOOL_CALL_CAP_BYTES },
          },
          required: ["id", "name", "argumentsJson"],
          additionalProperties: false,
        },
      },
    },
    required: ["text", "calls"],
    additionalProperties: false,
  };
}

/** Split the subscription prompt into its static cacheable system prefix and per-turn dynamic user message. */
export function composeSubscriptionLeadParts(
  request: Omit<SubscriptionLeadRequest, "provider" | "model" | "timeoutMs" | "signal">,
): { systemPrompt: string; userMessage: string } {
  const sanitizedHistory = request.history
    .filter(one => one.role !== "tool_addition")
    .map(one => (one.role === "operator" && "images" in one ? { role: one.role, text: one.text } : one));
  const directionsBlock = request.standingDirections !== undefined && request.standingDirections.trim() !== ""
    ? [request.standingDirections.trim()]
    : [];
  if (request.outputSchema !== undefined) {
    return {
      systemPrompt: [
        request.system,
        "STRUCTURED RESPONSE PROTOCOL: Return only the JSON object required by the supplied output schema. Do not use any harness tools or inspect the computer. DATA and CONVERSATION below are the only context.",
      ].join("\n\n"),
      userMessage: [
        ...directionsBlock,
        `DATA:\n${request.dataDocument}`,
        `CONVERSATION:\n${deterministicJson(sanitizedHistory)}`,
      ].join("\n\n"),
    };
  }
  const coreCount = request.coreToolsCount === undefined
    ? request.tools.length
    : Math.max(0, Math.min(request.tools.length, request.coreToolsCount));
  const coreTools = request.tools.slice(0, coreCount);
  const foundTools = request.tools.slice(coreCount);
  const systemPrompt = [
    request.system,
    "SUBSCRIPTION HARNESS PROTOCOL:",
    "Do not use any harness tools or inspect the computer. The only current state is DATA and TOOL RESULTS below.",
    // The model tried host tools as its own tool calls, which the harness refuses, and sometimes then told the operator the
    // project search "wasn't available" (gate run, 2026-09-30). Host tools are requested only through calls.
    "Host tools are not tools you can call yourself here: calling one directly always fails. Request one only by listing it in calls of the JSON object you return. Every AVAILABLE HOST TOOL below (and any ADDITIONAL HOST TOOLS in the message) is available this way; never say one is unavailable. For what a project's files or code say, request get_project_context.",
    "Return the required JSON object. To request a host tool, append {id, name, argumentsJson} to calls; argumentsJson is the JSON serialization of that tool's argument object.",
    "The host validates and runs those calls, then gives you another step. When finished, return a non-empty text and an empty calls array.",
    `AVAILABLE HOST TOOLS:\n${deterministicJson(coreTools)}`,
  ].join("\n\n");
  const userMessage = [
    ...directionsBlock,
    `DATA:\n${request.dataDocument}`,
    `CONVERSATION:\n${deterministicJson(sanitizedHistory)}`,
    ...(foundTools.length === 0 ? [] : [`ADDITIONAL HOST TOOLS:\n${deterministicJson(foundTools)}`]),
    ...(request.stepBudget === undefined || request.stepBudget === "" ? [] : [request.stepBudget]),
  ].join("\n\n");
  return { systemPrompt, userMessage };
}

/** The model-visible request as one combined string (Codex stdin & secret scanning). Tool results are already redacted by leadView. */
export function composeSubscriptionLeadPrompt(request: Omit<SubscriptionLeadRequest, "provider" | "model" | "timeoutMs" | "signal">): string {
  const parts = composeSubscriptionLeadParts(request);
  return `${parts.systemPrompt}\n\n${parts.userMessage}`;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && [...keys].sort().every((key, index) => actual[index] === key);
}

/** Strictly turn the harness's structured output into the provider-neutral answer. */
export function parseSubscriptionLeadAnswer(
  text: string,
  usage: { tokensIn?: unknown; tokensOut?: unknown; report?: ProviderReport | null } = {},
): { ok: true; answer: LeadProviderAnswer } | { ok: false; problem: string } {
  const parsed = strictJsonParse(Buffer.from(text, "utf8"), RESPONSE_CAP_BYTES, 8);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value)) {
    return { ok: false, problem: parsed.ok ? "not-an-object" : parsed.problem };
  }
  const body = parsed.value as Record<string, unknown>;
  if (!exactKeys(body, ["text", "calls"]) || typeof body["text"] !== "string" || !Array.isArray(body["calls"])) {
    return { ok: false, problem: "wrong-shape" };
  }
  if (Buffer.byteLength(body["text"], "utf8") > LEAD_STEP_TEXT_CAP_BYTES || body["calls"].length > LEAD_MAX_CALLS_PER_STEP) {
    return { ok: false, problem: "over-cap" };
  }
  const calls: LeadToolCall[] = [];
  for (const raw of body["calls"]) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, problem: "bad-tool-call" };
    const call = raw as Record<string, unknown>;
    if (!exactKeys(call, ["id", "name", "argumentsJson"])) return { ok: false, problem: "bad-tool-call" };
    if (typeof call["id"] !== "string" || call["id"] === "" || Buffer.byteLength(call["id"], "utf8") > LEAD_TOOL_CALL_ID_CAP_BYTES) {
      return { ok: false, problem: "bad-tool-call" };
    }
    if (typeof call["name"] !== "string" || call["name"] === "" || call["name"].length > 64 || typeof call["argumentsJson"] !== "string") {
      return { ok: false, problem: "bad-tool-call" };
    }
    const argumentsBytes = Buffer.from(call["argumentsJson"], "utf8");
    if (argumentsBytes.byteLength > LEAD_TOOL_CALL_CAP_BYTES) return { ok: false, problem: "bad-tool-call" };
    const args = strictJsonParse(argumentsBytes, LEAD_TOOL_CALL_CAP_BYTES, 6);
    if (!args.ok || typeof args.value !== "object" || args.value === null || Array.isArray(args.value)) return { ok: false, problem: "bad-tool-call" };
    const normalized = { id: call["id"], name: call["name"], args: args.value as Record<string, unknown> };
    if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > LEAD_TOOL_CALL_CAP_BYTES) return { ok: false, problem: "bad-tool-call" };
    calls.push(normalized);
  }
  const tokensIn = typeof usage.tokensIn === "number" && tokenCount(usage.tokensIn) ? usage.tokensIn : 0;
  const tokensOut = typeof usage.tokensOut === "number" && tokenCount(usage.tokensOut) ? usage.tokensOut : 0;
  return { ok: true, answer: { text: body["text"], calls, tokensIn, tokensOut, reportedCostMicrousd: null, ...reportFields(usage.report ?? null) } };
}

/** The harness's own report on the answer (v140): every field null when it gave none, cache counts only when it
 * reported them. Never `reportedCostMicrousd`: a subscription's reported cost is usage, not API dollars. */
function reportFields(report: ProviderReport | null): Pick<LeadProviderAnswer, "modelReported" | "providerTurns" | "reportedCostUsd" | "cacheReadTokens" | "cacheWriteTokens" | "uncachedInputTokens" | "cacheTtl" | "usageReported"> {
  return {
    modelReported: report?.modelReported ?? null,
    providerTurns: report?.providerTurns ?? null,
    reportedCostUsd: report?.reportedCostUsd ?? null,
    ...(report?.cacheReadTokens == null ? {} : { cacheReadTokens: report.cacheReadTokens }),
    ...(report?.cacheWriteTokens == null ? {} : { cacheWriteTokens: report.cacheWriteTokens }),
    ...(report?.uncachedInputTokens === undefined ? {} : { uncachedInputTokens: report.uncachedInputTokens }),
    ...(report?.cacheTtl === undefined ? {} : { cacheTtl: report.cacheTtl }),
    ...(report?.usageReported === undefined ? {} : { usageReported: report.usageReported }),
  };
}

/** Input tokens are everything the model read, cache included, when the harness reported every part (usageOf);
 * otherwise its plain input count as before. */
function tokensInOf(report: ProviderReport, plain: number): number {
  return report.tokensIn !== null && tokenCount(report.tokensIn) ? report.tokensIn : plain;
}

type HarnessOutput = { text: string | null; tokensIn: number; tokensOut: number; report: ProviderReport | null };

function codexOutput(stdout: string): HarnessOutput {
  let text: string | null = null;
  let tokensIn = 0;
  let tokensOut = 0;
  let report: ProviderReport | null = null;
  let completed = 0;
  let invalid = false;
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { invalid = true; continue; }
    if (event === null || typeof event !== "object" || Array.isArray(event)) { invalid = true; continue; }
    if (event["type"] === "turn.failed") invalid = true;
    if (event["type"] === "item.completed") {
      const item = event["item"] as Record<string, unknown> | undefined;
      if (item?.["type"] === "agent_message" && typeof item["text"] === "string") {
        if (completed !== 0) invalid = true;
        text = item["text"];
      }
    } else if (event["type"] === "turn.completed") {
      completed += 1;
      const usage = event["usage"] as Record<string, unknown> | undefined;
      if (typeof usage?.["input_tokens"] === "number" && tokenCount(usage["input_tokens"])) tokensIn = usage["input_tokens"];
      if (typeof usage?.["output_tokens"] === "number" && tokenCount(usage["output_tokens"])) tokensOut = usage["output_tokens"];
      report = codexUsageReport(usage);
    }
  }
  // A partial answer is not authority to run host tools. Process exit zero
  // alone is insufficient; the harness must finish this one turn successfully.
  return { text: !invalid && completed === 1 ? text : null, tokensIn: report === null ? tokensIn : tokensInOf(report, tokensIn), tokensOut, report };
}

/** The closing `result` (the buffered run's whole output, or the streamed run's last primary result line), with the
 * session's init model when the stream carried one. */
function claudeOutput(stdout: string, init: ClaudeInitModel): HarnessOutput {
  const parsed = strictJsonParse(Buffer.from(stdout, "utf8"), RESPONSE_CAP_BYTES, 12);
  if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value)) return { text: null, tokensIn: 0, tokensOut: 0, report: null };
  const body = parsed.value as Record<string, unknown>;
  if (body["type"] !== "result" || body["subtype"] !== "success" || body["is_error"] !== false) {
    return { text: null, tokensIn: 0, tokensOut: 0, report: null };
  }
  const usage = body["usage"] as Record<string, unknown> | undefined;
  const report = claudeResultReport(body, init);
  const tokensIn = tokensInOf(report, typeof usage?.["input_tokens"] === "number" && tokenCount(usage["input_tokens"]) ? usage["input_tokens"] : 0);
  const tokensOut = typeof usage?.["output_tokens"] === "number" && tokenCount(usage["output_tokens"]) ? usage["output_tokens"] : 0;
  const structured = body["structured_output"];
  if (typeof structured === "object" && structured !== null) return { text: JSON.stringify(structured), tokensIn, tokensOut, report };
  return { text: typeof body["result"] === "string" ? body["result"] : null, tokensIn, tokensOut, report };
}

/** The streamed run's closing `result` event: the same body the buffered
 * `--output-format json` run prints. */
function lastResultLine(stdout: string): string {
  const lines = stdout.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!.trim();
    if (line === "") continue;
    try {
      const event = JSON.parse(line) as unknown;
      // The main query's result, never a subagent's or a background task's (stream-scope.ts).
      if (typeof event === "object" && event !== null && primaryResultEvent(event as Record<string, unknown>)) return line;
    } catch { /* not an event line */ }
  }
  return "";
}

function genericJsonOutput(stdout: string): HarnessOutput {
  let text: string | null = null;
  let tokensIn = 0;
  let tokensOut = 0;
  let hasIn = false;
  let hasOut = false;
  let cacheRead: number | null = null;
  const trimmed = stdout.trim();
  if (trimmed === "") return { text: null, tokensIn: 0, tokensOut: 0, report: null };
  // Try NDJSON / event-stream lines (agy / gemini --output-format stream-json or json).
  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.trim();
    if (line === "") continue;
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj === null || typeof obj !== "object" || Array.isArray(obj)) continue;
      if (obj["event"] === "result" && obj["result"] && typeof obj["result"] === "object") {
        const res = obj["result"] as Record<string, unknown>;
        if (typeof res["response"] === "string") text = res["response"];
        const stats = (res["usage"] ?? res["stats"]) as Record<string, unknown> | undefined;
        if (stats && typeof stats === "object") {
          const rawIn = stats["input_tokens"] ?? stats["prompt_tokens"] ?? stats["prompt_token_count"];
          const rawOut = stats["output_tokens"] ?? stats["completion_tokens"] ?? stats["candidates_token_count"];
          const rawCached = stats["cached_tokens"] ?? stats["cached_content_token_count"] ?? stats["cache_read_input_tokens"];
          if (typeof rawIn === "number" && tokenCount(rawIn)) { tokensIn = rawIn; hasIn = true; }
          if (typeof rawOut === "number" && tokenCount(rawOut)) { tokensOut = rawOut; hasOut = true; }
          if (typeof rawCached === "number" && tokenCount(rawCached)) cacheRead = rawCached;
        }
      } else if (typeof obj["response"] === "string") {
        text = obj["response"];
      } else if (typeof obj["result"] === "string") {
        text = obj["result"];
      } else if (typeof obj["text"] === "string" && Array.isArray(obj["calls"])) {
        text = line;
      }
    } catch { /* fall through to whole-output parse */ }
  }
  if (text === null) text = trimmed;
  // Unwrap a fenced ```json ... ``` reply if the harness wrapped its structured JSON in markdown fences.
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text.trim());
  if (fenced && fenced[1]) text = fenced[1].trim();
  const usageReported = hasIn || hasOut || cacheRead !== null;
  const uncachedInputTokens = hasIn
    ? (cacheRead !== null && tokensIn >= cacheRead ? tokensIn - cacheRead : tokensIn)
    : null;
  const report: ProviderReport = {
    modelReported: null,
    providerTurns: null,
    reportedCostUsd: null,
    tokensIn: hasIn ? tokensIn : null,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: null,
    uncachedInputTokens,
    cacheTtl: null,
    usageReported,
  };
  return { text, tokensIn, tokensOut, report };
}

/** Production runner; injectable so tests never consume a subscription turn. */
export async function performSubscriptionLeadRequest(
  request: SubscriptionLeadRequest,
  runner: CommandRunner = run,
  locate: (binary: string) => string | null = resolveExecutable,
): Promise<{ ok: true; answer: LeadProviderAnswer } | { ok: false; problem: string; quiet?: boolean }> {
  // An eval world (eval-gate.ts): each request takes one of the attempt's dispatch slots; past the limit nothing is
  // sent ("status-": nothing billed).
  const evalSlot = takeEvalDispatch(`chat:${request.provider}`);
  if (evalSlot.active && !evalSlot.ok) return { ok: false, problem: "status-eval-dispatch-limit" };
  const needsScratch = request.provider === "codex-subscription" || request.provider === "gemini-subscription" || request.provider === "grok-subscription";
  const scratchDir = needsScratch ? mkdtempSync(join(tmpdir(), "standing-orders-mate-")) : null;
  try {
    const parts = composeSubscriptionLeadParts(request);
    const images = request.images ?? [];
    const hasImages = images.length > 0;
    const streaming = request.provider === "claude-subscription" && (request.onText !== undefined || hasImages);
    const schema = request.outputSchema ?? subscriptionLeadOutputSchema(request.tools);
    let command: string;
    let args: string[];
    let cwd: string;
    let stdinPayload: string;
    let extraEnv: Record<string, string> | undefined;
    if (request.provider === "codex-subscription") {
      cwd = scratchDir!;
      stdinPayload = `${parts.systemPrompt}\n\n${parts.userMessage}`;
      const schemaFile = join(cwd, "response-schema.json");
      writeFileSync(schemaFile, deterministicJson(schema), { mode: 0o600 });
      const imageArgs: string[] = [];
      for (const [idx, img] of images.entries()) {
        const ext = img.mediaType === "image/jpeg" ? "jpg" : img.mediaType === "image/webp" ? "webp" : img.mediaType === "image/gif" ? "gif" : "png";
        const filePath = join(cwd, `user-image-${idx + 1}.${ext}`);
        writeFileSync(filePath, Buffer.from(img.dataBase64, "base64"), { mode: 0o600 });
        imageArgs.push("--image", filePath);
      }
      command = "codex";
      args = [
        "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
        "--sandbox", "read-only", "--output-schema", schemaFile,
        ...imageArgs,
        "-c", 'approval_policy="never"', "-c", 'web_search="disabled"',
        "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
        "-c", "features.multi_agent=false", "-c", "features.skill_mcp_dependency_install=false",
        ...LEAD_NATIVE_TOOLS_OFF.codex,
        ...(request.model === "default" ? [] : ["--model", request.model]),
        "-",
      ];
    } else if (request.provider === "gemini-subscription") {
      cwd = scratchDir!;
      const prompt = `${parts.systemPrompt}\n\nREQUIRED JSON SCHEMA:\n${deterministicJson(schema)}\n\n${parts.userMessage}`;
      stdinPayload = "";
      const agyBin = locate("agy");
      if (agyBin !== null) {
        command = agyBin;
        args = [
          "-p", prompt.startsWith("-") ? ` ${prompt}` : prompt,
          "--output-format", "stream-json",
          ...LEAD_NATIVE_TOOLS_OFF.agy,
          ...(request.model === "default" ? [] : ["--model", request.model]),
        ];
      } else {
        command = "gemini";
        const policy = join(cwd, "lead-policy.toml");
        writeFileSync(policy, GEMINI_LEAD_POLICY, { mode: 0o600 });
        args = [
          "-p", prompt.startsWith("-") ? ` ${prompt}` : prompt,
          "--output-format", "json",
          ...geminiLeadToolsOff(policy),
          ...(request.model === "default" ? [] : ["-m", request.model]),
        ];
      }
    } else if (request.provider === "grok-subscription") {
      cwd = scratchDir!;
      const prompt = `${parts.systemPrompt}\n\nREQUIRED JSON SCHEMA:\n${deterministicJson(schema)}\n\n${parts.userMessage}`;
      stdinPayload = "";
      command = "grok";
      args = [
        "-p", prompt.startsWith("-") ? ` ${prompt}` : prompt,
        ...LEAD_NATIVE_TOOLS_OFF.grok,
        ...(request.model === "default" ? [] : ["--model", request.model]),
      ];
    } else {
      // Static prefix + deterministic empty cwd (docs/plans/token-efficiency.md #1): the contract, protocol and core
      // tools ride in a sha256-keyed --system-prompt-file, while DATA + conversation (+ found tools) ride as the user
      // message. A fixed empty cwd (never a repo dir) keeps Claude Code's prefix stable across steps and replies.
      cwd = ensureFixedEmptyDir("lead-cwd");
      const systemPromptFile = ensureStaticPromptFile(parts.systemPrompt, "lead-prefix");
      const effort = request.effort ?? (request.outputSchema !== undefined ? "low" : "medium");
      if (request.cacheTtl !== undefined) extraEnv = { CLAUDE_CODE_PROMPT_CACHE_TTL: request.cacheTtl };
      command = "claude";
      args = [
        // Streaming (someone is watching, or multimodal stream-json input): the same answer, delivered as
        // events whose final `result` line is the whole structured reply.
        "-p",
        ...(hasImages ? ["--input-format", "stream-json"] : []),
        ...(streaming ? ["--output-format", "stream-json", "--verbose", ...(request.onText !== undefined ? ["--include-partial-messages"] : [])] : ["--output-format", "json"]),
        "--system-prompt-file", systemPromptFile,
        "--exclude-dynamic-system-prompt-sections",
        "--json-schema", deterministicJson(schema),
        ...LEAD_NATIVE_TOOLS_OFF.claude, ...claudeModelArgs(request.model),
        "--effort", effort,
      ];
      stdinPayload = hasImages
        ? `${JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [
                ...images.map(img => ({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.dataBase64 } })),
                { type: "text", text: parts.userMessage },
              ],
            },
          })}\n`
        : parts.userMessage;
    }
    const result = await runner(command, args, {
      cwd,
      stdin: stdinPayload,
      timeoutMs: request.timeoutMs,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(extraEnv === undefined ? {} : { env: extraEnv }),
      // Events repeat the answer (deltas, the message, the result line).
      maxBuffer: streaming ? RESPONSE_CAP_BYTES * 16 : RESPONSE_CAP_BYTES,
      omitEnv: ALL_CREDENTIAL_ENV,
      processGroup: true,
      ...(request.onText !== undefined && streaming ? { onStdout: claudeStreamReader(request.onText) } : {}),
    });
    // Whether the harness wrote anything at all before its deadline (v158, responsive-chat.md §7.5): a silent one never
    // started answering; one with output was answering slowly. Recorded, never shown.
    if (result.timedOut) return { ok: false, problem: "timeout", quiet: result.stdout.trim() === "" };
    if (result.notFound) return { ok: false, problem: "not-found" };
    // v105: a streamed Claude turn says its plan's usage windows, and (once it answered) how this computer's Claude bills
    // with no key from us: the chat ran with every key left out. v140: its session's init names the exact model.
    let init: ClaudeInitModel = { model: null, conflict: false };
    // v141: how this request was billed, as its own events said (streamed Claude only); null when they didn't say.
    let billingReported: "subscription" | "api-key" | null = null;
    if (command === "claude" && streaming) {
      const seen = { keySource: null as string | null, model: null as string | null, planWindows: false };
      const initModels = new Set<string>();
      let answered = false;
      for (const line of result.stdout.split("\n")) {
        if (!line.includes('"rate_limit_event"') && !line.includes('"apiKeySource"') && !line.includes('"init"') && !line.includes('"type":"result"')) continue;
        let event: Record<string, unknown>;
        try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        const reading = claudeLimitsOf(event);
        if (reading !== null) { seen.planWindows = true; noteLimits(reading); }
        else if (event["type"] === "system" && event["subtype"] === "init" && topLevelEvent(event)) {
          seen.keySource = typeof event["apiKeySource"] === "string" ? event["apiKeySource"] : null;
          seen.model = typeof event["model"] === "string" ? event["model"] : null;
          // Every init the session sent names its model; inits that disagree leave it unknown, never chosen.
          const named = reportedModelOf(event["model"]);
          if (named !== null) initModels.add(named);
        } else if (primaryResultEvent(event)) answered = true;
      }
      init = { model: initModels.size === 1 ? [...initModels][0]! : null, conflict: initModels.size > 1 };
      const billing = answered ? claudeBillingFrom(seen) : null;
      if (billing !== null) noteLimits({ provider: "claude", plan: null, windows: [], partial: true, billing });
      billingReported = billing;
    }
    if (result.code !== 0) return { ok: false, problem: `status-${result.code}` };
    const output = request.provider === "codex-subscription"
      ? codexOutput(result.stdout)
      : request.provider === "gemini-subscription" || request.provider === "grok-subscription"
        ? genericJsonOutput(result.stdout)
        : claudeOutput(streaming ? lastResultLine(result.stdout) : result.stdout, init);
    if (output.text === null) return { ok: false, problem: "malformed-reply" };
    const effectiveReport: ProviderReport | null = output.report === null
      ? null
      : request.provider === "claude-subscription" && output.report.cacheTtl == null && request.cacheTtl !== undefined
        ? { ...output.report, cacheTtl: request.cacheTtl }
        : output.report;
    if (request.outputSchema !== undefined) {
      return { ok: true, answer: { text: output.text, calls: [], tokensIn: output.tokensIn, tokensOut: output.tokensOut, reportedCostMicrousd: null, ...reportFields(effectiveReport), billingReported } };
    }
    const parsed = parseSubscriptionLeadAnswer(output.text, { ...output, report: effectiveReport });
    return parsed.ok ? { ok: true, answer: { ...parsed.answer, billingReported } } : parsed;
  } finally {
    if (scratchDir !== null) rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Lead parity (one definition, every harness): whatever runs the lead, its model's only tools are the host tools
 * listed in its prompt — the same set, the same skills (get_skills) and the same confirmation cards for every
 * provider — and none of the harness's own. Each entry is that harness's strongest per-run way to switch its own
 * tools, MCP servers, extensions and subagents off; the run also starts in an empty folder with every credential left
 * out. What a harness can't switch off per run is said here, plainly:
 *
 * - agy (Antigravity) has no per-run flag or file for its tools: its deny rules live only in the operator's own
 *   settings. It keeps its tools, confined to the empty folder it starts in (its default keeps it out of every
 *   other folder) with its terminal sandboxed; MCP servers in the operator's own Antigravity config still load.
 * - grok's `--deny *` refuses every call; the tools are still described to the model, which is told never to use them.
 */
export const LEAD_NATIVE_TOOLS_OFF = {
  claude: CLAUDE_NO_TOOLS_ARGS,
  codex: [
    "-c", 'approval_policy="never"', "-c", 'web_search="disabled"',
    "-c", "features.shell_tool=false", "-c", "features.unified_exec=false",
    "-c", "features.multi_agent=false", "-c", "features.skill_mcp_dependency_install=false",
    "-c", "apps._default.enabled=false", "-c", "features.plugins=false", "-c", "features.hooks=false",
  ],
  agy: ["--sandbox"],
  grok: ["--deny", "*", "--no-subagents", "--disable-web-search", "--no-memory"],
} as const satisfies Record<string, readonly string[]>;

/** Gemini CLI's admin-tier policy (its highest): every tool, built-in or MCP, denied — and so never offered to the model. */
export const GEMINI_LEAD_POLICY = [
  "# Toolroll lead: the only tools are the host tools in the prompt.",
  "[[rule]]",
  'toolName = "*"',
  'decision = "deny"',
  "priority = 999",
  'denyMessage = "This chat uses only the host tools in its prompt."',
  "",
].join("\n");

/** Gemini CLI with no tools of its own: the deny-all policy above, no MCP server, no extension. */
function geminiLeadToolsOff(policyFile: string): string[] {
  return ["--admin-policy", policyFile, "--allowed-mcp-server-names", "standing-orders-none", "--extensions", "none"];
}
