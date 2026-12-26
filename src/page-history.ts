import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { checkoutGitEnv, HARDENED_GIT_ARGS } from "./agent-fence.js";
import { run } from "./exec.js";
import { canonicalProject } from "./project.js";
import { identityOf } from "./project-learning.js";
import { checkoutGit, recordedCommonDir } from "./teardown-git.js";
import { MAX_PAGE_BYTES, type PageBase, type PageHistory, type PageHistoryRequest, type PageVersion } from "./contracts/canvas-page.js";
import { pageFileStands, pageSlugProblem, parsePage } from "./pages.js";

function checkoutOf(project: string): string | null {
  if (canonicalProject(project) !== project) throw new Error("Project moved");
  for (let at = project; ; at = dirname(at)) {
    if (lstatSync(join(at, ".git"), { throwIfNoEntry: false })) return at;
    if (dirname(at) === at) return null;
  }
}

/** A subproject can be replaced without replacing its parent's Git database. */
export function pageFolderId(project: string): string | null {
  try { return identityOf(project, project, lstatSync(project)); }
  catch { return null; }
}

/** Library identity binds the recorded path to the physical Git database. A folder without Git binds to itself. */
export function pageProjectId(project: string): string | null {
  try {
    const top = checkoutOf(project);
    const common = top === null ? project : recordedCommonDir(top);
    return identityOf(project, common, lstatSync(common));
  } catch { return null; }
}

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const unreadable = { state: "unreadable" } as const;
type Check = () => void;

function readBudget() {
  const ms = 5000;
  const deadline = performance.now() + ms;
  const signal = AbortSignal.timeout(ms);
  return Object.assign(() => signal.aborted ? 0 : Math.floor(deadline - performance.now()), { signal });
}

function checkout(project: string, slug: string, check: Check, historyBudget?: ReturnType<typeof readBudget>) {
  const remaining = historyBudget ?? readBudget();
  if (pageSlugProblem(slug)) throw Error("Invalid Page");
  const top = checkoutOf(project);
  if (!top) return null;
  const common = recordedCommonDir(top);
  const path = relative(top, join(project, "docs", "pages", slug + ".md")).split(sep).join("/");
  const read = checkoutGit(run, "read", { repo: top, readLimit: remaining });
  const forbidden = ["objects/info/alternates", "objects/info/http-alternates", "info/grafts"];
  if (historyBudget) forbidden.push("shallow");
  const ready = () => {
    check();
    for (const rel of forbidden) {
      if (lstatSync(join(common, rel), { throwIfNoEntry: false })) throw Error("Indirect Git objects");
    }
    return remaining() > 0;
  };
  const git = async (args: string[], stdin?: string) => {
    if (!ready()) throw Error("Git timed out");
    const result = await read("git", [...HARDENED_GIT_ARGS, "--no-replace-objects", "--literal-pathspecs", ...args], {
      cwd: top, envAllowlist: [], env: { ...checkoutGitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }, timeoutMs: remaining(), maxBuffer: MAX_PAGE_BYTES,
      processGroup: true, beforeSpawn: ready, signal: remaining.signal, ...(stdin ? { stdin } : {}),
    });
    if (!ready() || result.timedOut || result.signal || result.heldOutput) throw Error("Git interrupted");
    if (result.code !== 0 && !(args[0] === "rev-parse" && result.code === 1)) throw Error("Git read failed");
    return result.stdout;
  };
  async function head() {
    const value = (await git(["rev-parse", "--verify", "--quiet", "HEAD"])).trimEnd();
    if (value && !oid.test(value)) throw Error("Invalid HEAD");
    return value;
  }
  async function version(commit: string) {
    if (!oid.test(commit)) throw Error("Invalid commit");
    const tree = await git(["ls-tree", "-lz", commit, "--", path]);
    if (!tree) return { state: "none" } as const;
    const entry = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t([^\0]+)\0$/.exec(tree);
    if (!entry || entry[3] !== path || !oid.test(entry[1]!)) return { state: "invalid" } as const;
    const size = Number(entry[2]);
    if (size > MAX_PAGE_BYTES) return { state: "oversized" } as const;
    const blob = await git(["cat-file", "blob", entry[1]!]);
    // run decodes UTF-8. Recreate the object id so replacement characters cannot mask invalid bytes.
    const hash = createHash(entry[1]!.length === 40 ? "sha1" : "sha256").update("blob " + size + "\0").update(blob).digest("hex");
    if (Buffer.byteLength(blob) !== size || hash !== entry[1]) return { state: "invalid" } as const;
    const parsed = parsePage(slug, blob);
    return parsed.ok ? { state: "ok", title: parsed.page.frontmatter.title, body: parsed.page.body } as const
      : { state: "invalid" } as const;
  }
  return { head, version, git, path };
}

export async function pageBase(project: string, slug: string, check: Check = () => {}): Promise<PageBase> {
  try {
    const source = checkout(project, slug, check);
    const commit = await source?.head();
    if (!source || !commit) return { state: "none" };
    const committedAt = (await source.git(["log", "-1", "--no-show-signature", "--format=%cI", commit, "--"])).trimEnd();
    if (!Number.isFinite(Date.parse(committedAt))) return unreadable;
    const value = await source.version(commit);
    if (await source.head() !== commit) return unreadable;
    if (value.state === "none") return value;
    return value.state === "ok" ? { state: "ok", commit, committedAt, body: value.body } : unreadable;
  } catch { return unreadable; }
}

export function historyRequest(fields: Record<string, unknown>): fields is Record<string, unknown> & PageHistoryRequest {
  return typeof fields.digest === "string" && /^[a-f0-9]{64}$/.test(fields.digest) &&
    typeof fields.history === "string" && /^(?:capabilities|list|[vn][a-f0-9]{48})$/.test(fields.history);
}

type Session = {
  scope: string; head: string; cursor: string; inspected: number; next?: string;
  pending: PageVersion[]; issued: Map<string, string>;
};
const token = () => randomBytes(12).toString("hex");

// Bound the walk before filtering. A path-limited log -n can traverse an entire repository.
// Give diff-tree only those commits and each one's first parent, including at merges.
async function windowOf(source: NonNullable<ReturnType<typeof checkout>>, session: Session, id: string) {
  const count = Math.min(100, 1000 - session.inspected);
  const log = await source.git(["log", "--first-parent", "-n", String(count), "--no-show-signature", "-z",
    "--format=%H%x00%P%x00%cI%x00%an", session.cursor, "--"]);
  const fields = log.split("\0");
  if (fields.pop() !== "" || !fields.length || fields.length % 4 || fields.length > count * 4) throw Error("Invalid window");
  const commits = new Map<string, PageVersion>();
  let input = "";
  for (let i = 0; i < fields.length; i += 4) {
    const commit = fields[i]!, parent = fields[i+1]!.split(" ")[0]!, committedAt = fields[i+2]!;
    if (commit !== session.cursor || !oid.test(commit) || (parent && !oid.test(parent)) ||
        !Number.isFinite(Date.parse(committedAt))) throw Error("Invalid history");
    const author = fields[i+3]!.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 160).replace(/[\ud800-\udbff]$/, "");
    commits.set(commit, { commit, committedAt, author, ref: "v" + id + token(), deleted: false });
    input += commit + (parent ? " " + parent : "") + "\n";
    session.cursor = parent;
    session.inspected++;
  }
  const diff = await source.git(["diff-tree", "--stdin", "--root", "-r", "--raw", "-z", "--format=%H",
    "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--", source.path], input);
  const records = diff.split("\0");
  if (records.pop() !== "") throw Error("Incomplete comparison");
  for (let i = 0; i < records.length; i += 3) {
    const version = commits.get(records[i]!);
    const status = /^\n:\d{6} \d{6} [a-f0-9]+ [a-f0-9]+ ([ADMT])$/.exec(records[i+1]!);
    if (!version || !status || records[i+2] !== source.path) throw Error("Invalid path comparison");
    session.pending.push({ ...version, deleted: status[1] === "D" });
  }
}

/** Per handler, no Page contents or credentials retained. A continuation is consumed before the first await. */
export function historyReader() {
  const sessions = new Map<string, Session>();
  return async (project: string, slug: string, identity: string, reader: string,
    request: PageHistoryRequest, authorize: Check): Promise<PageHistory | null> => {
    const { digest, history } = request;
    if (!historyRequest(request) || pageSlugProblem(slug)) return null;
    const budget = readBudget();
    let denied = false;
    let folder: string | undefined;
    const check = () => {
      try {
        authorize();
        const current = pageFolderId(project);
        if (!current) throw Error("Page unavailable");
        folder ??= current;
        if (folder !== current || pageProjectId(project) !== identity || !pageFileStands(project, slug, digest)) {
          throw Error("Page unavailable");
        }
      } catch (error) { denied = true; throw error; }
    };
    try {
      check();
      if (history === "capabilities") return { state: "supported" };
      const scope = createHash("sha256").update(JSON.stringify([reader, identity, slug, digest, folder])).digest("hex");
      const id = history === "list" ? token() : history.slice(1, 25);
      const prior = sessions.get(id);
      const commit = prior?.issued.get(history);
      if (history !== "list" && (!prior || prior.scope !== scope || (!commit && prior.next !== history))) return { state: "expired" };
      if (prior && !commit) delete prior.next;
      const source = checkout(project, slug, check, budget);
      if (!source) return { state: "no-git" };
      const head = await source.head();
      if (prior && prior.head !== head) return { state: "moved" };
      if (!head) return { state: "unborn" };
      if (commit) {
        const version = await source.version(commit);
        if (await source.head() !== head) return { state: "moved" };
        if (version.state === "none") return { state: "invalid" };
        if (version.state !== "ok") return version;
        const result = { state: "version", ref: history, title: version.title, body: version.body } as const;
        // Leave room for the paired transport envelope even for heavily escaped text.
        return Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024 - 1024 ? { state: "oversized" } : result;
      }
      const session: Session = prior ?? { scope, head, cursor: head, inspected: 0, pending: [], issued: new Map() };
      if (!session.pending.length) await windowOf(source, session, id);
      if (await source.head() !== head) return { state: "moved" };
      const entries = session.pending.splice(0, 20);
      for (const entry of entries) if (!entry.deleted) session.issued.set(entry.ref, entry.commit);
      const limited = !!session.cursor && session.inspected >= 1000 && !session.pending.length;
      if (!limited && (session.pending.length || session.cursor)) session.next = "n" + id + token();
      sessions.set(id, session);
      if (sessions.size > 64) sessions.delete(sessions.keys().next().value!);
      return { state: "list", entries, limited, ...(session.next ? { next: session.next } : {}) };
    } catch { return denied ? null : unreadable; }
  };
}
