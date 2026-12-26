/** Shared source for project exports. Callers establish the audience first. Never take
 * instructions, permissions or index text from a checkout's editable memory.md. */
import { createRequire } from "node:module";
import { scanForSecrets } from "./evidence.js";
import { accountReachesSql, projectAccessAllows, readProjectAccess } from "./project-access.js";
import { currentKnowledge } from "./project-knowledge.js";
import { acceptedIdentities, lessonOf } from "./project-learning.js";
import { ftsQuery, verifiedMemoryDecision, type Decision, type MemoryHit } from "./project-memory.js";
import { asReadOnlyRequest } from "./read-only-request.js";
import type { Store } from "./store.js";

function identities(store: Store, repo: string): Set<string> {
  // CLI projects may be known through a task before the console lists them.
  // Probe the same sources as knownRepos without loading every project.
  if (!store.handle.prepare(`SELECT 1 FROM project WHERE path=?1
    UNION ALL SELECT 1 FROM task_ref WHERE repo=?1
    UNION ALL SELECT 1 FROM capability WHERE repo=?1
    UNION ALL SELECT 1 FROM publication_grant WHERE repo=?1 LIMIT 1`).get(repo)) return new Set();
  try { return asReadOnlyRequest(() => acceptedIdentities(store, repo)); }
  catch { return new Set(); }
}

// Match the decision window used in briefs. Fetch one extra candidate before
// verification so a damaged row cannot hide that older entries were left out.
const SNAPSHOT_LIMIT = 200;

function decisionsFor(store: Store, repo: string, accepted: Set<string>, status: Decision["status"] | "all", limit: number) {
  const rows = store.handle.prepare(`SELECT * FROM project_decision WHERE repo=? AND identity IN (SELECT value FROM json_each(?))
    ${status === "all" ? "" : "AND status=?"} ORDER BY id DESC LIMIT ?`)
    .all(repo, JSON.stringify([...accepted]), ...(status === "all" ? [] : [status]), limit + 1);
  const truncated = rows.length > limit;
  if (truncated) rows.pop();
  const decisions = rows.flatMap(row => {
    const decision = verifiedMemoryDecision(row);
    return decision ? [decision] : [];
  });
  return { decisions, truncated };
}

export function listDecisionsForRepos(store: Store, repos: readonly string[],
  { status = "active", limit = 50 }: { status?: Decision["status"] | "all"; limit?: number }) {
  return repos.flatMap(repo => decisionsFor(store, repo, identities(store, repo), status, limit).decisions)
    .sort((a,b) => b.id - a.id).slice(0, limit);
}

type Category = "all" | Exclude<MemoryHit["kind"], "conversation">;
export function readSnapshotState(store: Store, repo: string, includeKnowledge = true, category: Category = "all") {
  const accepted = identities(store, repo);
  if (!accepted.size) return null;
  const window = category === "all" || category === "decision"
    ? decisionsFor(store, repo, accepted, "active", SNAPSHOT_LIMIT) : { decisions: [], truncated: false };
  const decisions = window.decisions.reverse();
  let truncated = window.truncated;
  const lessons: { id: number; observation: string; action: string }[] = [];
  const policy = category !== "all" && category !== "lesson" ? null : store.handle.prepare("SELECT identity, enabled FROM learning_policy WHERE repo=?").get(repo);
  if (policy?.["enabled"] === 1 && accepted.has(String(policy["identity"]))) {
    // Read standing with the lesson in one SQLite snapshot. Use the same
    // grant decoder and folder gate as Store.accountCanAccess.
    const rows = store.handle.prepare(`SELECT l.*, a.projects_json FROM project_lesson l
      JOIN approver a ON a.name=l.adopted_by AND a.revoked_at IS NULL AND a.role='approver'
      WHERE l.repo=? AND l.status='adopted' AND l.identity IN (SELECT value FROM json_each(?))
      AND ${accountReachesSql("a", "l.repo")}
      AND (l.id, l.adopted_by) IN (SELECT lesson, actor FROM learning_event WHERE repo=? AND action IN ('adopt','readopt'))
      ORDER BY l.id DESC LIMIT ?`).all(repo, JSON.stringify([...accepted]), repo, SNAPSHOT_LIMIT + 1);
    if (rows.length > SNAPSHOT_LIMIT) { truncated = true; rows.pop(); }
    for (const row of rows.reverse()) {
      try {
        const { id, identity, adoptedBy, payload } = lessonOf(row);
        if (!accepted.has(identity) || payload.kind !== "project" || !adoptedBy ||
          !projectAccessAllows(readProjectAccess(row["projects_json"]), repo)) continue;
        lessons.push({ id, observation: payload.observation, action: payload.action });
      } catch { /* Damaged lessons cannot be exported. */ }
    }
  }
  const knowledge: { instructions: string; references: { id: string; title: string; content: string }[] } = { instructions: "", references: [] };
  if (!includeKnowledge) return { decisions, lessons, knowledge, truncated };
  try {
    const saved = currentKnowledge(store, repo, accepted);
    if (!saved.stale) {
      const { instructions, references } = saved.knowledge;
      if (!scanForSecrets(instructions).length) knowledge.instructions = instructions;
      knowledge.references = references.filter(r => /^[a-z0-9_-]{1,80}$/i.test(r.id) && !scanForSecrets(r.id).length &&
        !scanForSecrets(r.title).length && !scanForSecrets(r.content).length).sort((a,b) => a.id.localeCompare(b.id));
    }
  } catch { /* An unverifiable revision contributes no text. */ }
  return { decisions, lessons, knowledge, truncated };
}

/** The shared FTS also contains private conversations and can be stale. Rank only
 * current, verified entries in a disposable index, without writing to the Store. */
export function searchProjectMemoryScoped(store: Store, args: { repos: readonly string[]; query: string;
  category?: Category; limit?: number }) {
  const match = ftsQuery(args.query);
  let truncated = false;
  if (!match || !args.repos.length) return { hits: [], truncated };
  // Loaded here, as store.ts does: Node 22's browser-like tests can't load a module that imports it at the top.
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE hits USING fts5(kind UNINDEXED,ref UNINDEXED,repo UNINDEXED,title,body)");
    const insert = db.prepare("INSERT INTO hits VALUES(?,?,?,?,?)");
    for (const repo of args.repos) {
      const state = readSnapshotState(store, repo, args.category !== "decision" && args.category !== "lesson", args.category);
      if (!state) continue;
      truncated ||= state.truncated;
      const add = (kind: string, ref: string, title: string, body: string) => {
        if (!args.category || args.category === "all" || args.category === kind) insert.run(kind, ref, repo, title, body);
      };
      for (const d of state.decisions) add("decision", String(d.id), d.claim, d.why);
      for (const l of state.lessons) add("lesson", String(l.id), l.observation, l.action);
      if (state.knowledge.instructions) add("instruction", "instructions", "Project instructions", state.knowledge.instructions);
      for (const r of state.knowledge.references) add("reference", r.id, r.title, r.content);
    }
    const hits = db.prepare(`SELECT kind,ref,repo,substr(title,1,200) AS title,substr(snippet(hits,4,'[',']','…',24),1,400) AS snippet
      FROM hits WHERE hits MATCH ? ORDER BY rank LIMIT ?`).all(match, args.limit ?? 12) as unknown as MemoryHit[];
    return { hits, truncated };
  } finally { db.close(); }
}
