/**
 * Agent-to-Agent Handoff Engine: builds deterministic, bounded (<= 8 KB) structured
 * Handoff Packets from a task's live worktree or latest run result, persists relay
 * chains without discarding uncommitted changes, and switches the active builder/agent
 * so the next run continues on the exact same branch/worktree.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agentChoicesFor, routeOfTask } from "./agentconfig.js";
import { readVerifiedArtifact, scanForSecrets } from "./evidence.js";
import { cleanLiveText, HIDDEN_LINE, liveSecretHit } from "./live-records.js";
import { isProviderId, validModelId, type ProviderId } from "./provider.js";
import { localActNow } from "./local-owner.js";
import { localOwnerChangeAgents } from "./local-owner-acts.js";
import { wasInterrupted } from "./run-ending.js";
import { listStandingDirections } from "./standing-directions.js";
import { clearWaitingHandoffNote, holdHandoffNote, readRelayState, writeRelayState, type HandoffRelayHop } from "./handoff-relay.js";
import { verifiedAuthor, type Run, type Store, type TaskRef } from "./store.js";

/** Hard UTF-8 byte ceiling for any serialized HandoffPacket JSON payload. */
export const HANDOFF_PACKET_MAX_BYTES = 8 * 1024;
const GIT_TIMEOUT_MS = 4_000;
const GIT_MAX_BUFFER = 512 * 1024;
const MAX_RELAY_HISTORY = 24;

type HandoffCheckStatus = "passed" | "failed" | "running" | "none";

type HandoffCheckSummary = {
  status: HandoffCheckStatus;
  command: string | null;
  summary: string | null;
};

export type HandoffPacket = {
  version: 1;
  fromAgent: string;
  toAgent: string;
  toModel: string | null;
  branch: string | null;
  headSha: string | null;
  goal: string;
  standingDirections: string[];
  changedFiles: string[];
  diffStat: string;
  diffExcerpt: string;
  checkSummary: HandoffCheckSummary;
  priorSummary: string;
  note: string;
  relayChain: string[];
};

export type HandoffPacketInput = {
  fromAgent: string;
  toAgent: string;
  toModel?: string | null;
  branch?: string | null;
  headSha?: string | null;
  goal?: string | null;
  standingDirections?: readonly string[];
  changedFiles?: readonly string[];
  diffStat?: string | null;
  diffExcerpt?: string | null;
  checkSummary?: Partial<HandoffCheckSummary> | null;
  priorSummary?: string | null;
  note?: string | null;
  relayChain?: readonly string[];
};

export type HandoffPacketSummary = {
  bytes: number;
  changedFilesCount: number;
  changedFiles: string[];
  insertions: number;
  deletions: number;
  branch: string | null;
  headSha: string | null;
  checkStatus: HandoffCheckStatus;
  standingDirectionsCount: number;
  relayChain: string[];
};

export type TaskHandoffPreview = {
  taskId: string;
  title: string;
  repo: string | null;
  currentAgent: string;
  currentModel: string | null;
  coordinator: string | null;
  branch: string | null;
  headSha: string | null;
  worktreeActive: boolean;
  changedFiles: string[];
  changedFilesCount: number;
  insertions: number;
  deletions: number;
  diffStat: string;
  checkStatus: HandoffCheckStatus;
  checkSummary: HandoffCheckSummary;
  standingDirectionsCount: number;
  relayChain: string[];
  /** The agents this task can be handed to: the project's configured builders, each with the model a handoff picks. */
  readyAgents: HandoffReadyAgent[];
  /** Alias of currentAgent, for the terminal workbench's preview decoder. */
  fromAgent: string;
};

/** One handoff target: a configured builder and the exact model a handoff to it uses unless another is named. */
export type HandoffReadyAgent = { id: string; name: string; model: string; models: string[] };

export type ExecuteTaskHandoffInput = {
  taskId: string;
  toAgent: string;
  toModel?: string | null;
  note?: string | null;
  by: string;
  evidenceRoot?: string;
  now?: Date;
};

type HandoffTargetAgent = ProviderId;

export type ExecuteTaskHandoffResult =
  | {
      ok: true;
      taskId: string;
      fromAgent: string;
      toAgent: HandoffTargetAgent;
      toModel: string | null;
      branch: string | null;
      headSha: string | null;
      relayChain: string[];
      steerNoteId: number | null;
      packet: HandoffPacket;
      packetSummary: HandoffPacketSummary;
      /** switched: the builder is the new agent now; restarting: the run is stopping and starts again on it;
       * approve-again: switched, but the task waits for a new yes. */
      state: "switched" | "restarting" | "approve-again";
      /** What happened, in one sentence for the person. */
      words: string;
    }
  | {
      ok: false;
      status: number;
      reason: "unknown-task" | "invalid-agent" | "invalid-model" | "invalid-note" | "task-finished" | "not-configured" | "running" | "refused" | "pinned";
      error: string;
    };


function sanitizePlainLine(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = cleanLiveText(raw).replace(/\s+/g, " ").trim();
  if (cleaned === "") return "";
  if (liveSecretHit(cleaned) || scanForSecrets(cleaned).length > 0) return HIDDEN_LINE;
  return cleaned;
}

function sanitizeMultiline(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => {
      const cleaned = cleanLiveText(line);
      if (cleaned.trim() === "") return "";
      if (liveSecretHit(cleaned) || scanForSecrets(cleaned).length > 0) return HIDDEN_LINE;
      return cleaned;
    })
    .join("\n")
    .trim();
}

function truncateUtf8(text: string, maxBytes: number, suffix = "…"): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const target = Math.max(0, maxBytes - suffixBytes);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= target) low = mid;
    else high = mid - 1;
  }
  const head = text.slice(0, low).trimEnd();
  return head === "" ? "" : `${head}${suffix}`;
}

/** Normalize a Lead/chat provider id into a short display agent name for coordinator tiles. */
export function coordinatorAgentOf(provider: string | null | undefined): string | null {
  if (typeof provider !== "string" || provider.trim() === "") return null;
  const lower = provider.trim().toLowerCase();
  if (lower === "claude-subscription" || lower === "anthropic-api" || lower === "claude") return "claude";
  if (lower === "codex-subscription" || lower === "codex") return "codex";
  if (lower === "gemini-subscription" || lower === "gemini" || lower === "neon") return "gemini";
  if (lower === "pi" || lower === "pi-coding-agent") return "pi";
  if (lower === "grok-subscription" || lower === "grok") return "grok";
  if (lower === "openrouter-api" || lower === "openrouter") return "openrouter";
  return lower;
}

/** Normalize a relay chain by removing empty strings, deduplicating consecutive hops, and keeping recent entries. */
function normalizeRelayChain(
  existing: readonly string[] | undefined,
  fromAgent?: string | null,
  toAgent?: string | null,
): string[] {
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const clean = sanitizePlainLine(raw ?? "").toLowerCase();
    if (clean === "" || clean === "unknown" || clean === HIDDEN_LINE) return;
    if (out.at(-1) !== clean) out.push(clean);
  };
  for (const hop of existing ?? []) push(hop);
  if (out.length === 0) push(fromAgent);
  else if (fromAgent && out.at(-1) !== sanitizePlainLine(fromAgent).toLowerCase()) push(fromAgent);
  push(toAgent);
  return out.length > MAX_RELAY_HISTORY ? out.slice(out.length - MAX_RELAY_HISTORY) : out;
}

/** Parse insertions and deletions from `git diff --stat` output (or raw unified diff). */
function parseDiffCounts(diffStat: string, diffExcerpt = ""): { insertions: number; deletions: number } {
  const insMatch = /(\d+)\s+insertion(?:s)?\(\+\)/.exec(diffStat);
  const delMatch = /(\d+)\s+deletion(?:s)?\(-\)/.exec(diffStat);
  if (insMatch !== null || delMatch !== null) {
    return {
      insertions: insMatch ? Number(insMatch[1]) : 0,
      deletions: delMatch ? Number(delMatch[1]) : 0,
    };
  }
  let insertions = 0;
  let deletions = 0;
  for (const line of diffExcerpt.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) insertions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { insertions, deletions };
}

/**
 * Build a deterministic, secret-scrubbed, strictly bounded (<= 8 KB JSON) structured Handoff Packet.
 */
export function buildHandoffPacket(input: HandoffPacketInput): HandoffPacket {
  const fromAgent = sanitizePlainLine(input.fromAgent) || "unknown";
  const toAgent = sanitizePlainLine(input.toAgent) || "unknown";
  const toModel = input.toModel === undefined || input.toModel === null || input.toModel.trim() === ""
    ? null
    : sanitizePlainLine(input.toModel).slice(0, 128);
  const branch = input.branch === undefined || input.branch === null || input.branch.trim() === ""
    ? null
    : sanitizePlainLine(input.branch).slice(0, 200);
  const headSha = input.headSha === undefined || input.headSha === null || input.headSha.trim() === ""
    ? null
    : sanitizePlainLine(input.headSha).slice(0, 64);

  const rawCheck = input.checkSummary ?? null;
  const checkStatus: HandoffCheckStatus =
    rawCheck?.status === "passed" || rawCheck?.status === "failed" || rawCheck?.status === "running" || rawCheck?.status === "none"
      ? rawCheck.status
      : "none";
  const checkSummary: HandoffCheckSummary = {
    status: checkStatus,
    command: rawCheck?.command ? truncateUtf8(sanitizePlainLine(rawCheck.command), 200) : null,
    summary: rawCheck?.summary ? truncateUtf8(sanitizeMultiline(rawCheck.summary), 400) : null,
  };

  const uniqueFiles: string[] = [];
  const seenFiles = new Set<string>();
  for (const file of input.changedFiles ?? []) {
    const clean = sanitizePlainLine(file);
    if (clean === "" || seenFiles.has(clean)) continue;
    seenFiles.add(clean);
    uniqueFiles.push(truncateUtf8(clean, 240));
    if (uniqueFiles.length >= 60) break;
  }

  const directions: string[] = [];
  const seenDirs = new Set<string>();
  for (const dir of input.standingDirections ?? []) {
    const clean = sanitizePlainLine(dir);
    if (clean === "" || seenDirs.has(clean)) continue;
    seenDirs.add(clean);
    directions.push(truncateUtf8(clean, 300));
    if (directions.length >= 20) break;
  }

  const packet: HandoffPacket = {
    version: 1,
    fromAgent,
    toAgent,
    toModel,
    branch,
    headSha,
    goal: truncateUtf8(sanitizeMultiline(input.goal ?? ""), 1_200),
    standingDirections: directions,
    changedFiles: uniqueFiles,
    diffStat: truncateUtf8(sanitizeMultiline(input.diffStat ?? ""), 1_000),
    diffExcerpt: truncateUtf8(sanitizeMultiline(input.diffExcerpt ?? ""), 3_200),
    checkSummary,
    priorSummary: truncateUtf8(sanitizeMultiline(input.priorSummary ?? ""), 1_200),
    note: truncateUtf8(sanitizeMultiline(input.note ?? ""), 1_000),
    relayChain: normalizeRelayChain(input.relayChain, fromAgent, toAgent),
  };

  // Deterministically enforce <= HANDOFF_PACKET_MAX_BYTES UTF-8 JSON bytes.
  const byteSize = () => Buffer.byteLength(JSON.stringify(packet), "utf8");
  const shrinkStringField = (key: "diffExcerpt" | "priorSummary" | "diffStat" | "goal" | "note", floorBytes: number) => {
    const over = byteSize() - HANDOFF_PACKET_MAX_BYTES;
    if (over <= 0) return;
    const currentBytes = Buffer.byteLength(packet[key], "utf8");
    const allowed = Math.max(floorBytes, currentBytes - over - 32);
    if (allowed < currentBytes) {
      packet[key] = truncateUtf8(packet[key], allowed, "\n…(truncated)");
    }
  };

  shrinkStringField("diffExcerpt", 0);
  shrinkStringField("priorSummary", 120);
  shrinkStringField("diffStat", 80);
  shrinkStringField("goal", 160);
  shrinkStringField("note", 160);

  while (byteSize() > HANDOFF_PACKET_MAX_BYTES && packet.changedFiles.length > 8) {
    packet.changedFiles.pop();
  }
  while (byteSize() > HANDOFF_PACKET_MAX_BYTES && packet.standingDirections.length > 4) {
    packet.standingDirections.pop();
  }
  shrinkStringField("priorSummary", 0);
  shrinkStringField("diffStat", 0);
  shrinkStringField("goal", 64);
  shrinkStringField("note", 64);
  if (byteSize() > HANDOFF_PACKET_MAX_BYTES && packet.checkSummary.summary !== null) {
    packet.checkSummary.summary = truncateUtf8(packet.checkSummary.summary, 120);
  }
  while (byteSize() > HANDOFF_PACKET_MAX_BYTES && packet.changedFiles.length > 0) {
    packet.changedFiles.pop();
  }
  while (byteSize() > HANDOFF_PACKET_MAX_BYTES && packet.standingDirections.length > 0) {
    packet.standingDirections.pop();
  }
  while (byteSize() > HANDOFF_PACKET_MAX_BYTES && packet.relayChain.length > 2) {
    packet.relayChain.shift();
  }
  return packet;
}

/** Compact metadata summary of a HandoffPacket for API/CLI/TUI previews. */
export function summarizeHandoffPacket(packet: HandoffPacket): HandoffPacketSummary {
  const { insertions, deletions } = parseDiffCounts(packet.diffStat, packet.diffExcerpt);
  return {
    bytes: Buffer.byteLength(JSON.stringify(packet), "utf8"),
    changedFilesCount: packet.changedFiles.length,
    changedFiles: [...packet.changedFiles],
    insertions,
    deletions,
    branch: packet.branch,
    headSha: packet.headSha,
    checkStatus: packet.checkSummary.status,
    standingDirectionsCount: packet.standingDirections.length,
    relayChain: [...packet.relayChain],
  };
}

/**
 * Render a deterministic, concise handoff prompt block for the receiving agent.
 */
export function renderHandoffPrompt(packet: HandoffPacket): string {
  const lines: string[] = [];
  const target = packet.toModel ? `${packet.toAgent} (${packet.toModel})` : packet.toAgent;
  lines.push(`[Agent Handoff Packet v${packet.version}]`);
  lines.push(`Relay: ${packet.relayChain.join(" -> ")} (from ${packet.fromAgent} to ${target})`);
  if (packet.branch || packet.headSha) {
    const refParts = [
      ...(packet.branch ? [`branch ${packet.branch}`] : []),
      ...(packet.headSha ? [`HEAD ${packet.headSha.slice(0, 12)}`] : []),
    ];
    lines.push(`Workspace: ${refParts.join(" · ")} — continue from existing changes; do not reset or discard uncommitted work.`);
  }
  if (packet.goal !== "") {
    lines.push("", "Goal:", packet.goal);
  }
  if (packet.note !== "") {
    lines.push("", "Handoff instructions:", packet.note);
  }
  if (packet.standingDirections.length > 0) {
    lines.push("", "Standing directions:", ...packet.standingDirections.map(dir => `- ${dir}`));
  }
  if (packet.changedFiles.length > 0) {
    lines.push("", `Changed files (${packet.changedFiles.length}):`, ...packet.changedFiles.map(file => `- ${file}`));
  }
  if (packet.diffStat !== "") {
    lines.push("", "Diff stat:", packet.diffStat);
  }
  if (packet.checkSummary.status !== "none" || packet.checkSummary.summary) {
    const cmd = packet.checkSummary.command ? ` (${packet.checkSummary.command})` : "";
    const detail = packet.checkSummary.summary ? ` — ${packet.checkSummary.summary}` : "";
    lines.push("", `Checks: ${packet.checkSummary.status}${cmd}${detail}`);
  }
  if (packet.priorSummary !== "") {
    lines.push("", "Prior agent summary:", packet.priorSummary);
  }
  if (packet.diffExcerpt !== "") {
    lines.push("", "Diff excerpt:", "```diff", packet.diffExcerpt, "```");
  }
  return lines.join("\n").trim();
}

/** Read a task's recorded relay chain, merged with distinct providers seen across its runs. */
export function relayChainForTask(store: Store, taskId: string, runs?: readonly Run[]): string[] {
  const state = readRelayState(store);
  const stored = state.tasks[taskId]?.relayChain ?? [];
  const runProviders: string[] = [];
  const taskRuns = runs ?? (() => {
    const ref = store.lookupRef(taskId);
    return ref === null ? [] : store.runsFor(ref.id);
  })();
  // Runs are newest-first from store.runsFor; reverse to chronological order.
  for (const run of [...taskRuns].reverse()) {
    if (run.role !== "builder" && run.role !== "planner") continue;
    const p = sanitizePlainLine(run.provider).toLowerCase();
    if (p !== "" && runProviders.at(-1) !== p) runProviders.push(p);
  }
  if (stored.length === 0) return runProviders;
  const merged = [...runProviders];
  for (const hop of stored) {
    if (merged.at(-1) !== hop) merged.push(hop);
  }
  return merged.length > MAX_RELAY_HISTORY ? merged.slice(merged.length - MAX_RELAY_HISTORY) : merged;
}

/** Read the coordinator recorded for a task (or the installation's active Lead provider). */
export function taskCoordinatorOf(store: Store, taskId: string): string | null {
  const stored = readRelayState(store).tasks[taskId]?.coordinator;
  if (typeof stored === "string" && stored.trim() !== "") return stored;
  return coordinatorAgentOf(store.getChatConfig()?.provider ?? null);
}

function recordTaskRelayHop(
  store: Store,
  taskId: string,
  hop: HandoffRelayHop,
  relayChain: readonly string[],
  coordinator: string | null,
): void {
  const state = readRelayState(store);
  const prev = state.tasks[taskId] ?? { relayChain: [], hops: [] };
  const hops = [...prev.hops, hop].slice(-MAX_RELAY_HISTORY);
  state.tasks[taskId] = {
    ...prev,
    coordinator: coordinator ?? prev.coordinator ?? null,
    relayChain: [...relayChain],
    hops,
  };
  writeRelayState(store, state);
}

// ---------------------------------------------------------------------------
// Live worktree & run inspection (read-only)
// ---------------------------------------------------------------------------

function readOnlyGit(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", ["--no-optional-locks", ...args], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

type WorktreeSnapshot = {
  branch: string | null;
  headSha: string | null;
  worktreeActive: boolean;
  changedFiles: string[];
  diffStat: string;
  diffExcerpt: string;
};

function inspectWorktreeDir(worktreePath: string, baseRevision: string | null): WorktreeSnapshot | null {
  if (!existsSync(worktreePath) || !existsSync(join(worktreePath, ".git"))) return null;
  const branchRaw = readOnlyGit(worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headRaw = readOnlyGit(worktreePath, ["rev-parse", "HEAD"]);
  const statusRaw = readOnlyGit(worktreePath, ["status", "--porcelain"]);
  if (headRaw === null && statusRaw === null) return null;

  const branch = branchRaw?.trim() || null;
  const headSha = headRaw?.trim() || null;
  const statusLines = (statusRaw ?? "").split("\n").map(l => l.trimEnd()).filter(Boolean);
  const untracked = statusLines.filter(l => l.startsWith("?? ")).map(l => l.slice(3).trim()).filter(Boolean);
  const modifiedFromStatus = statusLines.filter(l => !l.startsWith("?? ") && l.length >= 4).map(l => l.slice(3).trim()).filter(Boolean);

  const diffTarget = baseRevision && /^[0-9a-f]{7,40}$/i.test(baseRevision) ? baseRevision : "HEAD";
  const nameOnly = (readOnlyGit(worktreePath, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", diffTarget]) ?? "")
    .split("\n")
    .map(l => l.trim())
    .filter(Boolean);
  const diffStat = (readOnlyGit(worktreePath, ["diff", "--no-ext-diff", "--no-textconv", "--stat", diffTarget]) ?? "").trim();
  const diffExcerpt = (readOnlyGit(worktreePath, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", diffTarget]) ?? "").trim();

  const changedFiles = [...new Set([...nameOnly, ...modifiedFromStatus, ...untracked])];
  return {
    branch: branch === "HEAD" ? null : branch,
    headSha,
    worktreeActive: true,
    changedFiles,
    diffStat,
    diffExcerpt,
  };
}

function readTaskContextForHandoff(
  store: Store,
  taskId: string,
  ref: TaskRef,
  evidenceRoot?: string,
  now = new Date(),
): {
  currentAgent: string;
  currentModel: string | null;
  goal: string;
  branch: string | null;
  headSha: string | null;
  worktreeActive: boolean;
  changedFiles: string[];
  diffStat: string;
  diffExcerpt: string;
  checkSummary: HandoffCheckSummary;
  priorSummary: string;
  standingDirections: string[];
  relayChain: string[];
} {
  const task = store.getTask(taskId);
  const scope = store.getScope(taskId);
  const runs = store.runsFor(ref.id);
  const latest = runs[0] ?? null;
  const routed = routeOfTask(store, taskId, ref, now);
  const routedBuilder = routed !== null && routed.kind === "route"
    ? (routed.route.legs.find(l => l.phase === "build") ?? null)
    : null;
  const buildOverride = (ref.routeOverrides ?? []).find(o => o.phase === "build") ?? null;

  const currentAgent =
    buildOverride?.provider ??
    ref.agentProvider ??
    latest?.provider ??
    routedBuilder?.provider ??
    "claude";
  const currentModel =
    buildOverride?.model ??
    ref.agentModel ??
    latest?.model ??
    routedBuilder?.model ??
    null;

  // Locate live worktree (leased or recorded on latest run) without mutating anything.
  const leasedWorktree = store.listWorktrees().find(w => w.taskRef === ref.id) ?? null;
  const candidateWorktreePath = leasedWorktree?.path ?? latest?.worktree ?? null;
  const liveSnapshot = candidateWorktreePath
    ? inspectWorktreeDir(candidateWorktreePath, latest?.baseRevision ?? null)
    : null;

  const branch = liveSnapshot?.branch ?? latest?.branch ?? null;
  const headSha = liveSnapshot?.headSha ?? latest?.headRevision ?? latest?.baseRevision ?? null;
  let changedFiles = liveSnapshot?.changedFiles ?? [];
  const diffStat = liveSnapshot?.diffStat ?? "";
  let diffExcerpt = liveSnapshot?.diffExcerpt ?? "";
  let priorSummary = latest?.reason ?? "";

  // Fall back to latest run artifacts if no live checkout was readable on disk.
  if (latest !== null && evidenceRoot !== undefined && (!liveSnapshot || diffExcerpt === "")) {
    const artifacts = store.artifactsFor(latest.id);
    if (diffExcerpt === "") {
      const diffArtifact = artifacts.find(a => a.kind === "diff");
      if (diffArtifact !== undefined) {
        const read = readVerifiedArtifact(evidenceRoot, diffArtifact);
        if (read.ok) {
          const text = read.content.toString("utf8");
          diffExcerpt = text.slice(0, 8_000);
          if (changedFiles.length === 0) {
            const matched: string[] = [];
            for (const line of text.split("\n")) {
              const m = /^\+\+\+ b\/(.+)$/.exec(line);
              if (m && m[1]) matched.push(m[1]);
            }
            changedFiles = [...new Set(matched)];
          }
        }
      }
    }
    if (priorSummary === "") {
      const summaryArtifact = artifacts.find(a => a.kind === "handoff" || a.kind === "report" || a.kind === "status");
      if (summaryArtifact !== undefined) {
        const read = readVerifiedArtifact(evidenceRoot, summaryArtifact);
        if (read.ok) priorSummary = read.content.toString("utf8").slice(0, 2_000);
      }
    }
  }

  let checkStatus: HandoffCheckStatus = "none";
  let checkSummaryText: string | null = null;
  const verifyCmd = ref.repo ? store.liveVerifyCommand(ref.repo)?.command ?? null : null;
  if (latest !== null) {
    if (latest.outcome === null) {
      checkStatus = "running";
    } else if (latest.outcome === "built" || latest.outcome === "no-change") {
      // Passed only on the run's own machine verdict: a finished build isn't a passed check (checks may have been
      // off, or never recorded), and the next agent must not be told otherwise.
      const verdict = store.proofVerdictFor(latest.id);
      if ((verdict?.machineVerdict ?? verdict?.verdict) === "verified") {
        checkStatus = "passed";
        checkSummaryText = `Checks passed on run #${latest.id}.`;
      } else {
        checkSummaryText = `Run #${latest.id} finished (${latest.outcome}); no passing check is recorded for it.`;
      }
    } else if (latest.outcome === "failed" || latest.outcome === "refused" || wasInterrupted(latest)) {
      checkStatus = "failed";
      checkSummaryText = latest.reason ?? `Latest run #${latest.id} ended (${latest.outcome}).`;
    }
  }

  const standingDirections = listStandingDirections(store, {
    ...(ref.repo ? { project: ref.repo } : {}),
    includeGlobal: true,
    enabledOnly: true,
  }).map(d => d.text);

  const relayChain = relayChainForTask(store, taskId, runs);
  const goal = scope?.goal ?? task?.title ?? taskId;

  return {
    currentAgent,
    currentModel,
    goal,
    branch,
    headSha,
    worktreeActive: liveSnapshot?.worktreeActive ?? false,
    changedFiles,
    diffStat,
    diffExcerpt,
    checkSummary: {
      status: checkStatus,
      command: checkStatus === "none" ? null : verifyCmd,
      summary: checkSummaryText,
    },
    priorSummary,
    standingDirections,
    relayChain,
  };
}

/** A provider's everyday name, for the words a handoff says. */
function agentLabel(id: string): string {
  const names: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode", cursor: "Cursor", copilot: "Copilot" };
  return names[id] ?? (id.charAt(0).toUpperCase() + id.slice(1));
}

/**
 * The builders this task can be handed to right now: the project's configured, selectable build choices under the
 * task's current route, one entry per provider, its model the one already in use for that provider or else the first
 * offered.
 */
function handoffTargetsOf(store: Store, taskId: string, ref: TaskRef, now: Date): HandoffReadyAgent[] {
  const routed = routeOfTask(store, taskId, ref, now);
  return buildTargetsOf(store, ref.repo, routed !== null && routed.kind === "route" ? routed.route : null);
}

/** A project's configured builders (one entry per provider), under `route` when a task has one. */
export function buildTargetsOf(store: Store, repo: string | null, route: Parameters<typeof agentChoicesFor>[2] = null): HandoffReadyAgent[] {
  // The builder the task already has isn't a handoff target: handing a task to the agent it's on changes nothing.
  const choices = agentChoicesFor(store, repo, route).build.filter(one => one.selectable && !one.current);
  const byProvider = new Map<string, HandoffReadyAgent>();
  for (const one of choices) {
    const entry = byProvider.get(one.provider) ?? { id: one.provider, name: agentLabel(one.provider), model: one.model, models: [] };
    if (!entry.models.includes(one.model)) entry.models.push(one.model);
    byProvider.set(one.provider, entry);
  }
  return [...byProvider.values()];
}

/** The configured model `asked` names for `target`: exact, or the one configured model it's a short name of ("opus"
 * for claude-opus-5-5). Null when it names none or more than one. */
export function configuredModelNamed(target: HandoffReadyAgent, asked: string): string | null {
  if (target.models.includes(asked)) return asked;
  const lower = asked.toLowerCase();
  const hits = target.models.filter(model => model.toLowerCase().includes(lower));
  return hits.length === 1 ? hits[0]! : null;
}

/** Build a read-only preview of handing off a task to another agent. Never writes to DB or disk. */
export function previewTaskHandoff(
  store: Store,
  taskId: string,
  opts: { evidenceRoot?: string; now?: Date } = {},
): TaskHandoffPreview | null {
  const task = store.getTask(taskId);
  const ref = store.lookupRef(taskId);
  if (task === null || ref === null) return null;
  const now = opts.now ?? new Date();
  const ctx = readTaskContextForHandoff(store, taskId, ref, opts.evidenceRoot, now);
  const { insertions, deletions } = parseDiffCounts(ctx.diffStat, ctx.diffExcerpt);
  return {
    taskId,
    title: task.title,
    repo: ref.repo,
    currentAgent: ctx.currentAgent,
    fromAgent: ctx.currentAgent,
    currentModel: ctx.currentModel,
    coordinator: taskCoordinatorOf(store, taskId),
    branch: ctx.branch,
    headSha: ctx.headSha,
    worktreeActive: ctx.worktreeActive,
    changedFiles: ctx.changedFiles,
    changedFilesCount: ctx.changedFiles.length,
    insertions,
    deletions,
    diffStat: ctx.diffStat,
    checkStatus: ctx.checkSummary.status,
    checkSummary: ctx.checkSummary,
    standingDirectionsCount: ctx.standingDirections.length,
    relayChain: ctx.relayChain.length > 0 ? ctx.relayChain : [ctx.currentAgent],
    readyAgents: handoffTargetsOf(store, taskId, ref, now),
  };
}

type HandoffRefusal = Extract<ExecuteTaskHandoffResult, { ok: false }>;
const refuse = (status: number, reason: HandoffRefusal["reason"], error: string): HandoffRefusal => ({ ok: false, status, reason, error });

/**
 * Hand a task from its current builder to `toAgent`, keeping its branch and worktree, and make it real:
 * - the target must be one of the task's configured builders (handoffTargetsOf); with no model named, the handoff
 *   uses that builder's model;
 * - at the laptop (the local owner, `change-task-agents`), it goes through the same writer as Change Models
 *   (localOwnerChangeAgents): nothing running switches now and keeps the person's own approval when only the agent
 *   changed; a running task is stopped and starts again on the new agent (`restart`);
 * - a signed-in person switches a task that isn't running through the route editor (configured choices only); a
 *   running one is refused with what to do.
 * The packet is filed as a steering note for the new agent: at once when the switch is done, or held until a restart
 * lands (handoff-relay.ts), so the run being stopped never reads it.
 */
export function executeTaskHandoff(store: Store, input: ExecuteTaskHandoffInput): ExecuteTaskHandoffResult {
  const now = input.now ?? new Date();
  const toAgent = input.toAgent.trim().toLowerCase();
  if (toAgent === "pi") return refuse(400, "invalid-agent", "Pi works in Direct Chat. Tasks can't be built by Pi yet — pick another agent.");
  if (!isProviderId(toAgent)) return refuse(400, "invalid-agent", `"${input.toAgent}" isn't an agent Toolroll can hand a task to.`);
  const askedModel = input.toModel === undefined || input.toModel === null || input.toModel.trim() === "" ? null : input.toModel.trim();
  if (askedModel !== null && !validModelId(askedModel)) return refuse(400, "invalid-model", "That model name isn't valid.");
  const rawNote = (input.note ?? "").trim();
  if (rawNote !== "" && scanForSecrets(rawNote).length > 0) return refuse(400, "invalid-note", "Take the password or key out of the note, then hand off again.");

  const task = store.getTask(input.taskId);
  const ref = store.lookupRef(input.taskId);
  if (task === null || ref === null) return refuse(404, "unknown-task", `Task "${input.taskId}" not found.`);
  if (task.state === "done" || task.state === "cancelled") return refuse(409, "task-finished", `This task is ${task.state === "done" ? "finished" : "cancelled"}, so there's nothing to hand off.`);

  // A flow's firing pins its task's builder, and nothing overrides a pin (phase-routing.ts selectBuildLeg).
  if (ref.agentProvider !== null) {
    return refuse(409, "pinned", `A flow started this task on ${agentLabel(ref.agentProvider)}${ref.agentModel ? ` (${ref.agentModel})` : ""}, so it stays on it. Change the flow's agent to use another one.`);
  }
  const targets = handoffTargetsOf(store, input.taskId, ref, now);
  const target = targets.find(one => one.id === toAgent);
  const routed = routeOfTask(store, input.taskId, ref, now);
  const builder = routed !== null && routed.kind === "route" ? routed.route.legs.find(leg => leg.phase === "build") ?? null : null;
  if (builder !== null && builder.provider === toAgent && (askedModel === null ? target === undefined : builder.model === askedModel || (builder.model ?? "").includes(askedModel))) {
    return refuse(409, "refused", `${agentLabel(toAgent)} (${builder.model}) is already this task's builder.`);
  }
  if (target === undefined) {
    const others = targets.map(one => one.name).join(", ");
    return refuse(409, "not-configured", `${agentLabel(toAgent)} isn't set up to build in this project${others === "" ? "" : ` (you can hand off to ${others})`}. Add it in Settings → Models.`);
  }
  const namedModel = askedModel === null ? target.model : configuredModelNamed(target, askedModel);
  if (namedModel === null) {
    return refuse(400, "invalid-model", `${target.name} builds with ${target.models.join(" or ")} here, not ${askedModel}.`);
  }
  const toModel = namedModel;
  const label = `${target.name} (${toModel})`;

  const ctx = readTaskContextForHandoff(store, input.taskId, ref, input.evidenceRoot, now);
  const packet = buildHandoffPacket({
    fromAgent: ctx.currentAgent,
    toAgent,
    toModel,
    branch: ctx.branch,
    headSha: ctx.headSha,
    goal: ctx.goal,
    standingDirections: ctx.standingDirections,
    changedFiles: ctx.changedFiles,
    diffStat: ctx.diffStat,
    diffExcerpt: ctx.diffExcerpt,
    checkSummary: ctx.checkSummary,
    priorSummary: ctx.priorSummary,
    note: rawNote,
    relayChain: ctx.relayChain,
  });
  const noteBody = truncateUtf8(renderHandoffPrompt(packet), 3_900, "\n…(handoff truncated)");
  const running = store.hasLiveClaim(ref.id, now);

  let state: "switched" | "restarting" | "approve-again";
  let words: string;
  const local = localActNow(store, "change-task-agents");
  const scope = store.getScope(input.taskId);
  // Held before the change is asked for, bound to it (its `at` is this `now`): the worker can apply the change the moment
  // it is written, and must find the packet already there.
  const waiting = { body: noteBody, by: input.by, at: now.toISOString(), toAgent, toModel };
  if (local !== null && scope !== null) {
    if (running) holdHandoffNote(store, input.taskId, waiting);
    const done = localOwnerChangeAgents(store, input.taskId, { phase: "build", provider: toAgent, model: toModel, sawDigest: scope.digest }, running ? "restart" : "now", now);
    if (running && (!done.ok || done.outcome !== "pending")) clearWaitingHandoffNote(store, input.taskId, waiting);
    if (!done.ok) return refuse(done.status, "refused", done.message);
    state = done.outcome === "pending" ? "restarting" : done.outcome === "approve-again" || done.outcome === "drifted" ? "approve-again" : "switched";
    words = state === "restarting" ? `Stopping ${agentLabel(ctx.currentAgent)}; ${label} picks up the same worktree.`
      : state === "approve-again" ? `${label} is the builder now. Approve the task again to start it.`
      : `${label} is the builder now${done.outcome === "resealed" ? " — still approved" : ""}.`;
  } else {
    if (running) return refuse(409, "running", `This task is running. Stop it first, then hand it to ${target.name} — or hand it off from this computer to switch it live.`);
    const edited = store.editTaskRoute(ref.id, {
      by: input.by,
      authenticate: () => {
        const account = store.accountOf(input.by);
        return local !== null || (account !== null && account.revokedAt === null && account.role === "approver") ? { ok: true } : { ok: false, reason: "only an approver can hand off a task" };
      },
      override: { phase: "build", provider: toAgent, model: toModel },
      configured: true,
    }, now);
    if (!edited.ok) return refuse(edited.reason === "unauthenticated" ? 403 : edited.reason === "live-claim" ? 409 : 400, edited.reason === "live-claim" ? "running" : "refused", edited.detail);
    state = edited.staled ? "approve-again" : "switched";
    words = state === "approve-again" ? `${label} is the builder now. Approve the task again to start it.` : `${label} is the builder now.`;
  }

  let steerNoteId: number | null = null;
  if (state !== "restarting") {
    const filed = store.fileSteerNote(input.taskId, verifiedAuthor(input.by), noteBody, now);
    if (filed.ok) steerNoteId = filed.id;
  }
  store.recordAction({
    at: now.toISOString(),
    actor: input.by,
    repo: ref.repo,
    taskId: input.taskId,
    runId: null,
    source: "work",
    action: "task handoff",
    outcome: state,
    detail: `${ctx.currentAgent} -> ${toAgent} (${toModel})${rawNote ? ` · ${rawNote.slice(0, 120)}` : ""}`,
  });
  recordTaskRelayHop(store, input.taskId, { fromAgent: ctx.currentAgent, toAgent, toModel, note: rawNote, by: input.by, at: now.toISOString() }, packet.relayChain, taskCoordinatorOf(store, input.taskId));

  return {
    ok: true,
    taskId: input.taskId,
    fromAgent: ctx.currentAgent,
    toAgent,
    toModel,
    branch: packet.branch,
    headSha: packet.headSha,
    relayChain: packet.relayChain,
    steerNoteId,
    packet,
    packetSummary: summarizeHandoffPacket(packet),
    state,
    words,
  };
}
