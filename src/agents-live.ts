/**
 * The Agents view's Live grid (docs/plans/agents-view.md §1, §2.5): which agents are running now (every role) and
 * which ended in the last ten minutes, with the facts a tile shows. Store facts only — it verifies nothing, grants
 * nothing, and reads no live file; visibility is proved by the caller's `canSee` for each run.
 */
import { closeSync, readSync } from "node:fs";
import { ACTIVITY_WORDS } from "./activity-line.js";
import { attemptKeyOf, agentNowForRun, openAgentQuestions } from "./agent-board.js";
import { relayChainForTask, taskCoordinatorOf } from "./agent-handoff.js";
import { openLiveTrusted } from "./live-open.js";
import { agentsLiveRuns, type AgentsLiveRun, type Store } from "./store.js";
import { wasInterrupted } from "./run-ending.js";

/** An ended agent stays on the grid this long, then leaves (it remains on the List). */
const LIVE_ENDED_KEEP_MS = 10 * 60_000;
/** Bounded tail window read from `<runId>.sub.jsonl` when counting helpers for a tile. */
const SUB_COUNT_SCAN_BYTES = 128 * 1024;

type AgentLiveState = "working" | "needs-you" | "done" | "failed" | "stopped" | "parked";

export type AgentLiveTile = {
  runId: number;
  role: AgentsLiveRun["role"];
  taskId: string;
  title: string;
  project: string | null;
  agent: string;
  model: string | null;
  startedAt: string;
  endedAt: string | null;
  state: AgentLiveState;
  /** Why it needs you: it has been quiet (the board's Stuck rule) or it asked a question. */
  why: "quiet" | "question" | null;
  /** Since when it has been quiet, when that is why. */
  quietSince: string | null;
  /** Its output is on this computer (another runner's can't be read here). */
  local: boolean;
  /** A repair's build: the tile it nests under. */
  parentRun: number | null;
  /** The task's own page, for a task this console keeps (an outside tracker's task has none here). */
  taskHref: string | null;
  /** Latest concise activity / status / open tool 1-liner for Quick Peek. */
  now?: string | null;
  /** Distinct subagent helper streams seen in this run's `.sub.jsonl` (when local). */
  subagentCount?: number;
  /** Changed file count observed in the worktree (`agent_now.diff_files`). */
  changedFiles?: number;
  /** Active Lead/coordinator provider orchestrating this task, when configured. */
  coordinator?: string | null;
  /** Ordered agent relay hops on this task (e.g. ["claude", "codex"]). */
  relayChain?: string[];
};

const stateOf = (run: Pick<AgentsLiveRun, "outcome" | "reason">): AgentLiveState =>
  run.outcome === null ? "working" : run.outcome === "built" || run.outcome === "no-change" ? "done" : run.outcome === "parked" ? "parked" : wasInterrupted(run) ? "stopped" : "failed";

/** Count distinct subagent stream ids (`s`) in `<runId>.sub.jsonl` via the checked opener, bounded to a tail window. */
function subagentCountOf(evidenceRoot: string, runId: number): number {
  const opened = openLiveTrusted(evidenceRoot, `${runId}.sub.jsonl`);
  if (typeof opened === "string") return 0;
  try {
    if (opened.size <= 0) return 0;
    const len = Math.min(opened.size, SUB_COUNT_SCAN_BYTES);
    const start = Math.max(0, opened.size - len);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(opened.fd, buf, got, len - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    const text = buf.subarray(0, got).toString("utf8");
    const lines = start > 0 ? text.split("\n").slice(1) : text.split("\n");
    const seen = new Set<number>();
    for (const line of lines) {
      if (line.trim() === "") continue;
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const k = parsed["k"];
      if (k === "child" && typeof parsed["s"] === "number" && Number.isInteger(parsed["s"])) {
        seen.add(parsed["s"]);
      } else if (k === "ckpt" && Array.isArray(parsed["streams"])) {
        for (const stream of parsed["streams"]) {
          if (stream !== null && typeof stream === "object" && typeof (stream as Record<string, unknown>)["s"] === "number") {
            seen.add(Number((stream as Record<string, unknown>)["s"]));
          }
        }
      }
    }
    return seen.size;
  } catch {
    return 0;
  } finally {
    closeSync(opened.fd);
  }
}

/** The grid's tiles for one viewer: `canSee` is the caller's proof (ceiling and account access) for each run. */
export function agentsLiveOf(
  store: Store,
  now: Date,
  viewer: { canSee: (run: AgentsLiveRun) => boolean; localRunner: string | undefined; evidenceRoot?: string },
): AgentLiveTile[] {
  const tiles: AgentLiveTile[] = [];
  for (const run of agentsLiveRuns(store, new Date(now.getTime() - LIVE_ENDED_KEEP_MS))) {
    if (!viewer.canSee(run)) continue;
    let state = stateOf(run);
    let why: AgentLiveTile["why"] = null, quietSince: string | null = null;
    let nowLine: string | null = null;
    let changedFiles: number | undefined;
    try {
      const key = attemptKeyOf(store, run.id);
      const facts = key === null ? null : agentNowForRun(store, run.id, key);
      if (facts !== null && facts.diffFiles !== null) changedFiles = facts.diffFiles;
      if (state === "working") {
        if (run.role === "builder" && openAgentQuestions(store, run.taskRef).length > 0) why = "question";
        else if (facts !== null && facts.stuckAt !== null) { why = "quiet"; quietSince = facts.stuckAt; }
        if (why !== null) state = "needs-you";
      }
      if (facts?.saidNote != null && facts.saidNote.trim() !== "") {
        nowLine = facts.saidNote.trim();
      } else if (state === "working" || state === "needs-you") {
        if (facts?.toolKind === "command") nowLine = "Running a command";
        else if (facts?.toolKind === "tool") nowLine = "Using a tool";
        else {
          const act = store.runActivity(run.id);
          if (act.kind !== null) nowLine = ACTIVITY_WORDS[act.kind] ?? null;
          else if (act.progressAt !== null) nowLine = ACTIVITY_WORDS["progress"] ?? "Reported progress";
          else if (facts?.said === "blocked") nowLine = "Blocked";
          else if (facts?.said === "working") nowLine = "Working";
        }
      }
    } catch { /* display state: no word yet */ }
    const local = viewer.localRunner !== undefined && run.runner === viewer.localRunner;
    const subagentCount = local && viewer.evidenceRoot !== undefined ? subagentCountOf(viewer.evidenceRoot, run.id) : undefined;
    const coordinator = taskCoordinatorOf(store, run.taskId);
    const relayChain = relayChainForTask(store, run.taskId);
    tiles.push({
      runId: run.id, role: run.role, taskId: run.taskId, title: run.title, project: run.repo, agent: run.provider, model: run.model,
      startedAt: run.startedAt, endedAt: run.finishedAt, state, why, quietSince,
      local,
      parentRun: run.role === "repair" ? run.parentRun : null,
      taskHref: run.builtIn ? `/t/${encodeURIComponent(run.taskId)}` : null,
      now: nowLine,
      ...(subagentCount !== undefined && subagentCount > 0 ? { subagentCount } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      ...(coordinator !== null ? { coordinator } : {}),
      ...(relayChain.length > 0 ? { relayChain } : {}),
    });
  }
  return tiles;
}
