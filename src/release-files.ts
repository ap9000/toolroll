import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ReleaseFilesProof } from "./release.js";

type Entry = { status: string; paths: string[] };
type Contents = Record<string, { before: string; after: string }>;
type Classifier = { releaseFilesOnly(input: { event: "pull_request"; entries: Entry[]; contents: Contents }): { only: boolean; why: string } };
type Api = (path: string) => Promise<unknown>;
type Reuse = { proveBaseChecks(input: { repo: string; base: string; required: Record<string, string> }, api: Api): Promise<{ ok: boolean }> };
type Row = Record<string, unknown>;
const sha = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const row = (value: unknown): Row => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("missing GitHub record");
  return value as Row;
};

/** A non-recursive root tree is enough: any changed subtree is already outside the release files.
 * Don't depend on GitHub's capped compare.files list or a branch that may be gone after a squash. */
async function rootFiles(api: Api, commit: string) {
  const record = row(await api(`git/commits/${commit}`)), tree = row(record.tree).sha;
  if (record.sha !== commit || !sha(tree)) throw new Error("missing commit");
  const listing = row(await api(`git/trees/${tree}`));
  if (listing.sha !== tree || listing.truncated !== false || !Array.isArray(listing.tree)) throw new Error("incomplete tree");
  const files = new Map<string, { id: string; mode: string; type: string }>();
  for (const item of listing.tree) {
    const { path, sha: id, mode, type } = row(item);
    if (typeof path !== "string" || !path || path.includes("/") || files.has(path) || !sha(id)
      || typeof mode !== "string" || typeof type !== "string") throw new Error("invalid tree entry");
    files.set(path, { id, mode, type });
  }
  return files;
}

async function jsonBlob(api: Api, id: string, path: string) {
  const blob = row(await api(`git/blobs/${id}`));
  if (blob.sha !== id || blob.encoding !== "base64" || typeof blob.content !== "string") throw new Error("missing blob");
  const bytes = Buffer.from(blob.content, "base64");
  if (bytes.length !== blob.size || createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== id) throw new Error("incomplete blob");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const value = row(JSON.parse(text));
  // Reject lossy parses (duplicate keys, rounded numbers) before the classifier compares values.
  // String escapes such as the manifest's escaped dash and insignificant whitespace are harmless.
  const canonical = text.replace(/"(?:\\.|[^"\\])*"|\s+/g, token => token.startsWith('"') ? JSON.stringify(JSON.parse(token)) : "");
  if (canonical !== JSON.stringify(value) || typeof value.version !== "string") throw new Error("ambiguous package JSON");
  if (path === "package-lock.json" && value.packages !== undefined) {
    const root = row(value.packages)[""];
    if (root !== undefined && typeof row(root).version !== "string") throw new Error("invalid root package version");
  }
  return { text, value };
}

/** Run the installed runtime's copy of the base workflow's classifier. No checkout code or local refs. */
export async function readReleaseFiles(read: Api, repo: string, pr: number, head: string, merge: string | null): Promise<ReleaseFilesProof> {
  const no = (why: string) => ({ only: false as const, why });
  const api: Api = path => read(`repos/${repo}/${path}`);
  let reading = `pull request #${pr}'s base and head`;
  try {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isSafeInteger(pr) || pr < 1 || !sha(head)
      || (merge !== null && !sha(merge))) return no(`Check ${reading} on GitHub`);
    const pull = row(await api(`pulls/${pr}`)), target = row(pull.base), source = row(pull.head);
    if (pull.number !== pr || target.ref !== "main" || row(target.repo).full_name !== repo
      || source.sha !== head || row(source.repo).full_name !== repo) return no(`Check that #${pr} targets main from ${head.slice(0, 7)} in ${repo}`);
    let from = target.sha;
    if (merge !== null) {
      if (pull.merged !== true || pull.merge_commit_sha !== merge) return no(`Check #${pr}'s merge commit on main`);
      const squash = row(await api(`git/commits/${merge}`));
      if (squash.sha !== merge || !Array.isArray(squash.parents) || squash.parents.length !== 1) return no(`Check that #${pr} was squash merged`);
      from = row(squash.parents[0]).sha;
    } else if (pull.state !== "open" || pull.merged !== false) return no(`Check that #${pr} is still open`);
    if (!sha(from)) return no(`Check #${pr}'s missing base commit on GitHub`);
    const comparison = row(await api(`compare/${from}...${head}?per_page=1`));
    const base = row(comparison.merge_base_commit).sha;
    if (row(comparison.base_commit).sha !== from || base !== from) return no(`Check #${pr}'s merge base on GitHub`);

    reading = `the full diff from ${base.slice(0, 7)} to ${head.slice(0, 7)}`;
    const [before, after] = await Promise.all([rootFiles(api, base), rootFiles(api, head)]);
    const entries: Entry[] = [], contents: Contents = {};
    let changed = false;
    for (const path of new Set([...before.keys(), ...after.keys()])) {
      const a = before.get(path), b = after.get(path);
      if (a && b && a.id === b.id && a.mode === b.mode && a.type === b.type) continue;
      if (!a || !b || a.type !== "blob" || b.type !== "blob" || a.mode !== "100644" || b.mode !== a.mode) {
        return no("Run the Mac jobs. The change goes beyond editing regular files in place");
      }
      entries.push({ status: "M", paths: [path] });
      if (path === "package.json" || path === "package-lock.json") {
        reading = `${path} in ${base.slice(0, 7)} and ${head.slice(0, 7)}`;
        const [left, right] = await Promise.all([jsonBlob(api, a.id, path), jsonBlob(api, b.id, path)]);
        contents[path] = { before: left.text, after: right.text };
        if (!isDeepStrictEqual(left.value, right.value)) changed = true;
      }
    }
    reading = "the installed version-only classifier";
    const scope = await import(new URL("../scripts/ci-scope.mjs", import.meta.url).href) as Classifier;
    const result = scope.releaseFilesOnly({ event: "pull_request", entries, contents });
    if (result.only !== true) return no(`Run the Mac jobs. ${result.why.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 160)}`);
    // The classifier ruled out every other field. Require a real change too: docs or reformatting alone don't count.
    if (!changed) return no("Run the Mac jobs. No package version changed");
    reading = "the Mac check on the base commit";
    const reuse = await import(new URL("../scripts/ci-reuse.mjs", import.meta.url).href) as Reuse;
    const check = "node 24 · macos-latest";
    const proof = await reuse.proveBaseChecks({ repo, base, required: { [check]: ".github/workflows/ci.yml" } }, read);
    if (!proof.ok) return no(`Run the Mac jobs. ${base.slice(0, 7)} hasn't passed ${check}`);
    return { only: true, pr, base, head };
  } catch {
    return no(`Couldn't read ${reading}. Check GitHub access and the Toolroll installation, then retry`);
  }
}
