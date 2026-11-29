/**
 * Compressed pages and workspace reads (phone speed, Q2): a page's HTML and a workspace read's JSON go out
 * in brotli (or gzip) when the browser takes it, 8–28 times smaller than as text.
 *
 * Only a page answer opts in (serve.ts sendScreen: never a sensitive page or a one-time secret), and only its form token
 * is a secret it carries next to text a request chose: in a compressed body every occurrence of that token is masked
 * afresh (csrf-mask.ts), so the compressed length never depends on how much of a guess matches it (BREACH). An answer
 * the browser takes uncompressed keeps the token as is.
 */
import { brotliCompressSync, constants as zlib, gzipSync } from "node:zlib";
import { acceptedEncodings } from "../style-asset.js";
import { maskable, maskCsrfIn } from "./csrf-mask.js";

/** What one answer needs to be compressed: the request's Accept-Encoding and the session's token to mask (""). */
export type Compression = { accept: string | undefined; csrf: string };
export type Encoded = { bytes: Buffer; encoding: "br" | "gzip" | null };

/** Smaller answers go as text: the codings' own framing would eat most of the gain. */
const MIN_BYTES = 1024;
/** Above this, brotli's quality steps down one level: a 2 MB result page compresses in about 4 ms instead of 7. */
const LARGE_BYTES = 1024 * 1024;

export function encodeBody(text: string, compression: Compression): Encoded {
  const [encoding] = acceptedEncodings(compression.accept, ["br", "gzip"] as const);
  // A token that can't be masked (none is minted so) keeps its page uncompressed rather than carry it as is.
  const unmaskable = compression.csrf !== "" && !maskable(compression.csrf);
  if (encoding === undefined || unmaskable || Buffer.byteLength(text) < MIN_BYTES) return { bytes: Buffer.from(text), encoding: null };
  const body = Buffer.from(maskCsrfIn(text, compression.csrf));
  const bytes = encoding === "br"
    ? brotliCompressSync(body, { params: { [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_QUALITY]: body.length > LARGE_BYTES ? 4 : 5, [zlib.BROTLI_PARAM_SIZE_HINT]: body.length } })
    : gzipSync(body, { level: 6 });
  return { bytes, encoding };
}

/** The headers an encoded answer adds to its own: its coding, its length, and that it varies by Accept-Encoding. */
export function encodedHeaders(encoded: Encoded): Record<string, string | number> {
  return { ...(encoded.encoding === null ? {} : { "Content-Encoding": encoded.encoding }), "Vary": "Accept-Encoding", "Content-Length": encoded.bytes.length };
}
