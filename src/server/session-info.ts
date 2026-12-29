import { directChatPostureOf, isDirectChatProvider, normalizeDirectChatEffort } from "../agent-thread/providers.js";
import { currentBootId } from "../boot-identity.js";
import { ENGINE_API_VERSION, SESSION_PROCESS_LIMIT, type SessionInfo } from "../contracts/engine-api.js";
import { COMPUTER_ACCESS } from "../launch-access.js";
import { cleanLiveText, liveSecretHit } from "../live-records.js";
import { thisMachine } from "../machine-identity.js";
import { projectName } from "../project.js";
import { MODELS_JOIN } from "../reported-usage.js";
import { sessionEffort } from "../run-model.js";
import { knownGroupUsage } from "../session-usage.js";
import { runAccounting, witnessIsLocal, type Run, type Store } from "../store.js";

type Processes = NonNullable<SessionInfo["processes"]>;

function text(value: unknown, max = 256): string | undefined {
  if (typeof value !== "string" || value.length > max || !value.trim() || cleanLiveText(value) !== value || liveSecretHit(value)
    || /(?:^|[^a-z0-9])(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)/i.test(value)) return;
  return value;
}

function identity(provider: unknown, model: unknown, session: unknown, repo: string, folder: unknown, branch: unknown) {
  const id = text(session);
  const name = text(model, 512);
  return {
    provider: isDirectChatProvider(provider) ? provider : undefined,
    model: name?.split(MODELS_JOIN).every(one => /^[a-z0-9][a-z0-9_./:+[\]-]*$/i.test(one)) ? name : undefined,
    providerSessionId: id && /^[a-z0-9][a-z0-9_.:-]*$/i.test(id) ? id : undefined,
    project: text(projectName(repo)), folder: text(folder, 1024), branch: text(branch),
  };
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function timestamp(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function duration(start: string | undefined, finish: string | undefined, live: boolean, now: Date) {
  if (!start || (!finish && !live)) return;
  return count((finish ? Date.parse(finish) : now.getTime()) - Date.parse(start));
}

function addProcess(list: Processes, value: unknown, group: boolean): Processes[number] | undefined {
  const pid = count(value);
  if (!pid || pid <= 1) return;
  const existing = list.find(one => one.pid === pid);
  if (existing) {
    existing.group ||= group;
    return existing;
  }
  const process = { pid, group };
  list.push(process);
  return process;
}

function runProcesses(store: Store, run: number) {
  const rows = store.handle.prepare(`SELECT id, pid, process_group, host, machine_id, boot_id FROM run_process INDEXED BY work_unsettled_custody
    WHERE run = ? AND exited_at IS NULL AND container_empty_at IS NULL ORDER BY id DESC LIMIT ?`).all(run, SESSION_PROCESS_LIMIT * 2 + 1);
  if (!rows.length) return {};
  const processes: Processes = [];
  const here = thisMachine();
  for (const row of rows) {
    if (!witnessIsLocal(row, here) || (row["boot_id"] !== null && row["boot_id"] !== currentBootId())) continue;
    const entry = addProcess(processes, row["pid"], row["process_group"] === 1);
    if (!entry || row["process_group"] !== 1 || entry.cpuPercent !== undefined) continue;
    const usage = knownGroupUsage(store, run, Number(row["id"]), entry.pid);
    if (usage && Number.isFinite(usage.cpuPercent) && usage.cpuPercent >= 0) {
      entry.cpuPercent = usage.cpuPercent;
      entry.rssBytes = count(usage.rssBytes);
    }
  }
  return { processes: processes.length ? processes.slice(0, SESSION_PROCESS_LIMIT) : undefined,
    moreProcesses: processes.length > SESSION_PROCESS_LIMIT || rows.length > SESSION_PROCESS_LIMIT * 2 ? true as const : undefined };
}

function runAccess(store: Store, run: number) {
  const fence = store.runFence(run);
  const network = store.runNetwork(run)?.mode;
  // The check sandbox belongs to project checks. Only the agent's own launch record describes its access.
  if (fence?.engine === "Toolroll guard" && fence.policy === undefined && fence.paths > 0
    && (fence.method === "macos-sandbox" || fence.method === "linux-bubblewrap") && network !== "allowlist") {
    return { access: network ? "Files and commands, except Toolroll’s data" : COMPUTER_ACCESS, network };
  }
  const access = fence?.method === "none" ? "No sandbox"
    : fence?.method === "macos-sandbox" ? "macOS sandbox" : fence?.method === "linux-bubblewrap" ? "Linux sandbox"
    : fence?.method === "codex-profile" ? "Codex sandbox" : fence?.method === "claude-rules" ? "Claude permission rules" : undefined;
  return { access, network };
}

export function runSessionInfo(store: Store, run: Run, repo: string, now: Date, showHost: boolean): SessionInfo {
  const live = run.finishedAt === null && run.outcome === null;
  const startedAt = timestamp(run.startedAt), finishedAt = timestamp(run.finishedAt);
  const accounting = runAccounting(store, run.id);
  const amount = accounting?.amount;
  return {
    version: ENGINE_API_VERSION, run: run.id, live, startedAt, finishedAt, elapsedMs: duration(startedAt, finishedAt, live, now),
    ...identity(run.provider, run.modelReported ?? run.model, run.sessionId, repo, showHost ? run.worktree : undefined, run.branch),
    ...sessionEffort(store, run), ...runAccess(store, run.id),
    tokensIn: count(run.tokensIn ?? accounting?.usage.in), tokensOut: count(run.tokensOut ?? accounting?.usage.out),
    cacheRead: count(accounting?.usage.cacheRead), cacheWrite: count(accounting?.usage.cacheWrite),
    costUsd: amount?.kind === "api" ? amount.microusd / 1_000_000 : amount?.kind === "subscription" ? amount.reportedUsd ?? undefined : undefined,
    coveredByPlan: amount?.kind === "subscription" ? true : undefined,
    ...(live && showHost ? runProcesses(store, run.id) : {}),
  };
}

// The chat transcript decoder substitutes zeros for missing counts. Keep the distinction in the saved totals here.
function chatUsage(json: unknown) {
  if (typeof json !== "string") return {};
  try {
    const usage = JSON.parse(json) as Record<string, unknown>;
    const cost = usage["costUsd"];
    return {
      tokensIn: count(usage["inputTokens"]), tokensOut: count(usage["outputTokens"]),
      cacheRead: count(usage["cacheReadTokens"]), cacheWrite: count(usage["cacheCreationTokens"]),
      costUsd: typeof cost === "number" && cost >= 0 && Number.isFinite(cost) ? cost : undefined,
    };
  } catch { return {}; }
}

const TURN_LIMIT = 128;

export function directSessionInfo(store: Store, threadId: string, owner: string, repo: string, now: Date, showHost: boolean): SessionInfo | null {
  const thread = store.handle.prepare(`SELECT provider, model_id, effort, provider_session_id, clone_path, branch, created_at, is_legacy,
    CASE WHEN length(CAST(usage_json AS BLOB)) <= 4096 THEN usage_json END AS usage
    FROM direct_chat_thread WHERE id=? AND owner=? AND repo=? AND archived_at IS NULL`).get(threadId, owner, repo);
  if (!thread || !isDirectChatProvider(thread["provider"])) return null;
  const provider = thread["provider"];
  const turns = store.handle.prepare(`SELECT t.created_at, t.finished_at, t.status, t.pid, t.pgid, t.boot_id, c.agent_pid, c.settled_at,
    c.turn_id IS NOT NULL AND c.settled_at IS NULL AS open_custody
    FROM direct_chat_turn t LEFT JOIN direct_chat_custody c ON c.turn_id=t.id
    WHERE t.thread_id=? ORDER BY t.seq DESC LIMIT ?`).all(threadId, TURN_LIMIT + 1);
  const last = turns[0];
  const live = last?.["status"] === "running" || last?.["open_custody"] === 1;
  const processes: Processes = [];
  if (showHost && live && last["settled_at"] === null && (last["boot_id"] === null || last["boot_id"] === currentBootId())) {
    addProcess(processes, last["agent_pid"], true);
    addProcess(processes, last["pid"], last["pgid"] === last["pid"]);
  }
  // Never present a partial sum as the whole chat, or count time waiting between turns.
  const latestTurnOnly = turns.length > TURN_LIMIT;
  let elapsedMs: number | undefined = last ? 0 : undefined;
  for (const turn of latestTurnOnly ? turns.slice(0, 1) : turns) {
    const ms = duration(timestamp(turn["created_at"]), timestamp(turn["finished_at"]), turn === last && live, now);
    elapsedMs = ms === undefined || elapsedMs === undefined ? undefined : count(elapsedMs + ms);
    if (elapsedMs === undefined) break;
  }
  return {
    version: ENGINE_API_VERSION, threadId, live, startedAt: timestamp(thread["created_at"]), finishedAt: timestamp(last?.["finished_at"]),
    elapsedMs, latestTurnOnly: latestTurnOnly ? true : undefined,
    ...identity(provider, thread["model_id"], thread["provider_session_id"], repo, showHost ? thread["clone_path"] : undefined, thread["branch"]),
    requestedEffort: normalizeDirectChatEffort(text(thread["effort"], 16), provider) ?? undefined,
    access: thread["is_legacy"] === 1 ? undefined : directChatPostureOf(provider).detail,
    ...chatUsage(thread["usage"]), processes: processes.length ? processes : undefined,
  };
}
