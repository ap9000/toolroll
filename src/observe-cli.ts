/** One observation loop for task wait and wait. Subscribe before the first snapshot so even a commit
 * between reading and parking is seen. No transaction survives a wake, and no signal carries content. */
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { admitThread, readTimeline, type Admission, type TimelineItem, type TimelineViewer } from "./chat-v2/timeline.js";
import { parseThreadKey } from "./chat-v2/keys.js";
import { checkedEnvelopeJson } from "./contracts/cli.js";
import { renderTaskWait, taskWaitSnapshot } from "./lead-status.js";
import { pageProjectId, pageSlugProblem, readPage } from "./pages.js";
import { releaseProgressFor, type Store } from "./store.js";
import { terminalText } from "./terminal-text.js";

type Command = "read" | "wait" | "task wait";
type Flags = Map<string, string | true>;
export type ConsoleAccess = {
  visible: (repo: string | null) => boolean;
  admissionList: () => readonly string[] | null;
  managedRepos: () => readonly string[];
};
export type Reader = {
  consoleRepos?: () => readonly string[] | null;
  viewer: TimelineViewer | null;
  allows: (repo: string | null) => boolean;
  enrolled: () => readonly string[] | null;
  limitedTo?: readonly string[] | null;
};
type Context = {
  store: Store;
  clock: () => Date;
  write: (line: string) => void;
  json: boolean;
  repoList?: string[];
  waitSleep?: (ms: number) => Promise<void>;
  waitSignal?: AbortSignal;
};
type Answer = { code: number; line: string; data: Record<string, unknown>; reason?: string };
const failure = (reason: string, line: string, code: number, data = {}): Answer => ({ code, reason, line, data });
const missing = failure("not-found", "Not found. Check the ID and your project access.", 1);
const denied = failure("unauthenticated", "Sign in to Toolroll to read this.", 3);

async function observe(context: Context, timeoutMs: number, check: (expired: boolean) => Answer | null): Promise<Answer> {
  const { store, waitSignal } = context;
  const deadline = performance.now() + timeoutMs;
  const watchers: FSWatcher[] = [];
  let wake: (() => void) | undefined;
  const changed = () => wake?.();
  const unhook = store.onCommit(changed);
  waitSignal?.addEventListener("abort", changed, { once: true });
  try {
    const file = store.databaseFile();
    if (timeoutMs > 0 && file && file !== ":memory:" && !context.waitSleep) {
      // Watch the directory too: SQLite can replace the WAL when the last writer leaves.
      const base = basename(file);
      for (const path of [dirname(file), file + "-wal", file]) {
        try {
          const watcher = watch(path, (_event, name) => {
            if (!name || name === base || name === base + "-wal") changed();
          });
          watcher.on("error", () => watcher.close());
          watchers.push(watcher);
        } catch { /* A WAL need not exist yet. Commit notifications and the safety check still work. */ }
      }
    }
    for (;;) {
      if (waitSignal?.aborted) return failure("failed", "Wait cancelled.", 1);
      // Read grants and the corresponding result together. A read transaction doesn't acquire the writer.
      store.handle.exec("BEGIN");
      let result;
      try { result = check(performance.now() >= deadline); }
      finally { store.handle.exec("ROLLBACK"); }
      if (result) return result;
      // Same safety interval as live views for lost file events and changes due solely to time.
      const remaining = Math.min(30_000, deadline - performance.now());
      if (remaining <= 0) continue;
      if (context.waitSleep) await context.waitSleep(remaining);
      else await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.ceil(remaining));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  } finally {
    waitSignal?.removeEventListener("abort", changed);
    unhook();
    for (const watcher of watchers) watcher.close();
  }
}

const states = {
  task: ["queued", "running", "needs-person", "ready", "complete", "done", "failed", "cancelled"],
  run: ["running", "finished", "built", "no-change", "parked", "failed", "refused", "interrupted"],
  thread: ["idle", "queued", "running", "answered", "failed", "stopped"],
  release: ["running", "waiting", "deployed", "merged", "published", "done", "failed"],
  page: [],
} as const;
type Kind = keyof typeof states;

function target(command: Command, args: readonly string[], flags: Flags) {
  const condition = flags.get("for");
  if (args.length === 2 && args[0]!.includes(":")) return null;
  let thing = args.length === 2 ? args.join(":") : args.length === 1 ? args[0]! : "";
  let wanted = "";
  if (command === "task wait") {
    if (args.length !== 1) return null;
    thing = "task:" + thing;
  } else if (command === "wait") {
    if (typeof condition !== "string") return null;
    if (!args.length) {
      const end = condition.lastIndexOf(":");
      if (end < 1) return null;
      thing = condition.slice(0, end);
      wanted = condition.slice(end + 1);
    } else wanted = condition;
  }
  const split = thing.indexOf(":");
  const kind = thing.slice(0, split) as Kind, id = thing.slice(split + 1);
  if (split < 1 || !Object.hasOwn(states, kind) || !id.trim() || /[\x00-\x1f\x7f]/.test(id)) return null;
  if (command === "wait" && !(states[kind] as readonly string[]).includes(wanted)) return null;
  if (command === "read" && kind === "release") return null;
  if (kind === "run" && (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) return null;
  if (kind === "page" && pageSlugProblem(id)) return null;
  if (kind === "thread" && !parseThreadKey(id)) return null;
  return { kind, id, wanted };
}

function messageLine(item: TimelineItem): string {
  if (item.kind === "decision") return [item.question, ...item.options, item.state].join("\n");
  const sender = item.sender.kind === "agent" ? item.sender.provider : item.sender.name;
  return sender + (item.kind === "message" && item.pending ? " (pending)" : "") + " — " + item.text;
}

function threadState(store: Store, admission: Admission): string {
  const direct = admission.direct?.id;
  if (direct) {
    const status = store.handle.prepare("SELECT status FROM direct_chat_turn WHERE thread_id=? ORDER BY seq DESC LIMIT 1").get(direct)?.["status"];
    return status === "completed" ? "answered" : status === "interrupted" ? "stopped" : String(status ?? "idle");
  }
  const thread = admission.threads.at(-1)?.leadThread;
  if (thread == null) return "idle";
  // Binding clears pending. Check the live turn before a later queued or removed message.
  const live = admission.key.kind === "team"
    ? store.handle.prepare("SELECT status FROM team_message WHERE conversation=? AND status='running'").get(admission.key.conversation)
    : store.handle.prepare(`SELECT state AS status FROM mate_turn WHERE approver=? AND thread=? AND state IN ('running','queued')
        UNION ALL SELECT status FROM lead_queue WHERE approver=? AND thread=? AND status='running' LIMIT 1`)
      .get(admission.approver, thread, admission.approver, thread);
  if (live) return String(live["status"]);
  // A reply can land after the next question was queued. It does not make the thread idle.
  const pending = store.handle.prepare(`SELECT COALESCE(q.status, s.status, 'queued') AS status
    FROM lead_message m LEFT JOIN lead_queue q ON q.message=m.id LEFT JOIN team_message s ON s.message=m.id
    WHERE m.thread=? AND m.pending=1 AND COALESCE(q.status, s.status, 'queued') IN ('queued','running')
    ORDER BY m.id LIMIT 1`).get(thread);
  if (pending) return String(pending["status"]);
  const row = store.handle.prepare(`SELECT m.role, m.pending, COALESCE(q.status, s.status, t.state) AS status
    FROM lead_message m LEFT JOIN lead_queue q ON q.message=m.id LEFT JOIN team_message s ON s.message=m.id
    LEFT JOIN mate_turn t ON t.id=m.turn AND t.thread=m.thread
    WHERE m.thread=? ORDER BY m.id DESC LIMIT 1`).get(thread);
  const status = row?.["status"];
  if (status === "cancelled" || status === "uncertain") return "stopped";
  if (status) return String(status);
  return row?.["pending"] ? "queued" : row?.["role"] === "assistant" ? "answered" : "idle";
}

export async function runObservation(command: Command, args: readonly string[], flags: Flags, context: Context,
  identify: () => (() => Reader | null)): Promise<number> {
  const { store } = context;
  const send = ({ code, line, data, reason }: Answer) => {
    context.write(context.json ? checkedEnvelopeJson({ ok: code === 0, command, ...(reason ? { reason, message: line } : command === "wait" ? { line } : {}), ...data }) : terminalText(line));
    return code;
  };
  const subject = target(command, args, flags);
  const allowed = new Set(["db", "json", ...(command === "task wait" ? [] : ["as", "token"]),
    ...(command === "read" ? [] : ["timeout"]), ...(command === "wait" ? ["for"] : []),
    ...(subject?.kind === "page" ? ["repo"] : []), ...(command === "read" && subject?.kind === "thread" ? ["cursor"] : [])]);
  for (const name of flags.keys()) if (!allowed.has(name)) return send(failure("usage", `--${name} is not a ${command} option.`, 2));
  if (!subject || (flags.has("repo") && (context.repoList?.length !== 1 || context.repoList[0] !== flags.get("repo")))) {
    return send(failure("usage", command === "task wait" ? "Use `toolroll task wait <id> [--timeout <seconds>]`."
      : command === "read" ? "Use toolroll read <kind>:<id>. See toolroll read --help."
      : "Use toolroll wait --for <kind>:<id>:<state>. See toolroll wait --help.", 2));
  }
  const { kind, id, wanted } = subject;
  const seconds = flags.get("timeout");
  const timeout = seconds === undefined ? Infinity : Number(seconds) * 1000;
  if (seconds !== undefined && (!Number.isFinite(timeout) || timeout < 0 || !String(seconds).trim())) {
    return send(failure("usage", "--timeout must be zero or a positive number of seconds.", 2));
  }
  const reader = identify();
  let watchedRun: number | undefined;
  return send(await observe(context, command === "read" ? 0 : timeout, expired => {
    const access = reader();
    if (!access) return denied;
    const now = context.clock();
    const result = (state: string, fields: Record<string, unknown>, line: string, match = state === wanted, ended = false): Answer | null => {
      const data = { kind, id, state, ...fields };
      if (command === "read") return { code: 0, line, data };
      const status = `${kind} ${id} — ${state.replaceAll("-", " ")}`;
      if (match) return { code: 0, line: status, data };
      if (ended) return failure("failed", status, 1, data);
      return expired ? failure("timeout", "Timed out. " + status, 2, data) : null;
    };
    if (kind === "page") {
      if (!access.viewer) return denied;
      const ceiling = access.consoleRepos?.();
      const projects = store.listProjects().filter(p => (ceiling == null || ceiling.includes(p.path)) && access.allows(p.path)
        && (!flags.has("repo") || flags.get("repo") === p.path));
      if (projects.length > 1) return failure("usage", "Choose one project with --repo <path>.", 2);
      const project = projects[0];
      if (!project || !pageProjectId(project.path)) return missing;
      const read = readPage(project.path, id);
      if (!read.ok) return read.status === 404 ? missing : failure(read.error, read.message, 1);
      const { frontmatter: { title, status }, body, digest } = read.page;
      return result(status, { page: { title, body, digest }, repo: project.path }, title + "\n\n" + body);
    }
    if (kind === "thread") {
      const enrolled = access.enrolled();
      if (!access.viewer || !enrolled) return denied;
      // Enrollment alone only fences shared threads. Bound both admission and each decision on every wake.
      const consoleRepos = access.consoleRepos?.()?.filter(access.allows) ?? null;
      const facts = { enrolled, consoleRepos, limitedTo: access.limitedTo ?? null, requireLatest: command === "wait" };
      const admission = admitThread(store, access.viewer, parseThreadKey(id)!, facts);
      if (!admission) return missing;
      const state = threadState(store, admission);
      if (command === "wait") return result(state, {}, "", state === wanted || wanted === "idle" && !["queued", "running"].includes(state));
      const cursor = flags.get("cursor");
      const read = readTimeline(store, access.viewer, id, { ...facts, before: typeof cursor === "string" ? cursor : null });
      if (!read.ok) return read.reason === "bad-cursor" ? failure("usage", "Use the previous page’s nextCursor.", 2) : missing;
      const { items, older } = read.window;
      const lines = items.map(messageLine);
      if (older) lines.unshift("Earlier messages available with --cursor " + older);
      return result(state, { items, nextCursor: older }, lines.join("\n") || "No messages yet.");
    }
    if (kind === "run") {
      const run = store.getRun(Number(id));
      const ref = run && store.refById(run.taskRef);
      if (!run || !ref || !access.allows(ref.repo)) return missing;
      const state = run.outcome ?? "running", check = store.runCheckFor(run.id);
      const { role, phase, startedAt, finishedAt } = run;
      const handoff = command === "read" ? run.handoff : undefined;
      return result(state, { task: ref.externalId, role, phase, startedAt, finishedAt, handoff, check },
        [`Run #${id} — ${ref.externalId} — ${state}`, `Checks ${check?.status ?? "unknown"}`, handoff].filter(Boolean).join("\n"),
        state === wanted || wanted === "finished" && finishedAt !== null, run.outcome !== null);
    }
    const ref = store.lookupRef(id);
    if (!ref || !access.allows(ref.repo)) return command === "task wait"
      ? failure("unknown-task", `No task named ${id}.`, 1, { task: id }) : missing;
    if (kind === "release") {
      const progress = releaseProgressFor(store, id);
      if (!progress) return missing;
      const done = (step: string) => progress.steps.some(one => one.step === step && one.state === "done");
      // As on the release page, waiting means approval. A published release still has Homebrew left.
      const state = progress.stopped ? "failed" : done("homebrew") ? "done"
        : !progress.building && progress.steps.some(one => one.step === "approval" && one.state === "waiting") ? "waiting" : "running";
      const milestones: Record<string, string> = { deployed: "deploy", merged: "merge", published: "publish" };
      const step = milestones[wanted];
      const shown = step && done(step) ? wanted : state;
      return result(shown, { tag: progress.tag }, "", shown === wanted, state === "failed" || state === "done");
    }
    const snapshot = taskWaitSnapshot(store, id, now, watchedRun);
    if (!snapshot) return missing;
    const { task, outcome, run, replacedRun, phase, check, next } = snapshot;
    const data = { task, outcome, run, replacedRun, phase, check, next, ...(snapshot.fileOverlap ? { fileOverlap: snapshot.fileOverlap } : {}) };
    const line = renderTaskWait(snapshot);
    if (command === "task wait") {
      if (watchedRun === undefined && outcome === "Running" && run !== null) watchedRun = run;
      if (snapshot.terminal) return snapshot.exitCode === 0 ? { code: 0, line, data } : failure(snapshot.reason ?? "failed", line, 1, data);
      return expired ? failure("timeout", renderTaskWait(snapshot, "Timed out"), 2, { ...data, outcome: "Timed out" }) : null;
    }
    const state = outcome === "Needs a person" ? "needs-person" : outcome.toLowerCase();
    if (command === "read") {
      const row = store.getTask(id);
      if (!row) return missing;
      const goal = store.getScope(id)?.goal;
      return result(state, { ...data, task: row, goal }, [row.title, line, goal].filter(Boolean).join("\n"));
    }
    return result(state, data, "", state === wanted || wanted === "done" && snapshot.exitCode === 0,
      state === "failed" || state === "cancelled" || state === "complete");
  }));
}
