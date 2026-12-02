/**
 * Agent-to-Agent Handoff Engine: builds deterministic, bounded (<= 8 KB) structured
 * Handoff Packets from a task's live worktree or latest run result, persists relay
 * chains without discarding uncommitted changes, and switches the active builder/agent
 * so the next run continues on the exact same branch/worktree.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { routeOfTask } from "./agentconfig.js";
import { readVerifiedArtifact, scanForSecrets } from "./evidence.js";
import { cleanLiveText, HIDDEN_LINE, liveSecretHit } from "./live-records.js";
import { canonicalOverridesJson, type RouteOverride } from "./phase-routing.js";
import { isProviderId, PROVIDER_IDS, validModelId, type ProviderId } from "./provider.js";
import { listStandingDirections } from "./standing-directions.js";
import { verifiedAuthor, type Run, type Store, type TaskRef } from "./store.js";

/** Hard UTF-8 byte ceiling for any serialized HandoffPacket JSON payload. */
export const HANDOFF_PACKET_MAX_BYTES = 8 * 1024;
const GIT_TIMEOUT_MS = 4_000;
const GIT_MAX_BUFFER = 512 * 1024;
const MAX_RELAY_HISTORY = 24;

export type HandoffCheckStatus = "passed" | "failed" | "running" | "none";

export type HandoffCheckSummary = {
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

export type HandoffRelayHop = {
  fromAgent: string;
  toAgent: string;
  toModel: string | null;
  note: string;
  by: string;
  at: string;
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
  readyAgents: string[];
};

export type ExecuteTaskHandoffInput = {
  taskId: string;
  toAgent: string;
  toModel?: string | null;
  note?: string | null;
  by: string;
  evidenceRoot?: string;
  now?: Date;
  readyAgents?: readonly string[];
};

export type HandoffTargetAgent = ProviderId | "pi";
const HANDOFF_TARGET_AGENTS: readonly HandoffTargetAgent[] = [...PROVIDER_IDS, "pi"];
const isHandoffTargetAgent = (value: string): value is HandoffTargetAgent =>
  isProviderId(value) || value === "pi";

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
    }
  | {
      ok: false;
      status: number;
      reason: "unknown-task" | "invalid-agent" | "invalid-model" | "invalid-note" | "task-finished";
      error: string;
    };

type StoredRelayState = {
  version: 1;
  tasks: Record<string, { coordinator?: string | null; relayChain: string[]; hops: HandoffRelayHop[] }>;
};

const memoryRelayStores = new WeakMap<Store, StoredRelayState>();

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
export function normalizeRelayChain(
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
export function parseDiffCounts(diffStat: string, diffExcerpt = ""): { insertions: number; deletions: number } {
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

// ---------------------------------------------------------------------------
// Relay persistence (atomic JSON sidecar beside DB, WeakMap for :memory:)
// ---------------------------------------------------------------------------

function relayStorePath(store: Store): string | null {
  const dbFile = store.databaseFile();
  if (dbFile === null || dbFile === ":memory:") return null;
  return join(dirname(dbFile), "agent-handoffs.json");
}

function readRelayState(store: Store): StoredRelayState {
  const file = relayStorePath(store);
  if (file === null) {
    const existing = memoryRelayStores.get(store);
    return existing ? structuredClone(existing) : { version: 1, tasks: {} };
  }
  if (!existsSync(file)) return { version: 1, tasks: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoredRelayState>;
    if (parsed && parsed.version === 1 && parsed.tasks && typeof parsed.tasks === "object") {
      return { version: 1, tasks: parsed.tasks };
    }
  } catch { /* ignore corrupted file */ }
  return { version: 1, tasks: {} };
}

function writeRelayState(store: Store, state: StoredRelayState): void {
  const file = relayStorePath(store);
  if (file === null) {
    memoryRelayStores.set(store, structuredClone(state));
    return;
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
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

  let branch = liveSnapshot?.branch ?? latest?.branch ?? null;
  let headSha = liveSnapshot?.headSha ?? latest?.headRevision ?? latest?.baseRevision ?? null;
  let changedFiles = liveSnapshot?.changedFiles ?? [];
  let diffStat = liveSnapshot?.diffStat ?? "";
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
      checkStatus = "passed";
      checkSummaryText = latest.reason ? latest.reason.slice(0, 240) : `Latest run #${latest.id} finished (${latest.outcome}).`;
    } else if (latest.outcome === "failed" || latest.outcome === "refused" || latest.outcome === "interrupted") {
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
      command: verifyCmd,
      summary: checkSummaryText,
    },
    priorSummary,
    standingDirections,
    relayChain,
  };
}

/** Build a read-only preview of handing off a task to another agent. Never writes to DB or disk. */
export function previewTaskHandoff(
  store: Store,
  taskId: string,
  opts: { evidenceRoot?: string; now?: Date; readyAgents?: readonly string[] } = {},
): TaskHandoffPreview | null {
  const task = store.getTask(taskId);
  const ref = store.lookupRef(taskId);
  if (task === null || ref === null) return null;
  const ctx = readTaskContextForHandoff(store, taskId, ref, opts.evidenceRoot, opts.now ?? new Date());
  const { insertions, deletions } = parseDiffCounts(ctx.diffStat, ctx.diffExcerpt);
  const readyAgents = opts.readyAgents && opts.readyAgents.length > 0
    ? [...new Set(opts.readyAgents)]
    : ["claude", "codex", "gemini", "pi", "openrouter", "grok"];
  return {
    taskId,
    title: task.title,
    repo: ref.repo,
    currentAgent: ctx.currentAgent,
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
    readyAgents,
  };
}

/**
 * Hand a task's live worktree/branch from its current agent to `toAgent` (with optional `toModel` and `note`),
 * preserving all worktree edits, attaching a bounded Handoff Packet as a steering note for the next attempt,
 * updating the task's active builder override/pin, and extending the task's relay chain.
 */
export function executeTaskHandoff(store: Store, input: ExecuteTaskHandoffInput): ExecuteTaskHandoffResult {
  const now = input.now ?? new Date();
  const toAgentRaw = input.toAgent.trim().toLowerCase();
  if (!isHandoffTargetAgent(toAgentRaw)) {
    return {
      ok: false,
      status: 400,
      reason: "invalid-agent",
      error: `Unsupported target agent "${input.toAgent}". Choose one of: ${HANDOFF_TARGET_AGENTS.join(", ")}.`,
    };
  }
  const toModel = input.toModel === undefined || input.toModel === null || input.toModel.trim() === ""
    ? null
    : input.toModel.trim();
  if (toModel !== null && !validModelId(toModel)) {
    return {
      ok: false,
      status: 400,
      reason: "invalid-model",
      error: "Invalid target model id.",
    };
  }
  const rawNote = (input.note ?? "").trim();
  if (rawNote !== "" && scanForSecrets(rawNote).length > 0) {
    return {
      ok: false,
      status: 400,
      reason: "invalid-note",
      error: "Handoff note cannot contain credentials or secrets.",
    };
  }

  const task = store.getTask(input.taskId);
  const ref = store.lookupRef(input.taskId);
  if (task === null || ref === null) {
    return { ok: false, status: 404, reason: "unknown-task", error: `Task "${input.taskId}" not found.` };
  }
  if (task.state === "done" || task.state === "cancelled") {
    return {
      ok: false,
      status: 409,
      reason: "task-finished",
      error: `Task "${input.taskId}" is ${task.state} and cannot be handed off.`,
    };
  }

  const ctx = readTaskContextForHandoff(store, input.taskId, ref, input.evidenceRoot, now);
  const packet = buildHandoffPacket({
    fromAgent: ctx.currentAgent,
    toAgent: toAgentRaw,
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
  const renderedPrompt = renderHandoffPrompt(packet);
  const packetSummary = summarizeHandoffPacket(packet);
  const coordinator = taskCoordinatorOf(store, input.taskId);

  // Update active builder provider/model + route override + attach steering note atomically.
  let steerNoteId: number | null = null;
  store.transact(() => {
    const currentRef = store.refForId(ref.id);
    const existingOverrides: RouteOverride[] = currentRef?.routeOverrides ?? [];
    const nextOverrides: RouteOverride[] = isProviderId(toAgentRaw)
      ? [
          ...existingOverrides.filter(o => o.phase !== "build"),
          { phase: "build", provider: toAgentRaw, model: toModel ?? "default", by: input.by, at: now.toISOString() },
        ]
      : existingOverrides.filter(o => o.phase !== "build");
    store.handle.prepare("UPDATE task_ref SET agent_provider = ?, agent_model = ?, route_overrides_json = ? WHERE id = ?")
      .run(toAgentRaw, toModel, canonicalOverridesJson(nextOverrides), ref.id);

    // File the compact rendered handoff packet as a steering note so the next run picks it up.
    const steerBody = truncateUtf8(renderedPrompt, 3_900, "\n…(handoff truncated)");
    const filed = store.fileSteerNote(input.taskId, verifiedAuthor(input.by), steerBody, now);
    if (filed.ok) steerNoteId = filed.id;

    store.recordAction({
      at: now.toISOString(),
      actor: input.by,
      repo: ref.repo,
      taskId: input.taskId,
      runId: null,
      source: "work",
      action: "task handoff",
      outcome: "ok",
      detail: `${ctx.currentAgent} -> ${toAgentRaw}${toModel ? ` (${toModel})` : ""}${rawNote ? ` · ${rawNote.slice(0, 120)}` : ""}`,
    });
  });

  recordTaskRelayHop(
    store,
    input.taskId,
    {
      fromAgent: ctx.currentAgent,
      toAgent: toAgentRaw,
      toModel,
      note: rawNote,
      by: input.by,
      at: now.toISOString(),
    },
    packet.relayChain,
    coordinator,
  );

  return {
    ok: true,
    taskId: input.taskId,
    fromAgent: ctx.currentAgent,
    toAgent: toAgentRaw,
    toModel,
    branch: packet.branch,
    headSha: packet.headSha,
    relayChain: packet.relayChain,
    steerNoteId,
    packet,
    packetSummary,
  };
}
