import { createHash } from "node:crypto";

export function hasRetentionWriter(provider: string) {
  return provider === "claude" || provider === "codex" || provider === "openrouter";
}

type Event = Record<string, unknown>;
const object = (value: unknown): Event => value && typeof value === "object" && !Array.isArray(value) ? value as Event : {};
const counts = (value: unknown) => {
  const usage = object(value);
  return Object.fromEntries(["input_tokens","output_tokens","cached_input_tokens","cache_creation_input_tokens",
    "cache_read_input_tokens","reasoning_output_tokens"].flatMap(key =>
    typeof usage[key] === "number" && Number.isSafeInteger(usage[key]) ? [[key, usage[key]]] : []));
};

function receipt(blocks: unknown) {
  const metadata: { hash: string; w: number; h: number }[] = [];
  if (Array.isArray(blocks)) for (const block of blocks) {
    const value = object(block);
    if (value.type !== "image") continue;
    const data = value.data ?? object(value.source).data;
    if (typeof data !== "string") continue;
    const png = Buffer.from(data, "base64");
    if (png.length >= 24 && png.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452") {
      metadata.push({ hash: createHash("sha256").update(png).digest("hex"), w: png.readUInt32BE(16), h: png.readUInt32BE(20) });
    }
  }
  return { type: "tool_result", tag: "screen-text", untrusted: true, images: metadata };
}

// Project instead of recursively deleting known fields. A CLI can repeat the
// same payload in a summary, a diagnostic, a nested result or a new field.
// Billing, identity and the build's terminal parser run separately in memory.
export function logEvent(provider: string, event: Event): Event | null {
  if (!hasRetentionWriter(provider)) return null;
  const type = event.type;
  if (provider === "claude") {
    const content = object(event.message).content;
    if (type === "user" && Array.isArray(content)) {
      const receipts = content.flatMap(block => object(block).type === "tool_result" ? [receipt(object(block).content)] : []);
      return receipts.length ? { type, message: { role: "user", content: receipts } } : null;
    }
    if (type === "result") return { type, is_error: event.is_error === true, usage: counts(event.usage),
      ...(typeof event.total_cost_usd === "number" && { total_cost_usd: event.total_cost_usd }) };
  } else {
    const item = object(event.item);
    if (type === "item.completed" && item.type === "mcp_tool_call") return {
      type, item: { type: "mcp_tool_call", result: receipt(object(item.result).content) },
    };
    if (type === "turn.completed" || type === "turn.failed") return { type, usage: counts(event.usage) };
  }
  return null;
}

/** Direct Chat gets arbitrary pipe fragments. Never pass through a byte on a
 * parse error, truncation or overflow. Discard through LF before restarting. */
export function logWriter(provider: string, write: (line: string) => void) {
  if (!hasRetentionWriter(provider)) throw Error("retention_unsupported");
  let parts: Buffer[] = [], bytes = 0;
  return (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, end < 0 ? chunk.length : end);
      bytes += piece.length;
      if (bytes <= 8 * 1024 * 1024) parts.push(piece);
      else parts = [];
      if (end < 0) return;
      const line = Buffer.concat(parts);
      parts = [];
      bytes = 0;
      start = end + 1;
      try {
        const safe = logEvent(provider, object(JSON.parse(line.toString("utf8"))));
        if (safe) write(JSON.stringify(safe) + "\n");
      } catch { /* Never copy a partial or unknown record. */ }
    }
  };
}
