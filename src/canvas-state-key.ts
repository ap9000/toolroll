/**
 * The content key the Mac Canvas computes over a project's files (CanvasAppSurface.swift surfaceStateKey; the capture
 * script's compute_state_key): what tells a capture is out of date. sha256 over `git ls-files -s`, then each modified
 * or untracked name with its blob hash, as `s-<12 hex>`. Read with the hardened, viewed git (teardown-git.ts
 * viewedGitSync), synchronously: it runs only on the Canvas's worker (canvas-state-worker.ts), never on the console's
 * thread (canvas-freshness.ts).
 */

import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { viewedGitSync } from "./teardown-git.js";

/** At most this many changed names are hashed (the Mac's own limit). */
const NAME_LIMIT = 20_000;
const READ_MS = 15_000;

/** The key, or null when git refuses or can't be read. */
export function gitStateKey(repo: string, pathspecs: readonly string[]): string | null {
  try {
    const deadline = Date.now() + READ_MS;
    const staged = viewedGitSync(repo, ["ls-files", "-s", "-z", "--", ...pathspecs], { buffer: true, deadline, maxBuffer: 64 * 1024 * 1024 });
    if (staged.status !== 0) return null;
    const changed = viewedGitSync(repo, ["ls-files", "-z", "-m", "-o", "--exclude-standard", "--", ...pathspecs], { buffer: true, deadline, maxBuffer: 64 * 1024 * 1024 });
    const names = [...new Set((changed.status === 0 ? changed.stdout : Buffer.alloc(0)).toString("latin1").split("\0").filter(one => one !== ""))]
      .sort((a, b) => Buffer.compare(Buffer.from(a, "latin1"), Buffer.from(b, "latin1"))).slice(0, NAME_LIMIT);
    const utf8 = (name: string) => Buffer.from(name, "latin1").toString("utf8");
    const present = names.filter(name => { try { const st = lstatSync(join(repo, utf8(name))); return st.isFile() && !st.isSymbolicLink(); } catch { return false; } });
    const hashes = new Map<string, string>();
    for (let at = 0; at < present.length; at += 400) {
      const chunk = present.slice(at, at + 400);
      const out = viewedGitSync(repo, ["hash-object", "--no-filters", "--", ...chunk.map(utf8)], { buffer: true, deadline });
      if (out.status !== 0) continue;
      out.stdout.toString("utf8").split("\n").filter(one => one !== "").forEach((hash, index) => { if (chunk[index] !== undefined) hashes.set(chunk[index]!, hash); });
    }
    const hasher = createHash("sha256");
    hasher.update(staged.stdout);
    hasher.update("\n--\n");
    for (const name of names) {
      hasher.update(Buffer.from(name, "latin1"));
      hasher.update(`\0${hashes.get(name) ?? "missing"}\n`);
    }
    return `s-${hasher.digest("hex").slice(0, 12)}`;
  } catch {
    return null;
  }
}
