/**
 * The form token, masked per occurrence (BREACH). A compressed answer that carries a fixed secret beside text a request
 * chose (a search, a draft, an address) lets someone who can make the browser ask, and see how long the answers are,
 * learn the secret one character at a time. So a compressed answer never carries the session's token itself: each place
 * the token appears says `m` + a fresh random mask + the token XOR that mask, all hex. The bytes differ every time; only
 * the server (and the page, which reads it back: browser/workspace-client.ts unmaskTokens) can recover the token.
 *
 * Every check of a posted token goes through csrfMatches, which takes the token itself (a page from before compression,
 * a client that never masks) or any mask of it, compared in constant time. Nothing else changes: the session holds one
 * token, and a token that does not unmask to it is refused exactly as before.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

/** A session token as people-tokens.ts mints it: 32 random bytes, hex. */
const RAW = /^[0-9a-f]{64}$/;
/** A masked token: `m`, the 32-byte mask, the 32 masked bytes, hex. */
const MASKED = /^m[0-9a-f]{128}$/;

/** Whether a token can be masked (every token people-tokens.ts mints can). */
export const maskable = (raw: string): boolean => RAW.test(raw);

export function maskCsrf(raw: string): string {
  if (!RAW.test(raw)) return raw;
  const token = Buffer.from(raw, "hex");
  const mask = randomBytes(token.length);
  const masked = Buffer.alloc(token.length);
  for (let i = 0; i < token.length; i++) masked[i] = token[i]! ^ mask[i]!;
  return `m${mask.toString("hex")}${masked.toString("hex")}`;
}

/** The token a masked value stands for, or null when it is not a mask. */
function unmask(given: string): Buffer | null {
  if (!MASKED.test(given)) return null;
  const mask = Buffer.from(given.slice(1, 65), "hex"), masked = Buffer.from(given.slice(65), "hex");
  const token = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) token[i] = mask[i]! ^ masked[i]!;
  return token;
}

/** Whether a posted token is this session's: the token itself, or a mask of it. Constant time in the token. */
export function csrfMatches(given: string | null | undefined, raw: string): boolean {
  if (typeof given !== "string" || raw === "") return false;
  if (!RAW.test(raw)) {
    const a = Buffer.from(given), b = Buffer.from(raw);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  const expected = Buffer.from(raw, "hex");
  const candidate = RAW.test(given) ? Buffer.from(given, "hex") : unmask(given);
  return candidate !== null && timingSafeEqual(candidate, expected);
}

/** `body` with every occurrence of the session's token replaced by its own fresh mask. A body without it is unchanged. */
export function maskCsrfIn(body: string, raw: string): string {
  if (!RAW.test(raw) || !body.includes(raw)) return body;
  const parts = body.split(raw);
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i++) out += maskCsrf(raw) + parts[i]!;
  return out;
}
