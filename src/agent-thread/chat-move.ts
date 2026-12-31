import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { protectedChanges } from "../agent-fence.js";
import { scanPatchForSecrets } from "../evidence.js";
import { findSecret, heldKey, secretCommand } from "../secret-shapes.js";
import { AGENT_STARTUP, CLAUDE_ACCOUNT, PROTECTED_DIRS, PROTECTED_FILES } from "../startup-files.js";
import { runTrustedCloneGit, type TrustedCloneBinding } from "./git-workspace.js";

const oid = z.string().regex(/^[0-9a-f]{40}$/);
const text = z.string().refine(s => !s.includes("\0") && !s.includes("\uFFFD") && !findSecret(s) && !heldKey(s));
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
/** A moved chat's first turn keeps this: the paired device that brought it, and which snapshot. */
export const moveReceipt = (device: string, destination: string, snapshot: string) => device + ":" + moveDigest(JSON.stringify([destination, snapshot]));
/** The paired device a chat was moved here by, from its first turn's receipt. Null: it began here. */
export const movedBy = (receipt: string | null | undefined): string | null => /^([^:]+):[0-9a-f]{64}(?::held)?$/.exec(receipt ?? "")?.[1] ?? null;
/** On the receipt while files that can run or steer an agent wait for the person here. No agent starts in the chat until it is gone. */
const HELD = ":held";
export const heldReceipt = (receipt: string) => receipt + HELD;
export const moveHeld = (receipt: string | null | undefined): boolean => movedBy(receipt) !== null && receipt!.endsWith(HELD);
export const settledReceipt = (receipt: string) => receipt.endsWith(HELD) ? receipt.slice(0, -HELD.length) : receipt;
export const MOVE_HELD = "Review the files that arrived with this chat on this Mac first. No agent starts before that.";
const replyMark = (thread: string) => moveDigest("mac-reply/v1/" + thread).slice(0, 16);
/** A reply another Mac sent into the chat it moved here. The mark tells it from anything typed on this Mac. */
export const macReplyId = (thread: string, ...parts: string[]) => replyMark(thread) + moveDigest(JSON.stringify(parts)).slice(0, 16);
/** Whether a turn's words came from the device that moved the chat here: its imported history, or a reply it sent. */
export const fromMovingDevice = (thread: string, moved: string | null, request: string | null) =>
  moved !== null && (request === null || movedBy(request) !== null || (request.length === 32 && request.startsWith(replyMark(thread))));
/** For a chat read outside the host: whether a turn's words came from another Mac, by its request. */
export function otherMacWords(db: { prepare(sql: string): { get(...args: string[]): unknown } }, thread: string): (request: unknown) => boolean {
  const row = db.prepare("SELECT request_id FROM direct_chat_turn WHERE thread_id=? AND seq=1").get(thread) as Record<string, unknown> | undefined;
  const moved = movedBy(row?.["request_id"] as string | null | undefined);
  return request => fromMovingDevice(thread, moved, typeof request === "string" ? request : null);
}
/** Every line marked, so text from another Mac can't pass for a new speaker or for a note from Toolroll. */
export const quoted = (words: string) => words.split(/\r\n|[\n\r\u2028\u2029]/).map(line => "| " + line).join("\n");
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

// Agents, editors and Git read their settings, hooks and tool servers from dot files and folders, and new ones keep
// appearing. So only the ones known to hold plain project settings can arrive; every other dot name stays behind.
const PLAIN_DOT = /^\.(?:gitignore|gitkeep|keep|github|editorconfig|dockerignore|nvmrc|node-version|python-version|ruby-version|tool-versions|swiftformat|swiftlint\.yml|prettierignore|prettierrc(?:\.json|\.ya?ml|\.toml)?|eslintignore|eslintrc\.json|stylelintrc\.json|markdownlint\.json|browserslistrc|gitlab-ci\.yml|well-known|changeset)$/;
const AGENT_FILE = /^(?:opencode\.jsonc?|gemini-extension\.json|claude_desktop_config\.json|mcp(?:[-_.](?:config|servers|settings))?\.jsonc?|hooks\.json|.*\.env(?:\..*)?|env\.local)$/;
/** Every agent's own settings, hooks, plugins and tool servers, and the shells', editors' and package managers', at any depth. */
export const AGENT_SETTINGS: readonly string[] = [...AGENT_STARTUP, CLAUDE_ACCOUNT, ...PROTECTED_FILES, ...PROTECTED_DIRS,
  ".github/hooks", ".github/agents", ".github/extensions", ".github/plugins"].map(name => name.toLowerCase());
const plainName = (path: string) => path.normalize("NFKC").replace(/[\u200b-\u200f\u2060\ufeff]/g, "").toLowerCase();
/** Whether a file with this path could set up or start a program when someone next opens the project. */
export function startsPrograms(path: string): boolean {
  const name = "/" + plainName(path) + "/";
  return AGENT_SETTINGS.some(one => name.includes("/" + one + "/"))
    || name.split("/").some(part => (part.startsWith(".") && !PLAIN_DOT.test(part)) || AGENT_FILE.test(part));
}

export type HeldKind = "program" | "build" | "instructions";
const INSTRUCTIONS = /^(?:agents?(?:\..+)?\.md|claude(?:\..+)?\.md|gemini(?:\..+)?\.md|skill\.md|warp\.md|conventions\.md|copilot-instructions\.md|.+\.(?:instructions|prompt|agent|chatmode)\.md|.+\.mdc)$/;
const SCRIPT = /\.(?:sh|bash|zsh|fish|command|tool|ps1|psm1|bat|cmd|vbs|applescript|scpt|jxa|exe|dylib|so|node|wasm|jar)$/;
const BUILD = new RegExp("^(?:" + [
  "package(?:-lock)?\\.json", "npm-shrinkwrap\\.json", "yarn\\.lock", "pnpm-(?:lock|workspace)\\.yaml", "bun\\.lockb?", "bunfig\\.toml", "deno\\.(?:jsonc?|lock)",
  "(?:lerna|nx|turbo|project|binding|composer|app|eas|vercel|netlify|firebase|wrangler)\\.(?:jsonc?|toml)", "composer\\.lock", "(?:gulp|grunt|jake|cake)file(?:\\..+)?",
  ".+\\.config\\.(?:[cm]?[jt]sx?|json)", "(?:vitest|jest|webpack|rollup|vite|babel|metro)\\..+\\.[cm]?[jt]s", "(?:setup|global-?setup|globalteardown)\\.[cm]?[jt]s",
  "(?:gnu)?makefile(?:\\..+)?", ".+\\.(?:mk|mak|cmake|ninja|gradle|gradle\\.kts|sbt|gemspec|podspec|bzl|nix|props|targets|sln|(?:cs|fs|vb|vcx)proj|pbxproj|xcconfig|xcscheme|xctestplan|xcworkspacedata|entitlements|plist)",
  "cmakelists\\.txt", "configure(?:\\..+)?", "(?:just|task|rake|gem|pod|fast|app|brew|cap|vagrant|proc|docker|container|jenkins|guard|danger|tilt|earth|dagger)file(?:\\..+)?",
  "taskfile\\.ya?ml", "(?:docker-)?compose(?:\\..+)?\\.ya?ml", ".+\\.dockerfile",
  "cargo\\.(?:toml|lock)", "build\\.(?:rs|zig|xml|sc|ya?ml|js|ts|mjs|cjs|py)", "rust-toolchain(?:\\.toml)?", "go\\.(?:mod|sum|work)", "package(?:@.+)?\\.(?:swift|resolved)",
  "pyproject\\.toml", "setup\\.(?:py|cfg)", "(?:tox|pytest)\\.ini", "noxfile\\.py", "conftest\\.py", "(?:site|user)customize\\.py", ".+\\.pth", "requirements.*\\.(?:txt|in)", "(?:pipfile|poetry|uv|gemfile)(?:\\.lock)?", "tasks\\.py", "manage\\.py", "environment\\.ya?ml",
  "pom\\.xml", "(?:gradle|mvn)w", "gradle(?:-wrapper)?\\.properties", "libs\\.versions\\.toml", "mix\\.(?:exs|lock)", "(?:build|workspace|module)(?:\\.bazel)?", "flake\\.lock", "global\\.json", "(?:lefthook|cloudbuild|buildspec|appveyor|azure-pipelines|bitbucket-pipelines)\\.ya?ml",
].join("|") + ")$");
const BUILD_FOLDER = /^(?:scripts?|bin|hooks|tools?|ci|githooks|husky|buildsrc|patches)$/;
/** The only dot names that never name code to load. A formatter's, linter's or version manager's settings can. */
const QUIET_DOT = /^\.(?:gitignore|gitkeep|keep|editorconfig|dockerignore|prettierignore|eslintignore|well-known)$/;
/** What a changed file can do once an agent works in the chat: run, set how the project builds, or tell agents what to do. */
export function heldKind(path: string, modes: readonly string[]): HeldKind | null {
  const parts = plainName(path).split("/"), name = parts.at(-1)!;
  if (INSTRUCTIONS.test(name)) return "instructions";
  if (modes.includes("100755") || SCRIPT.test(name)) return "program";
  return BUILD.test(name) || parts.slice(0, -1).some(part => BUILD_FOLDER.test(part)) || parts.some(part => part.startsWith(".") && !QUIET_DOT.test(part)) ? "build" : null;
}

type Changed = { path: string; kind: HeldKind | null };
function checkFiles(binding: TrustedCloneBinding, from: string, to: string): Changed[] {
  const rows = runTrustedCloneGit(binding, ["diff-tree", "--no-commit-id", "--no-renames", "-r", "--raw", "-z", from, to]).split("\0");
  const paths: Changed[] = [];
  for (let i = 0; i < rows.length - 1; i += 2) {
    const path = rows[i + 1]!;
    if (!/^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(rows[i]!) ||
        !path || /[\\\0-\x1f\uFFFD]/.test(path) || startsPrograms(path) ||
        protectedChanges([path.normalize("NFKC")]).length) throw unsafe();
    paths.push({ path, kind: heldKind(path, [rows[i]!.slice(1, 7), rows[i]!.slice(8, 14)]) });
  }
  return paths;
}

const PATCH = ["diff", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
/** The tree of the files as they are on disk, without touching the chat's own index. Files in `index` count even when ignored. */
function workTree(binding: TrustedCloneBinding, index: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "toolroll-move-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    const run = (...args: string[]) => runTrustedCloneGit(binding, args, undefined, env);
    run("read-tree", index);
    run("add", "-A");
    return oid.parse(run("write-tree").trim());
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export type MoveReview = { digest: string; files: { path: string; kind: HeldKind }[]; patch: string };
/** The files exactly as they arrived. Kept because a .gitignore that came along can hide a file on disk from Git. */
const ARRIVED = "refs/toolroll/moved";
/** The files a moved chat waits on: every commit, what is staged, what arrived on disk and any edit since, with each change whole. The digest names exactly those trees, so a yes to one state never covers another. */
export function readMoveReview(binding: TrustedCloneBinding, base: string): MoveReview {
  oid.parse(base);
  const git = (...args: string[]) => runTrustedCloneGit(binding, args);
  const commits = git("rev-list", "--reverse", "--max-count=33", base + "..HEAD").trim().split("\n").filter(Boolean);
  if (commits.length > 32) throw mismatch();
  const index = oid.parse(git("write-tree").trim());
  const arrived = oid.parse(git("rev-parse", "--verify", ARRIVED + "^{tree}").trim());
  const trees = [...commits.map(id => oid.parse(git("rev-parse", oid.parse(id) + "^{tree}").trim())), index, arrived, workTree(binding, arrived)];
  const files = new Map<string, HeldKind>(), patches: string[] = [];
  let from = base;
  for (const tree of trees) {
    const held = checkFiles(binding, from, tree).filter((one): one is { path: string; kind: HeldKind } => one.kind !== null);
    for (const one of held) files.set(one.path, one.kind);
    if (held.length) patches.push(git(...PATCH, from, tree, "--", ...held.map(one => ":(top,literal)" + one.path)));
    from = tree;
  }
  return { digest: moveDigest(JSON.stringify([base, ...trees])), files: [...files].map(([path, kind]) => ({ path, kind })), patch: patches.join("\n") };
}

function checkedPatch(patch: string) {
  if (patch.includes("GIT binary patch") || /^Binary files /m.test(patch) || scanPatchForSecrets(patch).length ||
      patch.split("\n").some(line => /^[+-]/.test(line) && (findSecret(line.slice(1)) || heldKey(line.slice(1))))) throw unsafe();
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
    for (const file of checkFiles(binding, from, tree)) files.add(file.path);
    const patch = git(...PATCH, from, tree);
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
  const work = delta(workTree(binding, index.tree));
  return { git: { base, commits, index, work }, files: [...files] };
}

/** Puts the chat's files back. Returns whether any of them needs the person's yes on this Mac before an agent starts. */
// Reconstruct objects through a private index. Nothing from the packet is checked out until
// Git has proved every resulting tree, mode, path and parent in the fresh managed clone.
export function restoreGit(binding: TrustedCloneBinding, base: string, move: ChatMove): boolean {
  if (move.base !== base) throw mismatch();
  const scratch = mkdtempSync(join(tmpdir(), "toolroll-receive-"));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, "index") };
    const git = (args: string[], input?: string) => runTrustedCloneGit(binding, args, input, env).trim();
    if (git(["rev-parse", "HEAD"]) !== base || runTrustedCloneGit(binding, ["status", "--porcelain"]).trim() !== "") throw mismatch();
    git(["read-tree", base]);
    let from = base, held = false;
    function apply(step: ChatMove["work"]) {
      checkedPatch(step.patch);
      if (step.patch) git(["apply", "--cached", "--whitespace=nowarn", "-"], step.patch);
      if (git(["write-tree"]) !== step.tree) throw mismatch();
      if (checkFiles(binding, from, step.tree).some(file => file.kind !== null)) held = true;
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
    runTrustedCloneGit(binding, ["update-ref", ARRIVED, move.work.tree]);
    runTrustedCloneGit(binding, ["update-ref", "HEAD", parent, base]);
    return held;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
