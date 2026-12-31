import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { protectedChanges } from "../agent-fence.js";
import { scanPatchForSecrets } from "../evidence.js";
import { findSecret, secretCommand } from "../secret-shapes.js";
import { runTrustedCloneGit, type TrustedCloneBinding } from "./git-workspace.js";

const oid = z.string().regex(/^[0-9a-f]{40}$/);
const text = z.string().refine(s => !s.includes("\0") && !s.includes("\uFFFD") && !findSecret(s));
const change = z.strictObject({ tree: oid, patch: text });
const packet = z.strictObject({
  version: z.literal(1), source: z.string().regex(/^[0-9a-f]{32}$/), destination: z.string().min(1).max(256),
  project: text, title: text, provider: text, model: text, effort: text.nullable(),
  turns: z.array(z.strictObject({
    prompt: text.refine(s => !secretCommand(s)), answer: text,
    status: z.enum(["completed", "stopped", "interrupted", "failed"]),
    at: z.string().datetime(), finished: z.string().datetime().nullable(),
  })).min(1),
  base: oid, commits: z.array(change.extend({ id: oid, raw: text })).max(32),
  index: change, work: change,
});
export type ChatMove = z.infer<typeof packet>;
export const moveDigest = (value: string) => createHash("sha256").update(value).digest("hex");
export const moveReceipt = (destination: string, snapshot: string) => moveDigest(JSON.stringify([destination, snapshot]));
export const moveRequest = (source: string) => moveDigest("direct-move/v1/" + source).slice(0, 32);
export class MoveError extends Error {}
const unsafe = () => new MoveError("The chat contains private, protected or unsupported files or messages. Keep working here.");
const mismatch = () => new MoveError("The Git changes don’t match the reviewed snapshot. Nothing was started.");

export function encodeMove(value: unknown): string {
  const parsed = packet.safeParse(value);
  if (!parsed.success) throw unsafe();
  const raw = Buffer.from(JSON.stringify(parsed.data));
  if (raw.length > 2 * 1024 * 1024) throw new MoveError("This chat and its edits exceed 2 MiB. Nothing was truncated.");
  const data = deflateRawSync(raw).toString("base64url");
  // Leave room for the signed request envelope inside the existing 256 KiB phone limit.
  if (data.length > 220_000) throw new MoveError("This chat and its edits are too large to move by phone. Nothing was truncated.");
  return data;
}
export function decodeMove(data: string): ChatMove {
  if (!data || data.length > 220_000) throw unsafe();
  const raw = inflateRawSync(Buffer.from(data, "base64url"), { maxOutputLength: 2 * 1024 * 1024 }).toString("utf8");
  const move = packet.parse(JSON.parse(raw));
  if (JSON.stringify(move) !== raw) throw unsafe();
  return move;
}

function checkFiles(binding: TrustedCloneBinding, from: string, to: string): string[] {
  const rows = runTrustedCloneGit(binding, ["diff-tree", "--no-commit-id", "--no-renames", "-r", "--raw", "-z", from, to]).split("\0");
  const paths: string[] = [];
  for (let i = 0; i < rows.length - 1; i += 2) {
    const path = rows[i + 1]!;
    if (!/^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(rows[i]!) ||
        !path || /[\\\0-\x1f\uFFFD]/.test(path) || /(^|\/)\.(git|env)(\.|\/|$)/i.test(path) ||
        protectedChanges([path.normalize("NFKC")]).length) throw unsafe();
    paths.push(path);
  }
  return paths;
}

function checkedPatch(patch: string) {
  if (patch.includes("GIT binary patch") || /^Binary files /m.test(patch) || scanPatchForSecrets(patch).length ||
      patch.split("\n").some(line => /^[+-]/.test(line) && findSecret(line.slice(1)))) throw unsafe();
}

export function captureGit(binding: TrustedCloneBinding, base: string) {
  oid.parse(base);
  const git = (...args: string[]) => runTrustedCloneGit(binding, args);
  const head = oid.parse(git("rev-parse", "HEAD").trim());
  const ids = git("rev-list", "--reverse", "--max-count=33", base + ".." + head).trim().split("\n").filter(Boolean);
  if (ids.length > 32) throw new MoveError("Move up to 32 local commits at once. Sync earlier commits first.");
  let from = base;
  const files = new Set<string>();
  function delta(tree: string) {
    oid.parse(tree);
    for (const file of checkFiles(binding, from, tree)) files.add(file);
    const patch = git("diff", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", from, tree);
    checkedPatch(patch);
    from = tree;
    return { tree, patch };
  }
  let parent = base;
  const commits = ids.map(id => {
    const raw = git("cat-file", "commit", oid.parse(id));
    const tree = oid.parse(git("rev-parse", id + "^{tree}").trim());
    if (!raw.startsWith("tree " + tree + "\nparent " + parent + "\nauthor ")) throw new MoveError("This move needs a linear branch without merge commits.");
    parent = id;
    return { ...delta(tree), id, raw };
  });
  if (parent !== head) throw mismatch();
  const index = delta(git("write-tree").trim());
  const scratch = mkdtempSync(join(tmpdir(), "toolroll-move-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    const run = (...args: string[]) => runTrustedCloneGit(binding, args, undefined, env);
    run("read-tree", index.tree);
    run("add", "-A");
    const work = delta(run("write-tree").trim());
    return { git: { base, commits, index, work }, files: [...files] };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// Reconstruct objects through a private index. Nothing from the packet is checked out until
// Git has proved every resulting tree, mode, path and parent in the fresh managed clone.
export function restoreGit(binding: TrustedCloneBinding, base: string, move: ChatMove) {
  if (move.base !== base) throw mismatch();
  const scratch = mkdtempSync(join(tmpdir(), "toolroll-receive-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    const git = (args: string[], input?: string) => runTrustedCloneGit(binding, args, input, env).trim();
    if (git(["rev-parse", "HEAD"]) !== base || runTrustedCloneGit(binding, ["status", "--porcelain"]).trim() !== "") throw mismatch();
    git(["read-tree", base]);
    let from = base;
    function apply(step: ChatMove["work"]) {
      checkedPatch(step.patch);
      if (step.patch) git(["apply", "--cached", "--whitespace=nowarn", "-"], step.patch);
      if (git(["write-tree"]) !== step.tree) throw mismatch();
      checkFiles(binding, from, step.tree);
      from = step.tree;
    }
    let parent = base;
    for (const commit of move.commits) {
      apply(commit);
      if (!commit.raw.startsWith("tree " + commit.tree + "\nparent " + parent + "\nauthor ") ||
          /^parent /gm.test(commit.raw.split("\n\n", 1)[0]!.split("\n").slice(2).join("\n")) ||
          git(["hash-object", "-t", "commit", "-w", "--stdin"], commit.raw) !== commit.id) throw mismatch();
      parent = commit.id;
    }
    apply(move.index);
    apply(move.work);
    runTrustedCloneGit(binding, ["read-tree", "-u", "--reset", move.work.tree]);
    runTrustedCloneGit(binding, ["read-tree", move.index.tree]);
    runTrustedCloneGit(binding, ["update-ref", "HEAD", parent, base]);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
