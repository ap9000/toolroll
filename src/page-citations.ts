import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { phoneDiffPart } from "./companion/diff-parts.js";
import { pageCitations, type Citation, type PageEvidence } from "./contracts/page-citations.js";
import { readVerificationView } from "./contracts/verification-view.js";
import { patchFiles } from "./engine-reads.js";
import { pageFileStands, pageProjectId, readPage } from "./pages.js";
import { terminalDiffView } from "./result-evidence-readers.js";
import { parseReviewDiff } from "./result-projection.js";
import type { ServerRuntime } from "./server/runtime.js";
import { BUILT_IN, familyMemberSql, type Store } from "./store.js";
import { verificationEvidence } from "./verification-evidence.js";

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
  const heading = "Run " + id;
  const head = run.headRevision ? "\n" + run.headRevision : "";
  if (kind === "run") {
    const title = store.getTask(task)?.title;
    if (!title || !run.outcome) return null;
    const outcome = { built: "finished", failed: "failed", refused: "was refused", parked: "paused",
      "no-change": "finished without changes", interrupted: "was interrupted" }[run.outcome];
    const summary = (run.role === "scout" ? "Investigation " : "Build ") + outcome;
    return { title: heading, text: [title, summary, "Started " + run.startedAt, "Finished " + run.finishedAt].join("\n") + head };
  }
  if (kind === "pr") {
    const pr = store.publicationForRun(id), grant = store.publicationGrantFor(repo);
    if (!pr || !grant || pr.state !== "opened" || pr.taskRef !== run.taskRef || pr.headSha !== run.headRevision ||
        pr.githubRepo !== grant.githubRepo || pr.remote !== grant.remote ||
        !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(grant.githubRepo) ||
        !pr.prNumber || !Number.isSafeInteger(pr.prNumber) || pr.prNumber < 1) return null;
    const url = "https://github.com/" + grant.githubRepo + "/pull/" + pr.prNumber;
    return pr.prUrl === url ? { title: grant.githubRepo + " #" + pr.prNumber,
      text: [heading, pr.remoteState, pr.headSha].filter(Boolean).join("\n"), url } : null;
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
    const exit = result.ran ? "Exit code " + result.exitCode : incomplete ? "Some required checks were missing." : null;
    return { title: (command.repo.startsWith("quick:") ? "Quick checks " : "Checks ") + status,
      text: [heading, command.command, exit].filter(Boolean).join("\n") + head };
  }
  if (file === null) return null;
  const artifacts = store.artifactsFor(id).filter(a => a.kind === "terminal-diff");
  if (artifacts.length !== 1 || artifacts[0]!.captureStatus === "failed") return null;
  // Never use the result viewer's live checkout fallback. File indices belong to this sealed patch.
  const patch = terminalDiffView(artifacts, evidenceRoot)?.patch;
  if (!patch || "problem" in patch) return null;
  const source = patchFiles(patch.text)[file];
  if (!source) return null;
  const parsed = parseReviewDiff(source), one = parsed.files[0];
  if (!one) return null;
  const read = phoneDiffPart({ version: 1, task, run: id, file: { ...one, file, lineCount: null },
    linesTruncated: parsed.linesTruncated || patch.truncated }, part);
  const lines = read.file.hunks.flatMap(h => [h.header, ...h.lines.map(line =>
    (line.kind === "addition" ? "+" : line.kind === "deletion" ? "-" : " ") + line.text)]);
  return { title: one.path, text: [heading, ...one.meta, ...lines].join("\n"), parts: read.parts, shortened: read.linesTruncated };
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
        const preview = { ...item, text: item.text.slice(0, 512), shortened: true };
        return Buffer.byteLength(JSON.stringify(preview)) <= 4096 ? preview : null;
      } catch { return null; }
    });
    return scope === scopeOf() ? { items } : null;
  } catch { return null; }
}
