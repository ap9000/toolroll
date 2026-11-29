import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Only application-owned CSS belongs here. Never pass rendered HTML or
 * session data: this asset is public, immutable and compressed. */
export function styleAsset(css: string) {
  const body = Buffer.from(css);
  const digest = createHash("sha256").update(body).digest("hex");
  const path = `/assets/workspace-${digest}.css`;
  const zipped = gzipSync(body);
  return {
    path,
    serve(request: IncomingMessage, response: ServerResponse): void {
      const compressed = acceptedEncodings(request.headers["accept-encoding"], ["gzip"]).length > 0;
      const bytes = compressed ? zipped : body;
      const etag = `"${digest}${compressed ? "-gzip" : ""}"`;
      const headers = {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Security-Policy": "default-src 'none'",
        "X-Content-Type-Options": "nosniff",
        "Vary": "Accept-Encoding",
        "ETag": etag,
        ...(compressed ? { "Content-Encoding": "gzip" } : {}),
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

/** Which of `offered` this request's Accept-Encoding allows, in the order offered (identity is always allowed and never
 * listed): a coding named with a quality above zero, or `*` when the coding isn't named. */
export function acceptedEncodings<T extends string>(header: string | undefined, offered: readonly T[]): T[] {
  const encodings = (header ?? "").split(",").map(value => {
    const [name, ...params] = value.trim().toLowerCase().split(";");
    const quality = params.find(p => p.trim().startsWith("q="));
    return { name: (name ?? "").trim(), q: quality === undefined ? 1 : Number(quality.trim().slice(2)) };
  });
  return offered.filter(coding => {
    const named = encodings.find(e => e.name === coding) ?? encodings.find(e => e.name === "*");
    return named !== undefined && named.q > 0 && named.q <= 1;
  });
}
