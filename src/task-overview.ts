import { basename } from "node:path";
import { assignmentOf } from "./assignment.js";
import { cleanSourcePathsFromNumstat, isTransientDiffBloat } from "./evidence.js";
import { liveWindowRecords, readLiveWindow } from "./live.js";
import type { LiveActivityKind, LiveChecklistItem, LiveRecord } from "./live-records.js";
import { countIcloudDatalessGitObjects, getPreRunPhase } from "./pre-run-phase.js";
import { structuredHandoffView, terminalDiffView } from "./result-evidence-readers.js";
import { approvalOf } from "./scope.js";
import type { Run, Store } from "./store.js";
import { viewedGitSync } from "./teardown-git.js";
import type { WorkSummaryAccess } from "./work-summary.js";

export type OverviewNextStepKind =
  | "diff"
  | "terminal"
  | "send-back"
  | "ask-lead"
  | "accept"
  | "settings-agents"
  | "retry";

export interface OverviewNowDoing {
  readonly phase: string;
  readonly label: string;
  readonly detail: string | null;
  readonly agent: string | null;
  readonly model: string | null;
  readonly startedAt: string | null;
  readonly elapsedSec: number | null;
  readonly filesEdited: number;
  readonly activeStep: string | null;
}

export interface OverviewChecklist {
  readonly done: number;
  readonly total: number;
  readonly items: readonly LiveChecklistItem[];
}

export interface OverviewSummary {
  readonly headline: string;
  readonly shippedBullets: readonly string[];
  readonly verificationLine: string | null;
  readonly sourceFilesCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly hiddenBloatCount: number;
}

export interface OverviewSnag {
  readonly kind: "browser" | "auth" | "git" | "checks" | "requirement" | "other";
  readonly title: string;
  readonly detail: string;
  readonly rawRequirement: string | null;
}

export interface OverviewNextStep {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly kind: OverviewNextStepKind;
  readonly primary: boolean;
  readonly prefill: string | null;
}

export interface TaskOverview {
  readonly version: 1;
  readonly taskId: string;
  readonly title: string;
  readonly project: string | null;
  readonly state: string;
  readonly runId: number | null;
  readonly nowDoing: OverviewNowDoing | null;
  readonly checklist: OverviewChecklist | null;
  readonly summary: OverviewSummary | null;
  readonly snags: readonly OverviewSnag[];
  readonly nextSteps: readonly OverviewNextStep[];
}

const VALID_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function verbOf(kind: LiveActivityKind): string {
  switch (kind) {
    case "edit": return "Editing";
    case "command": return "Running";
    case "read": return "Reading";
    case "search": return "Searching";
    case "lookup": return "Looking up";
    case "plan": return "Planning";
    case "delegate": return "Delegating";
    case "tool": return "Using tool";
    default: return "Working";
  }
}

function phaseLabelOf(phase: string | null | undefined, role: string): string {
  switch (phase) {
    case "capturing-evidence": return "Saving diff & artifacts";
    case "verifying-proof": return "Checking requirements";
    case "committing": return "Committing changes";
    case "running-checks": return "Running verification checks";
    default:
      return role === "planner" ? "Planning" : role === "reviewer" ? "Reviewing" : "Building";
  }
}

function summarizeLiveRecords(records: readonly LiveRecord[]): {
  activeStep: string | null;
  filesEdited: number;
  checklist: LiveChecklistItem[];
} {
  const open = new Map<string, { kind: LiveActivityKind; target?: string }>();
  const editedFiles = new Set<string>();
  let checklist: LiveChecklistItem[] = [];
  let lastStepText: string | null = null;

  for (const rec of records) {
    if (rec.k === "step") {
      if (rec.kind === "edit" && rec.target) editedFiles.add(rec.target);
      if (rec.checklist && rec.checklist.length > 0) checklist = rec.checklist;
      const label = rec.target ? `${verbOf(rec.kind)} ${rec.target}` : `${verbOf(rec.kind)}…`;
      lastStepText = label;
      if (rec.once !== true) {
        open.set(rec.id, { kind: rec.kind, ...(rec.target ? { target: rec.target } : {}) });
      }
    } else if (rec.k === "done") {
      open.delete(rec.id);
    }
  }

  let activeStep: string | null = null;
  const openList = [...open.values()];
  if (openList.length > 0) {
    const latest = openList[openList.length - 1]!;
    activeStep = latest.target ? `${verbOf(latest.kind)} ${latest.target}` : `${verbOf(latest.kind)}…`;
  } else if (lastStepText !== null) {
    activeStep = lastStepText;
  }

  return { activeStep, filesEdited: editedFiles.size, checklist };
}

function classifySnag(raw: string, rawReq: string | null = null): OverviewSnag {
  const lower = raw.toLowerCase();
  if (/chrome|playwright|vite|eperm|listen|socket|browser|screenshot|playthrough/.test(lower)) {
    return {
      kind: "browser",
      title: "Browser preview & screenshots blocked in sandbox",
      detail: raw,
      rawRequirement: rawReq,
    };
  }
  if (/gemini|api key|authentication|auth|sign[- ]?in|credentials?|oauth/.test(lower)) {
    return {
      kind: "auth",
      title: "External CLI / API key wasn't available to the worker",
      detail: raw,
      rawRequirement: rawReq,
    };
  }
  if (/dataless|icloud|worktree|git /.test(lower)) {
    return {
      kind: "git",
      title: "Git checkout / worktree snag",
      detail: raw,
      rawRequirement: rawReq,
    };
  }
  if (/check|test|typecheck|build failed|lint/.test(lower)) {
    return {
      kind: "checks",
      title: "Verification check needs attention",
      detail: raw,
      rawRequirement: rawReq,
    };
  }
  return {
    kind: rawReq ? "requirement" : "other",
    title: rawReq ? `Unmet requirement: ${rawReq}` : "Build hit a snag",
    detail: raw,
    rawRequirement: rawReq,
  };
}

function diffMetricsOf(
  store: Store,
  run: Run | null,
  evidenceRoot: string,
): { sourceFilesCount: number; additions: number; deletions: number; hiddenBloatCount: number } {
  if (run === null) return { sourceFilesCount: 0, additions: 0, deletions: 0, hiddenBloatCount: 0 };
  const view = terminalDiffView(store.artifactsFor(run.id), evidenceRoot);
  const stat = view?.stat;
  const repo = store.refById(run.taskRef)?.repo ?? null;

  // When diff-stat was truncated (e.g. >400 temp/cache files), compute clean source metrics via fast numstat.
  if (
    stat !== null
    && stat !== undefined
    && !("problem" in stat)
    && stat.filesTruncated
    && repo !== null
    && run.baseRevision !== null
    && run.headRevision !== null
    && VALID_SHA.test(run.baseRevision)
    && VALID_SHA.test(run.headRevision)
  ) {
    try {
      const ns = viewedGitSync(
        repo,
        ["--no-replace-objects", "diff", "--numstat", "-z", run.baseRevision, run.headRevision],
        { timeoutMs: 5_000, maxBuffer: 4 * 1024 * 1024, binding: { repo } },
      );
      if (ns.status === 0 && typeof ns.stdout === "string") {
        const cleanPaths = new Set(cleanSourcePathsFromNumstat(ns.stdout, 500));
        let sourceFilesCount = 0;
        let additions = 0;
        let deletions = 0;
        let hiddenBloatCount = 0;
        const parts = ns.stdout.split("\0");
        for (let i = 0; i < parts.length; i++) {
          const entry = parts[i];
          if (!entry) continue;
          const t1 = entry.indexOf("\t");
          if (t1 < 0) continue;
          const t2 = entry.indexOf("\t", t1 + 1);
          if (t2 < 0) continue;
          const a = entry.slice(0, t1);
          const d = entry.slice(t1 + 1, t2);
          let path = entry.slice(t2 + 1);
          if (path === "" && i + 2 < parts.length) {
            path = parts[i + 2] ?? "";
            i += 2;
          }
          if (!path) continue;
          if (isTransientDiffBloat(path)) {
            hiddenBloatCount++;
            continue;
          }
          if (cleanPaths.has(path) && !path.startsWith("evidence/")) {
            sourceFilesCount++;
            additions += Number.parseInt(a, 10) || 0;
            deletions += Number.parseInt(d, 10) || 0;
          }
        }
        return { sourceFilesCount, additions, deletions, hiddenBloatCount };
      }
    } catch { /* fall through to stored stat */ }
  }

  if (stat !== null && stat !== undefined && !("problem" in stat)) {
    let sourceFilesCount = 0;
    let additions = 0;
    let deletions = 0;
    let hiddenBloatCount = 0;
    for (const f of stat.files) {
      if (isTransientDiffBloat(f.path)) {
        hiddenBloatCount++;
        continue;
      }
      if (!f.path.startsWith("evidence/")) {
        sourceFilesCount++;
        additions += f.additions ?? 0;
        deletions += f.deletions ?? 0;
      }
    }
    if (sourceFilesCount === 0 && stat.fileCount > 0 && hiddenBloatCount === 0) {
      return { sourceFilesCount: stat.fileCount, additions: stat.additions, deletions: stat.deletions, hiddenBloatCount: 0 };
    }
    return { sourceFilesCount, additions, deletions, hiddenBloatCount };
  }

  return { sourceFilesCount: 0, additions: 0, deletions: 0, hiddenBloatCount: 0 };
}

export function taskOverviewOf(
  store: Store,
  taskId: string,
  options: { evidenceRoot: string; now?: Date; access: WorkSummaryAccess },
): TaskOverview | null {
  const now = options.now ?? new Date();
  const task = store.getTask(taskId);
  const ref = store.lookupRef(taskId);
  if (task === null || ref === null) return null;

  const runs = store.runsFor(ref.id);
  const liveRun = runs.find(one => one.finishedAt === null) ?? null;
  const finishedBuild = runs.find(one => one.finishedAt !== null && (one.role === "builder" || one.role === "scout")) ?? null;
  const activeRun = liveRun ?? finishedBuild;
  const scope = store.getScope(taskId);
  const approved = approvalOf(scope).approved;
  const assignment = assignmentOf(store, taskId, now, options.access, options.evidenceRoot);
  const project = ref.repo ? basename(ref.repo) : null;

  // 1. Live transcript inspection (checklist + active step + edited files)
  let liveMeta = { activeStep: null as string | null, filesEdited: 0, checklist: [] as LiveChecklistItem[] };
  if (activeRun !== null) {
    try {
      const win = readLiveWindow(options.evidenceRoot, activeRun.id, 0, true);
      if (win.ok && win.text) {
        const recs = liveWindowRecords(win, true);
        liveMeta = summarizeLiveRecords(recs);
      }
    } catch { /* best effort */ }
  }

  // 2. "Now Doing" bar (live run OR pre-run claim / worktree setup)
  let nowDoing: OverviewNowDoing | null = null;
  if (liveRun !== null) {
    const startedMs = Date.parse(liveRun.startedAt);
    const elapsedSec = Number.isFinite(startedMs) ? Math.max(0, Math.floor((now.getTime() - startedMs) / 1000)) : null;
    const label = liveMeta.activeStep ?? phaseLabelOf(liveRun.phase, liveRun.role);
    nowDoing = {
      phase: liveRun.phase ?? liveRun.role,
      label,
      detail: liveMeta.activeStep ? phaseLabelOf(liveRun.phase, liveRun.role) : null,
      agent: liveRun.provider ?? null,
      model: liveRun.model ?? null,
      startedAt: liveRun.startedAt,
      elapsedSec,
      filesEdited: liveMeta.filesEdited,
      activeStep: liveMeta.activeStep,
    };
  } else if (task.state === "queued") {
    const pre = getPreRunPhase(taskId, now);
    const activeClaim = store.handle
      .prepare("SELECT acquired_at FROM claim WHERE task_ref = ? AND released_at IS NULL ORDER BY lease_generation DESC LIMIT 1")
      .get(ref.id) as { acquired_at?: string } | undefined;
    const datalessCount = (approved || activeClaim?.acquired_at || pre !== null) && ref.repo
      ? countIcloudDatalessGitObjects(ref.repo)
      : 0;
    if (datalessCount > 0) {
      nowDoing = {
        phase: "worktree-blocked",
        label: `Waiting on iCloud Drive (${datalessCount} evicted .git files)`,
        detail: "Right-click this repo in Finder → Keep Downloaded, or clone it outside ~/Documents so git worktree can check out cleanly.",
        agent: null,
        model: null,
        startedAt: pre?.at ?? activeClaim?.acquired_at ?? null,
        elapsedSec: activeClaim?.acquired_at ? Math.max(0, Math.floor((now.getTime() - Date.parse(activeClaim.acquired_at)) / 1000)) : null,
        filesEdited: 0,
        activeStep: null,
      };
    } else if (pre !== null) {
      const startedMs = Date.parse(pre.at);
      nowDoing = {
        phase: pre.phase,
        label: pre.label,
        detail: pre.detail,
        agent: null,
        model: null,
        startedAt: pre.at,
        elapsedSec: Number.isFinite(startedMs) ? Math.max(0, Math.floor((now.getTime() - startedMs) / 1000)) : null,
        filesEdited: 0,
        activeStep: null,
      };
    } else if (activeClaim?.acquired_at) {
      const startedMs = Date.parse(activeClaim.acquired_at);
      nowDoing = {
        phase: "preparing-worktree",
        label: "Preparing git worktree & starting builder…",
        detail: project ? `Setting up an isolated worktree for ${project}` : null,
        agent: null,
        model: null,
        startedAt: activeClaim.acquired_at,
        elapsedSec: Number.isFinite(startedMs) ? Math.max(0, Math.floor((now.getTime() - startedMs) / 1000)) : null,
        filesEdited: 0,
        activeStep: null,
      };
    }
  }

  const checklist: OverviewChecklist | null = liveMeta.checklist.length > 0
    ? {
        done: liveMeta.checklist.filter(one => one.status === "done").length,
        total: liveMeta.checklist.length,
        items: liveMeta.checklist,
      }
    : null;

  // 3. Completion summary + plain-English snags + contextual next steps
  const snags: OverviewSnag[] = [];
  const nextSteps: OverviewNextStep[] = [];
  let summary: OverviewSummary | null = null;

  if (nowDoing?.phase === "worktree-blocked" && nowDoing.detail) {
    snags.push({
      kind: "git",
      title: nowDoing.label,
      detail: nowDoing.detail,
      rawRequirement: null,
    });
  }

  if (finishedBuild !== null && liveRun === null) {
    const handoff = structuredHandoffView(store.artifactsFor(finishedBuild.id), options.evidenceRoot);
    const metrics = diffMetricsOf(store, finishedBuild, options.evidenceRoot);
    summary = {
      headline: handoff?.conclusion ?? (finishedBuild.outcome === "built" ? "Build finished and is ready for review." : "Build ended."),
      shippedBullets: handoff?.changes.slice(0, 4) ?? [],
      verificationLine: handoff?.verification[0] ?? null,
      sourceFilesCount: metrics.sourceFilesCount,
      additions: metrics.additions,
      deletions: metrics.deletions,
      hiddenBloatCount: metrics.hiddenBloatCount,
    };

    const notDone = handoff?.report.notDone ?? [];
    for (const item of notDone.slice(0, 4)) {
      snags.push(classifySnag(item));
    }

    // If assignment reported blockers not already covered by handoff.notDone, include them plainly.
    const blockers = assignment?.readiness?.blockers ?? [];
    if (snags.length === 0) {
      for (const b of blockers.slice(0, 3)) {
        snags.push(classifySnag(b.message));
      }
    }

    const hasBrowserSnag = snags.some(s => s.kind === "browser");
    const hasAuthSnag = snags.some(s => s.kind === "auth");
    const isReadyToReview = assignment?.state === "ready-to-check";

    if (metrics.sourceFilesCount > 0) {
      nextSteps.push({
        id: "review-diff",
        label: `Review ${metrics.sourceFilesCount} changed ${metrics.sourceFilesCount === 1 ? "file" : "files"}`,
        description: metrics.hiddenBloatCount > 0
          ? `+${metrics.additions}/−${metrics.deletions} across source files (${metrics.hiddenBloatCount} temp/cache files auto-hidden).`
          : `+${metrics.additions}/−${metrics.deletions} lines changed.`,
        kind: "diff",
        primary: snags.length === 0,
        prefill: null,
      });
    }

    if (hasBrowserSnag) {
      nextSteps.push({
        id: "preview-terminal",
        label: "Preview in your own browser",
        description: "Open the build terminal to run the dev server locally without sandbox socket limits.",
        kind: "terminal",
        primary: false,
        prefill: null,
      });
    }

    if (hasAuthSnag) {
      nextSteps.push({
        id: "fix-auth-and-rerun",
        label: "Connect API key / auth & retry",
        description: "Configure the missing CLI key in Agents settings, then send back for the artwork pass.",
        kind: "settings-agents",
        primary: false,
        prefill: null,
      });
    }

    if (metrics.hiddenBloatCount > 0 && isReadyToReview) {
      nextSteps.push({
        id: "clean-temp-send-back",
        label: "Clean temp cache files & finish",
        description: `Ask the builder to remove the ${metrics.hiddenBloatCount} temp/cache files before merging.`,
        kind: "send-back",
        primary: true,
        prefill: "Remove the temporary cache files under evidence/tmp and evidence/npm-cache from the commit while keeping the source polish changes intact.",
      });
    } else if (snags.length > 0 && isReadyToReview) {
      nextSteps.push({
        id: "send-back-guidance",
        label: "Send back with guidance",
        description: "Tell the agent how to handle the snags and run a follow-up pass.",
        kind: "send-back",
        primary: true,
        prefill: null,
      });
    }

    if (snags.length > 0) {
      nextSteps.push({
        id: "ask-lead",
        label: "Walk through snags with Lead",
        description: "Open Lead chat for a step-by-step fix plan tailored to this build.",
        kind: "ask-lead",
        primary: false,
        prefill: null,
      });
    }

    if (isReadyToReview) {
      nextSteps.push({
        id: "accept-result",
        label: snags.length > 0 ? "Accept changes as-is" : "Accept & land changes",
        description: snags.length > 0
          ? "Ship the passing code polish now and note the remaining snags."
          : "Approve this build and land its branch.",
        kind: "accept",
        primary: snags.length === 0 && metrics.sourceFilesCount === 0,
        prefill: null,
      });
    }
  } else if (task.state === "failed") {
    nextSteps.push(
      {
        id: "retry-task",
        label: "Retry build",
        description: "Queue a fresh attempt on this task.",
        kind: "retry",
        primary: true,
        prefill: null,
      },
      {
        id: "ask-lead",
        label: "Debug failure with Lead",
        description: "Ask Lead to inspect the failure and propose a fix.",
        kind: "ask-lead",
        primary: false,
        prefill: null,
      },
    );
  }

  return {
    version: 1,
    taskId: task.id,
    title: task.title,
    project,
    state: task.state,
    runId: activeRun?.id ?? null,
    nowDoing,
    checklist,
    summary,
    snags,
    nextSteps,
  };
}
