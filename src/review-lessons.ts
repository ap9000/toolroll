/**
 * Lessons from reviews. A review may say what would keep one of its findings from coming back. Said once it is only an
 * observation: kept, and given to no one but a later reviewer who may recognize the same cause. Seen in two different tasks
 * of the person's own, it is a lesson: advice that planning and building read, which changes no permission, plan or check.
 *
 * Whether a lesson applies is worked out from its cases each time it is read, never saved, so one that loses a case stops at
 * once. A case is one task and everything that came of it: its revisions, follow-ups, retries and every part of its review.
 * It doesn't count when the task holds words from outside, when its finding turned out wrong, or when a person says so. With
 * two cases of which fewer than two are the person's own, a lesson waits for them to adopt it.
 *
 * Kept in the learning tables: the words in `project_lesson` (they can't be changed), each case in `learning_event` under
 * `lesson:<id>:case:<family>`. Written by the review's own save and by project-learning.ts changeLearning.
 */
import { createHash } from "node:crypto";
import type { ReviewLesson } from "./contracts/review-findings.js";
import { LESSONS_MAX } from "./contracts/review-findings.js";
import { scanForSecrets } from "./evidence.js";
import { accountReachesSql } from "./project-access.js";
import { personApprovalOf } from "./scope.js";
import type { Store } from "./store.js";
import { followedTaskOf, wordsOfTasks } from "./task-source.js";

/** Marks the words of a review's lesson in `project_lesson.payload`; readers of evidence-linked lessons skip it. */
const FORM = "review";
export const REVIEW_LESSON_LIMITS = Object.freeze({
  /** Observations a reviewer is shown. */
  shown: 12,
  /** Observations seen once that a project keeps; the oldest makes room. */
  seenOnce: 40,
  /** Every live lesson and observation of a project. */
  live: 160,
  /** An observation seen once is dropped after this long without a second case. */
  expiresMs: 60 * 86_400_000,
  /** Lessons one run is given. */
  given: 5,
});

export type ReviewedLesson = ReviewLesson & { shown: readonly number[] };
export type LessonCase = { steps: Step[]; goals: string[]; title: string; family: string; task: string; run: number; finding: number; at: string;
  /** `outside`: the task holds words from outside. `wrong`: its finding was closed without a fix after the builder disagreed. */
  state: "counts" | "outside" | "wrong" | "dropped" };
export type LearnedLesson = { owner: string; id: number; version: number; sha: string; rule: string; observation: string; file: string; fromOutside: boolean; adoptedBy: string | null;
  cases: LessonCase[]; lastAt: string; state: "active" | "waiting" | "seen" | "off" };

type Words = { owner: string; form: typeof FORM; kind: "project"; observation: string; action: string; paths: string[]; fromOutside: boolean };
const normalized = (rule: string) => rule.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
/** Learning is on until a person pauses it for the project. Before it was on by default, saving a lesson wrote the switch as
 * off without anyone choosing that: only a pause or a reset is a choice. */
export function learningOn(store: Store, repo: string, accepted: ReadonlySet<string>): boolean {
  const row = store.handle.prepare("SELECT identity, enabled FROM learning_policy WHERE repo = ?").get(repo);
  if (row === undefined) return true;
  if (!accepted.has(String(row["identity"]))) return false;
  if (row["enabled"] === 1) return true;
  const last = store.handle.prepare("SELECT action FROM learning_event WHERE repo = ? AND action IN ('enable','pause','reset') ORDER BY id DESC LIMIT 1").get(repo)?.["action"];
  return last !== "pause" && last !== "reset";
}

function wordsOf(row: Record<string, unknown>): Words | null {
  const raw = String(row["payload"]);
  try {
    const read = JSON.parse(raw) as Partial<Words>;
    return read.form === FORM && sha(raw) === row["sha"] && typeof read.action === "string" && typeof read.observation === "string" && typeof read.paths?.[0] === "string" ? read as Words : null;
  } catch { return null; }
}

// Each case range and each decision has a unique key. Keep the evidence, its current standing and its title in one read.
const WITH_CASES = `l.*, (
  SELECT json_group_array(json_object('id',c.id,'family',substr(c.dedupe,length('lesson:'||l.id||':case:')+1),
    'steps',coalesce(json_extract(c.evidence,'$[0].steps'),json('[]')),
    'goals',coalesce(json_extract(c.evidence,'$[0].goals'),json('[]')),
    'task',t.id,'title',t.title,'run',c.run,'finding',f.id,'at',c.at,'state',
    CASE WHEN d.id IS NOT NULL THEN 'dropped'
      WHEN f.state='closed' AND f.verified_sha IS NULL AND
        (SELECT answer FROM finding_answer WHERE finding=f.id AND state<>'refused' ORDER BY id DESC LIMIT 1)='rejected' THEN 'wrong'
      WHEN c.after_state<>'own' OR json_array_length(c.evidence,'$[0].steps') IS NULL OR EXISTS (
        SELECT 1 FROM json_each(c.evidence,'$[0].steps') step
        LEFT JOIN task_ref parent ON parent.id=json_extract(step.value,'$.ref')
        LEFT JOIN task_scope scope ON scope.task_id=parent.external_id
        LEFT JOIN task_source origin ON origin.task_id=parent.external_id
        LEFT JOIN service_cursor outside ON outside.key='outside-words:'||parent.id
        WHERE parent.repo IS NOT l.repo OR parent.external_id IS NOT json_extract(step.value,'$.id')
          OR outside.value>0 OR origin.at IS NOT json_extract(step.value,'$.origin')
          OR (json_extract(step.value,'$.approval') IS NOT NULL AND (scope.approved_by IS NOT a.name
              OR scope.approved_digest IS NOT scope.digest OR scope.digest IS NOT json_extract(step.value,'$.approval')))
          OR EXISTS (SELECT 1 FROM scope_author WHERE task_id=parent.external_id AND author<>a.name)
      ) THEN 'outside'
      ELSE 'counts' END,
    'valid', r.repo=l.repo AND f.id IS NOT NULL AND json_extract(c.evidence,'$[0].owner')=a.name))
  FROM (SELECT * FROM learning_event WHERE dedupe > 'lesson:'||l.id||':case:' AND dedupe < 'lesson:'||l.id||':case;' LIMIT 1000) c
  LEFT JOIN task t ON t.id=json_extract(c.evidence,'$[0].task')
  LEFT JOIN task_ref r ON r.backend='built-in' AND r.external_id=t.id
  LEFT JOIN finding f ON f.id=json_extract(c.evidence,'$[0].finding')
  LEFT JOIN learning_event d ON d.dedupe='lesson:'||l.id||':dropped:'||substr(c.dedupe,length('lesson:'||l.id||':case:')+1)
) AS cases_json,
(SELECT dedupe FROM learning_event WHERE dedupe > 'adoption:'||l.id||':'||l.version||':' AND dedupe < 'adoption:'||l.id||':'||l.version||';' AND actor=a.name LIMIT 1) AS adoption`;
const PERSON = `CROSS JOIN approver a ON a.name=json_extract(l.payload,'$.owner') AND a.role='approver' AND a.revoked_at IS NULL AND ${accountReachesSql("a", "l.repo")}
  WHERE NOT EXISTS (SELECT 1 FROM learning_event WHERE dedupe='lesson:'||l.id||':lapsed')`;

export const adoptionKey = (id: number, version: number, digest: string) => `adoption:${id}:${version}:${digest}`;
function lessonFrom(row: Record<string, unknown>, now: Date | null): LearnedLesson | null {
  const words = wordsOf(row), id = Number(row["id"]), version = Number(row["version"]);
  if (!words?.owner) return null;
  const cases = JSON.parse(String(row["cases_json"])) as (LessonCase & { id: number; valid: number })[];
  if (!cases.length || cases.length >= 1000 || cases.some(one => one.valid !== 1)) return null;
  cases.sort((a, b) => a.id - b.id);
  const mine = cases.filter(one => one.state === "counts").length, live = mine + cases.filter(one => one.state === "outside").length;
  const adoptedBy = row["adopted_by"] == null ? null : String(row["adopted_by"]), lastAt = cases.at(-1)!.at;
  const digest = sha(JSON.stringify([row["sha"], cases]));
  const adopted = row["status"] === "adopted" && adoptedBy === words.owner && row["adoption"] === adoptionKey(id, version, digest);
  const state = row["status"] === "disabled" ? "off" : mine >= 2 || (adopted && live >= 2) ? "active" : live >= 2 ? "waiting" : "seen";
  if (now && state === "seen" && Date.parse(lastAt) <= now.getTime() - REVIEW_LESSON_LIMITS.expiresMs) return null;
  return { owner: words.owner, id, version, sha: digest, rule: words.action, observation: words.observation, file: words.paths[0]!, fromOutside: words.fromOutside, adoptedBy, cases, lastAt, state };
}

export function learnedLessons(store: Store, repo: string, accepted: ReadonlySet<string>, now: Date | null, includeOff = true, owner?: string): LearnedLesson[] {
  const select = (off: boolean) => store.handle.prepare(`SELECT ${WITH_CASES}
    FROM learning_event e CROSS JOIN project_lesson l ON l.id=e.lesson AND l.repo=e.repo AND l.source=e.run
    ${PERSON} AND e.repo=? AND e.action='case' AND l.status ${off ? "=" : "<>"} 'disabled'
    AND (? IS NULL OR a.name=?) AND l.identity IN (SELECT value FROM json_each(?))
    ORDER BY e.id DESC LIMIT ?`).all(repo, owner ?? null, owner ?? null, JSON.stringify([...accepted]), REVIEW_LESSON_LIMITS.live);
  return [...select(false), ...(includeOff ? select(true) : [])].flatMap(row => lessonFrom(row, now) ?? []);
}
export function learnedLesson(store: Store, repo: string, accepted: ReadonlySet<string>, id: number, now: Date): LearnedLesson | null {
  const row = store.handle.prepare(`SELECT ${WITH_CASES} FROM project_lesson l ${PERSON} AND l.id=? AND l.repo=?`).get(id, repo);
  return row === undefined || !accepted.has(String(row["identity"])) ? null : lessonFrom(row, now);
}

/** A follow-up need not wait for its parent, so the wait ledger alone cannot identify it. */
export function rememberLessonParent(store: Store, from: string, to: string, now: Date): void {
  const parent = store.lookupRef(from), child = store.lookupRef(to);
  if (parent && child && parent.repo === child.repo) store.setServiceCursor(`lesson-parent:${child.id}`, parent.id, now);
}

type Step = { id: string; ref: number; origin: string | null; approval: string | null };
type Work = { owner: string; family: string; goals: Set<string>; steps: Map<string, Step>; mine: boolean };
const ANCESTRY_LIMIT = 64;

/** A run belongs to the current filer. Only a review needs to prove that every contributor was that same person.
 * A replacement points forward in storage. Following the inverse here lets both successors meet at their source
 * without attributing a later replacement's words to the earlier work. */
function workOf(store: Store, repo: string, task: string, purpose: "run" | "review"): Work | null {
  const steps = new Map<string, Step>(), visiting = new Set<string>(), goals = new Set<string>();
  const contributors = new Set<string>(), sources = new Set([task]);
  let owner: string | null = null, family = task, complete = true;
  const remember = (goal: unknown) => {
    if (typeof goal === "string" && goal.trim()) goals.add(sha(goal.replace(/\s+/g, " ").trim().replace(/( — apply the (note|\d+ notes) sent back on build #\d+)+$/, "")));
  };
  const visit = (id: string): void => {
    if (purpose === "run" && owner !== null) return;
    if (visiting.has(id) || steps.size >= ANCESTRY_LIMIT) { complete = false; return; }
    if (steps.has(id)) return;
    const row = store.handle.prepare(`SELECT r.id,r.revision_of,r.revision_origin,r.filed_via,r.filed_by,r.filed_by_kind,
        s.goal,s.proposed_via,o.at AS origin,p.value AS parent,pr.external_id AS copied
      FROM task_ref r JOIN task t ON t.id=r.external_id
      LEFT JOIN task_scope s ON s.task_id=t.id LEFT JOIN task_source o ON o.task_id=t.id
      LEFT JOIN service_cursor p ON p.key='lesson-parent:'||r.id LEFT JOIN task_ref pr ON pr.id=p.value AND pr.repo=r.repo
      WHERE r.backend='built-in' AND r.external_id=? AND r.repo=?`).get(id, repo);
    if (!row) { complete = false; return; }
    const revision = row["revision_of"], kind = row["filed_by_kind"], via = row["filed_via"];
    // Anything else that sends work back, a workflow or the Lead included, does it for the person it is filed under.
    const automatic = via === "automatic-review" || kind === "automation" || (revision != null &&
      (row["revision_origin"] === "automatic-review" || ["automatic review", "toolroll"].includes(String(row["filed_by"]))));
    const approval = !automatic && kind == null && revision == null ? personApprovalOf(store, id) : null;
    const name = automatic ? null : kind === "person" ? row["filed_by"] : approval?.ok ? approval.by : null;
    if (typeof name === "string" && name) {
      owner ??= name;
      contributors.add(name);
    } else if (!automatic && kind != null) complete = false;
    if (purpose === "run" && owner !== null) return;
    visiting.add(id);
    steps.set(id, { id, ref: Number(row["id"]), origin: row["origin"] == null ? null : String(row["origin"]),
      approval: approval?.ok ? store.getScope(id)!.digest : null });
    if (purpose === "review") {
      remember(row["goal"]);
      if (id.startsWith("workflow-")) {
        const token = id.slice("workflow-".length);
        remember(store.handle.prepare("SELECT json_extract(document,'$.goal') AS goal FROM workflow_preview WHERE token=? AND task_id=? AND repo=?").get(token, id, repo)?.["goal"]);
      }
      for (const author of store.handle.prepare("SELECT DISTINCT author FROM scope_author WHERE task_id=? LIMIT 2").all(id)) contributors.add(String(author["author"]));
    }
    const parents = new Set<string>();
    const add = (parent: unknown, separate = false) => {
      if (typeof parent !== "string" || !parent) { complete = false; return; }
      parents.add(parent);
      if (separate) sources.add(parent);
    };
    if (revision != null) add(revision);
    const followed = followedTaskOf(store, id);
    if (followed) add(followed);
    if (row["parent"] != null || via === "recipe:own-copy" || via === "recipe:task-copy") add(row["copied"], true);
    if (row["proposed_via"] === "scout") {
      const match = /-r(\d+)-f\d+$/.exec(id), report = match && store.getRun(Number(match[1]));
      const original = report && store.externalIdFor(report.taskRef);
      add(original && id.startsWith(original.slice(0, 40) + "-r") ? original : null, true);
    }
    for (const prior of store.handle.prepare(`SELECT r.external_id FROM task_replacement x
        LEFT JOIN task_ref r ON r.id=x.task_ref AND r.repo=? WHERE x.successor=? LIMIT ?`).all(repo, id, ANCESTRY_LIMIT + 1)) add(prior["external_id"], true);
    if (parents.size === 0 && !name) complete = false;
    for (const parent of parents) {
      if (family === id) family = parent;
      visit(parent);
    }
    visiting.delete(id);
  };
  visit(task);
  if (!owner || store.accountOf(owner)?.role !== "approver" || !store.accountCanAccess(owner, repo)) return null;
  const mine = purpose === "review" && complete && contributors.size === 1 && wordsOfTasks(store, [...sources]).words === "own";
  return { owner, family, goals, steps, mine };
}

function mayPoint(one: LearnedLesson, work: Work): boolean {
  if (one.state === "off" || work.owner !== one.owner || (work.mine && (one.fromOutside || one.cases[0]?.state === "outside"))) return false;
  return one.cases.every(at => !work.steps.has(at.family) && !work.steps.has(at.task) &&
    !at.steps.some(step => work.steps.has(step.id)) && !at.goals.some(goal => work.goals.has(goal)));
}

/** What a review of this task may recognize: the same file first, then the same folder, then the newest. */
export function lessonsForReview(store: Store, repo: string, accepted: ReadonlySet<string>, taskId: string, files: readonly string[], now: Date): { id: number; file: string; rule: string }[] {
  const work = workOf(store, repo, taskId, "review");
  if (!work) return [];
  const folder = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
  const folders = new Set(files.map(folder)), near = (one: LearnedLesson) => files.includes(one.file) ? 0 : folders.has(folder(one.file)) ? 1 : 2;
  return learnedLessons(store, repo, accepted, now, false, work.owner).filter(one => mayPoint(one, work))
    .sort((a, b) => near(a) - near(b) || b.lastAt.localeCompare(a.lastAt)).slice(0, REVIEW_LESSON_LIMITS.shown).map(({ id, file, rule }) => ({ id, file, rule }));
}

/** The lessons that apply to a run: those from a file its task may change first, then the newest. */
export function lessonsForRun(store: Store, repo: string, accepted: ReadonlySet<string>, touches: readonly string[], now: Date, task: string): LearnedLesson[] {
  const work = workOf(store, repo, task, "run");
  if (!work) return [];
  const near = (one: LearnedLesson) => touches.includes(one.file) ? 0 : 1;
  return learnedLessons(store, repo, accepted, now, false, work.owner).filter(one => one.state === "active").sort((a, b) => near(a) - near(b) || b.lastAt.localeCompare(a.lastAt)).slice(0, REVIEW_LESSON_LIMITS.given);
}

// The project history includes every run. Index only first use, by person and time, for the Lead.
const appliesPrefix = (repo: string, owner: string) => `lesson-applies:${sha(JSON.stringify([repo, owner]))}:`;
const sortable = (n: number) => String(n).padStart(16, "0");

/** Lessons that began to apply after `since`, oldest first, for the Lead's next message. */
export function newlyApplied(store: Store, repos: readonly string[], since: string, limit: number, owner: string, access: typeof import("./project-learning.js").learningAccess): { id: number; repo: string; rule: string }[] {
  const found: { id: number; repo: string; rule: string; event: number }[] = [];
  for (const repo of repos) {
    const prefix = appliesPrefix(repo, owner);
    const rows = store.handle.prepare(`SELECT ${WITH_CASES}, e.id AS event
      FROM service_cursor i CROSS JOIN learning_event e ON e.id=i.value
      CROSS JOIN project_lesson l ON l.id=e.lesson AND l.repo=e.repo
      ${PERSON} AND i.key>? AND i.key<? AND e.repo=? AND e.action='applies' AND e.at>? AND a.name=?
      ORDER BY i.key DESC LIMIT ?`).all(prefix + sortable(Date.parse(since)) + ";", prefix + "z", repo, since, owner, limit);
    if (!rows.length) continue;
    const current = access(store, repo);
    if (!current || !learningOn(store, repo, current.accepted)) continue;
    for (const row of rows) {
      if (!current.accepted.has(String(row["identity"]))) continue;
      const one = lessonFrom(row, null);
      if (one?.state === "active") found.push({ id: one.id, repo, rule: one.rule, event: Number(row["event"]) });
    }
  }
  return found.sort((a, b) => a.event - b.event).slice(-limit);
}

function note(store: Store, at: { repo: string; lesson: number; run: number | null; actor: string; now: Date }, key: string, action: string, after: string, reason: string, evidence: unknown[] = []): number {
  const saved = store.handle.prepare("INSERT OR IGNORE INTO learning_event(repo,actor,at,action,before_state,after_state,reason,lesson,run,evidence,dedupe) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .run(at.repo, at.actor, at.now.toISOString(), action, "", after, reason, at.lesson, at.run, JSON.stringify(evidence), `lesson:${at.lesson}:${key}`);
  if (saved.changes) return Number(saved.lastInsertRowid);
  if (!store.handle.prepare("SELECT 1 FROM learning_event WHERE dedupe=?").get(`lesson:${at.lesson}:${key}`))
    throw Error("The lesson history could not be saved.");
  return 0;
}
/** A person says this case doesn't count. Once said, it stays. */
export function dropCase(store: Store, at: { repo: string; lesson: number; actor: string; now: Date }, family: string): void {
  note(store, { ...at, run: null }, `dropped:${family}`, "case-dropped", "dropped", "This case doesn't count.");
}
function lapse(store: Store, repo: string, lesson: number, now: Date): void {
  if (note(store, { repo, lesson, run: null, actor: "controller", now }, "lapsed", "lapse", "dropped", "Not seen in a second task.")) store.handle.prepare("UPDATE project_lesson SET status = 'disabled', version = version + 1 WHERE id = ?").run(lesson);
}

type LessonInput = { repo: string; identity: string; accepted: ReadonlySet<string>; taskId: string; run: number; reviewer: number; lessons: readonly ReviewedLesson[] };
const ruleKey = (identity: string, owner: string, rule: string) => `lesson-rule:${sha(JSON.stringify([identity, owner, normalized(rule)]))}`;

export function prepareReviewLessons(store: Store, input: LessonInput) {
  const { repo, accepted, taskId } = input;
  const version = store.handle.prepare("PRAGMA data_version").get()?.["data_version"];
  const work = learningOn(store, repo, accepted) ? workOf(store, repo, taskId, "review") : null;
  if (!work) return { version, work };
  const all = learnedLessons(store, repo, accepted, null, false, work.owner);
  const matches = new Set<number>();
  for (const lesson of input.lessons.slice(0, LESSONS_MAX)) {
    if (!("same" in lesson) || !lesson.shown.includes(lesson.same)) continue;
    const known = all.find(one => one.id === lesson.same);
    if (known && mayPoint(known, work)) matches.add(known.id);
  }
  return { version, work, all, matches };
}

/**
 * Keep what a finished review left, inside the transaction that saves the review. `findingOf` gives the saved finding a
 * lesson names; one without it is left out. Returns the lessons that apply from now on because of this review, each once ever.
 */
export function recordReviewLessons(store: Store, input: LessonInput & { findingOf: (one: ReviewLesson) => number | null }, now: Date, prepared: ReturnType<typeof prepareReviewLessons> | null = prepareReviewLessons(store, input)): { id: number; rule: string; cases: number }[] {
  const { repo, accepted, taskId, run } = input, applies: { id: number; rule: string; cases: number }[] = [];
  if (prepared && prepared.version !== store.handle.prepare("PRAGMA data_version").get()?.["data_version"]) {
    prepared = prepareReviewLessons(store, input);
  }
  if (!prepared?.work || !learningOn(store, repo, accepted)) return applies;
  const { work } = prepared;
  const matches = new Set(prepared.matches);
  const all = prepared.all.filter(one => {
    if (one.state !== "seen" || Date.parse(one.lastAt) > now.getTime() - REVIEW_LESSON_LIMITS.expiresMs) return true;
    lapse(store, repo, one.id, now);
    return false;
  });
  const once = all.filter(one => one.state === "seen");
  const actor = `reviewer:${store.getRun(input.reviewer)?.provider ?? "unknown"}`;
  let size = all.length;
  for (const lesson of input.lessons.slice(0, LESSONS_MAX)) {
    const finding = input.findingOf(lesson);
    if (finding === null) continue;
    let id: number;
    if ("same" in lesson) {
      if (!matches.has(lesson.same) || !all.some(one => one.id === lesson.same)) continue;
      id = lesson.same;
    } else {
      const seen = store.handle.prepare("SELECT summary, file FROM finding WHERE id = ?").get(finding);
      // A secret is already taken out of the review's reply, and leaves its mark: such a rule is dropped, not kept in part.
      if (seen === undefined || seen["file"] === null || lesson.rule.includes("[redacted") || scanForSecrets(lesson.rule).length > 0) continue;
      const words = JSON.stringify({ owner: work.owner, form: FORM, kind: "project", observation: String(seen["summary"]), action: lesson.rule, paths: [String(seen["file"])], fromOutside: !work.mine } satisfies Words);
      // A disabled rule may be older than the whole display window.
      const owner = work.owner;
      if ([...accepted].some(identity => {
        const previous = store.serviceCursor(ruleKey(identity, owner, lesson.rule));
        return previous && !store.handle.prepare("SELECT 1 FROM learning_event WHERE dedupe=?").get(`lesson:${previous}:lapsed`);
      })) continue;
      // The oldest one seen once makes room. Lessons that apply or wait are never pushed out.
      if (once.length >= REVIEW_LESSON_LIMITS.seenOnce || size >= REVIEW_LESSON_LIMITS.live) {
        const oldest = once.pop();
        if (oldest === undefined) continue;
        lapse(store, repo, oldest.id, now);
        matches.delete(oldest.id);
        size--;
      }
      const made = store.handle.prepare("INSERT OR IGNORE INTO project_lesson(repo,identity,source,reviewer,finding,payload,sha,status) VALUES (?,?,?,?,?,?,?,'proposed')").run(repo, input.identity, run, input.reviewer, sha(lesson.rule), words, sha(words));
      if (Number(made.changes) !== 1) {
        if (!store.handle.prepare("SELECT 1 FROM project_lesson WHERE source=? AND finding=?").get(run, sha(lesson.rule)))
          throw Error("The lesson could not be saved.");
        continue;
      }
      id = Number(made.lastInsertRowid);
      store.setServiceCursor(ruleKey(input.identity, owner, lesson.rule), id, now);
      size++;
    }
    note(store, { repo, lesson: id, run, actor, now }, `case:${work.family}`, "case", work.mine ? "own" : "outside", "A review found this.", [{ task: taskId, finding, owner: work.owner, steps: [...work.steps.values()], goals: [...work.goals] }]);
    const after = learnedLesson(store, repo, accepted, id, now);
    if (after?.state === "seen" && !matches.has(id)) once.unshift(after);
    else if (after && after.state !== "seen") {
      const at = once.findIndex(one => one.id === id);
      if (at >= 0) once.splice(at, 1);
    }
    if (after?.state !== "active") continue;
    const first = note(store, { repo, lesson: id, run, actor: "controller", now }, "applies", "applies", "active", "Seen in two of your tasks.");
    if (first) {
      store.setServiceCursor(`${appliesPrefix(repo, work.owner)}${sortable(now.getTime())}:${sortable(first)}`, first, now);
      applies.push({ id, rule: after.rule, cases: after.cases.filter(one => one.state === "counts").length });
    }
  }
  return applies;
}
