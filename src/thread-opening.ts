import { createHmac, randomUUID } from "node:crypto";
import { markAgentSeen } from "./agent-board.js";
import { comparePositions, parseMessageKey, parseThreadKey } from "./chat-v2/keys.js";
import { admitThread, type AdmissionFacts, type TimelineViewer } from "./chat-v2/timeline.js";
import { triggerOpenedAlerts } from "./companion/push.js";
import type { Store } from "./store.js";
import { attentionVersion, questionOf, readMarkOf } from "./thread-alerts.js";

type Mark = { key: string; at: string };
type Snapshot = {
  account: string; generation: number; thread: string; repo: string | null; mark: Mark | null;
  at: string; version: string; through: number; finished: number; question: number;
};

// Keep the global notification sequence private. A restart or eviction just needs a fresh detail read.
const revisionKey = randomUUID();
const snapshots = new WeakMap<Store, Map<string, Map<string, Map<string, Snapshot>>>>();
export function openingFor(store: Store, account: string, thread: string, now: Date, mark: Mark | null, run?: number | null) {
  const generation = store.accountOf(account)?.generation;
  const parsed = parseThreadKey(thread);
  if (generation === undefined || !parsed) return {};
  const scope = parsed.kind === "lead" ? store.getLeadThread(parsed.thread)?.scope : undefined;
  const repo = parsed.kind === "task" ? store.lookupRef(parsed.task)?.repo ?? null
    : parsed.kind === "direct" ? String(store.handle.prepare("SELECT repo FROM direct_chat_thread WHERE id=?").get(parsed.thread)?.["repo"])
    : scope?.kind === "project" ? scope.key : scope?.kind === "task" ? store.lookupRef(scope.key)?.repo ?? null : null;
  const finished = run && store.getRun(run)?.finishedAt ? run : 0;
  const question = run && !finished ? questionOf(store, run) : 0;
  const through = Number(store.handle.prepare("SELECT max(id) AS id FROM notification").get()?.["id"] ?? 0);
  const version = attentionVersion(store, thread, account);
  // Keep the view identity stable on a live refresh caused by the read itself.
  const revision = createHmac("sha256", revisionKey).update(JSON.stringify([account, generation, thread, repo, mark, run, finished, question, version])).digest("base64url");
  const prefix = thread + "|" + revision + "|";
  let accounts = snapshots.get(store);
  if (!accounts) snapshots.set(store, accounts = new Map());
  let threads = accounts.get(account);
  if (!threads) accounts.set(account, threads = new Map());
  const entries = threads.get(thread) ?? new Map<string, Snapshot>();
  threads.delete(thread);
  if (threads.size >= 2048) threads.delete(threads.keys().next().value!);
  threads.set(thread, entries);
  const last = [...entries.keys()].at(-1);
  if (last?.startsWith(prefix)) return { opening: last };
  const opening = prefix + randomUUID();
  if (entries.size >= 4) entries.delete(entries.keys().next().value!);
  entries.set(opening, { account, generation, thread, repo, mark, at: now.toISOString(), version, through, finished, question });
  return { opening };
}

export function leadOpening(store: Store, account: string, now: Date, last?: { id: number; createdAt: string }) {
  if (!last) return {};
  const row = store.handle.prepare("SELECT thread FROM lead_message WHERE id=?").get(last.id);
  return row ? openingFor(store, account, "lead:" + row["thread"], now, { key: "lm:" + last.id, at: last.createdAt }) : {};
}

export function directOpening(store: Store, account: string, now: Date, id: string) {
  const last = store.handle.prepare("SELECT id,created_at,finished_at FROM direct_chat_turn WHERE thread_id=? ORDER BY seq DESC LIMIT 1").get(id);
  return last ? openingFor(store, account, "direct:" + id, now, {
    key: "dct:" + last["id"] + (last["finished_at"] ? ":a" : ":u"), at: String(last["finished_at"] ?? last["created_at"]),
  }) : {};
}

function position(store: Store, thread: string, { key, at }: Mark) {
  const parsed = parseMessageKey(key);
  const rank = parsed?.kind === "dct" ? Number(parsed.side === "a") : parsed?.kind === "aside" ? 2 : parsed?.kind === "pin" ? 3 : !parsed ? 4 : 0;
  const seq = parsed?.kind === "dct" ? Number(store.handle.prepare("SELECT seq FROM direct_chat_turn WHERE id=? AND thread_id=?").get(parsed.turn, thread.slice(7))?.["seq"] ?? 0)
    : parsed?.kind === "upd" ? parsed.seq : parsed?.id ?? Number(key.slice(7));
  return { ts: new Date(at).toISOString(), key, rank, seq };
}

export function recordThreadOpening(store: Store, viewer: TimelineViewer, thread: string, input: Mark | string | { finished: number }, now: Date,
  facts: AdmissionFacts, visible: (repo: string | null) => boolean, stands: () => boolean) {
  const account = viewer.name;
  const snapshot = typeof input === "string" ? snapshots.get(store)?.get(account)?.get(thread)?.get(input) : undefined;
  if (typeof input === "string" && (!snapshot || snapshot.account !== account || snapshot.generation !== viewer.generation || snapshot.thread !== thread)) return null;
  const result = store.transact(() => {
    if (!stands()) return null;
    if (typeof input !== "string" && "finished" in input) {
      const run = store.getRun(input.finished);
      const ref = run && store.refForId(run.taskRef);
      const current = store.accountOf(account);
      if (!current || current.revokedAt || current.generation !== viewer.generation || !run?.finishedAt || !ref ||
          thread !== "task:" + ref.externalId || !visible(ref.repo) || !store.accountCanAccess(account, ref.repo)) return null;
      return { changed: markAgentSeen(store, account, run.id, now), readMark: null };
    }
    let parsed = parseThreadKey(thread);
    if (!parsed) return null;
    if (snapshot && parsed.kind === "lead") {
      const lead = store.getLeadThread(parsed.thread);
      if (!lead || lead.closedAt || lead.approver !== account) return null;
      if (lead.scope.kind === "project") parsed = { kind: "project", repo: lead.scope.key };
      if (lead.scope.kind === "task") parsed = { kind: "task", task: lead.scope.key };
    }
    const admitted = admitThread(store, viewer, parsed, facts);
    if (!admitted) return null;
    const repo = parsed.kind === "task" ? store.lookupRef(parsed.task)?.repo ?? null : parsed.kind === "project" ? parsed.repo :
      parsed.kind === "direct" ? String(store.handle.prepare("SELECT repo FROM direct_chat_thread WHERE id=?").get(parsed.thread)?.["repo"]) : undefined;
    if (repo !== undefined && !visible(repo)) return null;
    if (snapshot && ((repo ?? null) !== snapshot.repo || (thread.startsWith("lead:") && admitted.threads.at(-1)?.key !== thread))) return null;
    const storage = admitted.threads.at(-1)?.key ?? thread;
    const mark = typeof input === "string" ? snapshot?.mark : input;
    const previous = readMarkOf(store, storage, account);
    const write = (key: string, value: Mark) => store.handle.prepare(`INSERT INTO thread_read (thread_key, account, last_read_key, last_read_at, updated_at)
      VALUES (?,?,?,?,?) ON CONFLICT(thread_key,account) DO UPDATE SET last_read_key=excluded.last_read_key,
      last_read_at=excluded.last_read_at, updated_at=excluded.updated_at`).run(key, account, value.key, value.at, now.toISOString());
    let changed = false;
    if (mark && (!previous || comparePositions(position(store, storage, mark), position(store, storage, previous)) > 0)) {
      write(storage, mark);
      changed = true;
    }
    if (snapshot) {
      const prior = readMarkOf(store, "alerts:" + thread, account);
      const key = [snapshot.through, snapshot.question, snapshot.finished, mark?.key ?? ""].join(":") + "|" + snapshot.version;
      const stale = prior && (snapshot.at < prior.at || snapshot.through < Number(prior.key.split(":")[0])
        || (snapshot.at === prior.at && (snapshot.version !== attentionVersion(store, thread, account)
          || (mark && previous && comparePositions(position(store, storage, mark), position(store, storage, previous)) < 0))));
      if (!stale && key !== prior?.key) {
        write("alerts:" + thread, { key, at: snapshot.at });
        if (snapshot.finished) markAgentSeen(store, account, snapshot.finished, now);
        changed = true;
      }
    }
    return { changed, readMark: readMarkOf(store, storage, account) };
  });
  if (result?.changed) triggerOpenedAlerts(store, account, now);
  return result;
}
