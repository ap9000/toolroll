import { closeSync, fstatSync } from "node:fs";
import { Socket } from "node:net";

/** A detached host cannot trust its parent to finish the write or even stay alive. */
export async function readClaudePipe(fd: number): Promise<string | null> {
  let pipe: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stat = fstatSync(fd);
    if (!stat.isSocket() && !stat.isFIFO()) return null;
    const input = pipe = new Socket({ fd, readable: true, writable: false });
    timer = setTimeout(() => input.destroy(), 2_000);
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of input as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes > 8192) return null;
      chunks.push(chunk);
    }
    return input.readableEnded && bytes ? Buffer.concat(chunks).toString("utf8") : null;
  } catch { return null; }
  finally {
    clearTimeout(timer);
    if (pipe) pipe.destroy();
    else try { closeSync(fd); } catch { /* Already closed. */ }
  }
}
