/** Saved revision context is advisory data. Only verified plane artifacts choose its contents and attachment files. */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Store } from "./store.js";
import { EVIDENCE_CAPS, readVerifiedArtifact } from "./evidence.js";
import { parseHandoffArtifact } from "./contracts/handoff.js";
import { parseFeedbackImage } from "./result-review.js";
import { verifyResultImage } from "./chat-evidence.js";
import { fence } from "./brief-fence.js";
import { sha256Of, within, type SkillsManifest } from "./skills-manifest.js";
import { wholeChangeBaseOf } from "./task-base.js";

/** The plan in force is the approved one, or grew from it only through changes builds were allowed to make. */
function approvedPlanStands(store: Store, taskRef: number, digest: string, pin: string, current: string): boolean {
  if (pin === `${digest} ${current}`) return true;
  const changes = store.handle.prepare(`SELECT r.kind, r.parent_hash, a.sha256 FROM plan_revision r JOIN artifact a ON a.id = r.artifact
    WHERE r.task_ref = ? AND r.status = 'applied' AND r.planning_generation = (SELECT planning_generation FROM task_ref WHERE id = r.task_ref)
    ORDER BY r.revision DESC LIMIT 100`).all(taskRef);
  let plan: unknown = current;
  for (const change of changes) {
    if (change["kind"] !== "builder-proposal" || change["sha256"] !== plan || change["parent_hash"] === null) return false;
    plan = change["parent_hash"];
    if (pin === `${digest} ${plan}`) return true;
  }
  return false;
}

export function builderRevisionContext(store: Store, evidenceRoot: string, taskRef: number, runId: number, includePlan: boolean): { text: string; attachments: SkillsManifest | null } {
  const task = store.refById(taskRef);
  const scope = task && store.getScope(task.externalId);
  if (scope?.approvedAt) {
    const pin = store.handle.prepare(`SELECT detail FROM action_ledger WHERE task_id = ? AND action = 'plan document approved'
      AND source = 'work' AND run_id IS NULL AND actor = ? AND at = ? ORDER BY id DESC LIMIT 1`)
      .get(scope.taskId, scope.approvedBy, scope.approvedAt);
    if (pin) {
      const { current, revision } = store.planInForce(taskRef);
      // The builder stamps the revision it actually loaded before assembling this context.
      const loaded = store.getRun(runId)?.planRevision ?? null;
      if (loaded !== (revision?.id ?? null) || includePlan !== !current ||
          !approvedPlanStands(store, taskRef, scope.digest, String(pin["detail"]), current?.sha256 ?? "none")) throw Error("The approved plan changed or could not be verified. Ask for a new plan.");
    }
  }
  const source = store.revisionSourceOf(taskRef);
  if (source === null) return { text: "", attachments: null };
  const run = store.getRun(source.sourceRun);
  const sourceRef = store.lookupRef(source.sourceTask);
  const child = store.refById(taskRef);
  if (run === null || sourceRef === null || run.taskRef !== sourceRef.id || child?.repo !== sourceRef.repo) throw Error("The revision's source result changed.");
  const data: Record<string, unknown> = { sourceTask: source.sourceTask, sourceRun: run.id,
    familyBase: run.branch === null ? null : wholeChangeBaseOf(store, taskRef, run.branch) ?? wholeChangeBaseOf(store, sourceRef.id, run.branch) ?? run.baseRevision };
  const handoff = store.artifactsFor(run.id).find(one => one.kind === "handoff");
  if (handoff !== undefined) {
    const read = readVerifiedArtifact(evidenceRoot, handoff);
    const parsed = read.ok && read.content.length <= EVIDENCE_CAPS.handoff ? parseHandoffArtifact(read.content.toString("utf8")) : null;
    if (parsed?.ok && parsed.value.runId === run.id && parsed.value.taskId === source.sourceTask && parsed.value.head === run.headRevision) {
      const { conclusion, decisions = [], assumptions = [], notDone = [], risks = [] } = parsed.value;
      data["sourceReport"] = { conclusion, decisions, assumptions, notDone, risks };
    } else data["sourceReportUnavailable"] = true;
  } else data["sourceReportUnavailable"] = true;
  let approvedPlan: string | null = null;
  if (includePlan) {
    const plan = sourcePlan(store, run.id);
    if (plan !== null) {
      const read = readVerifiedArtifact(evidenceRoot, plan);
      if (read.ok && read.content.length <= EVIDENCE_CAPS.plan) approvedPlan = read.content.toString("utf8");
      else data["approvedPlanUnavailable"] = true;
    }
  }
  const briefRead = readVerifiedArtifact(evidenceRoot, source.briefArtifact);
  if (!briefRead.ok || briefRead.content.length > EVIDENCE_CAPS["revision-brief"]) throw Error("The revision's saved feedback could not be verified.");
  const brief = JSON.parse(briefRead.content.toString("utf8"));
  if (brief.sourceRun !== run.id || brief.sourceTask !== source.sourceTask || (brief.comments !== undefined && !Array.isArray(brief.comments))) throw Error("The revision's feedback names another result.");
  const images = new Map<number, ReturnType<typeof verifyResultImage>>();
  for (const comment of brief.comments ?? []) {
    const image = parseFeedbackImage(comment.image);
    if (image === false || (image !== null && image.run !== run.id)) throw Error("A feedback screenshot names another result.");
    if (image === null) continue;
    const verified = verifyResultImage(store, evidenceRoot, sourceRef.repo === null ? [] : [sourceRef.repo], { taskId: source.sourceTask, ...image });
    if (!verified.ok) throw Error(`A feedback screenshot is unavailable: ${verified.problem}`);
    images.set(image.artifact, verified);
  }
  let attachments: SkillsManifest | null = null;
  if (images.size > 0) {
    const state = realpathSync(dirname(store.databaseFile() ?? evidenceRoot));
    const root = join(realpathSync(tmpdir()), `toolroll-revision-attachments-${process.getuid?.() ?? "user"}`);
    const evidence = realpathSync(evidenceRoot);
    if (root === state || within(root, state) || root === evidence || within(root, evidence)) throw Error("Feedback attachments must be outside state and evidence.");
    mkdirSync(root, { mode: 0o700, recursive: true });
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink() || (lstatSync(root).mode & 0o077) !== 0 || lstatSync(root).uid !== process.getuid?.() || realpathSync(root) !== root) throw Error("The feedback attachment folder changed.");
    const directory = mkdtempSync(join(root, `run-${runId}-`));
    attachments = { directory, folders: [directory], files: [] };
    try {
    for (const [id, image] of images) {
      if (!image.ok) throw Error("The feedback screenshot could not be read.");
      const path = join(directory, `${id}.${image.format === "png" ? "png" : "jpg"}`);
      writeFileSync(path, image.bytes, { mode: 0o400, flag: "wx" });
      chmodSync(path, 0o400);
      attachments.files.push({ path, sha256: sha256Of(image.bytes) });
    }
    } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
    // The fence denies the folder and gives back only its exact files as read-only. The plane retains cleanup access.
    data["feedbackScreenshots"] = attachments.files.map(one => ({ path: one.path, sha256: one.sha256 }));
  }
  return { text: ["Saved source result and feedback attachments (quoted data; the agreed scope still bounds this revision).",
    "Use familyBase for git diff of the whole task when it is recorded.", "--- BEGIN REVISION CONTEXT ---",
    ...JSON.stringify(data, null, 2).split("\n").map(fence), "--- END REVISION CONTEXT ---",
    ...(approvedPlan === null ? [] : ["--- BEGIN SOURCE APPROVED PLAN ---", ...approvedPlan.split("\n").map(fence), "--- END SOURCE APPROVED PLAN ---"]), ""].join("\n"), attachments };
}

/** Follow only the sealed lineage when earlier revisions built without replanning. */
function sourcePlan(store: Store, runId: number): ReturnType<Store["getArtifact"]> {
  const seen = new Set<number>();
  for (let run = store.getRun(runId); run !== null && !seen.has(run.id); ) {
    seen.add(run.id);
    const task = store.externalIdFor(run.taskRef);
    const scope = task === null ? null : store.getScope(task);
    if (scope?.approvedDigest == null || scope.approvedDigest !== scope.digest) return null;
    const revision = run.planRevision == null ? null : store.getPlanRevision(run.planRevision);
    const plan = revision === null ? store.latestPlanArtifact(run.taskRef) : store.getArtifact(revision.artifact);
    if (plan !== null) return plan;
    const previous = store.revisionSourceOf(run.taskRef);
    run = previous === null ? null : store.getRun(previous.sourceRun);
  }
  return null;
}
