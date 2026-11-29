import { createHash } from "node:crypto";
import { brotliCompress, constants as zlib, gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Only application-owned CSS belongs here. Never pass rendered HTML or
 * session data: this asset is public, immutable and compressed. */
export function styleAsset(css: string) {
  const body = Buffer.from(css);
  const digest = createHash("sha256").update(body).digest("hex");
  const path = `/assets/workspace-${digest}.css`;
  const zipped = gzipSync(body);
  // Brotli at its best quality is about 20% smaller than gzip here, but takes a few hundred milliseconds: it is made on
  // the thread pool after start, and the sheet goes out gzipped until it is ready.
  let brotli: Buffer | null = null;
  brotliCompress(body, { params: { [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_QUALITY]: 11, [zlib.BROTLI_PARAM_SIZE_HINT]: body.length } },
    (error, made) => { if (error === null) brotli = made; });
  return {
    path,
    serve(request: IncomingMessage, response: ServerResponse): void {
      const offered = brotli === null ? ["gzip"] as const : ["br", "gzip"] as const;
      const [encoding] = acceptedEncodings(request.headers["accept-encoding"], offered);
      const bytes = encoding === "br" ? brotli! : encoding === "gzip" ? zipped : body;
      const etag = `"${digest}${encoding === undefined ? "" : `-${encoding}`}"`;
      const headers = {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Security-Policy": "default-src 'none'",
        "X-Content-Type-Options": "nosniff",
        "Vary": "Accept-Encoding",
        "ETag": etag,
        ...(encoding === undefined ? {} : { "Content-Encoding": encoding }),
      };
      const matches = (request.headers["if-none-match"] ?? "").split(",").some(value => value.trim().replace(/^W\//, "") === etag || value.trim() === "*");
      if (matches) {
        response.writeHead(304, headers);
        response.end();
        return;
      }
      response.writeHead(200, { ...headers, "Content-Length": bytes.length });
      response.end(request.method === "HEAD" ? undefined : bytes);
    },
  };
}

/** The codings an Accept-Encoding header names, each with its quality. */
function codingsOf(header: string | undefined): { name: string; q: number }[] {
  return (header ?? "").split(",").map(value => {
    const [name, ...params] = value.trim().toLowerCase().split(";");
    const quality = params.find(p => p.trim().startsWith("q="));
    return { name: (name ?? "").trim(), q: quality === undefined ? 1 : Number(quality.trim().slice(2)) };
  });
}

/** Which of `offered` this request's Accept-Encoding allows, in the order offered (identity is never listed here; see
 * identityAccepted): a coding named with a quality above zero, or `*` when the coding isn't named. */
export function acceptedEncodings<T extends string>(header: string | undefined, offered: readonly T[]): T[] {
  const encodings = codingsOf(header);
  return offered.filter(coding => {
    const named = encodings.find(e => e.name === coding) ?? encodings.find(e => e.name === "*");
    return named !== undefined && named.q > 0 && named.q <= 1;
  });
}

/** Whether this request takes the bytes uncompressed: always, unless it names `identity;q=0`, or `*;q=0` without naming
 * identity (RFC 9110 §12.5.3). */
export function identityAccepted(header: string | undefined): boolean {
  const encodings = codingsOf(header);
  const named = encodings.find(e => e.name === "identity") ?? encodings.find(e => e.name === "*");
  return named === undefined || (named.q > 0 && named.q <= 1);
}
