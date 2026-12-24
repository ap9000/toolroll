import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { phoneDiffPart } from "./companion/diff-parts.js";
import { pageCitations, type Citation, type EvidenceLine, type PageEvidence } from "./contracts/page-citations.js";
import { readVerificationView } from "./contracts/verification-view.js";
import { patchFiles, shownName, shownPatch } from "./engine-reads.js";
import { cleanLiveText } from "./live-records.js";
import { pageFileStands, pageProjectId, readPage } from "./pages.js";
import { terminalDiffView } from "./result-evidence-readers.js";
import { parseReviewDiff } from "./result-projection.js";
import type { ServerRuntime } from "./server/runtime.js";
import { BUILT_IN, familyMemberSql, type Store } from "./store.js";
import { verificationEvidence } from "./verification-evidence.js";

/** Whether a saved file diff may hold a private key, in any armor, or the note its first line was already replaced with:
 * the rest of the block then has nothing left that marks it, so no line of that file is shown. A change inside a block
 * shows neither end of it, so a line that is only key text counts too, quoted, commented or joined to the next with +.
 * Read line by line with bounded patterns: a very long line costs no more than its length. */
const KEY_MARK = /(?:BEGIN|END) [A-Z0-9 ]{0,40}PRIVATE KEY|PuTTY-User-Key-File|Private-Lines:|\[redacted: (?:putty-)?private-key detected/;
const holdsPrivateKey = (diff: string): boolean => diff.split("\n").some(line => {
  if (KEY_MARK.test(line)) return true;
  const run = /[A-Za-z0-9+/]{60,}/.exec(line)?.[0];
  return run !== undefined && /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run) && !/[A-Za-z0-9]/.test(line.replace(run, "").replace(/\\[rnt]/g, ""));
});

type Runtime = Pick<ServerRuntime, "store"> & Partial<Pick<ServerRuntime, "runVisible" | "evidenceRoot">>;
type Request = { evidence: string; digest: string };

// A batch names ordinals in this exact Page. Only a single open can request a detail part.
export function citationRequest(fields: Record<string, unknown>): fields is Record<string, unknown> & Request {
  const { evidence, digest } = fields;
  if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || typeof evidence !== "string") return false;
  if (evidence === "capabilities") return true;
  if (evidence.length > 94 || !/^[a-f0-9]{64}\.(?:[1-3]?[0-9])(?::(?:0|[1-9][0-9]{0,3})|(?:,[1-3]?[0-9]){0,9})$/.test(evidence)) return false;
  const indices = evidence.slice(65).split(",");
  return new Set(indices).size === indices.length;
}

// The same ancestry proof as Store.taskFamilyOf, but a point read needs no siblings or list of prior runs.
function admittedTask(store: Store, project: string, run: number) {
  const ref = store.handle.prepare(`SELECT t.external_id FROM run r CROSS JOIN task_ref t
    WHERE r.id=? AND t.id=r.task_ref AND t.backend=? AND t.repo=? AND r.finished_at IS NOT NULL
    AND r.role IN ('builder','scout')`).get(run, BUILT_IN, project);
  if (!ref) return null;
  const point = store.handle.prepare(familyMemberSql([project]));
  let id = String(ref.external_id);
  for (let depth = 0; depth < 64; depth++) {
    const row = point.get(BUILT_IN, id, 0, 0, project);
    if (!row) break;
    if (row.revision_of === null) return String(ref.external_id);
    if (row.parent_ref === null || row.source_ref !== row.parent_ref) break;
    id = String(row.revision_of);
  }
  return null;
}

function resolve(runtime: Runtime, repo: string, citation: Citation, part: number): PageEvidence | null {
  const { store, evidenceRoot } = runtime;
  const { run: id, kind, file } = citation;
  const task = admittedTask(store, repo, id);
  if (!task || (part && file === null)) return null;
  const run = store.getRun(id);
  if (!run || !runtime.runVisible?.(run)) return null;
  const revision = run.headRevision && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(run.headRevision) ? { commit: run.headRevision.slice(0, 7) } : {};
  if (kind === "run") {
    const title = store.getTask(task)?.title;
    if (!title || !run.outcome || !run.finishedAt) return null;
    const finishedAt = Date.parse(run.finishedAt), started = Date.parse(run.startedAt);
    if (!Number.isFinite(finishedAt) || !Number.isFinite(started)) return null;
    const outcome = { built: "finished", failed: "failed", refused: "was refused", parked: "paused",
      "no-change": "finished without changes", interrupted: "was interrupted" }[run.outcome];
    const status = (run.role === "scout" ? "Investigation " : "Build ") + outcome;
    return { kind, title: cleanLiveText(title), task, status, finishedAt,
      durationSeconds: Math.max(0, Math.round((finishedAt - started) / 1000)), ...revision };
  }
  if (kind === "pr") {
    const pr = store.publicationForRun(id), grant = store.publicationGrantFor(repo);
    if (!pr || !grant || pr.state !== "opened" || pr.taskRef !== run.taskRef || pr.headSha !== run.headRevision ||
        pr.githubRepo !== grant.githubRepo || pr.remote !== grant.remote ||
        !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(grant.githubRepo) ||
        !pr.prNumber || !Number.isSafeInteger(pr.prNumber) || pr.prNumber < 1) return null;
    const url = "https://github.com/" + grant.githubRepo + "/pull/" + pr.prNumber;
    const status = pr.remoteState === "MERGED" ? "Merged" : pr.remoteState === "CLOSED" ? "Closed" : "Open";
    return pr.prUrl === url ? { kind, title: cleanLiveText(grant.githubRepo) + " #" + pr.prNumber, status, url, ...revision } : null;
  }
  // Bound the artifact set before calling readers that consume all artifacts of one run.
  if (!evidenceRoot || store.handle.prepare("SELECT id FROM artifact WHERE run=? LIMIT 1 OFFSET 256").get(id)) return null;
  if (kind === "check") {
    const proof = verificationEvidence(store, evidenceRoot, id);
    if (!proof.ok || !proof.bytes) return null;
    const receipt = readVerificationView(proof.bytes);
    if (!receipt.ok || receipt.value.run !== id) return null;
    const { command, result } = receipt.value;
    if (!result.configured) return null;
    const incomplete = !result.ran && result.failure === "coverage-incomplete";
    const status = result.ran ? result.exitCode === 0 ? "passed" : "failed" : incomplete ? "failed" : "didn’t finish";
    return { kind, title: (command.repo.startsWith("quick:") ? "Quick checks " : "Checks ") + status,
      command: cleanLiveText(command.command), ...revision,
      ...(result.ran && result.exitCode !== 0 ? { exitCode: result.exitCode } : {}),
      ...(incomplete ? { status: "Some required checks were missing." } : {}) };
  }
  if (kind !== "file" || file === null) return null;
  const artifacts = store.artifactsFor(id).filter(a => a.kind === "terminal-diff");
  if (artifacts.length !== 1 || artifacts[0]!.captureStatus === "failed") return null;
  // Never use the result viewer's live checkout fallback. File indices belong to this sealed patch.
  const patch = terminalDiffView(artifacts, evidenceRoot)?.patch;
  if (!patch || "problem" in patch) return null;
  const files = patchFiles(patch.text);
  let source = files[file];
  // A diff saved up to its size limit ends anywhere, even inside a key: its last line is never whole enough to judge.
  if (source && patch.truncated && file === files.length - 1) source = source.slice(0, Math.max(0, source.lastIndexOf("\n")));
  if (!source) return null;
  if (holdsPrivateKey(source)) {
    if (part) return null;
    const named = parseReviewDiff(source.slice(0, source.search(/^@@ /m) >>> 0)).files[0];
    return { kind, title: shownName(named?.path ?? "File"), parts: 1, ...revision,
      lines: [{ kind: "fold", text: "Hidden, because this file may hold a private key." }] };
  }
  const parsed = parseReviewDiff(shownPatch(source)), one = parsed.files[0];
  if (!one) return null;
  const read = phoneDiffPart({ version: 1, task, run: id, file: { ...one, file, lineCount: null },
    linesTruncated: parsed.linesTruncated || patch.truncated }, part);
  const lines: EvidenceLine[] = [];
  for (const hunk of read.file.hunks) {
    lines.push({ kind: "fold", text: hunk.header.slice(0, hunk.header.indexOf("@@", 2) + 2) });
    for (const line of hunk.lines) {
      if (line.kind === "meta") continue;
      lines.push({ kind: line.kind === "addition" ? "added" : line.kind === "deletion" ? "removed" : "same", text: line.text });
    }
  }
  return { kind, title: shownName(one.path), lines, parts: read.parts, shortened: read.linesTruncated, ...revision };
}

// No promises, cross-request data cache or transaction. Recheck the reader and the physical Page at both boundaries.
export function readCitations(runtime: Runtime, repo: string, slug: string, project: string, reader: string,
  request: Request, check: () => void) {
  if (!citationRequest(request)) return null;
  const { digest, evidence } = request;
  const scopeOf = () => {
    check();
    const folder = lstatSync(repo);
    if (pageProjectId(repo) !== project || !pageFileStands(repo, slug, digest)) throw Error();
    return createHash("sha256").update(JSON.stringify([reader, project, folder.dev, folder.ino, slug, digest])).digest("hex");
  };
  try {
    const scope = scopeOf();
    if (evidence === "capabilities") return { scope };
    const page = readPage(repo, slug);
    if (!page.ok || page.page.digest !== digest) return null;
    const refs = pageCitations(page.page.body);
    const items = evidence.slice(65).split(",").map(key => {
      const [ordinal, part] = key.split(":");
      const ref = refs[Number(ordinal)];
      if (!ref || !evidence.startsWith(scope + ".")) return null;
      try {
        const item = resolve(runtime, repo, ref, Number(part ?? 0));
        if (!item) return null;
        const bytes = Buffer.byteLength(JSON.stringify(item));
        if (bytes <= 4096 || (part !== undefined && bytes <= 512 * 1024)) return item;
        const preview = { ...item, title: item.title.slice(0, 512), shortened: true,
          ...(item.kind === "file" ? { lines: item.lines.slice(0, 5).map(line => ({ ...line, text: line.text.slice(0, 120) })) } : {}),
          ...(item.kind === "check" ? { command: item.command.slice(0, 512) } : {}) };
        return Buffer.byteLength(JSON.stringify(preview)) <= 4096 ? preview : null;
      } catch { return null; }
    });
    return scope === scopeOf() ? { items } : null;
  } catch { return null; }
}
