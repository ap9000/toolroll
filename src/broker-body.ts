import type { IncomingMessage } from "node:http";

/** Read a UTF-8 HTTP request body bounded by `maxBytes` (explicit per caller, no default).
 * Destroys the request and resolves `null` on overflow or read failure. */
export function readBoundedHttpBody(request: IncomingMessage, maxBytes: number): Promise<string | null> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    request.destroy();
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) { resolve(null); request.destroy(); return; }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", () => resolve(null));
  });
}
