/**
 * Unified isolated git workspaces, hardened repo runners, quarantined imports,
 * ref audits, and safe node_modules CoW cloning for `agent-thread`.
 */
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { lstat, readdir, readlink } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, opendirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { FLEXIBLE_THREADS_DIR, PROTECTED_DIRS, PROTECTED_FILES, protectedChanges, protectedLinks } from "../agent-fence.js";
import { scanPatchForSecrets } from "../evidence.js";
import { run, type ExecResult } from "../exec.js";
import { DIRECT_CHAT_IDENTITY, identityEnv, identityFrom, identityValues, projectGitIdentity, THREAD_IDENTITY, type GitIdentity } from "../git-identity.js";
import { withCheckoutLock } from "../git-views.js";
import { withoutLeadTokenEnv } from "../names.js";
import { processMayBeAlive } from "../process-liveness.js";
import { PROOF_LIMITS } from "../proof.js";
import { ENV, ENV_ALLOWLIST } from "../remote-main.js";
import { readProjectRegistryNow } from "../repos.js";
import { projectRowKnown, type Store } from "../store.js";
import { checkoutGit, hardenedGit, lazyFetchSetting, recordedCommonDir, refusal, resolveGitExecutable, TEARDOWN_FLAGS, viewedGitSync } from "../teardown-git.js";
import { quarantined } from "../checkout-hold.js";
import { taskBranchHeld, type Runner } from "../worktree.js";
import { settleLaunch, unsettledLaunch, type CustodyIO } from "./custody.js";
import { FLEXIBLE_UNAVAILABLE, flexibleAvailable } from "./guards.js";

const execFileAsync = promisify(execFile);

export const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
export const inside = (c: string, p: string): boolean => { const r = relative(p, c); return r !== "" && !r.startsWith("..") && !isAbsolute(r); };
export function stateFolderOf(store: Store): string | null { const f = store.databaseFile(); if (!f || f === ":memory:") return null; try { return dirname(realpathSync(f)); } catch { return null; } }
export function ownFolder(path: string): boolean {
  try { const h = lstatSync(path), uid = process.getuid?.(); return h.isDirectory() && !h.isSymbolicLink() && (uid === undefined || h.uid === uid) && (h.mode & 0o077) === 0 && realpathSync(path) === join(realpathSync(dirname(path)), basename(path)); }
  catch { return false; }
}
export const ownObjects = (p: string): boolean => { try { const h = lstatSync(p); return h.isDirectory() && !h.isSymbolicLink(); } catch { return false; } };
const sha256Buffer = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const sha256File = (p: string): string => sha256Buffer(readFileSync(p));

export const FLEXIBLE_THREAD_ID = /^[0-9a-f]{32}$/;
type FlexibleThreadState = "preparing" | "ready" | "removing" | "removed" | "failed";
export type FlexibleThreadRow = { id: string; repo: string; baseSha: string; keepRef: string; folder: string; createdBy: string; createdAt: string; state: FlexibleThreadState; endedAt: string | null; endDetail: string | null; livePid: number | null };
export const flexibleKeepRef = (id: string): string => `refs/toolroll/threads/${id}/base`;
export const flexibleThreadBranch = (id: string): string => `toolroll/code-${id}`;
export type FlexibleThreadPaths = { root: string; folder: string; repo: string; tmp: string; cache: string; home: string };
export function flexibleThreadPaths(state: string, id: string): FlexibleThreadPaths {
  const root = join(state, FLEXIBLE_THREADS_DIR), folder = join(root, id);
  return { root, folder, repo: join(folder, "repo"), tmp: join(folder, "tmp"), cache: join(folder, "cache"), home: join(folder, "home") };
}
const qGet = (s: Store, sql: string, ...a: unknown[]) => s.handle.prepare(sql).get(...a) as Record<string, unknown> | undefined;

function readThread(r: Record<string, unknown> | undefined): FlexibleThreadRow | null {
  return r === undefined ? null : { id: String(r["id"]), repo: String(r["repo"]), baseSha: String(r["base_sha"]), keepRef: String(r["keep_ref"]), folder: String(r["folder"]), createdBy: String(r["created_by"]), createdAt: String(r["created_at"]), state: String(r["state"]) as FlexibleThreadState, endedAt: r["ended_at"] === null ? null : String(r["ended_at"]), endDetail: r["end_detail"] === null ? null : String(r["end_detail"]), livePid: r["live_pid"] == null ? null : Number(r["live_pid"]) };
}
export const flexibleThread = (store: Store, id: string): FlexibleThreadRow | null => FLEXIBLE_THREAD_ID.test(id) ? readThread(qGet(store, "SELECT * FROM flexible_thread WHERE id = ?", id)) : null;

export type FlexibleThreadRefusalReason = "not-available" | "no-state-folder" | "not-a-project" | "repository-unusable" | "base-unknown" | "setup-failed" | "thread-unknown" | "thread-not-ready" | "thread-folder-changed" | "network-required" | "containment" | "thread-running" | "codex-unsupported" | "thread-shipping";
export type FlexibleThreadRefusal = { ok: false; reason: FlexibleThreadRefusalReason; message: string };
const THREAD_WORDS: Readonly<Record<FlexibleThreadRefusalReason, string>> = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE, "no-state-folder": "Toolroll has no state folder to keep the thread's repository in, so no thread was started.",
  "not-a-project": "That folder isn't a project in Toolroll, so no thread was started.", "repository-unusable": "This project's repository can't hold a thread safely, so no thread was started.",
  "base-unknown": "The starting commit couldn't be found in this project's repository, so no thread was started.", "setup-failed": "The thread's repository couldn't be made. Nothing was left behind.",
  "thread-unknown": "There's no such thread.", "thread-not-ready": "This thread's repository isn't ready, so it can't run.",
  "thread-folder-changed": "This thread's folder isn't the one Toolroll made, so it can't run.", "network-required": "A thread can only run through its own network proxy, and it wasn't given one.",
  containment: "The sandbox couldn't hold this thread, so it didn't run.", "thread-running": "This thread's agent may still be running, so its repository was left as it is.",
  "thread-shipping": "This thread's work is being shipped. Let the Ship finish, or cancel it, before removing the thread. Nothing was removed.",
  "codex-unsupported": "Codex's own sandbox can't keep a Flexible thread away from threads and files made after it starts, so a Codex thread can't run in it.",
});
export const refuseThread = (reason: FlexibleThreadRefusalReason, detail?: string): FlexibleThreadRefusal => ({ ok: false, reason, message: detail === undefined ? THREAD_WORDS[reason] : `${THREAD_WORDS[reason]} (${detail})` });
const refuse = refuseThread;

export const TOP_PROTECTED: readonly { name: string; dir: boolean }[] = [...PROTECTED_FILES.filter(n => !n.startsWith(".git/")).map(name => ({ name, dir: false })), ...PROTECTED_DIRS.filter(n => !n.startsWith(".git/")).map(name => ({ name, dir: true }))];
export function protectedEntry(top: string, name: string, dir: boolean): "ok" | "absent" | "bad" {
  let at = top; const parts = name.split("/");
  for (const [i, part] of parts.entries()) {
    at = join(at, part); let held: import("node:fs").Stats; try { held = lstatSync(at); } catch { return "absent"; }
    const last = i === parts.length - 1;
    if (held.isSymbolicLink() || (!last && !held.isDirectory()) || (last && (dir ? !held.isDirectory() : !held.isFile()))) return "bad";
  }
  return "ok";
}
function reserveProtectedNames(repo: string): void {
  const reserved: string[] = [];
  for (const { name, dir } of TOP_PROTECTED) {
    const found = protectedEntry(repo, name, dir); if (found === "bad") throw new Error(`the project has a link or an unexpected entry at ${name}`); if (found === "ok") continue;
    const path = join(repo, name); mkdirSync(dir ? path : dirname(path), { recursive: true, mode: 0o755 });
    if (protectedEntry(repo, name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : ".", true) === "bad") throw new Error(`the project has a link on the way to ${name}`);
    if (!dir) writeFileSync(path, name.endsWith(".json") ? "{}\n" : "", { mode: 0o644, flag: "wx" });
    reserved.push(dir ? `/${name}/` : `/${name}`);
  }
  mkdirSync(join(repo, ".git", "info"), { recursive: true, mode: 0o755 });
  writeFileSync(join(repo, ".git", "info", "exclude"), ["# Toolroll: placeholders that hold protected names (agent-thread)", ...reserved, ""].join("\n"), { mode: 0o644, flag: "wx" });
}
export const withThreadLock = <T>(id: string, work: () => Promise<T>, timeoutMs?: number): Promise<T> => withCheckoutLock(real(homedir()), `flexible-thread:${id}`, work, timeoutMs);
export async function withFlexibleThreadLock<T>(id: string, work: () => Promise<T>, timeoutMs?: number): Promise<T | FlexibleThreadRefusal> { return FLEXIBLE_THREAD_ID.test(id) ? withThreadLock(id, work, timeoutMs) : refuse("thread-unknown"); }
export function flexibleProjectKnown(store: Store, repo: string): boolean {
  if (projectRowKnown(store, repo)) return true;
  const file = store.databaseFile(); if (!file || file === ":memory:") return false;
  const reg = readProjectRegistryNow(join(dirname(file), "repos.json"));
  return !("error" in reg) && reg.repos.includes(repo);
}

type ProjectRefs = Readonly<Record<string, string>>;
type RefGit = (cwd: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>;
export async function readProjectRefs(git: RefGit, project: string): Promise<ProjectRefs | null> {
  const listed = await git(project, ["for-each-ref", "--format=%(refname)%00%(objectname)"]);
  if (listed.code !== 0) return null;
  const refs: Record<string, string> = {}, lines = listed.stdout.split("\n").filter(Boolean); if (lines.length > 100_000) return null;
  for (const line of lines) {
    const [name, sha, extra] = line.split("\0");
    if (name === undefined || sha === undefined || extra !== undefined || !/^refs\/[^\0\n]{1,1000}$/.test(name) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return null;
    refs[name] = sha;
  }
  return refs;
}
export function saveRefSnapshot(store: Store, thread: string, refs: ProjectRefs, at: Date): void {
  const json = JSON.stringify(Object.fromEntries(Object.entries(refs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
  store.handle.prepare("INSERT INTO flexible_ref_snapshot (thread, taken_at, refs_json, digest) VALUES (?, ?, ?, ?) ON CONFLICT (thread) DO UPDATE SET taken_at = excluded.taken_at, refs_json = excluded.refs_json, digest = excluded.digest").run(thread, at.toISOString(), json, sha256Buffer(json));
}
export function refSnapshotOf(store: Store, thread: string): ProjectRefs | null {
  const row = store.handle.prepare("SELECT refs_json, digest FROM flexible_ref_snapshot WHERE thread = ?").get(thread);
  if (!row || sha256Buffer(String(row["refs_json"])) !== row["digest"]) return null;
  try { const p = JSON.parse(String(row["refs_json"])) as unknown; return p !== null && typeof p === "object" && !Array.isArray(p) && Object.values(p).every(v => typeof v === "string") ? p as ProjectRefs : null; } catch { return null; }
}
const refsChangedOutside = (b: ProjectRefs, a: ProjectRefs): string[] => [...new Set([...Object.keys(b), ...Object.keys(a)])].filter(n => !n.startsWith("refs/toolroll/") && b[n] !== a[n]).sort();

function ensurePrivateDir(dir: string): void {
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  if (!ownFolder(dir)) throw new Error(`${dir} isn't a private folder of yours`);
}
function freshInit(repo: string, branch: string): void {
  const ran = spawnSync(resolveGitExecutable("git"), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "init", "-q", "--template=", "-b", branch, repo], {
    cwd: dirname(repo), encoding: "utf8", timeout: 30_000, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LANG: "C" },
  });
  if (ran.status !== 0) throw new Error(`git init failed${ran.stderr ? `: ${ran.stderr.trim().slice(0, 200)}` : ""}`);
}
type ThreadGit = (cwd: string, args: readonly string[], beforeRemove?: () => boolean) => Promise<{ code: number; stdout: string; stderr: string }>;
const threadGitIn = (inner: Runner, mode: "build" | "read"): ThreadGit => async (cwd, args, beforeRemove) => hardenedGit(inner, mode, { repo: cwd, beforeRemove })("git", ["--no-replace-objects", ...args], { cwd, timeoutMs: 60_000 });
const BASE_NAME = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|(?!-)[A-Za-z0-9._/-]{1,200})$/;
function gitSaid(stderr: string): string {
  const line = stderr.split("\n").map(o => o.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").trim()).find(Boolean);
  return line === undefined ? "" : `: ${line.length <= 240 ? line : `${line.slice(0, 239)}…`}`;
}
async function usableRepository(repo: string, read: ThreadGit): Promise<{ common: string; objects: string }> {
  const common = recordedCommonDir(repo), objects = join(common, "objects");
  if (!ownObjects(objects)) throw new Error("its objects folder isn't a real folder");
  if (existsSync(join(objects, "info", "alternates")) || existsSync(join(objects, "info", "http-alternates"))) throw new Error("it borrows objects from another repository");
  const listing = await read(repo, ["config", "--list", "--show-scope", "-z"]); if (listing.code !== 0) throw new Error(`its git config couldn't be read${gitSaid(listing.stderr)}`);
  if (lazyFetchSetting(listing.stdout) !== null) throw new Error("it is a partial clone");
  return { common, objects: realpathSync(objects) };
}

export type PrepareFlexibleThreadInput<R extends { ok: false; reason: string; message: string } = FlexibleThreadRefusal> = {
  repo: string; base: string; by: string; now: Date; runner?: Runner; reserve?: (id: string) => { ok: true } | R; release?: (id: string, why: string) => void;
};
export async function prepareFlexibleThread<R extends { ok: false; reason: string; message: string } = FlexibleThreadRefusal>(store: Store, input: PrepareFlexibleThreadInput<R>): Promise<{ ok: true; thread: FlexibleThreadRow; paths: FlexibleThreadPaths } | FlexibleThreadRefusal | R> {
  if (!flexibleAvailable(store)) return refuse("not-available");
  const state = stateFolderOf(store); if (state === null) return refuse("no-state-folder");
  if (!flexibleProjectKnown(store, input.repo)) return refuse("not-a-project");
  if (!BASE_NAME.test(input.base) || input.base.includes("..")) return refuse("base-unknown");
  const inner = input.runner ?? run, read = threadGitIn(inner, "read"), build = threadGitIn(inner, "build");
  let project: string, objects: string;
  try { project = realpathSync(input.repo); ({ objects } = await usableRepository(project, read)); } catch (e) { return refuse("repository-unusable", e instanceof Error ? e.message : undefined); }
  const resolved = await read(project, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${input.base}^{commit}`]), baseSha = resolved.stdout.trim();
  if (resolved.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha)) return refuse("base-unknown");
  const id = randomBytes(16).toString("hex"), paths = flexibleThreadPaths(state, id), keepRef = flexibleKeepRef(id);
  const reserved = store.transact((): { ok: true } | R => {
    store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'preparing')").run(id, input.repo, baseSha, keepRef, paths.folder, input.by, input.now.toISOString());
    const held = input.reserve?.(id) ?? { ok: true as const }; if (!held.ok) store.handle.prepare("DELETE FROM flexible_thread WHERE id = ? AND state = 'preparing'").run(id); return held;
  });
  if (!reserved.ok) return reserved;
  const zero = "0".repeat(baseSha.length); let madeFolder = false, madeRef = false;
  try {
    ensurePrivateDir(join(state, FLEXIBLE_THREADS_DIR)); mkdirSync(paths.folder, { mode: 0o700 }); madeFolder = true;
    for (const f of [paths.repo, paths.tmp, paths.cache, paths.home]) mkdirSync(f, { mode: 0o700 });
    freshInit(paths.repo, flexibleThreadBranch(id));
    const gitdir = join(paths.repo, ".git");
    mkdirSync(join(gitdir, "hooks"), { mode: 0o755 }); mkdirSync(join(gitdir, "objects", "info"), { recursive: true, mode: 0o755 });
    writeFileSync(join(gitdir, "objects", "info", "alternates"), `${objects}\n`, { mode: 0o644, flag: "wx" });
    if ((await build(project, ["update-ref", "--no-deref", "-m", "toolroll: keep a Flexible thread's base", keepRef, baseSha, zero])).code !== 0) throw new Error("the project's repository refused the thread's keep-ref");
    madeRef = true;
    if ((await build(paths.repo, ["update-ref", "--no-deref", `refs/heads/${flexibleThreadBranch(id)}`, baseSha, zero])).code !== 0) throw new Error("the thread's branch couldn't be written");
    if ((await build(paths.repo, ["reset", "-q", "--hard", baseSha])).code !== 0) throw new Error("the thread's files couldn't be checked out");
    reserveProtectedNames(paths.repo); const refs = await readProjectRefs(read, project);
    const ready = store.transact(() => {
      if (Number(store.handle.prepare("UPDATE flexible_thread SET state = 'ready' WHERE id = ? AND state = 'preparing'").run(id).changes) !== 1) return false;
      if (refs !== null) saveRefSnapshot(store, id, refs, input.now);
      store.recordAction({ at: input.now.toISOString(), actor: input.by, repo: input.repo, taskId: null, runId: null, source: "policy", action: "flexible thread repository made", outcome: "ready", detail: `thread ${id} · base ${baseSha} · ${keepRef}` });
      return true;
    });
    if (!ready) throw new Error("the thread's record changed while it was being made");
    return { ok: true, thread: flexibleThread(store, id)!, paths };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error); try { input.release?.(id, why); } catch {}
    if (madeRef) await build(project, ["update-ref", "--no-deref", "-d", keepRef, baseSha]);
    if (madeFolder && !quarantined(paths.repo)) rmSync(paths.folder, { recursive: true, force: true });
    store.transact(() => { store.handle.prepare("UPDATE flexible_thread SET state = 'failed', ended_at = ?, end_detail = ? WHERE id = ? AND state = 'preparing'").run(input.now.toISOString(), why.slice(0, 2000), id); });
    return refuse("setup-failed", why);
  }
}

export async function removeFlexibleThread(store: Store, input: { id: string; by: string; now: Date; runner?: Runner; io?: CustodyIO; prove?: () => boolean }): Promise<{ ok: true; keepRef: "removed" | "already-gone" | "moved" } | FlexibleThreadRefusal> {
  if (!FLEXIBLE_THREAD_ID.test(input.id)) return refuse("thread-unknown");
  return withThreadLock(input.id, async () => {
    const state = stateFolderOf(store); if (state === null) return refuse("no-state-folder");
    const thread = flexibleThread(store, input.id); if (thread === null) return refuse("thread-unknown");
    const paths = flexibleThreadPaths(state, thread.id), launch = unsettledLaunch(store, thread.id);
    if (quarantined(paths.repo)) return refuse("thread-folder-changed", "the checkout transfer didn't finish");
    if (launch !== null) {
      if (launch.leaderPid !== null && launch.state === "live" && processMayBeAlive(launch.leaderPid, true)) return refuse("thread-running");
      const settled = await settleLaunch(store, { thread: thread.id, folder: paths.folder, reason: "the thread is being removed", stop: true, clock: () => input.now, ...(input.io === undefined ? {} : { io: input.io }) });
      if (!settled.ok) return refuse("thread-running", settled.why);
    }
    if (store.handle.prepare("SELECT 1 FROM flexible_ship WHERE thread = ? AND state IN ('approved', 'armed', 'completed')").get(thread.id) !== undefined) return refuse("thread-shipping");
    const after = flexibleThread(store, thread.id)!; if (after.livePid !== null && processMayBeAlive(after.livePid, true)) return refuse("thread-running");
    const claimed = store.transact(() => (input.prove === undefined || input.prove()) && Number(store.handle.prepare("UPDATE flexible_thread SET state = 'removing', live_pid = NULL, live_since = NULL WHERE id = ? AND state IN ('ready', 'removing') AND live_pid IS ? AND NOT EXISTS (SELECT 1 FROM flexible_thread_launch WHERE thread = ? AND state <> 'exited')").run(thread.id, after.livePid, thread.id).changes) === 1);
    if (!claimed) return refuse("thread-not-ready");
    const inner = input.runner ?? run, build = threadGitIn(inner, "build"), read = threadGitIn(inner, "read");
    let keepRef: "removed" | "already-gone" | "moved" = "already-gone", project: string | null = null, shipRefs = 0, shipRefsLeft = 0;
    try { project = realpathSync(thread.repo); recordedCommonDir(project); } catch { project = null; }
    if (project !== null) {
      const removed = await build(project, ["update-ref", "--no-deref", "-d", thread.keepRef, thread.baseSha]);
      keepRef = removed.code === 0 ? "removed" : (await read(project, ["rev-parse", "--verify", "--quiet", "--end-of-options", thread.keepRef])).code === 0 ? "moved" : "already-gone";
      const ships = store.handle.prepare("SELECT import_ref, candidate, state, json_extract(terms_json, '$.kind') AS kind FROM flexible_ship WHERE thread = ? ORDER BY seq").all(thread.id);
      const delRef = async (ref: string, sha: string, beforeRemove?: () => boolean) => {
        if ((await build(project!, ["update-ref", "--no-deref", "-d", ref, sha], beforeRemove)).code === 0) shipRefs++;
        else if ((await read(project!, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref])).code === 0) shipRefsLeft++;
      };
      for (const s of ships.filter(o => ["imported", "merged", "cancelled", "sent-back"].includes(String(o["state"])))) await delRef(String(s["import_ref"]), String(s["candidate"]));
      const standing = [...ships].reverse().find(o => ["imported", "merged", "cancelled", "sent-back"].includes(String(o["state"])));
      if (standing !== undefined && standing["kind"] !== "flexible-save") {
        const branch = flexibleThreadBranch(thread.id);
        await delRef(`refs/heads/${branch}`, String(standing["candidate"]), () => !quarantined(paths.repo) && !taskBranchHeld(store, project!, branch));
      }
    }
    if (quarantined(paths.repo)) return refuse("thread-folder-changed", "the checkout transfer didn't finish");
    if (thread.folder === paths.folder && ownFolder(paths.root)) rmSync(paths.folder, { recursive: true, force: true });
    store.transact(() => {
      store.handle.prepare("UPDATE flexible_thread SET state = 'removed', ended_at = ?, end_detail = ? WHERE id = ? AND state = 'removing'").run(input.now.toISOString(), keepRef === "moved" ? "the keep-ref had been moved by someone else and was left as it was" : null, thread.id);
      store.recordAction({ at: input.now.toISOString(), actor: input.by, repo: thread.repo, taskId: null, runId: null, source: "policy", action: "flexible thread repository removed", outcome: "removed", detail: `thread ${thread.id} · keep-ref ${keepRef}${shipRefs + shipRefsLeft > 0 ? ` · ship refs removed ${shipRefs}${shipRefsLeft > 0 ? `, ${shipRefsLeft} moved by someone else and left` : ""}` : ""}` });
    });
    return { ok: true, keepRef };
  });
}

// ---------------------------------------------------------------------------
// 5. Controlled Quarantined Import & Leftovers
// ---------------------------------------------------------------------------
type FlexibleImportCheck =
  | "candidate-unreadable" | "candidate-changed" | "nothing-to-send" | "not-descendant" | "merge" | "too-large" | "bad-path"
  | "submodule" | "placeholder" | "protected" | "symlink" | "secret" | "unreadable" | "import-exists" | "branch-moved" | "default-branch" | "fetch-failed" | "ambiguous" | "timed-out";
export type FlexibleImportRefusal =
  | { ok: false; reason: "not-available" | "thread-unknown" | "thread-not-ready" | "not-a-project" | "repository-unusable" | "thread-folder-changed"; message: string }
  | { ok: false; reason: "import-refused"; check: FlexibleImportCheck; message: string };

const NOTHING = "Nothing was imported.";
const PRE_WORDS = { "not-available": FLEXIBLE_UNAVAILABLE, "thread-unknown": "There's no such thread.", "thread-not-ready": "This thread's repository isn't ready, so nothing was imported.", "not-a-project": "That thread's project isn't in Toolroll any more, so nothing was imported.", "repository-unusable": "This project's repository can't take an import safely, so nothing was imported.", "thread-folder-changed": "This thread's folder isn't the one Toolroll made, so nothing was imported." } as const;
const CHECK_WORDS: Readonly<Record<FlexibleImportCheck, string>> = Object.freeze({
  "candidate-unreadable": `The thread's branch couldn't be read safely. ${NOTHING}`, "candidate-changed": `The thread's branch moved since these terms were shown. ${NOTHING} Review the new terms.`,
  "nothing-to-send": `The thread has no committed changes to send. ${NOTHING}`, "not-descendant": `The thread's branch doesn't build on the commit it started from. ${NOTHING}`,
  merge: `The thread's commits include a merge. Only the thread's own commits on top of its starting commit can be imported. ${NOTHING}`,
  "too-large": `The change is bigger than Toolroll imports at once. ${NOTHING}`, "bad-path": `A changed file has a name Toolroll can't import safely. ${NOTHING}`,
  submodule: `The change adds a submodule. ${NOTHING}`, placeholder: `The change commits one of the placeholder files Toolroll put in the thread. ${NOTHING}`,
  protected: `The change touches a file Toolroll protects: settings, hooks or startup files that run for whoever opens the project next. ${NOTHING}`,
  symlink: `The change adds a link that leads outside the project or into its Git folder. ${NOTHING}`,
  secret: `An added line looks like a real key. ${NOTHING} If it's a real key, rotate it and take it out of the thread's commits.`,
  unreadable: `The thread's commits couldn't be read safely. ${NOTHING}`, "import-exists": `An import with this number is already in your repository. ${NOTHING}`,
  "branch-moved": `The thread's branch in your repository was changed by someone else. ${NOTHING}`, "default-branch": `The thread's branch is your repository's checked-out branch. ${NOTHING}`,
  "fetch-failed": `Git refused the thread's commits: they failed its object checks or took too long. ${NOTHING}`,
  ambiguous: `Two names in the change are the same name on a computer that ignores case or accents. ${NOTHING}`, "timed-out": `Checking the change took longer than Toolroll allows for one import. ${NOTHING}`,
});
const pre = (reason: keyof typeof PRE_WORDS, detail?: string): FlexibleImportRefusal => ({ ok: false, reason, message: detail === undefined ? PRE_WORDS[reason] : `${PRE_WORDS[reason]} (${detail})` });
const refused = (check: FlexibleImportCheck, detail?: string): FlexibleImportRefusal => ({ ok: false, reason: "import-refused", check, message: detail === undefined ? CHECK_WORDS[check] : `${CHECK_WORDS[check]} (${detail})` });

const FLEXIBLE_IMPORT_LIMITS = Object.freeze({ commits: 1_000, objects: 50_000, blobBytes: 16 * 1024 * 1024, diskBytes: 256 * 1024 * 1024, patchBytes: 64 * 1024 * 1024, fetchMs: 120_000, objectEntries: 500_000, inflatedBytes: 512 * 1024 * 1024, treeEntries: 200_000, importMs: 300_000 });
export type FlexibleImportLimits = { readonly [K in keyof typeof FLEXIBLE_IMPORT_LIMITS]: number };
const limitsOf = (over: Partial<FlexibleImportLimits> | undefined): FlexibleImportLimits => ({ ...FLEXIBLE_IMPORT_LIMITS, ...over });
export const FLEXIBLE_IMPORTS_DIR = ".imports";
const FLEXIBLE_CHANGES_LIMITS = Object.freeze({ readMs: 30_000, patchBytes: 4 * 1024 * 1024 });
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const flexibleImportRef = (thread: string, seq: number): string => `refs/toolroll/import/${thread}/${seq}`;
type ImportGit = (cwd: string, args: readonly string[], options?: { beforeRemove?: () => boolean; maxBuffer?: number; timeoutMs?: number; stdin?: string }) => Promise<ExecResult>;
class DeadlinePassed extends Error {}
const IMPORT_FLAGS: readonly string[] = ["--no-replace-objects", "-c", "core.commitGraph=false", "-c", "core.multiPackIndex=false"];
function importGitIn(inner: Runner, mode: "build" | "read", deadline = Number.POSITIVE_INFINITY): ImportGit {
  return async (cwd, args, options = {}) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new DeadlinePassed("the import's time ran out");
    const ran = await hardenedGit(inner, mode, { repo: cwd, beforeRemove: options.beforeRemove })("git", [...IMPORT_FLAGS, ...args], { cwd, timeoutMs: Math.max(1, Math.min(options.timeoutMs ?? 60_000, left)), ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }), ...(options.stdin === undefined ? {} : { stdin: options.stdin, processGroup: true }) });
    if (ran.timedOut && Date.now() >= deadline) throw new DeadlinePassed("the import's time ran out");
    return ran;
  };
}
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
export const foldName = (part: string): string => part.normalize("NFC").replace(HFS_IGNORABLE, "").toLowerCase().replace(/[. ]+$/, "");
const foldPath = (path: string): string => path.split("/").map(foldName).join("/");

type Source = { thread: FlexibleThreadRow; project: string; objects: string; paths: FlexibleThreadPaths; threadObjects: string; format: "sha1" | "sha256" };
const ALTERNATES_MAX = 4096, WALK_TIMED_OUT = "the import's time ran out while its objects were walked";
function threadObjectsProblem(paths: FlexibleThreadPaths, recorded: string, objects: string, limits: FlexibleImportLimits, deadline: number): string | null {
  if (recorded !== paths.folder) return "its record names another folder";
  if (!ownFolder(paths.root) || !ownFolder(paths.folder)) return "its folder isn't a private folder of yours";
  const gitdir = join(paths.repo, ".git"), threadObjects = join(gitdir, "objects");
  if (!ownObjects(paths.repo) || !ownObjects(gitdir) || !ownObjects(threadObjects) || existsSync(join(gitdir, "commondir")) || existsSync(join(gitdir, "reftable"))) return "its repository isn't a plain one";
  try { if (realpathSync(threadObjects) !== join(realpathSync(paths.folder), "repo", ".git", "objects")) return "its objects folder isn't its own"; } catch { return "its objects folder can't be read"; }
  try {
    const alternates = join(threadObjects, "info", "alternates"), held = lstatSync(alternates);
    if (!held.isFile() || held.isSymbolicLink()) return "its alternates changed";
    if (held.size > ALTERNATES_MAX) return "its alternates file is too large to be the one Toolroll wrote";
    const fd = openSync(alternates, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const opened = fstatSync(fd), bytes = Buffer.alloc(ALTERNATES_MAX + 1), read = readSync(fd, bytes, 0, bytes.length, 0);
      if (!opened.isFile() || opened.size > ALTERNATES_MAX || read > ALTERNATES_MAX) return read > ALTERNATES_MAX || opened.size > ALTERNATES_MAX ? "its alternates file is too large to be the one Toolroll wrote" : "its alternates changed";
      if (bytes.subarray(0, read).toString("utf8") !== `${objects}\n`) return "its alternates changed";
    } finally { closeSync(fd); }
  } catch { return "its alternates can't be read"; }
  if (existsSync(join(threadObjects, "info", "http-alternates"))) return "it borrows objects over the network";
  let seen = 0;
  const folders = [threadObjects];
  while (folders.length > 0) {
    const folder = folders.pop()!;
    let handle: import("node:fs").Dir;
    try { handle = opendirSync(folder); } catch { return "its objects can't be listed"; }
    try {
      for (let one = handle.readSync(); one !== null; one = handle.readSync()) {
        if (++seen > limits.objectEntries) return "it holds too many object files";
        if (Date.now() >= deadline) return WALK_TIMED_OUT;
        if (one.isDirectory()) folders.push(join(folder, one.name));
        else if (!one.isFile()) return `its objects folder has a link or special file (${join(folder, one.name).slice(threadObjects.length + 1)})`;
      }
    } catch { return "its objects can't be listed"; } finally { handle.closeSync(); }
  }
  return null;
}

function threadBranchTip(paths: FlexibleThreadPaths, id: string): string | null {
  const gitdir = join(paths.repo, ".git"), name = `refs/heads/${flexibleThreadBranch(id)}`;
  let at = gitdir, loose = true;
  for (const part of ["refs", "heads", "toolroll"]) {
    at = join(at, part);
    try { const h = lstatSync(at); if (!h.isDirectory() || h.isSymbolicLink()) return null; } catch { loose = false; break; }
  }
  if (loose) {
    const file = join(gitdir, name);
    try {
      const h = lstatSync(file);
      if (!h.isFile() || h.isSymbolicLink() || h.size > 200) return null;
      return /^([0-9a-f]{40}|[0-9a-f]{64})\n?$/.exec(readFileSync(file, "utf8"))?.[1] ?? null;
    } catch { /* try packed */ }
  }
  try {
    const h = lstatSync(join(gitdir, "packed-refs"));
    if (!h.isFile() || h.isSymbolicLink() || h.size > 32 * 1024 * 1024) return null;
    for (const line of readFileSync(join(gitdir, "packed-refs"), "utf8").split("\n")) {
      if (line.startsWith("#") || line.startsWith("^")) continue;
      const space = line.indexOf(" ");
      if (space >= 0 && line.slice(space + 1) === name) { const sha = line.slice(0, space); return SHA.test(sha) ? sha : null; }
    }
  } catch { return null; }
  return null;
}

function sourceOf(store: Store, id: string, limits: FlexibleImportLimits, deadline: number): Source | FlexibleImportRefusal {
  const thread = flexibleThread(store, id);
  if (thread === null) return pre("thread-unknown");
  if (thread.state !== "ready") return pre("thread-not-ready");
  if (!flexibleProjectKnown(store, thread.repo)) return pre("not-a-project");
  const state = stateFolderOf(store);
  if (state === null) return pre("repository-unusable", "no state folder");
  let project: string, objects: string;
  try {
    project = realpathSync(thread.repo);
    const obj = join(recordedCommonDir(project), "objects");
    if (!ownObjects(obj) || existsSync(join(obj, "info", "alternates")) || existsSync(join(obj, "info", "http-alternates"))) throw new Error("objects");
    objects = realpathSync(obj);
  } catch { return pre("repository-unusable"); }
  const paths = flexibleThreadPaths(state, thread.id), problem = threadObjectsProblem(paths, thread.folder, objects, limits, deadline);
  if (problem === WALK_TIMED_OUT) return refused("timed-out");
  if (problem !== null) return pre("thread-folder-changed", problem);
  return { thread, project, objects, paths, threadObjects: realpathSync(join(paths.repo, ".git", "objects")), format: thread.baseSha.length === 64 ? "sha256" : "sha1" };
}

async function withQuarantine<T>(source: Source, work: (repo: string) => Promise<T>): Promise<T> {
  const imports = join(source.paths.root, FLEXIBLE_IMPORTS_DIR); ensurePrivateDir(imports);
  const folder = mkdtempSync(join(imports, `${source.thread.id}-`));
  try {
    const repo = join(folder, "repo"), gitdir = join(repo, ".git"), sha256 = source.format === "sha256";
    for (const dir of [repo, gitdir, join(gitdir, "objects"), join(gitdir, "objects", "info"), join(gitdir, "objects", "pack"), join(gitdir, "refs"), join(gitdir, "refs", "heads"), join(gitdir, "refs", "tags"), join(gitdir, "info")]) mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(gitdir, "HEAD"), "ref: refs/heads/quarantine\n", { mode: 0o600, flag: "wx" });
    writeFileSync(join(gitdir, "config"), `[core]\n\trepositoryformatversion = ${sha256 ? 1 : 0}\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = false\n\tcommitGraph = false\n\tmultiPackIndex = false\n${sha256 ? "[extensions]\n\tobjectFormat = sha256\n" : ""}`, { mode: 0o600, flag: "wx" });
    writeFileSync(join(gitdir, "objects", "info", "alternates"), `${source.objects}\n${source.threadObjects}\n`, { mode: 0o600, flag: "wx" });
    return await work(repo);
  } finally { if (!quarantined(join(folder, "repo"))) rmSync(folder, { recursive: true, force: true }); }
}

type DiffEntry = { oldMode: string; newMode: string; oldSha: string; newSha: string; status: string; path: string };
const RAW_META = /^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([ADMT])$/;
const trimLastEmpty = (fields: string[]) => { if (fields.at(-1) === "") fields.pop(); return fields; };
function parseRawDiff(stdout: string): DiffEntry[] | null {
  const fields = trimLastEmpty(stdout.split("\0"));
  if (fields.length % 2 !== 0) return null;
  const entries: DiffEntry[] = [];
  for (let at = 0; at < fields.length; at += 2) {
    const m = RAW_META.exec(fields[at]!); if (m === null) return null;
    entries.push({ oldMode: m[1]!, newMode: m[2]!, oldSha: m[3]!, newSha: m[4]!, status: m[5]!, path: fields[at + 1]! });
  }
  return entries;
}
const invalidImportPath = (p: string) => p === "" || Buffer.byteLength(p) > PROOF_LIMITS.changedPath || /[\x00-\x1f\x7f]/.test(p) || p.split("/").some(part => part === "" || part === "." || part === "..");
async function changedEntries(read: ImportGit, repo: string, base: string, candidate: string): Promise<DiffEntry[] | FlexibleImportRefusal> {
  const listed = await read(repo, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-commit-id", base, candidate], { maxBuffer: 32 * 1024 * 1024 });
  const entries = listed.code === 0 ? parseRawDiff(listed.stdout) : null;
  if (entries === null) return refused("unreadable", "its changes couldn't be listed");
  if (entries.length > PROOF_LIMITS.changed) return refused("too-large", `${entries.length} changed files`);
  return entries.some(o => invalidImportPath(o.path)) ? refused("bad-path") : entries;
}
const guarded = async <T>(work: () => Promise<T>): Promise<T | FlexibleImportRefusal> => {
  try { return await work(); } catch (e) { return e instanceof DeadlinePassed ? refused("timed-out") : refused("unreadable", e instanceof Error ? e.message.slice(0, 200) : undefined); }
};
const isCommit = async (read: ImportGit, repo: string, rev: string) => { const t = await read(repo, ["cat-file", "-t", rev]); return t.code === 0 && t.stdout.trim() === "commit"; };
async function descends(read: ImportGit, repo: string, base: string, candidate: string): Promise<FlexibleImportRefusal | null> {
  if (!(await isCommit(read, repo, candidate))) return refused("candidate-unreadable", "it isn't a commit Toolroll can read");
  const lineage = await read(repo, ["merge-base", "--is-ancestor", base, candidate]);
  return lineage.code === 1 ? refused("not-descendant") : lineage.code !== 0 ? refused("unreadable") : null;
}

export async function readFlexibleCandidate(store: Store, input: { thread: string; runner?: Runner; limits?: Partial<FlexibleImportLimits> }): Promise<{ ok: true; candidate: string; base: string; changedPaths: string[] } | FlexibleImportRefusal> {
  const limits = limitsOf(input.limits), deadline = Date.now() + limits.importMs, source = sourceOf(store, input.thread, limits, deadline);
  if ("ok" in source) return source;
  const candidate = threadBranchTip(source.paths, source.thread.id);
  if (candidate === null || candidate.length !== source.thread.baseSha.length) return refused("candidate-unreadable");
  if (candidate === source.thread.baseSha) return refused("nothing-to-send");
  const read = importGitIn(input.runner ?? run, "read", deadline);
  return guarded(() => withQuarantine(source, async repo => {
    const lineage = await descends(read, repo, source.thread.baseSha, candidate);
    if (lineage !== null) return lineage;
    const entries = await changedEntries(read, repo, source.thread.baseSha, candidate);
    return !Array.isArray(entries) ? entries : entries.length === 0 ? refused("nothing-to-send") : { ok: true as const, candidate, base: source.thread.baseSha, changedPaths: entries.map(o => o.path).sort() };
  }));
}
export function flexibleThreadTip(store: Store, id: string): string | null {
  const thread = flexibleThread(store, id), state = thread !== null && thread.state === "ready" ? stateFolderOf(store) : null;
  if (thread === null || state === null) return null;
  const paths = flexibleThreadPaths(state, thread.id);
  if (thread.folder !== paths.folder || !ownFolder(paths.root) || !ownFolder(paths.folder)) return null;
  try { const tip = threadBranchTip(paths, thread.id); return tip !== null && tip.length === thread.baseSha.length ? tip : null; } catch { return null; }
}
export async function readFlexibleChanges(store: Store, input: { thread: string; from?: string; to?: string; patch: boolean; runner?: Runner; limits?: Partial<FlexibleImportLimits> & { patchBytes?: number; readMs?: number } }): Promise<{ ok: true; base: string; tip: string; paths: string[]; patch: string; truncated: boolean } | { ok: true; none: true; base: string } | FlexibleImportRefusal> {
  const limits = { ...limitsOf(input.limits), importMs: input.limits?.readMs ?? FLEXIBLE_CHANGES_LIMITS.readMs }, patchBytes = input.limits?.patchBytes ?? FLEXIBLE_CHANGES_LIMITS.patchBytes;
  const deadline = Date.now() + limits.importMs, source = sourceOf(store, input.thread, limits, deadline);
  if ("ok" in source) return source;
  const base = input.from ?? source.thread.baseSha, tip = input.to ?? threadBranchTip(source.paths, source.thread.id);
  if (tip === null || !SHA.test(base) || !SHA.test(tip) || tip.length !== source.thread.baseSha.length || base.length !== tip.length) return refused("candidate-unreadable");
  if (tip === base) return { ok: true, none: true, base };
  const read = importGitIn(input.runner ?? run, "read", deadline);
  return guarded(() => withQuarantine(source, async repo => {
    for (const c of [base, tip]) if (!(await isCommit(read, repo, c))) return refused("candidate-unreadable", "it isn't a commit Toolroll can read");
    const entries = await changedEntries(read, repo, base, tip);
    if (!Array.isArray(entries)) return entries;
    const paths = entries.map(o => o.path).sort();
    if (!input.patch) return { ok: true as const, base, tip, paths, patch: "", truncated: false };
    const patched = await read(repo, ["diff-tree", "-r", "-p", "--no-commit-id", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", base, tip], { maxBuffer: patchBytes });
    const cut = patched.code !== 0 && patched.stdout.length >= patchBytes;
    if (patched.code !== 0 && !cut) return refused("unreadable", "its changes couldn't be read");
    return { ok: true as const, base, tip, paths, patch: cut ? patched.stdout.slice(0, Math.max(0, patched.stdout.lastIndexOf("\ndiff --git ") + 1)) : patched.stdout, truncated: cut };
  }));
}

const placeholderBlobs = (format: "sha1" | "sha256") => new Set(["", "{}\n"].map(t => createHash(format).update(`blob ${Buffer.byteLength(t)}\0${t}`, "utf8").digest("hex")));
const PLACEHOLDER_NAMES: ReadonlySet<string> = new Set(PROTECTED_FILES.filter(n => !n.startsWith(".git/")));
export function linkLeadsOut(path: string, target: string): boolean {
  if (target === "" || /[\0\\]/.test(target) || isAbsolute(target) || /^[A-Za-z]:/.test(target)) return true;
  const parts = path.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (parts.length === 0) return true; parts.pop(); continue; }
    if (foldName(part) === ".git") return true;
    parts.push(part);
  }
  return false;
}
function parseRawLog(stdout: string): { commit: string; entries: DiffEntry[] }[] | null {
  const fields = trimLastEmpty(stdout.split("\0").map(f => f.replace(/^\n/, ""))), commits: { commit: string; entries: DiffEntry[] }[] = [];
  for (let at = 0; at < fields.length; at++) {
    const f = fields[at]!, hdr = /^commit:([0-9a-f]{40}|[0-9a-f]{64})$/.exec(f);
    if (hdr !== null) { commits.push({ commit: hdr[1]!, entries: [] }); continue; }
    const meta = RAW_META.exec(f), path = fields[at + 1];
    if (meta === null || path === undefined || commits.length === 0) return null;
    commits.at(-1)!.entries.push({ oldMode: meta[1]!, newMode: meta[2]!, oldSha: meta[3]!, newSha: meta[4]!, status: meta[5]!, path }); at++;
  }
  return commits;
}
type TreeEntry = { path: string; mode: string; sha: string };
async function treeOf(read: ImportGit, repo: string, commit: string, limits: FlexibleImportLimits): Promise<Map<string, TreeEntry> | FlexibleImportRefusal> {
  const listed = await read(repo, ["ls-tree", "-r", "-t", "-z", "--full-tree", commit], { maxBuffer: limits.treeEntries * 160 });
  if (listed.code !== 0) return refused(listed.stdout.length >= limits.treeEntries * 150 ? "too-large" : "unreadable", listed.stdout.length >= limits.treeEntries * 150 ? "its tree has too many entries" : "its tree couldn't be listed");
  const tree = new Map<string, TreeEntry>(), entries = listed.stdout.split("\0").filter(Boolean);
  if (entries.length > limits.treeEntries) return refused("too-large", "its tree has too many entries");
  for (const entry of entries) {
    const found = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40,64})\t(.+)$/s.exec(entry);
    if (found === null) return refused("unreadable", "its tree couldn't be read");
    const path = found[4]!, folded = foldPath(path), other = tree.get(folded);
    if (other !== undefined && other.path !== path) return refused("ambiguous", `${other.path} and ${path}, in commit ${commit.slice(0, 12)}`);
    tree.set(folded, { path, mode: found[1]!, sha: found[3]! });
  }
  return tree;
}
async function linkEscaping(read: ImportGit, repo: string, tree: ReadonlyMap<string, TreeEntry>, links: readonly string[]): Promise<string | null> {
  const targets = new Map<string, string | null>();
  const targetOf = async (entry: TreeEntry) => {
    if (!targets.has(entry.sha)) { const blob = await read(repo, ["cat-file", "blob", entry.sha], { maxBuffer: 8192 }); targets.set(entry.sha, blob.code !== 0 || blob.stdout.length > 4096 ? null : blob.stdout); }
    return targets.get(entry.sha)!;
  };
  for (const link of links) {
    const entry = tree.get(foldPath(link));
    if (entry === undefined || entry.path !== link || entry.mode !== "120000") return link;
    const start = await targetOf(entry);
    if (start === null || linkLeadsOut(link, start)) return link;
    const stack = link.split("/").slice(0, -1);
    let queue = start.split("/"), steps = 0, escaped = false;
    while (queue.length > 0 && !escaped) {
      const part = queue.shift()!;
      if (part === "" || part === ".") continue;
      if (part === "..") { if (stack.length === 0) escaped = true; else stack.pop(); continue; }
      if (foldName(part) === ".git") { escaped = true; continue; }
      stack.push(part);
      const here = stack.join("/"), found = tree.get(foldPath(here));
      if (found === undefined) continue;
      if (found.path !== here) { escaped = true; continue; }
      if (found.mode !== "120000") continue;
      if (++steps > 40) { escaped = true; continue; }
      const next = await targetOf(found);
      if (next === null || next === "" || /[\0\\]/.test(next) || isAbsolute(next) || /^[A-Za-z]:/.test(next)) { escaped = true; continue; }
      stack.pop(); queue = [...next.split("/"), ...queue];
    }
    if (escaped) return link;
  }
  return null;
}

function changedSafetyProblem(entries: readonly DiffEntry[], placeholders: ReadonlySet<string>, at: string): { kind: "too-large" | "bad-path" | "submodule" | "placeholder" | "protected"; detail: string } | null {
  const loc = (s: string) => (at ? `${s}, ${at}` : s);
  if (entries.length > PROOF_LIMITS.changed) return { kind: "too-large", detail: `${entries.length} files` };
  if (entries.some(o => invalidImportPath(o.path))) return { kind: "bad-path", detail: at };
  const added = entries.filter(o => o.status !== "D"), sub = added.find(o => o.newMode === "160000");
  if (sub !== undefined) return { kind: "submodule", detail: loc(sub.path) };
  const ph = added.find(o => PLACEHOLDER_NAMES.has(o.path) && placeholders.has(o.newSha));
  if (ph !== undefined) return { kind: "placeholder", detail: loc(ph.path) };
  const gitNamed = entries.find(o => o.path.split("/").some(part => foldName(part) === ".git"));
  if (gitNamed !== undefined) return { kind: "protected", detail: loc(gitNamed.path) };
  const named = protectedChanges(entries.map(o => foldPath(o.path)));
  if (named.length > 0) return { kind: "protected", detail: at ? `${named.slice(0, 3).join(", ")}, ${at}` : named.join(", ") };
  const linkedProt = protectedLinks(added.filter(o => o.newMode === "120000").map(o => foldPath(o.path)));
  return linkedProt.length > 0 ? { kind: "protected", detail: at ? `${linkedProt.slice(0, 3).join(", ")}, ${at}` : linkedProt.join(", ") } : null;
}
async function quarantineChecks(read: ImportGit, repo: string, source: Source, candidate: string, limits: FlexibleImportLimits): Promise<FlexibleImportRefusal | null> {
  const base = source.thread.baseSha;
  if (candidate === base) return refused("nothing-to-send");
  const lineage = await descends(read, repo, base, candidate); if (lineage !== null) return lineage;
  const merges = await read(repo, ["rev-list", "--min-parents=2", "--max-count=1", `${base}..${candidate}`]);
  if (merges.code !== 0) return refused("unreadable");
  if (merges.stdout.trim() !== "") return refused("merge", `commit ${merges.stdout.trim().slice(0, 12)}`);
  const counted = await read(repo, ["rev-list", "--count", `${base}..${candidate}`]), commits = Number(counted.stdout.trim());
  if (counted.code !== 0 || !Number.isSafeInteger(commits)) return refused("unreadable");
  if (commits > limits.commits) return refused("too-large", `${commits} commits`);
  const objects = await read(repo, ["rev-list", "--objects", "--no-object-names", `--filter=blob:limit=${limits.blobBytes}`, "--filter-print-omitted", `${base}..${candidate}`], { maxBuffer: (limits.objects + 1) * 70 });
  if (objects.code !== 0) return refused(objects.stdout.length >= limits.objects * 41 ? "too-large" : "unreadable", "too many objects, or they couldn't be listed");
  const listed = objects.stdout.split("\n").filter(Boolean);
  if (listed.some(l => l.startsWith("~"))) return refused("too-large", `a file is over ${Math.round(limits.blobBytes / 1024 / 1024)} MB`);
  if (listed.length > limits.objects) return refused("too-large", `${listed.length} objects`);
  if (listed.some(l => !SHA.test(l))) return refused("unreadable");
  if (listed.length > 0) {
    const sized = await read(repo, ["cat-file", "--batch-check=%(objectsize)"], { stdin: `${listed.join("\n")}\n`, maxBuffer: (listed.length + 1) * 24 }), sizes = sized.code === 0 ? sized.stdout.split("\n").filter(Boolean) : null;
    if (sizes === null || sizes.length !== listed.length || sizes.some(o => !/^\d{1,15}$/.test(o))) return refused("unreadable", "its objects' sizes couldn't be read");
    const inflated = sizes.reduce((sum, o) => sum + Number(o), 0);
    if (inflated > limits.inflatedBytes) return refused("too-large", `${Math.round(inflated / 1024 / 1024)} MB uncompressed`);
  }
  const disk = await read(repo, ["rev-list", "--objects", "--disk-usage", `${base}..${candidate}`]), bytes = Number(disk.stdout.trim());
  if (disk.code !== 0 || !Number.isSafeInteger(bytes)) return refused("unreadable");
  if (bytes > limits.diskBytes) return refused("too-large", `${Math.round(bytes / 1024 / 1024)} MB`);
  const net = await changedEntries(read, repo, base, candidate); if (!Array.isArray(net)) return net;
  const netSub = net.find(o => o.status !== "D" && o.newMode === "160000"); if (netSub !== undefined) return refused("submodule", netSub.path);
  const range = await read(repo, ["rev-list", "--reverse", `${base}..${candidate}`], { maxBuffer: (limits.commits + 1) * 70 }), inRange = range.code === 0 ? range.stdout.split("\n").filter(Boolean) : null;
  if (inRange === null || inRange.length !== commits || inRange.some(o => !SHA.test(o))) return refused("unreadable", "its commits couldn't be listed");
  const logged = await read(repo, ["log", "--reverse", "--no-renames", "--diff-merges=first-parent", "--ignore-submodules=none", "--raw", "-z", "--no-abbrev", "--format=commit:%H", `${base}..${candidate}`], { maxBuffer: 64 * 1024 * 1024 });
  const perCommit = logged.code === 0 ? parseRawLog(logged.stdout) : null;
  if (perCommit === null || perCommit.length !== inRange.length || perCommit.some((o, i) => o.commit !== inRange[i])) return refused("unreadable", "its commits couldn't be listed one by one");
  const placeholders = placeholderBlobs(source.format);
  for (const { commit, entries } of perCommit) {
    const at = `in commit ${commit.slice(0, 12)}`, prob = changedSafetyProblem(entries, placeholders, at);
    if (prob !== null) return refused(prob.kind, prob.detail);
    const links = entries.filter(o => o.status !== "D" && o.newMode === "120000");
    if (links.length > 0) {
      const tree = await treeOf(read, repo, commit, limits); if (!(tree instanceof Map)) return tree;
      const escaping = await linkEscaping(read, repo, tree, links.map(o => o.path));
      if (escaping !== null) return refused("symlink", `${escaping}, ${at}`);
    }
  }
  const patch = await read(repo, ["log", "-p", "--reverse", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--diff-merges=first-parent", "--ignore-submodules=none", "--format=commit %H", `${base}..${candidate}`], { maxBuffer: limits.patchBytes });
  if (patch.code !== 0) return refused(patch.stdout.length >= limits.patchBytes ? "too-large" : "unreadable", "its commits' diffs couldn't be read whole");
  const patched = [...patch.stdout.matchAll(/^commit ([0-9a-f]{40}|[0-9a-f]{64})$/gm)].map(m => m[1]!);
  if (patched.length !== inRange.length || patched.some((o, i) => o !== inRange[i])) return refused("unreadable", "its commits' diffs couldn't be read one by one");
  const hits = scanPatchForSecrets(patch.stdout);
  if (hits.length > 0) return refused("secret", hits.slice(0, 3).map(h => `${h.file}:${h.fileLine} (${h.name})`).join(", "));
  const whole = await treeOf(read, repo, candidate, limits);
  return !(whole instanceof Map) ? whole : net.length === 0 ? refused("nothing-to-send") : null;
}

export type FlexibleImported = { ok: true; candidate: string; importRef: string; branch: string; branchBefore: string | null; refsChanged: string[] | null };
export async function importFlexibleCandidate(store: Store, input: { thread: string; seq: number; expected: string; branchBefore: string | null; by: string; now: Date; runner?: Runner; limits?: Partial<FlexibleImportLimits> }): Promise<FlexibleImported | FlexibleImportRefusal> {
  const locked = await withFlexibleThreadLock(input.thread, () => guarded(async () => {
    const limits = limitsOf(input.limits), deadline = Date.now() + limits.importMs;
    if (!Number.isSafeInteger(input.seq) || input.seq < 1 || !SHA.test(input.expected) || (input.branchBefore !== null && !SHA.test(input.branchBefore))) return refused("unreadable", "the import's own terms aren't valid");
    const source = sourceOf(store, input.thread, limits, deadline);
    if ("ok" in source) return source;
    const inner = input.runner ?? run, read = importGitIn(inner, "read", deadline), build = importGitIn(inner, "build", deadline);
    const candidate = threadBranchTip(source.paths, source.thread.id);
    if (candidate === null || candidate.length !== source.thread.baseSha.length) return refused("candidate-unreadable");
    if (candidate !== input.expected) return refused("candidate-changed");
    const importRef = flexibleImportRef(source.thread.id, input.seq), branch = flexibleThreadBranch(source.thread.id), zero = "0".repeat(candidate.length);
    return withQuarantine(source, async repo => {
      const problem = await quarantineChecks(read, repo, source, candidate, limits);
      if (problem !== null) return problem;
      if ((await read(source.project, ["rev-parse", "--verify", "--quiet", "--end-of-options", importRef])).code === 0) return refused("import-exists");
      const current = await read(source.project, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}`]);
      if ((current.code === 0 ? current.stdout.trim() : null) !== input.branchBefore) return refused("branch-moved");
      const head = await read(source.project, ["symbolic-ref", "-q", "HEAD"]);
      if (head.code === 0 && head.stdout.trim() === `refs/heads/${branch}`) return refused("default-branch");
      const before = await readProjectRefs(read, source.project), snapshot = refSnapshotOf(store, source.thread.id);
      const refsChanged = before === null || snapshot === null ? null : refsChangedOutside(snapshot, before);
      if ((await build(repo, ["update-ref", "--no-deref", "refs/heads/candidate", candidate, zero])).code !== 0) return refused("unreadable", "the quarantine couldn't name the candidate");
      const settle = importGitIn(inner, "read"), finish = importGitIn(inner, "build");
      let fetched: ExecResult | null = null;
      try { fetched = await build(source.project, ["-c", "protocol.file.allow=always", "-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true", "-c", "fetch.writeCommitGraph=false", "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", "--no-auto-gc", `--negotiation-tip=${source.thread.baseSha}`, "--", repo, `refs/heads/candidate:${importRef}`], { timeoutMs: limits.fetchMs }); }
      catch (e) { if (!(e instanceof DeadlinePassed)) throw e; }
      const landed = await settle(source.project, ["rev-parse", "--verify", "--quiet", "--end-of-options", importRef]);
      if (fetched === null || fetched.code !== 0 || landed.code !== 0 || landed.stdout.trim() !== candidate) {
        if (landed.code === 0) await finish(source.project, ["update-ref", "--no-deref", "-d", importRef, landed.stdout.trim()]);
        return refused(fetched === null ? "timed-out" : "fetch-failed");
      }
      const moved = await finish(source.project, ["update-ref", "--no-deref", "-m", `toolroll: Flexible import ${input.seq}`, `refs/heads/${branch}`, candidate, input.branchBefore ?? zero]);
      if (moved.code !== 0) { await finish(source.project, ["update-ref", "--no-deref", "-d", importRef, candidate]); return refused("branch-moved"); }
      const after = await readProjectRefs(settle, source.project);
      store.transact(() => {
        if (after !== null) saveRefSnapshot(store, source.thread.id, after, input.now);
        if (refsChanged !== null && refsChanged.length > 0) store.recordAction({ at: input.now.toISOString(), actor: "toolroll", repo: source.thread.repo, taskId: null, runId: null, source: "policy", action: "flexible refs changed", outcome: "changed-by-someone-else", detail: `thread ${source.thread.id} · while it ran: ${refsChanged.slice(0, 20).join(", ")}${refsChanged.length > 20 ? ` and ${refsChanged.length - 20} more` : ""}`.slice(0, 2000) });
        store.recordAction({ at: input.now.toISOString(), actor: input.by, repo: source.thread.repo, taskId: null, runId: null, source: "policy", action: "flexible import", outcome: "imported", detail: `thread ${source.thread.id} · send ${input.seq} · ${candidate} · ${importRef} · ${branch}` });
      });
      return { ok: true as const, candidate, importRef, branch, branchBefore: input.branchBefore, refsChanged };
    });
  }));
  return locked.ok === false && (locked.reason === "not-available" || locked.reason === "thread-unknown") ? pre(locked.reason) : locked as FlexibleImported | FlexibleImportRefusal;
}

function projectRepoOf(store: Store, id: string): { thread: FlexibleThreadRow; project: string } | "unknown" | "unusable" {
  const thread = flexibleThread(store, id); if (thread === null) return "unknown";
  try { const project = realpathSync(thread.repo); recordedCommonDir(project); return { thread, project }; } catch { return "unusable"; }
}

const refVal = async (read: ImportGit, repo: string, ref: string) => { const o = await read(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref]); return o.code === 0 ? o.stdout.trim() : null; };
const delRefCas = (build: ImportGit, project: string, ref: string, sha: string) => build(project, ["update-ref", "--no-deref", "-d", ref, sha]);
function restoreOrDeleteCas(store: Store, build: ImportGit, project: string, ref: string, candidate: string, before: string | null, reason: string) {
  const args = before === null ? ["-d", ref, candidate] : ["-m", reason, ref, before, candidate];
  return build(project, ["update-ref", "--no-deref", ...args], { beforeRemove: () => !taskBranchHeld(store, project, ref.slice("refs/heads/".length)) });
}
const pCheck = (store: Store, input: { thread: string; candidate?: string; branchBefore?: string | null }) => {
  const p = projectRepoOf(store, input.thread);
  if (p === "unknown") return pre("thread-unknown");
  if ((input.candidate !== undefined && !SHA.test(input.candidate)) || (input.branchBefore !== undefined && input.branchBefore !== null && !SHA.test(input.branchBefore))) return refused("unreadable");
  return p === "unusable" ? pre("repository-unusable") : p;
};

export async function removeFlexibleImportRefs(store: Store, input: { thread: string; seq: number; candidate: string; branchBefore: string | null; runner?: Runner }): Promise<{ ok: true } | FlexibleImportRefusal> {
  const locked = await withFlexibleThreadLock(input.thread, async (): Promise<{ ok: true } | FlexibleImportRefusal> => {
    const p = pCheck(store, input); if ("ok" in p) return p;
    const inner = input.runner ?? run, read = importGitIn(inner, "read"), build = importGitIn(inner, "build"), branch = `refs/heads/${flexibleThreadBranch(p.thread.id)}`;
    if ((await refVal(read, p.project, branch)) !== input.candidate) return refused("branch-moved");
    if ((await restoreOrDeleteCas(store, build, p.project, branch, input.candidate, input.branchBefore, "toolroll: Flexible import removed")).code !== 0) return refused("branch-moved");
    await delRefCas(build, p.project, flexibleImportRef(p.thread.id, input.seq), input.candidate);
    return { ok: true };
  });
  return locked.ok === false && (locked.reason === "not-available" || locked.reason === "thread-unknown") ? pre(locked.reason) : locked as { ok: true } | FlexibleImportRefusal;
}

export async function flexibleTaskBranch(store: Store, input: { thread: string; branch: string; at: string; make: boolean; runner?: Runner }): Promise<boolean> {
  const p = projectRepoOf(store, input.thread);
  if (typeof p === "string" || !SHA.test(input.at) || !/^toolroll\/flexible-[0-9a-f]{32}$/.test(input.branch)) return false;
  const ref = `refs/heads/${input.branch}`, args = input.make ? ["update-ref", "--no-deref", "--create-reflog", "-m", "toolroll: Flexible check task", ref, input.at, "0".repeat(input.at.length)] : ["update-ref", "--no-deref", "-d", ref, input.at];
  return (await importGitIn(input.runner ?? run, "build")(p.project, args, {
    beforeRemove: () => input.make || !taskBranchHeld(store, p.project, input.branch),
  })).code === 0;
}
export async function projectThreadBranch(store: Store, input: { thread: string; runner?: Runner }): Promise<string | null | "unreadable"> {
  const p = projectRepoOf(store, input.thread); if (typeof p === "string") return "unreadable";
  const held = await importGitIn(input.runner ?? run, "read")(p.project, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${flexibleThreadBranch(p.thread.id)}`]);
  return held.code === 0 && SHA.test(held.stdout.trim()) ? held.stdout.trim() : held.code === 1 ? null : "unreadable";
}
export async function projectMergeHint(store: Store, input: { thread: string; candidate: string; runner?: Runner }): Promise<{ repo: string; branch: string | null; fastForward: boolean; contained: boolean } | null> {
  const p = projectRepoOf(store, input.thread); if (typeof p === "string" || !SHA.test(input.candidate)) return null;
  const read = importGitIn(input.runner ?? run, "read"), head = await read(p.project, ["symbolic-ref", "-q", "HEAD"]), ref = head.code === 0 ? head.stdout.trim() : "";
  if (!ref.startsWith("refs/heads/")) return { repo: p.project, branch: null, fastForward: false, contained: false };
  const [anc, con] = await Promise.all([read(p.project, ["merge-base", "--is-ancestor", "--end-of-options", ref, input.candidate]), read(p.project, ["merge-base", "--is-ancestor", "--end-of-options", input.candidate, ref])]);
  return { repo: p.project, branch: ref.slice("refs/heads/".length), fastForward: anc.code === 0, contained: con.code === 0 };
}
export async function settleInterruptedImport(store: Store, input: { thread: string; seq: number; candidate: string; branchBefore: string | null; runner?: Runner }): Promise<{ ok: true; importRef: "removed" | "absent" | "moved"; branch: "restored" | "untouched" | "moved" } | FlexibleImportRefusal> {
  const p = pCheck(store, input); if ("ok" in p) return p;
  const inner = input.runner ?? run, read = importGitIn(inner, "read"), build = importGitIn(inner, "build");
  const importRef = flexibleImportRef(p.thread.id, input.seq), branch = `refs/heads/${flexibleThreadBranch(p.thread.id)}`, heldImport = await refVal(read, p.project, importRef);
  let importState: "removed" | "absent" | "moved" = heldImport === null ? "absent" : "moved";
  if (heldImport === input.candidate && (await delRefCas(build, p.project, importRef, input.candidate)).code === 0) importState = "removed";
  const heldBranch = await refVal(read, p.project, branch);
  let branchState: "restored" | "untouched" | "moved" = heldBranch === input.branchBefore ? "untouched" : "moved";
  if (heldBranch === input.candidate && input.candidate !== input.branchBefore && (await restoreOrDeleteCas(store, build, p.project, branch, input.candidate, input.branchBefore, "toolroll: interrupted Flexible import put back")).code === 0) branchState = "restored";
  return { ok: true, importRef: importState, branch: branchState };
}

export type FlexibleLeftover = { state: "none" } | { state: "found"; paths: string[] } | { state: "committed"; commit: string; paths: string[] } | { state: "kept"; paths: string[]; why: string } | { state: "unknown"; why: string } | { state: "refused" };
export const LEFTOVER_COMMIT_MESSAGE = "Edits the thread's agent left uncommitted\n\nCommitted by Toolroll when the thread's work was saved.\n";
function onThreadBranch(paths: FlexibleThreadPaths, id: string): boolean {
  try { const f = join(paths.repo, ".git", "HEAD"), h = lstatSync(f); return h.isFile() && !h.isSymbolicLink() && h.size <= 512 && readFileSync(f, "utf8") === `ref: refs/heads/${flexibleThreadBranch(id)}\n`; } catch { return false; }
}
function nulNames(stdout: string): string[] | null {
  const fields = stdout.split("\0");
  if (fields.at(-1) === "") fields.pop();
  return fields.some(o => o === "" || /[\n\r]/.test(o)) ? null : [...new Set(fields)].sort();
}
export async function flexibleLeftover(store: Store, input: { thread: string; commit: boolean; allowed?: () => boolean; runner?: Runner }): Promise<FlexibleLeftover> {
  const limits = limitsOf(undefined), deadline = Date.now() + limits.importMs, source = sourceOf(store, input.thread, limits, deadline);
  if ("ok" in source) return { state: "unknown", why: source.message };
  const tip = threadBranchTip(source.paths, source.thread.id);
  if (tip === null || tip.length !== source.thread.baseSha.length) return { state: "unknown", why: "its branch couldn't be read" };
  if (!onThreadBranch(source.paths, source.thread.id)) return { state: "unknown", why: "its copy isn't on the thread's branch" };
  const inner = input.runner ?? run, repo = source.paths.repo;
  let scratch: string;
  try { const imports = join(source.paths.root, FLEXIBLE_IMPORTS_DIR); ensurePrivateDir(imports); scratch = mkdtempSync(join(imports, `${source.thread.id}-index-`)); } catch { return { state: "unknown", why: "Toolroll couldn't make a folder of its own to read it in" }; }
  const index = join(scratch, "index"), big = 32 * 1024 * 1024;
  const git = (mode: "build" | "read", args: readonly string[], env: Record<string, string> = {}, maxBuffer?: number) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new DeadlinePassed("the time ran out");
    return hardenedGit(inner, mode, { repo })("git", [...IMPORT_FLAGS, ...args], { cwd: repo, timeoutMs: Math.max(1, Math.min(60_000, left)), env: { ...env, GIT_INDEX_FILE: index }, ...(maxBuffer === undefined ? {} : { maxBuffer }) });
  };
  try {
    if (!input.commit) {
      if ((await git("read", ["read-tree", tip])).code !== 0) return { state: "unknown", why: "its branch couldn't be read" };
      const refreshed = await git("read", ["update-index", "-q", "--refresh"]);
      if (refreshed.code !== 0 && refreshed.code !== 1) return { state: "unknown", why: "its files couldn't be read" };
      const [changed, untracked] = await Promise.all([git("read", ["diff-files", "--name-only", "-z", "--no-renames"], {}, big), git("read", ["ls-files", "-z", "--others", "--exclude-standard"], {}, big)]);
      const found = changed.code === 0 && untracked.code === 0 ? nulNames(`${changed.stdout}${untracked.stdout}`) : null;
      if (found === null) return { state: "unknown", why: "its files couldn't be read" };
      return found.length === 0 ? { state: "none" } : { state: "found", paths: found };
    }
    if ((await git("build", ["read-tree", tip])).code !== 0) return { state: "unknown", why: "its branch couldn't be read" };
    if ((await git("build", ["add", "-A"])).code !== 0) return { state: "unknown", why: "its files couldn't be read" };
    const raw = await git("build", ["diff", "--cached", "--raw", "--no-renames", "--no-abbrev", "-z", tip], {}, big), staged = raw.code === 0 ? parseRawDiff(raw.stdout) : null;
    if (staged === null) return { state: "unknown", why: "its files couldn't be read" };
    if (staged.length === 0) return { state: "none" };
    const found = staged.map(o => o.path).sort(), keep = (why: string): FlexibleLeftover => ({ state: "kept", paths: found, why });
    const prob = changedSafetyProblem(staged, placeholderBlobs(source.format), "");
    if (prob !== null) return keep(prob.kind === "too-large" ? `they change ${staged.length} files, more than Toolroll saves at once` : prob.kind === "submodule" ? "they hold another repository" : prob.kind === "placeholder" ? "they include one of Toolroll's placeholder files" : prob.kind === "protected" ? "they touch a file Toolroll protects" : "they include a file Toolroll can't save safely");
    const added = staged.filter(o => o.status !== "D");
    for (const one of added) {
      let held: import("node:fs").Stats;
      try { held = lstatSync(join(repo, one.path)); } catch { return keep("a file changed while it was read"); }
      if (one.newMode === "120000") {
        if (!held.isSymbolicLink()) return keep("a file changed while it was read");
        const target = await git("build", ["cat-file", "blob", one.newSha]);
        if (target.code !== 0 || linkLeadsOut(one.path, target.stdout)) return keep("they add a link that leads outside the project");
      } else if (!held.isFile() || held.nlink > 1) return keep("they include a file Toolroll can't save safely");
      else if (held.size > limits.blobBytes) return keep(`a file is over ${Math.round(limits.blobBytes / 1024 / 1024)} MB`);
    }
    const patch = await git("build", ["diff", "--cached", "-p", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", tip], {}, limits.patchBytes);
    if (patch.code !== 0) return keep("they couldn't be read whole");
    if (scanPatchForSecrets(patch.stdout).length > 0) return keep("an added line looks like a real key");
    const identity = await projectGitIdentity(source.project, THREAD_IDENTITY, inner);
    if (!identity.ok) return keep(`the project's git identity couldn't be read (${identity.why})`);
    const tree = (await git("build", ["write-tree"])).stdout.trim();
    if (!SHA.test(tree)) return keep("git couldn't write them");
    const made = await git("build", ["commit-tree", "--no-gpg-sign", "-p", tip, "-m", LEFTOVER_COMMIT_MESSAGE, tree], identityEnv(identity.identity)), commit = made.stdout.trim();
    if (made.code !== 0 || !SHA.test(commit) || commit.length !== tip.length) return keep("git refused the commit");
    if (input.allowed !== undefined && !input.allowed()) return { state: "refused" };
    let moved = false;
    try { moved = viewedGitSync(repo, ["update-ref", "--no-deref", `refs/heads/${flexibleThreadBranch(source.thread.id)}`, commit, tip], { write: true, binding: { repo }, timeoutMs: Math.max(1, Math.min(60_000, deadline - Date.now())) }).status === 0; } catch { moved = false; }
    if (!moved || threadBranchTip(source.paths, source.thread.id) !== commit) return { state: "unknown", why: "the thread's branch moved while it was saved" };
    try { renameSync(index, join(repo, ".git", "index")); } catch { /* copy's own index stays */ }
    return { state: "committed", commit, paths: found };
  } catch (e) { return { state: "unknown", why: e instanceof DeadlinePassed ? "the time ran out" : "its files couldn't be read" }; }
  finally { rmSync(scratch, { recursive: true, force: true }); }
}

// 6. Direct Chat Isolated Clones & Hardened Main Git
const EXTRA_DIRECT_CHAT_GIT_FLAGS: readonly string[] = [...TEARDOWN_FLAGS, "-c", "diff.external=", "-c", "core.attributesfile=/dev/null", "-c", "transfer.fsckObjects=true"];
const cleanGitEnv = (extra?: Record<string, string>): NodeJS.ProcessEnv => ({ PATH: process.env["PATH"] ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: homedir(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...extra });
export const pinnedConfigBackupPath = (realGitDir: string) => `${realGitDir}.pinned-config`;
const hasCommonDirEntry = (realGitDir: string) => { try { lstatSync(join(realGitDir, "commondir")); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ENOENT"; } };
function resolveManagedDir(root: string, target: string, missing: string, notDir: string, outside: string, err: string): { ok: true; realPath: string } | { ok: false; error: string } {
  if (!existsSync(root) || !existsSync(target)) return { ok: false, error: missing };
  try {
    const st = lstatSync(target);
    if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, error: notDir };
    const realRoot = realpathSync(root), realTarget = realpathSync(target), rel = relative(realRoot, realTarget);
    return rel === "" || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel) ? { ok: false, error: outside } : { ok: true, realPath: realTarget };
  } catch { return { ok: false, error: err }; }
}
export function assertManagedClonePath(stateRoot: string, clonePath: string): { ok: true; realClone: string } | { ok: false; error: string } {
  if (!clonePath || clonePath.trim() === "") return { ok: false, error: "This chat has no isolated clone workspace (read-only)." };
  const res = resolveManagedDir(join(stateRoot, "direct-chat", "clones"), clonePath, "This chat's isolated clone workspace does not exist.", "Chat workspace must be a real directory, not a symlink.", "Chat workspace path is outside Toolroll's isolated clones folder.", "Could not verify chat workspace location.");
  return res.ok ? { ok: true, realClone: res.realPath } : res;
}
export type TrustedCloneBinding = { stateRoot: string; clonePath: string; gitDir: string; configSha256: string };
function resolveManagedGitDir(b: TrustedCloneBinding, missingHash: string): { ok: true; realClone: string; realGitDir: string } | { ok: false; error: string } {
  const m = assertManagedClonePath(b.stateRoot, b.clonePath);
  if (!m.ok) return m;
  if (!b.gitDir || !b.configSha256) return { ok: false, error: missingHash };
  const gd = resolveManagedDir(join(b.stateRoot, "direct-chat", "gitdirs"), b.gitDir, "Chat clone's separate git-dir is missing.", "Chat git-dir must be a real directory, not a symlink.", "Chat git-dir is outside Toolroll's managed gitdirs folder.", "Could not verify chat git-dir binding.");
  return gd.ok ? { ok: true, realClone: m.realClone, realGitDir: gd.realPath } : gd;
}
export function assertTrustedCloneGit(binding: TrustedCloneBinding): { ok: true; realClone: string; realGitDir: string } | { ok: false; error: string } {
  const resolved = resolveManagedGitDir(binding, "Chat clone is missing its trusted separate git-dir or pinned config hash.");
  if (!resolved.ok) return resolved;
  const { realClone, realGitDir } = resolved, fail = (msg: string) => ({ ok: false as const, error: `${msg}; repair the workspace git binding to continue.` });
  try {
    if (hasCommonDirEntry(realGitDir)) return fail("Chat git-dir contains an unexpected commondir redirect");
    const dotGit = join(realClone, ".git"), dg = lstatSync(dotGit);
    if (!dg.isFile() || dg.isSymbolicLink()) return fail("Chat clone's .git pointer was replaced or tampered with");
    const m = /^gitdir:\s*(.+)$/.exec(readFileSync(dotGit, "utf8").trim());
    if (m === null) return fail("Chat clone's .git pointer is malformed");
    if (realpathSync(resolve(realClone, m[1]!.trim())) !== realGitDir) return fail("Chat clone's .git pointer no longer matches Toolroll's trusted git-dir");
    const cfg = join(realGitDir, "config"), cs = lstatSync(cfg);
    if (!cs.isFile() || cs.isSymbolicLink()) return fail("Chat git config was replaced with a non-file");
    return sha256File(cfg) !== binding.configSha256 ? fail("Chat git config changed since clone creation") : { ok: true, realClone, realGitDir };
  } catch { return { ok: false, error: "Could not verify chat git-dir binding." }; }
}
export function repairCloneGitBinding(binding: TrustedCloneBinding): { ok: true } | { ok: false; error: string } {
  const resolved = resolveManagedGitDir(binding, "Chat clone has no recorded trusted git-dir or pinned config hash.");
  if (!resolved.ok) return resolved;
  const { realClone, realGitDir } = resolved, fail = (msg: string) => ({ ok: false as const, error: `${msg}; start a new chat instead.` });
  try {
    const bp = pinnedConfigBackupPath(realGitDir), bs = lstatSync(bp);
    if (!bs.isFile() || bs.isSymbolicLink()) return fail("Pinned git config backup is missing or invalid");
    const bytes = readFileSync(bp);
    if (sha256Buffer(bytes) !== binding.configSha256) return fail("Pinned git config backup does not match the recorded hash");
    const cdp = join(realGitDir, "commondir");
    if (hasCommonDirEntry(realGitDir)) { if (lstatSync(cdp).isDirectory() && !lstatSync(cdp).isSymbolicLink()) return fail("Chat git-dir has an unexpected commondir directory"); unlinkSync(cdp); }
    for (const [target, label] of [[join(realGitDir, "config"), "Chat git config"], [join(realClone, ".git"), "Chat clone's .git"]] as const) {
      try { const st = lstatSync(target); if (st.isDirectory() && !st.isSymbolicLink()) return fail(`${label} was replaced with a directory`); unlinkSync(target); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }
    writeFileSync(join(realGitDir, "config"), bytes, { mode: 0o600 }); writeFileSync(join(realClone, ".git"), `gitdir: ${realGitDir}\n`, { mode: 0o600 });
    const recheck = assertTrustedCloneGit(binding); return recheck.ok ? { ok: true } : recheck;
  } catch (e) { return { ok: false, error: `Could not repair chat git binding: ${e instanceof Error ? e.message : String(e)}` }; }
}

const MAIN_GIT_BUFFER = 16 * 1024 * 1024, CLONE_SOURCE_FLAGS: readonly string[] = ["-c", "core.alternateRefsCommand=", "-c", "uploadpack.packObjectsHook=", "-c", "protocol.file.allow=always"];
export function runHardenedMainGit(args: readonly string[], repoCwd: string, options: { write?: true } = {}): string {
  let ran: { status: number | null; stdout: string; stderr: string };
  try { ran = viewedGitSync(repoCwd, args, { maxBuffer: MAIN_GIT_BUFFER, binding: { repo: repoCwd }, timeoutMs: 120_000, ...(options.write === true ? { write: true as const } : {}) }); }
  catch (e) { throw Object.assign(new Error(`Toolroll won't run git in this project: ${e instanceof Error ? e.message : String(e)}`), { status: null }); }
  if (ran.status !== 0) throw Object.assign(new Error(ran.stderr.trim().split("\n").find(l => l.trim() !== "") ?? `git ${args[0] ?? ""} failed`), { status: ran.status });
  return ran.stdout;
}
export async function runHardenedMainGitAsync(args: readonly string[], repoCwd: string): Promise<string> {
  const ran = await checkoutGit(run, "read", { repo: repoCwd })("git", [...args], { cwd: repoCwd, envAllowlist: ENV_ALLOWLIST, env: { ...ENV }, maxBuffer: MAIN_GIT_BUFFER, timeoutMs: 120_000 });
  const refusedMsg = refusal(ran);
  if (refusedMsg !== null) throw new Error(`Toolroll won't run git in this project: ${refusedMsg}`);
  if (ran.code !== 0) throw new Error(ran.stderr.trim().split("\n").find(l => l.trim() !== "") ?? `git ${args[0] ?? ""} failed`);
  return ran.stdout;
}
export function runTrustedCloneGit(binding: TrustedCloneBinding, args: readonly string[], input?: string, extraEnv?: Record<string, string>): string {
  const v = assertTrustedCloneGit(binding); if (!v.ok) throw new Error(v.error);
  return execFileSync("git", [...EXTRA_DIRECT_CHAT_GIT_FLAGS, `--git-dir=${v.realGitDir}`, `--work-tree=${v.realClone}`, ...args], { cwd: v.realClone, encoding: "utf8", env: cleanGitEnv({ GIT_COMMON_DIR: v.realGitDir, ...extraEnv }), input, maxBuffer: MAIN_GIT_BUFFER, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
}
/** May any of these texts be in the clone: a file, ignored ones included, a name or a link's target? The texts go in on stdin,
 * never argv. A repository inside the clone counts as yes. Rejects when something couldn't be read. */
export async function cloneHolds(binding: TrustedCloneBinding, texts: readonly string[]): Promise<boolean> {
  const lines = texts.flatMap(text => text.split("\n")).filter(line => line !== "");
  const git = (args: readonly string[], input: string) => new Promise<{ code: number; out: string }>((done, fail) => {
    const v = assertTrustedCloneGit(binding); if (!v.ok) { fail(new Error(v.error)); return; }
    const child = execFile("git", [...EXTRA_DIRECT_CHAT_GIT_FLAGS, `--git-dir=${v.realGitDir}`, `--work-tree=${v.realClone}`, ...args],
      { cwd: v.realClone, encoding: "utf8", env: cleanGitEnv({ GIT_COMMON_DIR: v.realGitDir }), maxBuffer: 4 * MAIN_GIT_BUFFER, timeout: 120_000 },
      (error, out, said) => { if ((error && error.code !== 1) || said.trim() !== "") fail(new Error("Git couldn't search the chat's files.")); else done({ code: error ? 1 : 0, out }); });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
  if ((await git(["grep", "-q", "-a", "-F", "--untracked", "--no-exclude-standard", "-f", "-"], lines.join("\n") + "\n")).code === 0) return true;
  const names = (await git(["ls-files", "-z", "--cached", "--others"], "")).out, holds = (text: string) => lines.some(line => text.includes(line));
  const paths = names.split("\0").filter(path => path !== "");
  if (holds(names) || paths.some(path => path.endsWith("/"))) return true;
  for (let at = 0; at < paths.length; at += 500) {
    const found = await Promise.all(paths.slice(at, at + 500).map(async path => {
      const full = join(binding.clonePath, path);
      try {
        const file = await lstat(full);
        // A submodule nobody checked out is an empty folder.
        return file.isDirectory() ? (await readdir(full)).length > 0 : file.isSymbolicLink() && holds(await readlink(full));
      } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
    }));
    if (found.includes(true)) return true;
  }
  return false;
}
export function cloneCommitIdentity(binding: TrustedCloneBinding | null): GitIdentity {
  if (binding === null) return DIRECT_CHAT_IDENTITY;
  let listing = ""; try { listing = runTrustedCloneGit(binding, ["config", "--local", "--list", "-z"]); } catch { /* neutral */ }
  const values = identityValues(listing);
  return { name: values.name ?? DIRECT_CHAT_IDENTITY.name, email: values.email ?? DIRECT_CHAT_IDENTITY.email };
}

type CloneGitInput = { stateRoot: string; repo: string; clonePath: string; gitDir: string; branch: string };
type CloneGitOut = { baseSha: string; gitDir: string; configSha256: string; mainDirtyFiles: string[] };
const parseDirtyFiles = (s: string) => s.split("\n").map(l => l.slice(3).trim()).filter(Boolean).slice(0, 20);
const cloneCmdArgs = (i: CloneGitInput) => [...EXTRA_DIRECT_CHAT_GIT_FLAGS, ...CLONE_SOURCE_FLAGS, "clone", "--local", `--separate-git-dir=${i.gitDir}`, "--", i.repo, i.clonePath];
const cloneRepoArgs = (realGitDir: string, realClone: string, extra: readonly string[]) => [...EXTRA_DIRECT_CHAT_GIT_FLAGS, `--git-dir=${realGitDir}`, `--work-tree=${realClone}`, ...extra];
function prepCloneDirs(i: CloneGitInput) {
  mkdirSync(dirname(i.clonePath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(i.gitDir), { recursive: true, mode: 0o700 });
}
function finishCloneConfig(baseSha: string, realGitDir: string, mainDirtyFiles: string[]): CloneGitOut {
  const cfg = join(realGitDir, "config"); try { chmodSync(cfg, 0o600); } catch {}
  const bytes = readFileSync(cfg); writeFileSync(pinnedConfigBackupPath(realGitDir), bytes, { mode: 0o600 });
  return { baseSha, gitDir: realGitDir, configSha256: sha256Buffer(bytes), mainDirtyFiles };
}
function resolveClonePaths(input: CloneGitInput) {
  const realClone = realpathSync(input.clonePath), realGitDir = realpathSync(input.gitDir);
  return { realClone, realGitDir, cloneEnv: cleanGitEnv({ GIT_COMMON_DIR: realGitDir }) };
}
function initClonePostCmds(realGitDir: string, realClone: string, branch: string, baseSha: string, configRaw: string): readonly (readonly string[])[] {
  const id = identityFrom(configRaw, DIRECT_CHAT_IDENTITY);
  return [["checkout", "-b", branch, baseSha], ["config", "--local", "user.name", id.name], ["config", "--local", "user.email", id.email]].map(a => cloneRepoArgs(realGitDir, realClone, a));
}
export function cloneIsolatedRepo(input: CloneGitInput): CloneGitOut {
  prepCloneDirs(input);
  const mainGit = (args: readonly string[]) => runHardenedMainGit(args, input.repo), baseSha = mainGit(["rev-parse", "HEAD"]).trim();
  let dirty: string[] = []; try { dirty = parseDirtyFiles(mainGit(["status", "--porcelain"])); } catch {}
  const runSync = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, maxBuffer?: number) => execFileSync("git", args, { cwd, encoding: "utf8", env, ...(maxBuffer ? { maxBuffer } : {}), stdio: ["ignore", "pipe", "pipe"] });
  runSync(cloneCmdArgs(input), dirname(input.clonePath), cleanGitEnv(), 8 * 1024 * 1024);
  const { realClone, realGitDir, cloneEnv } = resolveClonePaths(input);
  try { runSync(cloneRepoArgs(realGitDir, realClone, ["remote", "remove", "origin"]), realClone, cloneEnv); } catch {}
  for (const cmd of initClonePostCmds(realGitDir, realClone, input.branch, baseSha, mainGit(["config", "--local", "--list", "-z"]))) runSync(cmd, realClone, cloneEnv);
  return finishCloneConfig(baseSha, realGitDir, dirty);
}
export async function cloneIsolatedRepoAsync(input: CloneGitInput): Promise<CloneGitOut> {
  prepCloneDirs(input);
  const baseSha = (await runHardenedMainGitAsync(["rev-parse", "HEAD"], input.repo)).trim();
  let dirty: string[] = []; try { dirty = parseDirtyFiles(await runHardenedMainGitAsync(["status", "--porcelain"], input.repo)); } catch {}
  const runAsync = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, maxBuffer?: number) => execFileAsync("git", args, { cwd, env, encoding: "utf8", ...(maxBuffer ? { maxBuffer } : {}) });
  await runAsync(cloneCmdArgs(input), dirname(input.clonePath), cleanGitEnv(), 8 * 1024 * 1024);
  const { realClone, realGitDir, cloneEnv } = resolveClonePaths(input);
  try { await runAsync(cloneRepoArgs(realGitDir, realClone, ["remote", "remove", "origin"]), realClone, cloneEnv); } catch {}
  for (const cmd of initClonePostCmds(realGitDir, realClone, input.branch, baseSha, await runHardenedMainGitAsync(["config", "--local", "--list", "-z"], input.repo))) await runAsync(cmd, realClone, cloneEnv);
  return finishCloneConfig(baseSha, realGitDir, dirty);
}
export function fetchTrustedSnapshotIntoMainRepo(input: { binding: TrustedCloneBinding; repo: string; candidateSha: string; targetRef: string }): void {
  const v = assertTrustedCloneGit(input.binding); if (!v.ok) throw new Error(v.error);
  runHardenedMainGit(["fetch", "--no-tags", "--no-write-fetch-head", v.realGitDir, `${input.candidateSha}:${input.targetRef}`], input.repo, { write: true });
}

// 7. Direct Chat Safe node_modules Cloning & Dirty Patching
const SKIPPED_DIR_SEGMENTS = new Set([".git", ".venv", "venv", ".next", ".turbo", ".nuxt", ".svelte-kit", ".cache", "dist", "build"]);
function checkNodeModulesSymlink(boundaryReal: string, full: string, name: string): string | null {
  let linkTarget: string;
  try { linkTarget = readlinkSync(full); } catch { return "Unreadable symlink inside node_modules."; }
  if (isAbsolute(linkTarget)) return `Absolute symlink (${name}) points outside node_modules.`;
  const rel = relative(boundaryReal, resolve(dirname(full), linkTarget));
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel) ? `Relative symlink (${name}) escapes allowed workspace boundary.` : null;
}
type SafetyScanState = { boundaryReal: string; maxEntries: number; maxDepth: number; entries: number; stack: Array<{ dir: string; depth: number }> };
function initSafetyScan(nodeModulesDir: string, opts?: { maxEntries?: number; maxDepth?: number; repoRoot?: string }): SafetyScanState | { safe: false; reason: string } {
  try { const rootReal = realpathSync(nodeModulesDir); return { boundaryReal: opts?.repoRoot ? realpathSync(opts.repoRoot) : rootReal, maxEntries: opts?.maxEntries ?? 250_000, maxDepth: opts?.maxDepth ?? 48, entries: 0, stack: [{ dir: rootReal, depth: 0 }] }; }
  catch { return { safe: false, reason: "Directory could not be resolved." }; }
}
function stepSafetyScan(state: SafetyScanState): string | null {
  const cur = state.stack.pop()!;
  if (cur.depth > state.maxDepth) return "Directory nesting exceeds safety depth limit.";
  let items: Dirent[];
  try { items = readdirSync(cur.dir, { withFileTypes: true }); } catch { return "Unreadable directory inside node_modules."; }
  for (const d of items) {
    if (++state.entries > state.maxEntries) return "Dependency tree exceeds symlink scan cap.";
    const full = join(cur.dir, d.name);
    if (d.isSymbolicLink()) { const p = checkNodeModulesSymlink(state.boundaryReal, full, d.name); if (p !== null) return p; }
    else if (d.isDirectory()) state.stack.push({ dir: full, depth: cur.depth + 1 });
  }
  return null;
}
export function scanNodeModulesSafety(nodeModulesDir: string, opts?: { maxEntries?: number; maxDepth?: number; repoRoot?: string }): { safe: true; entries: number } | { safe: false; reason: string } {
  const state = initSafetyScan(nodeModulesDir, opts); if ("safe" in state) return state;
  while (state.stack.length > 0) { const reason = stepSafetyScan(state); if (reason !== null) return { safe: false, reason }; }
  return { safe: true, entries: state.entries };
}
async function scanNodeModulesSafetyAsync(nodeModulesDir: string, opts?: { maxEntries?: number; maxDepth?: number; repoRoot?: string }): Promise<{ safe: true; entries: number } | { safe: false; reason: string }> {
  const state = initSafetyScan(nodeModulesDir, opts); if ("safe" in state) return state;
  for (let lastYield = 0; state.stack.length > 0;) {
    const reason = stepSafetyScan(state); if (reason !== null) return { safe: false, reason };
    if (state.entries - lastYield >= 2_000) { lastYield = state.entries; await new Promise<void>(r => setImmediate(r)); }
  }
  return { safe: true, entries: state.entries };
}
export type CloneNodeModulesResult = { cloned: string[]; skipped: Array<{ path: string; reason: string }> };
function parseNodeModulesDirs(raw: string): string[] {
  const found: string[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim().replace(/\/+$/, ""), parts = t.split("/");
    if (!t || parts.at(-1) !== "node_modules" || parts.some(s => s === ".." || s === "." || SKIPPED_DIR_SEGMENTS.has(s)) || parts.slice(0, -1).includes("node_modules")) continue;
    found.push(t);
  }
  return [...new Set(found)].sort();
}
export const discoverNodeModulesDirs = (repo: string): string[] => { try { return parseNodeModulesDirs(runHardenedMainGit(["ls-files", "-o", "-i", "--exclude-standard", "--directory"], repo)); } catch { return []; } };
function preflightNodeModulesCopy(src: string, dst: string, clonePath: string): string | null {
  if (!existsSync(src) || existsSync(dst)) return existsSync(dst) ? "Already exists in clone." : null;
  let s, cloneDev; try { s = lstatSync(src); cloneDev = statSync(clonePath).dev; } catch { return "Source could not be read."; }
  return !s.isDirectory() || s.isSymbolicLink() ? "Not a real directory." : s.dev !== cloneDev ? "Different filesystem volume (APFS clonefile unavailable)." : null;
}
function recordNmCopyError(dst: string, relPath: string, error: unknown, result: CloneNodeModulesResult) {
  try { if (existsSync(dst)) rmSync(dst, { recursive: true, force: true }); } catch {}
  result.skipped.push({ path: relPath, reason: error instanceof Error ? error.message.slice(0, 140) : "Copy-on-write clone failed." });
}
const checkNmEntry = (repo: string, clonePath: string, relPath: string, result: CloneNodeModulesResult) => {
  const src = join(repo, relPath), dst = join(clonePath, relPath);
  if (!existsSync(src)) return null;
  const problem = preflightNodeModulesCopy(src, dst, clonePath);
  if (problem !== null) { result.skipped.push({ path: relPath, reason: problem }); return null; }
  return { src, dst };
};
const nmCopyCmd = (s: string, d: string, fn?: (a: string, b: string) => void) => (fn ? fn(s, d) : execFileSync("/bin/cp", ["-cR", s, d], { timeout: 15_000, stdio: ["ignore", "pipe", "pipe"], env: withoutLeadTokenEnv(process.env) }));
export function cloneSafeNodeModules(input: { repo: string; clonePath: string; platform?: NodeJS.Platform; copyCoW?: (src: string, dst: string) => void }): CloneNodeModulesResult {
  const result: CloneNodeModulesResult = { cloned: [], skipped: [] };
  if ((input.platform ?? process.platform) !== "darwin") return result;
  for (const relPath of discoverNodeModulesDirs(input.repo)) {
    const pair = checkNmEntry(input.repo, input.clonePath, relPath, result); if (!pair) continue;
    const scan = scanNodeModulesSafety(pair.src, { repoRoot: input.repo });
    if (!scan.safe) { result.skipped.push({ path: relPath, reason: scan.reason }); continue; }
    try { mkdirSync(dirname(pair.dst), { recursive: true }); nmCopyCmd(pair.src, pair.dst, input.copyCoW); result.cloned.push(relPath); } catch (e) { recordNmCopyError(pair.dst, relPath, e, result); }
  }
  return result;
}
export async function cloneSafeNodeModulesAsync(input: { repo: string; clonePath: string; platform?: NodeJS.Platform; copyCoW?: (src: string, dst: string) => Promise<void> | void }): Promise<CloneNodeModulesResult> {
  const result: CloneNodeModulesResult = { cloned: [], skipped: [] };
  if ((input.platform ?? process.platform) !== "darwin") return result;
  let dirs: string[] = []; try { dirs = parseNodeModulesDirs(await runHardenedMainGitAsync(["ls-files", "-o", "-i", "--exclude-standard", "--directory"], input.repo)); } catch {}
  const copyFn = input.copyCoW ?? (async (s: string, d: string) => { await execFileAsync("/bin/cp", ["-cR", s, d], { timeout: 15_000, env: withoutLeadTokenEnv(process.env) }); });
  for (const relPath of dirs) {
    const pair = checkNmEntry(input.repo, input.clonePath, relPath, result); if (!pair) continue;
    const scan = await scanNodeModulesSafetyAsync(pair.src, { repoRoot: input.repo });
    if (!scan.safe) { result.skipped.push({ path: relPath, reason: scan.reason }); continue; }
    try { mkdirSync(dirname(pair.dst), { recursive: true }); await copyFn(pair.src, pair.dst); result.cloned.push(relPath); } catch (e) { recordNmCopyError(pair.dst, relPath, e, result); }
  }
  return result;
}

export type ApplyMainDirtyPatchResult = { ok: true; appliedFiles: string[]; untrackedFiles: string[]; said: string } | { ok: false; status: number; error: string };
export function applyMainDirtyPatch(input: { repo: string; binding: TrustedCloneBinding }): ApplyMainDirtyPatchResult {
  if (!existsSync(input.repo)) return { ok: false, status: 404, error: "Project directory is missing." };
  const verified = assertTrustedCloneGit(input.binding);
  if (!verified.ok) return { ok: false, status: 409, error: verified.error };
  let patch = "", changedTracked: string[] = [], untrackedFiles: string[] = [];
  try {
    patch = runHardenedMainGit(["diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD"], input.repo);
    changedTracked = runHardenedMainGit(["diff", "--name-only", "--no-ext-diff", "--no-textconv", "HEAD"], input.repo).split("\n").map(s => s.trim()).filter(Boolean);
    untrackedFiles = runHardenedMainGit(["ls-files", "--others", "--exclude-standard"], input.repo).split("\n").map(s => s.trim()).filter(Boolean).slice(0, 50);
  } catch (e) { return { ok: false, status: 500, error: `Could not read uncommitted changes from ${basename(input.repo)}: ${e instanceof Error ? e.message : String(e)}` }; }
  if (patch.trim() === "") {
    return untrackedFiles.length > 0
      ? { ok: true, appliedFiles: [], untrackedFiles, said: `No tracked edits to apply (${untrackedFiles.length} untracked file${untrackedFiles.length === 1 ? "" : "s"} left in main checkout).` }
      : { ok: true, appliedFiles: [], untrackedFiles: [], said: "Main checkout has no uncommitted edits." };
  }
  try { runTrustedCloneGit(input.binding, ["apply", "--3way", "--whitespace=nowarn"], patch); }
  catch (e) { return { ok: false, status: 409, error: `Could not cleanly apply main checkout edits into this chat's clone: ${e instanceof Error ? e.message.slice(0, 240) : String(e)}` }; }
  const suffix = untrackedFiles.length > 0 ? ` (${untrackedFiles.length} untracked file${untrackedFiles.length === 1 ? "" : "s"} stay in main checkout)` : "";
  return { ok: true, appliedFiles: changedTracked, untrackedFiles, said: `Brought in ${changedTracked.length} modified file${changedTracked.length === 1 ? "" : "s"} from main checkout${suffix}.` };
}
