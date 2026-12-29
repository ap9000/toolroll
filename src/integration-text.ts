/** Token shapes that must never reach a page, a log line or --json, whatever an upstream error message says. */
const SECRET_SHAPES: readonly RegExp[] = [
  /\b\d{5,}:[A-Za-z0-9_-]{30,}\b/g,               // Telegram bot token
  /\bx(?:ox[abposr]|app)-[A-Za-z0-9-]{8,}\b/g,     // Slack tokens
  /\blin_(?:api|oauth)_[A-Za-z0-9]{12,}\b/g,        // Linear keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,               // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,                    // provider API keys
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}\b/g, // Discord bot token, JWTs
  /\/\/[^/\s:@]+:[^/\s@]+@/g,                      // user:password@ in an address
];

/** Remove every known secret value and anything shaped like a token; keep it to one short line. */
export function scrubIntegrationText(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret !== null && secret !== undefined && secret.length >= 6) out = out.split(secret).join("[hidden]");
  for (const shape of SECRET_SHAPES) out = out.replace(shape, match => (match.startsWith("//") ? "//[hidden]@" : "[hidden]"));
  out = out.replace(/[\p{Cc}\s]+/gu, " ").trim();
  return out.length > 240 ? `${out.slice(0, 239).trimEnd()}…` : out;
}
