/**
 * Project memory (2026-09-21): the durable "why" beside project knowledge
 * and lessons, in the same database. A decision is one settled choice with
 * its rationale, who made it, when, and where it came from; it is never
 * an instruction or a permission. One search index (SQLite FTS5) spans
 * instructions, references, lessons, decisions and the conversations a
 * person may read, scoped per project and audience. Nothing here calls a
 * model; the backward pass that proposes edits lives in memory-pass.ts.
 */
import { ALL_PROJECTS_HISTORY, personalHistory } from './principal.js';
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { currentActor } from './actor.js';
import { activeRemote } from './remote-run.js';
import type { Store } from './store.js';
import { scanForSecrets } from './evidence.js';
import { learningIdentity } from './project-learning.js';
import { endNoteWatch } from './lesson-notes.js';
import { syncProjectMemoryFiles } from './memory-snapshot.js';
import { TEXT_LIMITS } from './text-limits.js';
import { contractError } from './contracts/contract.js';
import { DECISION_CHANGE_VERSION, decisionChangeSchema, decisionRecordSchema, decisionSchema, type Decision, type DecisionChange, type DecisionDraft, type DecisionLine, type DecisionRecord } from './contracts/project-memory.js';

export type { Decision, DecisionDraft, DecisionLine };


const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
function clean(value: string, bytes: number, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw Error(`${label} is required.`);
  if (Buffer.byteLength(trimmed) > bytes || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f�]/u.test(trimmed)) throw Error(`${label} is too long or is not readable text.`);
  if (scanForSecrets(trimmed).length) throw Error('Remove credentials or secrets before saving.');
  return trimmed;
}
function admission(store: Store, repo: string, actor: string, write = false): string {
  if (!store.schemaCurrent() || !store.accountCanAccess(actor, repo) || (write && store.accountOf(actor)?.role !== 'approver')) throw Error('Project memory is outside your access.');
  return learningIdentity(repo);
}
/** A decision row through its schema; null when the row does not read as one (it is then unverifiable). */
function decisionOf(row: Record<string, unknown>): Decision | null {
  const read = decisionSchema.safeParse({ id: Number(row['id']), repo: String(row['repo']), revision: Number(row['revision']), claim: String(row['claim']), why: String(row['why']),
    status: row['status'], supersedes: row['supersedes'] === null ? null : Number(row['supersedes']),
    decidedBy: String(row['decided_by']), decidedAt: String(row['decided_at']), sourceKind: row['source_kind'],
    sourceRef: row['source_ref'] === null ? null : String(row['source_ref']), recordedBy: String(row['recorded_by']) });
  return read.success ? read.data : null;
}
const digestOf = (d: DecisionRecord): string => sha(JSON.stringify([d.repo, d.revision, d.claim, d.why, d.status, d.supersedes, d.decidedBy, d.decidedAt, d.sourceKind, d.sourceRef, d.recordedBy]));
/** A record or history entry through its schema before it is written; a refusal names the field. */
function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const read = schema.safeParse(value);
  if (!read.success) throw Error(`This decision could not be saved: ${contractError(read.error).join('; ')}`);
  return read.data;
}
const history = (payload: Omit<DecisionChange, 'version'>): string => JSON.stringify(checked(decisionChangeSchema, { version: DECISION_CHANGE_VERSION, ...payload }));

export function listDecisions(store: Store, repo: string, actor: string, options: { status?: Decision['status'] | 'all'; limit?: number } = {}): Decision[] {
  admission(store, repo, actor);
  const status = options.status ?? 'active', limit = Math.min(200, Math.max(1, options.limit ?? 50));
  return store.handle.prepare(`SELECT * FROM project_decision WHERE repo=? AND (?='all' OR status=?) ORDER BY id DESC LIMIT ?`).all(repo, status, status, limit)
    .flatMap(row => { const d = decisionOf(row as Record<string, unknown>); return d === null ? [] : [d]; })
    .filter(d => digestOf(d) === String((store.handle.prepare('SELECT sha FROM project_decision WHERE id=?').get(d.id) as Record<string, unknown>)['sha']));
}
export function getDecision(store: Store, repo: string, actor: string, id: number): Decision | null {
  admission(store, repo, actor);
  const row = store.handle.prepare('SELECT * FROM project_decision WHERE id=? AND repo=?').get(id, repo) as Record<string, unknown> | undefined;
  if (!row) return null;
  const d = decisionOf(row);
  if (d === null || digestOf(d) !== String(row['sha'])) throw Error('This decision could not be verified.');
  return d;
}

/**
 * Project memory is changed by a person (like `knowledge apply`, project-knowledge.ts applySavedKnowledge): never in the
 * lead's chain and never inside a remote run (an API token), whatever credential reached here. The lead proposes (chat
 * cards decision_record/decision_retire) and a person confirms. Every writer here and in memory-pass.ts calls this first,
 * and again inside its transaction beside the person's standing (`admission`), so a revocation made since the caller
 * proved them is seen by the write.
 */
export function refuseLeadMemoryWrite(): void {
  if (currentActor()?.lead === true) throw Error('Project memory is changed by a person, not the lead.');
  if (currentActor()?.grok === true) throw Error('Project memory is changed by a person, not Grok Bot.');
  if (activeRemote() !== null) throw Error('Project memory is changed by a person with their own password, not an API token.');
}

/** Record one settled choice. A superseding decision retires the older one in the same transaction. */
export function recordDecision(store: Store, args: { repo: string; actor: string; draft: DecisionDraft }, now = new Date()): Decision {
  refuseLeadMemoryWrite();
  const identity = admission(store, args.repo, args.actor, true);
  const claim = clean(args.draft.claim, TEXT_LIMITS.decisionClaimBytes, 'The decision'), why = clean(args.draft.why, TEXT_LIMITS.decisionWhyBytes, 'The reason');
  const decidedBy = args.draft.decidedBy === undefined ? args.actor : clean(args.draft.decidedBy, TEXT_LIMITS.decisionByBytes, 'Who decided');
  const decidedAt = args.draft.decidedAt ?? now.toISOString();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(decidedAt)) throw Error('When it was decided must be an ISO timestamp.');
  const sourceKind = args.draft.sourceKind ?? 'manual';
  const sourceRef = args.draft.sourceRef === undefined || args.draft.sourceRef === null ? null : clean(String(args.draft.sourceRef), TEXT_LIMITS.decisionSourceBytes, 'The source');
  const created = store.transact(() => {
    refuseLeadMemoryWrite();
    admission(store, args.repo, args.actor, true);
    let supersedes: number | null = null;
    if (args.draft.supersedes !== undefined && args.draft.supersedes !== null) {
      const older = getDecision(store, args.repo, args.actor, Number(args.draft.supersedes));
      if (older === null || older.status !== 'active') throw Error('The decision being replaced is not active.');
      supersedes = older.id;
    }
    const record = checked(decisionRecordSchema, { repo: args.repo, revision: 1, claim, why, status: 'active', supersedes, decidedBy, decidedAt, sourceKind, sourceRef, recordedBy: args.actor });
    const inserted = store.handle.prepare(`INSERT INTO project_decision(repo,identity,revision,claim,why,status,supersedes,decided_by,decided_at,source_kind,source_ref,recorded_by,sha)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(args.repo, identity, 1, claim, why, 'active', supersedes, decidedBy, decidedAt, sourceKind, sourceRef, args.actor, digestOf(record));
    const id = Number(inserted.lastInsertRowid);
    store.handle.prepare('INSERT INTO decision_change(decision,revision,actor,at,action,payload,sha) VALUES (?,?,?,?,?,?,?)').run(id, 1, args.actor, now.toISOString(), 'record', history(record), digestOf(record));
    if (supersedes !== null) changeStatus(store, args.repo, args.actor, supersedes, 'superseded', `Replaced by decision ${id}.`, now);
    reindexProjectMemory(store, args.repo);
    return { id, ...record };
  });
  syncProjectMemoryFiles(store, args.repo);
  return created;
}
/** A decision no longer active, with its history row. Inside the caller's transaction; memory-tidy.ts merges through it. */
export function changeDecisionStatus(store: Store, repo: string, actor: string, id: number, status: 'superseded' | 'retired', reason: string, now: Date): Decision {
  return changeStatus(store, repo, actor, id, status, reason, now);
}
/** A retired or superseded decision active again (memory-tidy.ts restore and unmerge), with its history row. Inside the
 * caller's transaction, which has proved the person. */
export function reactivateDecision(store: Store, repo: string, actor: string, id: number, action: string, reason: string, now: Date): Decision {
  const existing = getDecision(store, repo, actor, id);
  if (existing === null) throw Error('That decision is unavailable.');
  if (existing.status === 'active') throw Error('That decision is already active.');
  const { id: _id, ...was } = existing;
  const next: DecisionRecord = { ...was, revision: existing.revision + 1, status: 'active' };
  store.handle.prepare('UPDATE project_decision SET revision=?,status=?,sha=? WHERE id=?').run(next.revision, 'active', digestOf(next), id);
  store.handle.prepare('INSERT INTO decision_change(decision,revision,actor,at,action,payload,sha) VALUES (?,?,?,?,?,?,?)').run(id, next.revision, actor, now.toISOString(), action, history({ reason }), digestOf(next));
  return { id, ...next };
}
function changeStatus(store: Store, repo: string, actor: string, id: number, status: 'superseded' | 'retired', reason: string, now: Date): Decision {
  const existing = getDecision(store, repo, actor, id);
  if (existing === null) throw Error('That decision is unavailable.');
  if (existing.status !== 'active') throw Error('That decision is no longer active.');
  const { id: _id, ...was } = existing;
  const next: DecisionRecord = { ...was, revision: existing.revision + 1, status };
  store.handle.prepare('UPDATE project_decision SET revision=?,status=?,sha=? WHERE id=?').run(next.revision, status, digestOf(next), id);
  store.handle.prepare('INSERT INTO decision_change(decision,revision,actor,at,action,payload,sha) VALUES (?,?,?,?,?,?,?)').run(id, next.revision, actor, now.toISOString(), status, history({ reason }), digestOf(next));
  endNoteWatch(store, existing.sourceRef, now);
  return { id, ...next };
}
/** Retire a decision that no longer holds; history keeps it. */
export function retireDecision(store: Store, args: { repo: string; actor: string; id: number; reason: string }, now = new Date()): Decision {
  refuseLeadMemoryWrite();
  admission(store, args.repo, args.actor, true);
  const reason = clean(args.reason, TEXT_LIMITS.decisionRetireBytes, 'The reason');
  const retired = store.transact(() => { refuseLeadMemoryWrite(); admission(store, args.repo, args.actor, true); const d = changeStatus(store, args.repo, args.actor, args.id, 'retired', reason, now); reindexProjectMemory(store, args.repo); return d; });
  syncProjectMemoryFiles(store, args.repo);
  return retired;
}
export function decisionHistory(store: Store, repo: string, actor: string, id: number): { revision: number; actor: string; at: string; action: string }[] {
  admission(store, repo, actor);
  return store.handle.prepare('SELECT revision,actor,at,action FROM decision_change WHERE decision=? ORDER BY revision').all(id)
    .map(row => ({ revision: Number(row['revision']), actor: String(row['actor']), at: String(row['at']), action: String(row['action']) }));
}

// ---- context: the lean brief ----------------------------------------------------

const COMMON = new Set(['the','and','for','with','this','that','from','have','should','will','into','our','use','not','are','was']);
const tokens = (s: string) => new Set((s.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []).filter(t => !COMMON.has(t)));
/**
 * The decisions worth one line each in a brief: relevant to the query first,
 * then newest, with a short reason within the same byte budget. Full reasons load by id.
 */
export function decisionLines(store: Store, repo: string, query: string, options: { limit?: number; bytes?: number } = {}): DecisionLine[] {
  const rows = store.handle.prepare("SELECT id,claim,why,decided_at,revision FROM project_decision WHERE repo=? AND status='active' ORDER BY id DESC LIMIT 200").all(repo);
  const q = tokens(query);
  const ranked = rows.map(row => { const claim = String(row['claim']); const score = [...tokens(claim)].reduce((n, t) => n + (q.has(t) ? 3 : 0), 0) + [...tokens(String(row['why']))].reduce((n, t) => n + (q.has(t) ? 1 : 0), 0);
    return { line: { id: Number(row['id']), claim, why: String(row['why']).slice(0, 300), decidedAt: String(row['decided_at']), revision: Number(row['revision']) }, score }; })
    .sort((a, b) => b.score - a.score || b.line.id - a.line.id);
  const limit = options.limit ?? 8, bytes = options.bytes ?? TEXT_LIMITS.knowledgeDecisionsBytes, out: DecisionLine[] = [];
  for (const { line } of ranked) {
    if (out.length >= limit) break;
    if (Buffer.byteLength(JSON.stringify([...out, line])) > bytes) break;
    out.push(line);
  }
  return out;
}

// ---- search ------------------------------------------------------------------------

export type MemoryHit = { kind: 'instruction' | 'reference' | 'lesson' | 'decision' | 'conversation'; ref: string; repo: string; title: string; snippet: string };

/** Rebuild the index rows for one project from the stores of record. */
export function reindexProjectMemory(store: Store, repo: string): void {
  const insert = store.handle.prepare('INSERT INTO memory_search(kind,ref,repo,scope,title,body) VALUES (?,?,?,?,?,?)');
  store.transact(() => {
    store.handle.prepare("DELETE FROM memory_search WHERE repo=? AND kind IN ('instruction','reference','lesson','decision')").run(repo);
    const knowledge = store.handle.prepare('SELECT payload FROM project_knowledge WHERE repo=?').get(repo);
    if (knowledge) {
      try {
        const saved = JSON.parse(String(knowledge['payload'])) as { instructions?: string; references?: { id: string; title: string; content: string }[] };
        if (saved.instructions) insert.run('instruction', 'instructions', repo, 'project', 'Project instructions', saved.instructions);
        for (const ref of saved.references ?? []) insert.run('reference', ref.id, repo, 'project', ref.title, ref.content);
      } catch { /* unreadable knowledge is reported by its own page */ }
    }
    for (const row of store.handle.prepare("SELECT id,payload,status FROM project_lesson WHERE repo=? AND status IN ('proposed','adopted')").all(repo)) {
      try { const p = JSON.parse(String(row['payload'])) as { observation?: string; action?: string }; insert.run('lesson', String(row['id']), repo, 'project', String(p.observation ?? '').slice(0, 200), `${p.action ?? ''} [${row['status']}]`); } catch { /* skip */ }
    }
    for (const row of store.handle.prepare("SELECT id,claim,why FROM project_decision WHERE repo=? AND status='active'").all(repo)) insert.run('decision', String(row['id']), repo, 'project', String(row['claim']), String(row['why']));
  });
}

/** Index conversation messages incrementally: private threads under their person, team conversations under their id and each project they cover.
 * A message still waiting for a turn is not indexed: it is indexed when a turn takes it (the admitted-turn pass below,
 * with the words the turn took), so a withdrawn, removed or edited waiting message never reaches search. */
function reindexConversations(store: Store): void {
  const key = 'memory-search:messages', admittedKey = 'memory-search:admitted';
  const cursor = store.serviceCursor(key);
  const rows = store.handle.prepare('SELECT m.id,m.thread,m.role,m.text,m.pending,t.approver FROM lead_message m JOIN lead_thread t ON t.id=m.thread WHERE m.id>? ORDER BY m.id LIMIT 500').all(cursor);
  const insert = store.handle.prepare('INSERT INTO memory_search(kind,ref,repo,scope,title,body) VALUES (?,?,?,?,?,?)');
  const teamOf = store.handle.prepare('SELECT id, projects_json FROM team_conversation WHERE thread=?');
  const indexOne = (row: Record<string, unknown>): void => {
    const id = Number(row['id']);
    // Indexed exactly as stored (the search proves a hit against the stored words); blank means nothing to index.
    const text = String(row['text']);
    if (!text.trim() || text.length > 20_000) return;
    const team = teamOf.get(Number(row['thread']));
    if (team) {
      let projects: string[] = [];
      try { projects = JSON.parse(String(team['projects_json'])) as string[]; } catch { projects = []; }
      for (const repo of projects.length ? projects : ['']) insert.run('conversation', `message:${id}`, repo, `conversation:${String(team['id'])}`, `${row['role']} in a team conversation`, text);
    } else insert.run('conversation', `message:${id}`, '', `approver:${String(row['approver'])}`, `${row['role']} in a private chat`, text);
  };
  store.transact(() => {
    let last = cursor;
    for (const row of rows) {
      last = Number(row['id']);
      if (Number(row['pending']) === 1) continue;
      indexOne(row);
    }
    if (rows.length > 0) store.setServiceCursor(key, last, new Date());
    // Messages that waited and were then admitted (a personal queue row or a team room message bound to a turn since the
    // last pass): one the walk passed while it waited (at or below the cursor this pass started from) is indexed now,
    // with the words its turn took. One past it is left to the walk, so nothing is indexed twice. Found by the turn
    // indexes on both queues: only queued messages are visited, never every turn. (After an update from before v128, a
    // team message already indexed when it was saved gains a second copy once; search counts each entry once.)
    const turnCursor = store.serviceCursor(admittedKey);
    const admitted = store.handle.prepare(`SELECT message, turn FROM (SELECT message, turn_id AS turn FROM lead_queue WHERE turn_id > ?
      UNION ALL SELECT message, turn_id AS turn FROM team_message WHERE turn_id > ?) ORDER BY turn LIMIT 500`).all(turnCursor, turnCursor);
    if (admitted.length === 0) return;
    const taken = store.handle.prepare("SELECT m.id,m.thread,m.role,m.text,t.approver FROM lead_message m JOIN lead_thread t ON t.id=m.thread WHERE m.id=? AND m.pending=0 AND m.id<=?");
    for (const one of admitted) { const row = taken.get(Number(one['message']), cursor); if (row !== undefined) indexOne(row); }
    store.setServiceCursor(admittedKey, Number(admitted.at(-1)!['turn']), new Date());
  });
}

const ftsQuery = (query: string): string => {
  const terms = (query.match(/[\p{L}\p{N}_-]{2,}/gu) ?? []).slice(0, 12).map(t => `"${t.replaceAll('"', '')}"`);
  return terms.join(' ');
};

const MEMORY_STOP_WORDS = new Set([
  'a', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'get', 'got', 'had', 'has', 'have', 'here', 'how', 'if',
  'in', 'into', 'is', 'it', 'its', 'just', 'let', 'lets', 'like', 'make', 'may', 'me', 'more',
  'my', 'need', 'no', 'not', 'now', 'of', 'on', 'one', 'only', 'or', 'our', 'out', 'please',
  'put', 'run', 'see', 'set', 'should', 'so', 'some', 'still', 'take', 'tell', 'than', 'that',
  'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this', 'to', 'too', 'up', 'us',
  'use', 'using', 'want', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why',
  'will', 'with', 'would', 'you', 'your',
]);

/** Natural-language OR query for up-front DATA memory hits: drops stop words and prefix-matches 4+ char stems. */
const relevantFtsQuery = (query: string): string => {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of query.match(/[\p{L}\p{N}_]{2,}/gu) ?? []) {
    const lower = raw.toLowerCase();
    if (MEMORY_STOP_WORDS.has(lower) || seen.has(lower)) continue;
    seen.add(lower);
    const clean = lower.replaceAll('"', '');
    terms.push(clean.length >= 4 ? `"${clean}"*` : `"${clean}"`);
    if (terms.length >= 10) break;
  }
  return terms.join(' OR ');
};

/** Which conversation scopes a memory search may read: the person's own personal scope (private chat + rooms they
 * actively belong to), one shared room (only that room, if they actively belong to it — never private chats or other
 * rooms), or project entries alone. */
type MemoryConversationScope = { kind: 'personal' } | { kind: 'room'; id: string } | { kind: 'project-only' };

function runMemoryQuery(store: Store, args: { actor: string; repos: readonly string[]; match: string; limit: number; conversationScope?: MemoryConversationScope }): MemoryHit[] {
  reindexConversations(store);
  const repos = args.repos.filter(repo => store.accountCanAccess(args.actor, repo));
  // Project entries are few; rebuilding them per search keeps the index a
  // derived view of the stores of record rather than a second source.
  for (const repo of repos) reindexProjectMemory(store, repo);
  const mode = args.conversationScope ?? { kind: 'personal' as const };
  let scopes: string[];
  if (mode.kind === 'project-only') {
    scopes = ['project'];
  } else if (mode.kind === 'room') {
    const member = store.handle.prepare('SELECT 1 FROM team_participant WHERE account=? AND conversation=? AND active=1').get(args.actor, mode.id);
    scopes = member === undefined ? ['project'] : ['project', `conversation:${mode.id}`];
  } else {
    const conversations = store.handle.prepare('SELECT conversation FROM team_participant WHERE account=? AND active=1').all(args.actor).map(row => `conversation:${String(row['conversation'])}`);
    scopes = ['project', `approver:${args.actor}`, ...conversations];
  }
  const limit = Math.min(50, Math.max(1, args.limit));
  const account = store.accountOf(args.actor);
  const history = account?.revokedAt === null ? personalHistory(account.generation, account.projects === null ? null : repos) : null;
  const rows = store.handle.prepare(`SELECT kind, ref, repo, scope, title, snippet(memory_search, 5, '[', ']', '…', 24) AS snippet FROM memory_search
    WHERE memory_search MATCH ? AND scope IN (SELECT value FROM json_each(?)) AND (repo='' OR repo IN (SELECT value FROM json_each(?)))
      AND (kind<>'conversation' OR EXISTS (SELECT 1 FROM lead_message m JOIN lead_thread t ON t.id=m.thread
        WHERE m.id=CAST(substr(memory_search.ref, 9) AS INTEGER) AND m.pending=0
        AND (memory_search.scope<>? OR (t.approver=? AND (? OR t.ceiling_digest=?)))
        AND (m.text = memory_search.body OR trim(m.text, ' '||char(9)||char(10)||char(13)) = memory_search.body)))
    ORDER BY bm25(memory_search) LIMIT ?`)
    .all(args.match, JSON.stringify(scopes), JSON.stringify(repos),
      `approver:${args.actor}`, args.actor, Number(history === ALL_PROJECTS_HISTORY), history, limit * 2);
  // One hit per entry and place: a message indexed before it waited and again when its turn took it counts once.
  const seen = new Set<string>();
  return rows.filter(row => { const key = `${row['kind']}\u0000${row['ref']}\u0000${row['repo']}\u0000${row['scope']}`; return !seen.has(key) && seen.add(key) !== undefined; }).slice(0, limit)
    .map(row => ({ kind: row['kind'] as MemoryHit['kind'], ref: String(row['ref']), repo: String(row['repo']), title: String(row['title']).slice(0, 200), snippet: String(row['snippet']).slice(0, 400) }));
}

/** Search what this person may read: project entries for their projects, plus conversations allowed by `conversationScope`
 * (by default their own private chats and active team rooms; in a shared team room, only that room). */
export function searchMemory(store: Store, args: { actor: string; repos: readonly string[]; query: string; limit?: number; conversationScope?: MemoryConversationScope }): MemoryHit[] {
  const query = args.query.trim().slice(0, 300);
  if (!query) return [];
  const match = ftsQuery(query);
  if (!match) return [];
  return runMemoryQuery(store, { actor: args.actor, repos: args.repos, match, limit: args.limit ?? 12, ...(args.conversationScope === undefined ? {} : { conversationScope: args.conversationScope }) });
}

/** Pre-fetch the top relevant memory hits for a natural-language operator message, for Lead DATA up front. */
export function relevantMemoryHits(store: Store, args: { actor: string; repos: readonly string[]; query: string; limit?: number; conversationScope?: MemoryConversationScope }): MemoryHit[] {
  const query = args.query.trim().slice(0, 400);
  if (query.length < 2) return [];
  const match = relevantFtsQuery(query);
  if (!match) return [];
  try {
    return runMemoryQuery(store, { actor: args.actor, repos: args.repos, match, limit: args.limit ?? 5, ...(args.conversationScope === undefined ? {} : { conversationScope: args.conversationScope }) });
  } catch {
    return [];
  }
}

export type ProjectMemoryCategory = 'all' | 'decision' | 'lesson' | 'instruction' | 'reference';

/** Read-only verified decisions across explicitly authorized repositories (e.g. MCP coordinator allowlist). */
export function listDecisionsForRepos(
  store: Store,
  repos: readonly string[],
  options: { status?: Decision['status'] | 'all'; limit?: number } = {},
): Decision[] {
  if (!store.schemaCurrent() || repos.length === 0) return [];
  const status = options.status ?? 'active';
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));
  return store.handle
    .prepare(
      `SELECT * FROM project_decision WHERE repo IN (SELECT value FROM json_each(?)) AND (?='all' OR status=?) ORDER BY id DESC LIMIT ?`,
    )
    .all(JSON.stringify(repos), status, status, limit)
    .flatMap(row => {
      const r = row as Record<string, unknown>;
      const d = decisionOf(r);
      if (d === null || digestOf(d) !== String(r['sha'])) return [];
      return [d];
    });
}

/** Read-only FTS search over project-scoped memory across explicitly authorized repositories (never conversations). */
export function searchProjectMemoryScoped(
  store: Store,
  args: { repos: readonly string[]; query: string; category?: ProjectMemoryCategory; limit?: number },
): MemoryHit[] {
  if (!store.schemaCurrent() || args.repos.length === 0) return [];
  const query = args.query.trim().slice(0, 300);
  if (!query) return [];
  const match = ftsQuery(query);
  if (!match) return [];
  for (const repo of args.repos) reindexProjectMemory(store, repo);
  const limit = Math.min(50, Math.max(1, args.limit ?? 12));
  const category = args.category ?? 'all';
  const rows = store.handle
    .prepare(
      `SELECT kind, ref, repo, scope, title, snippet(memory_search, 5, '[', ']', '…', 24) AS snippet
       FROM memory_search
       WHERE memory_search MATCH ? AND scope = 'project' AND repo IN (SELECT value FROM json_each(?))
         AND (? = 'all' OR kind = ?)
       ORDER BY bm25(memory_search) LIMIT ?`,
    )
    .all(match, JSON.stringify(args.repos), category, category, limit * 2);
  const seen = new Set<string>();
  return rows
    .filter(row => {
      const key = `${row['kind']}\u0000${row['ref']}\u0000${row['repo']}\u0000${row['scope']}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit)
    .map(row => ({
      kind: row['kind'] as MemoryHit['kind'],
      ref: String(row['ref']),
      repo: String(row['repo']),
      title: String(row['title']).slice(0, 200),
      snippet: String(row['snippet']).slice(0, 400),
    }));
}
