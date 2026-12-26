import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { Runner } from "./worktree.js";
import { PIPES_HELD_NOTE, run, type ExecResult } from "./exec.js";
import { ENV_ALLOWLIST } from "./remote-main.js";
import { checkoutGit, CONFIG_READ_MS, resolveGitExecutable } from "./teardown-git.js";

export class CheckoutRefused extends Error { finished = false; }
export class IndexTimeout extends CheckoutRefused {
  constructor() { super("Toolroll ran out of time looking for files Git could hide."); }
}

const hidden = (path: string, flag = "skip-worktree") =>
  new CheckoutRefused(`Git can hide edits to ${JSON.stringify(path)} (${flag}). Clear the flag before continuing.`);
const unreadable = () => new CheckoutRefused("Git couldn't list the files marked to ignore changes.");

function requireSuccess(result: ExecResult, problem: CheckoutRefused) {
  if (result.timedOut) throw new IndexTimeout();
  if (result.code !== 0 || result.heldOutput || result.notFound || result.stderr.includes(PIPES_HELD_NOTE)) throw problem;
}

/** Look at each parent folder once: a missing one proves everything under it absent. Never follow a link, even a
 * dangling one. */
function absenceCheck(worktree: string, signal: AbortSignal) {
  const present = new Set<string>();
  let missing = "";
  return async (path: string) => {
    signal.throwIfAborted();
    if (missing && path.startsWith(missing)) return;
    const parts = path.replace(/\/$/, "").split("/");
    if (parts.some(p => !p || p === "." || p === "..")) throw hidden(path);
    let at = "";
    for (const part of parts) {
      at += part;
      if (!present.has(at)) {
        const entry = await lstat(join(worktree, at)).catch(error => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (!entry) { missing = at + "/"; return; }
        if (!entry.isDirectory()) throw hidden(path);
        present.add(at);
      }
      at += "/";
    }
    throw hidden(path);
  };
}

/** Split NUL records before decoding. A real U+FFFD is a legal filename character. */
async function* skippedBatches(output: Readable) {
  let rest = Buffer.alloc(0);
  for await (const chunk of output) {
    const bytes = rest.length ? Buffer.concat([rest, chunk]) : chunk as Buffer;
    const batch: string[] = [];
    let start = 0;
    for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
      const entry = bytes.subarray(start, end);
      start = end + 1;
      if (entry.length < 3 || entry[1] !== 32) throw unreadable();
      const flag = String.fromCharCode(entry[0]!);
      if (flag !== "S" && !/[a-z]/.test(flag)) continue;
      if (!isUtf8(entry)) throw new CheckoutRefused("Git marked a file whose name is not valid UTF-8. Rename it before continuing.");
      const path = entry.toString("utf8", 2);
      if (flag !== "S") throw hidden(path, "assume-unchanged");
      batch.push(path);
    }
    rest = Buffer.from(bytes.subarray(start));
    if (rest.length > 4096) throw unreadable();
    if (batch.length) yield batch;
  }
  if (rest.length) throw unreadable();
}

const options = { envAllowlist: ENV_ALLOWLIST, timeoutMs: CONFIG_READ_MS };

/** Check the switches and patterns in one frozen project view. Only cone rules can exclude
 * a compact directory without selecting an individual file beneath it. */
async function checkRules(repo: string, worktree: string, signal: AbortSignal, initial: string[], batches: AsyncIterable<string[]>) {
  const first = initial[0]!;
  if (!(await lstat(join(repo, ".git", "info")).catch(() => null))?.isDirectory()) throw hidden(first);
  const absent = absenceCheck(worktree, signal);
  let compact: string | undefined;
  async function* paths() {
    const inspect = async (batch: string[]) => {
      for (const path of batch) {
        if (path.endsWith("/")) compact ??= path;
        await absent(path);
      }
      return batch.join("\0") + "\0";
    };
    yield await inspect(initial);
    for await (const batch of batches) yield await inspect(batch);
  }

  const stdin = Readable.from(paths());
  let match = "";
  const project = checkoutGit(async (file, args, opts) => {
    const bin = resolveGitExecutable(file);
    if (args.at(-2) !== "check-rules") return run(bin, args, opts);
    const common = opts?.env?.["GIT_COMMON_DIR"];
    if (!common || !existsSync(join(common, "info", "sparse-checkout"))) throw hidden(first);
    const enabled = async (key: string, path: string) => {
      const config = await run(bin, [...args.slice(0, -3), "config", "--no-includes", "--bool", "--get", key], opts);
      requireSuccess(config, hidden(path));
      if (config.stdout !== "true\n") throw hidden(path);
    };
    await enabled("core.sparseCheckout", first);
    const rules = await run(bin, args, { ...opts, processGroup: true, pipes: { stdin },
      streamStdout: true, onStdout: chunk => { if (!match.includes("\0")) match += chunk; } });
    if (compact) await enabled("core.sparseCheckoutCone", compact);
    return rules;
  }, "read", { repo });
  const rules = await project("git", ["sparse-checkout", "check-rules", "-z"], { ...options, signal, cwd: repo });
  if (stdin.errored instanceof CheckoutRefused) throw stdin.errored;
  requireSuccess(rules, hidden(first));
  if (!stdin.readableEnded || rules.stderr) throw hidden(first);
  if (match) throw hidden(match.split("\0", 1)[0]!);
}

/** Start the project's one rules process only on the first skipped batch. Its stdin pulls
 * directly from the index, so a slow folder or rules read slows the producer too. */
export async function checkBuildIndex(git: Runner, worktree: string, repo: string | null): Promise<void> {
  const signal = AbortSignal.timeout(CONFIG_READ_MS);
  const output = new PassThrough();
  const listing = git("git", ["-c", "sparse.expectFilesOutsideOfPatterns=true", "ls-files", "--sparse", "-v", "-z", "--full-name"],
    { ...options, signal, cwd: worktree, processGroup: true, pipes: { stdout: output } }).then(result => {
      // A refusal before spawn or an injected runner has no pipe.
      if (!output.writableEnded) output.end(result.stdout);
      return result;
    }, () => { output.destroy(unreadable()); return null; });
  try {
    const batches = skippedBatches(output);
    const initial = await batches.next();
    if (!initial.done) {
      if (!repo) throw hidden(initial.value[0]!);
      await checkRules(repo, worktree, signal, initial.value, batches);
    }
    const index = await listing;
    signal.throwIfAborted();
    if (!index || !output.readableEnded) throw unreadable();
    requireSuccess(index, unreadable());
  } catch (error) {
    if (signal.aborted) throw new IndexTimeout();
    throw error instanceof CheckoutRefused ? error : unreadable();
  } finally {
    output.destroy();
    await listing;
  }
}
