/** A bounded catch-up over saved project/task records, not conversation memory.
 * Callers authenticate first and pass their current project ceiling. */
import { browserWorkActionHref } from './browser-crew.js';
import { createHash } from "node:crypto";
import type { AssignmentAccess, AssignmentSnapshot } from "./assignment.js";
import { workIndexPage } from "./work-index.js";
import { publicChatText } from "./chat-display.js";
import type { Store } from "./store.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const MAX_BYTES = 16_000;
const RECENT_MS = 7 * 24 * 60 * 60_000;
export type AssignmentCatchUp = {
  version: 1; asOf: string; readOnly: true;
  assignments: {
    rootId: string; taskId: string; repo: string | null; title: string; state: AssignmentSnapshot["state"];
    fileOverlap?: string;
    detail: string; goal: string | null; updatedAt: string; runId: number | null; resultRunId: number | null;
    outcome: string | null; checks: { status: string; exitCode: number | null; detail: string } | null;
    nextAction: AssignmentSnapshot["primaryAction"]; attention: string[];
    /** Where the next action leads in the console (navigation only). */
    nextHref?: string | null;
    decisions: { id: number; runId: number; question: string; state: string; overdue: boolean; choice: string | null }[];
  }[];
  projects: { repo: string; knowledge: {
    status: "stored" | "none" | "unavailable"; revision: number | null; identity: string | null; sha256: string | null;
    instructions: string; sources: { id: string; title: string; kind: "saved-note" | "repository-document"; path: string | null; sourceRevision: string | null; sourceSha: string | null }[]; decisions: { id: number; claim: string; why: string }[];
  } }[];
  omissions: { assignments: number; decisions: number; projects: number; textFields: number; candidateScanLimited: boolean; notes: string[] };
};

/** A full stop, question or exclamation mark followed by a new sentence. */
const SENTENCE_END = /[.!?](?=\s+["'“(]?([\p{Lu}\p{N}]))/gu;
/** An abbreviation's full stop ("e.g.", "E.g.", "etc."), in any case; "No." only before a number ("No. 5"). */
const ABBREVIATION = /\b(?:e\.g|i\.e|etc|vs|cf|approx|incl|mr|mrs|ms|dr|st)$/i;
/** A reason's first sentence, or its first line. */
function firstSentenceOf(text: string): string {
  const line = text.split("\n")[0]!.trim();
  for (const end of line.matchAll(SENTENCE_END)) {
    const before = line.slice(0, end.index);
    if (end[0] === "." && (ABBREVIATION.test(before) || /\bno$/i.test(before) && /\p{N}/u.test(end[1]!))) continue;
    return line.slice(0, end.index + 1);
  }
  return line;
}

/** A project's active decisions, newest first: each one's title and its reason in one line (first sentence or
 * line). Memory absent on an older database reads as no decisions. */
export function activeDecisionsOf(store: Store, repo: string, text: (value: string, cap: number) => string = publicChatText): { id: number; claim: string; why: string }[] {
  try {
    return store.handle.prepare("SELECT id,claim,why FROM project_decision WHERE repo=? AND status='active' ORDER BY id DESC LIMIT 8").all(repo).map(row => ({
      id: Number(row["id"]), claim: text(String(row["claim"]), 160), why: text(firstSentenceOf(String(row["why"])), 160) }));
  } catch { return []; }
}

/** A current snapshot, never a receipt to acknowledge. Full assignment reads
 * remain the place to inspect exact saved work and obtain its current digest. */
export function assignmentCatchUp(store: Store, now: Date, access: AssignmentAccess,
  query: { repo?: string; limit?: number } = {}, evidenceRoot?: string): AssignmentCatchUp {
  // The evidence root is retained for adapter compatibility; this summary
  // deliberately performs no artifact reads even when it is supplied.
  void evidenceRoot;
  const limit = Math.max(1, Math.min(25, Number.isFinite(query.limit) ? Math.floor(query.limit!) : 10));
  const recent = new Date(now.getTime() - RECENT_MS).toISOString();
  const result: AssignmentCatchUp = { version: 1, asOf: now.toISOString(), readOnly: true, assignments: [], projects: [],
    omissions: { assignments: 0, decisions: 0, projects: 0, textFields: 0, candidateScanLimited: false, notes: [
      "Completed assignments are included for seven days. Up to three decisions and attention messages per assignment are shown. This is not a complete history; use assignment show before acting.",
      "Knowledge is stored context, not verified current repository instructions or permission. Checkout identity and source freshness were not revalidated; reference text and conversation history are omitted.",
      "Status is recorded database metadata. Saved artifact/check availability was not read, and process exits were not inspected. Use assignment show before acting on a result.",
    ] } };
  // A coordinator never gains installation-wide access from a missing ceiling.
  if (access.principal === "coordinator" && access.repos === null || query.repo !== undefined && access.repos !== null && !access.repos.includes(query.repo)) return result;
  const repos = query.repo === undefined ? access.repos : [query.repo];
  const includeUnplaced = query.repo === undefined && access.principal === "operator" && access.includeUnplaced === true;
  const scopedAccess: AssignmentAccess = access.principal === "operator" ? { principal: "operator", repos, includeUnplaced, ...(access.viewer == null ? {} : { viewer: access.viewer }) } : { principal: "coordinator", repos: repos ?? [] };
  const text = (value: string, cap: number) => {
    const rendered = publicChatText(value, cap);
    if (rendered !== value) result.omissions.textFields++;
    return rendered;
  };
  const fits = () => Buffer.byteLength(JSON.stringify(result)) <= MAX_BYTES - 512;
  return store.savepoint(() => {
    const cap = Math.min(50, limit * 3);
    const page = workIndexPage(store, now, scopedAccess, { view: "all", limit: cap + 1 });
    result.omissions.candidateScanLimited = page.nextCursor !== null || page.items.length > cap;
    const ranked = page.items.slice(0, cap).filter(item =>
      !(item.assignmentState === "complete" || item.assignmentState === "cancelled") || item.updatedAt >= recent,
    ).sort((a, b) => {
      const priority = (state: AssignmentSnapshot["state"]) => state === "needs-decision" ? 0 : state === "ready-to-check" ? 1 : state === "complete" || state === "cancelled" ? 3 : 2;
      return priority(a.assignmentState) - priority(b.assignmentState) || b.updatedAt.localeCompare(a.updatedAt) || a.rootId.localeCompare(b.rootId);
    });
    const chosen = ranked.slice(0, limit);
    result.omissions.assignments += Math.max(0, ranked.length - limit);
    // Batch the chosen assignments' scope goals, result handoffs, and family decisions instead of querying per item.
    // No family hydration, artifact bytes, native process census, or repository probing belongs in a catch-up summary.
    const goalByTask = new Map<string, string>();
    const handoffByKey = new Map<string, string>();
    const decisionsByRoot = new Map<string, { rows: Record<string, unknown>[]; total: number }>();
    if (chosen.length > 0) {
      const taskIds = [...new Set(chosen.map(item => item.activeTaskId))];
      for (const row of store.handle.prepare("SELECT task_id, substr(goal,1,1601) AS goal FROM task_scope WHERE task_id IN (SELECT value FROM json_each(?))").all(JSON.stringify(taskIds))) {
        if (row["goal"] != null) goalByTask.set(String(row["task_id"]), String(row["goal"]));
      }
      const runIds = [...new Set(chosen.map(item => item.resultRunId).filter((id): id is number => id !== null))];
      if (runIds.length > 0) {
        for (const row of store.handle.prepare(`SELECT r.id, t.external_id, t.repo, substr(r.handoff,1,1601) AS handoff
          FROM json_each(?) s CROSS JOIN run r CROSS JOIN task_ref t
          WHERE r.id=s.value AND t.id=r.task_ref AND t.backend='built-in'`).all(JSON.stringify(runIds))) {
          if (row["handoff"] != null) {
            handoffByKey.set(JSON.stringify([Number(row["id"]), String(row["external_id"]), row["repo"] ?? null]), String(row["handoff"]));
          }
        }
      }
      const rootInputs = [...new Map(chosen.map(item => {
        const k = JSON.stringify([item.rootId, item.repo]);
        return [k, { k, rootId: item.rootId, repo: item.repo }] as const;
      })).values()];
      // Drive both base and recursive joins from the small seed/family sets (CROSS JOIN fixes join order) so SQLite
      // uses the unique (backend, external_id) lookup and work_family_parent(backend, revision_of, repo) instead of
      // scanning task_ref(backend=?).
      const decisionRows = store.handle.prepare(`WITH RECURSIVE seeds(k, root_id, repo) AS (
          SELECT json_extract(value, '$.k'), json_extract(value, '$.rootId'), json_extract(value, '$.repo')
          FROM json_each(?)
        ), family(k, id, external_id, repo, depth) AS (
          SELECT s.k, t.id, t.external_id, s.repo, 0
          FROM seeds s CROSS JOIN task_ref t
          WHERE t.backend='built-in' AND t.external_id=s.root_id AND t.repo IS s.repo
          UNION ALL
          SELECT f.k, t.id, t.external_id, f.repo, f.depth+1
          FROM family f CROSS JOIN task_ref t
          JOIN artifact a ON a.id=t.revision_brief_artifact AND a.kind='revision-brief'
          JOIN run source ON source.id=a.run AND source.task_ref=f.id
          WHERE t.revision_of=f.external_id AND t.backend='built-in' AND t.repo IS f.repo AND f.depth<63
        ), matched AS (
          SELECT DISTINCT f.k, d.id, d.run, substr(d.question,1,961) AS question, d.state, d.deadline, substr(d.choice,1,321) AS choice, d.answered_at
          FROM decision d JOIN run r ON r.id=d.run JOIN family f ON f.id=r.task_ref
        ), ranked AS (
          SELECT k, id, run, question, state, deadline, choice,
            ROW_NUMBER() OVER (PARTITION BY k ORDER BY (answered_at IS NULL) DESC, id DESC) AS rn,
            COUNT(*) OVER (PARTITION BY k) AS total
          FROM matched
        ) SELECT k, id, run, question, state, deadline, choice, total
          FROM ranked WHERE rn <= 3 ORDER BY k, rn`).all(JSON.stringify(rootInputs));
      for (const row of decisionRows) {
        const k = String(row["k"]);
        let bucket = decisionsByRoot.get(k);
        if (bucket === undefined) { bucket = { rows: [], total: Number(row["total"] ?? 0) }; decisionsByRoot.set(k, bucket); }
        bucket.rows.push(row);
      }
    }
    for (const item of chosen) {
      const goal = goalByTask.get(item.activeTaskId);
      const handoff = item.resultRunId === null ? undefined : handoffByKey.get(JSON.stringify([item.resultRunId, item.resultTaskId, item.repo]));
      const decisionBucket = decisionsByRoot.get(JSON.stringify([item.rootId, item.repo]));
      const decisions = decisionBucket?.rows ?? [];
      const count = decisionBucket?.total ?? 0;
      const attention = [item.familyProblem,
        item.earlierActiveCount > 0 ? `${item.earlierActiveCount} earlier version${item.earlierActiveCount === 1 ? " has" : "s have"} unfinished work.` : null,
      ].filter((one): one is string => one !== null);
      const entry: AssignmentCatchUp["assignments"][number] = {
        rootId: item.rootId, taskId: item.activeTaskId, repo: item.repo, title: text(item.title, 120), state: item.assignmentState,
        ...(item.fileOverlap ? { fileOverlap: text(item.fileOverlap, 512) } : {}),
        detail: text(item.status.detail, 240), goal: goal == null ? null : text(goal, 400), updatedAt: item.updatedAt,
        runId: item.liveRunId ?? item.unfinishedRunId ?? item.resultRunId, resultRunId: item.resultRunId,
        outcome: handoff == null ? null : text(handoff, 400),
        checks: item.resultRunId === null ? null : { status: "not-read", exitCode: null, detail: "Saved checks were not revalidated. Use assignment show to inspect them." },
        nextAction: item.primaryAction, nextHref: browserWorkActionHref(item), attention: attention.slice(0, 3).map(one => text(one, 160)),
        decisions: decisions.map(row => ({ id: Number(row["id"]), runId: Number(row["run"]), question: text(String(row["question"]), 240), state: String(row["state"]),
          overdue: row["state"] !== "answered" && row["deadline"] !== null && String(row["deadline"]) <= now.toISOString(), choice: row["choice"] == null ? null : text(String(row["choice"]), 80) })),
      };
      result.assignments.push(entry);
      if (!fits()) { result.assignments.pop(); result.omissions.assignments++; }
      else result.omissions.decisions += Math.max(0, count - decisions.length);
    }
    // Project knowledge is admitted in SQL before any payload or title read.
    // A project with settled decisions but no saved instructions yet still has knowledge to bring.
    const known = store.handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_decision'").get() === undefined ? "SELECT repo FROM project_knowledge"
      : "SELECT repo FROM project_knowledge UNION SELECT repo FROM project_decision WHERE status='active'";
    const projectRows = store.handle.prepare(`SELECT repo, COUNT(*) OVER() AS total FROM (${known}) WHERE ? = 1 OR repo IN (SELECT value FROM json_each(?)) ORDER BY repo LIMIT 9`)
      .all(repos === null ? 1 : 0, JSON.stringify(repos ?? []));
    const projectCount = Number(projectRows[0]?.["total"] ?? 0);
    result.omissions.projects = Math.max(0, projectCount - 8);
    for (const project of projectRows.slice(0, 8)) {
      const repo = String(project["repo"]);
      const knowledge: AssignmentCatchUp["projects"][number]["knowledge"] = { status: "unavailable", revision: null, identity: null, sha256: null, instructions: "", sources: [], decisions: [] };
      const row = store.handle.prepare('SELECT * FROM project_knowledge WHERE repo=?').get(repo);
      if (row === undefined) knowledge.status = "none";
      else try {
        const payload = String(row["payload"]), revision = Number(row["revision"]), identity = String(row["identity"]);
        const history = store.handle.prepare('SELECT sha FROM knowledge_change WHERE repo=? AND identity=? AND revision=?').get(repo, identity, revision);
        if (Buffer.byteLength(payload) > 160_000 || !Number.isSafeInteger(revision) || revision < 1 || sha(payload) !== row["sha"] || history?.["sha"] !== row["sha"]) throw Error("invalid stored context");
        const saved = JSON.parse(payload);
        if (typeof saved.instructions !== "string" || !Array.isArray(saved.references) || saved.references.length > 12) throw Error("invalid stored context");
        const sources = saved.references.map((one: Record<string, unknown>) => {
          if (typeof one.id !== "string" || typeof one.title !== "string" || typeof one.content !== "string") throw Error("invalid stored source");
          const id = text(one.id, 80), path = typeof one.path === "string" ? text(one.path, 160) : null;
          return { id, title: text(one.title, 120), kind: path === null ? "saved-note" as const : "repository-document" as const, path,
            sourceRevision: typeof one.sourceRevision === "string" && /^[a-f0-9]{40,64}$/.test(one.sourceRevision) ? one.sourceRevision : null,
            sourceSha: typeof one.sourceSha === "string" && /^[a-f0-9]{40,64}$/.test(one.sourceSha) ? one.sourceSha : null };
        });
        Object.assign(knowledge, { status: "stored", revision, identity: /^[a-f0-9]{64}$/.test(identity) ? identity : null, sha256: String(row["sha"]), instructions: text(saved.instructions, 600), sources });
      } catch { /* Integrity failures are explicit; never replay an older version as current. */ }
      knowledge.decisions = activeDecisionsOf(store, repo, text);
      result.projects.push({ repo, knowledge });
      if (!fits()) { result.projects.pop(); result.omissions.projects++; }
    }
    if (result.omissions.candidateScanLimited) result.omissions.notes.push("Candidate scanning was limited; omitted assignment counts are lower bounds, not a complete project total. Filter by project or read the task list for older work.");
    return result;
  });
}
