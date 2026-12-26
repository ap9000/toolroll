/** Shared source for project exports. Callers establish the audience first. Never take
 * instructions, permissions or index text from a checkout's editable memory.md. */
import { DatabaseSync } from "node:sqlite";
import { scanForSecrets } from "./evidence.js";
import { currentKnowledge } from "./project-knowledge.js";
import { acceptedIdentities, lessonOf } from "./project-learning.js";
import { ftsQuery, verifiedMemoryDecision, type Decision, type MemoryHit } from "./project-memory.js";
import { asReadOnlyRequest } from "./read-only-request.js";
import type { Store } from "./store.js";

function identities(store: Store, repo: string): Set<string> {
  // CLI projects may be known through a task before the console lists them.
  if (!store.handle.prepare("SELECT 1 FROM project WHERE path=?").get(repo) && !store.knownRepos().includes(repo)) return new Set();
  try { return asReadOnlyRequest(() => acceptedIdentities(store, repo)); }
  catch { return new Set(); }
}

function decisionsFor(store: Store, repo: string, accepted: Set<string>, status: Decision["status"] | "all", limit: number) {
  return store.handle.prepare(`SELECT * FROM project_decision WHERE repo=? AND identity IN (SELECT value FROM json_each(?))
    AND (?='all' OR status=?) ORDER BY id DESC LIMIT ?`).all(repo, JSON.stringify([...accepted]), status, status, limit)
    .flatMap(row => {
      const decision = verifiedMemoryDecision(row);
      return decision ? [decision] : [];
    });
}

export function listDecisionsForRepos(store: Store, repos: readonly string[],
  { status = "active", limit = 50 }: { status?: Decision["status"] | "all"; limit?: number }) {
  return repos.flatMap(repo => decisionsFor(store, repo, identities(store, repo), status, limit))
    .sort((a,b) => b.id - a.id).slice(0, limit);
}

export function readSnapshotState(store: Store, repo: string, includeKnowledge = true) {
  const accepted = identities(store, repo);
  if (!accepted.size) return null;
  const decisions = decisionsFor(store, repo, accepted, "active", -1).reverse();
  const lessons: { id: number; observation: string; action: string }[] = [];
  const policy = store.handle.prepare("SELECT identity, enabled FROM learning_policy WHERE repo=?").get(repo);
  if (policy?.["enabled"] === 1 && accepted.has(String(policy["identity"]))) {
    for (const row of store.handle.prepare(`SELECT * FROM project_lesson l WHERE repo=? AND status='adopted'
      AND EXISTS (SELECT 1 FROM learning_event WHERE lesson=l.id AND actor=l.adopted_by AND action IN ('adopt','readopt'))
      ORDER BY id`).all(repo)) {
      try {
        const { id, identity, adoptedBy, payload } = lessonOf(row);
        if (!accepted.has(identity) || payload.kind !== "project" || !adoptedBy ||
          !store.accountCanAccess(adoptedBy, repo) || store.accountOf(adoptedBy)?.role !== "approver") continue;
        lessons.push({ id, observation: payload.observation, action: payload.action });
      } catch { /* Damaged lessons cannot be exported. */ }
    }
  }
  const knowledge: { instructions: string; references: { id: string; title: string; content: string }[] } = { instructions: "", references: [] };
  if (!includeKnowledge) return { decisions, lessons, knowledge };
  try {
    const saved = currentKnowledge(store, repo, accepted);
    if (!saved.stale) {
      const { instructions, references } = saved.knowledge;
      if (!scanForSecrets(instructions).length) knowledge.instructions = instructions;
      knowledge.references = references.filter(r => /^[a-z0-9_-]{1,80}$/i.test(r.id) && !scanForSecrets(r.id).length &&
        !scanForSecrets(r.title).length && !scanForSecrets(r.content).length).sort((a,b) => a.id.localeCompare(b.id));
    }
  } catch { /* An unverifiable revision contributes no text. */ }
  return { decisions, lessons, knowledge };
}

/** The shared FTS also contains private conversations and can be stale. Rank only
 * current, verified entries in a disposable index, without writing to the Store. */
export function searchProjectMemoryScoped(store: Store, args: { repos: readonly string[]; query: string;
  category?: "all" | Exclude<MemoryHit["kind"], "conversation">; limit?: number }): MemoryHit[] {
  const match = ftsQuery(args.query);
  if (!match || !args.repos.length) return [];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE hits USING fts5(kind UNINDEXED,ref UNINDEXED,repo UNINDEXED,title,body)");
    const insert = db.prepare("INSERT INTO hits VALUES(?,?,?,?,?)");
    for (const repo of args.repos) {
      const state = readSnapshotState(store, repo);
      if (!state) continue;
      const add = (kind: string, ref: string, title: string, body: string) => {
        if (!args.category || args.category === "all" || args.category === kind) insert.run(kind, ref, repo, title, body);
      };
      for (const d of state.decisions) add("decision", String(d.id), d.claim, d.why);
      for (const l of state.lessons) add("lesson", String(l.id), l.observation, l.action);
      if (state.knowledge.instructions) add("instruction", "instructions", "Project instructions", state.knowledge.instructions);
      for (const r of state.knowledge.references) add("reference", r.id, r.title, r.content);
    }
    return db.prepare(`SELECT kind,ref,repo,substr(title,1,200) AS title,substr(snippet(hits,4,'[',']','…',24),1,400) AS snippet
      FROM hits WHERE hits MATCH ? ORDER BY rank LIMIT ?`).all(match, args.limit ?? 12) as unknown as MemoryHit[];
  } finally { db.close(); }
}
