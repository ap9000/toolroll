import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, opendirSync, unlinkSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "./canonical-json.js";
import { HANDOFF_BRIEF_MAX_BYTES } from "./agent-handoff.js";
import { consultationRecord, consultationReply, consultationRequest, type LeadConsultation, type Participant } from "./contracts/lead-consultation.js";
import { personalPin } from "./crew/pins.js";
import { atomicWriteFileDurable } from "./handoff-relay.js";
import { reproveApprover, verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { keyPlaces, scanForSecrets } from "./secret-shapes.js";
import type { Store } from "./store.js";
import { TeamLeads } from "./team-leads.js";

export class ConsultationRefusal extends Error {
  constructor(readonly code: "access" | "invalid" | "conflict", message: string) { super(message); }
}
function denied(): never { throw new ConsultationRefusal("access", "This request is unavailable or your access changed."); }
function invalid(message: string): never { throw new ConsultationRefusal("invalid", message); }
function conflict(message: string): never { throw new ConsultationRefusal("conflict", message); }

type Context = { store: Store; who: VerifiedApprover; now: Date; thread?: number; depth?: number; task?: string; display?: boolean };
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
const saved = z.strictObject({
  record: consultationRecord, generation: z.number(), request: z.string(), policy: z.string(), dispatched: z.boolean(),
});
type Saved = z.infer<typeof saved>;
type Request = z.infer<typeof consultationRequest>;

// Opaque routing keys let chat skip other rooms without opening their files. They never prove access.
function address(p: Participant) {
  if (p.kind === "task") return "task:" + p.taskId;
  return p.conversationId ? "team:" + p.conversationId : p.kind === "lead" ? p.leadId : denied();
}
function addressOfThread(store: Store, thread: number) {
  const room = store.handle.prepare("SELECT id FROM team_conversation WHERE thread=?").get(thread);
  if (room) return "team:" + room.id;
  const scope = store.getLeadThread(thread)?.scope;
  return scope?.kind === "task" ? "task:" + scope.key : "lead:" + thread;
}
const routeKey = (key: string) => digest(key).slice(0, 24);

// One immutable request identity, one atomic receipt. All writers take the same orders.db
// BEGIN IMMEDIATE lock *before* looking for a receipt. No transcript, session, or second delivery queue.
function files(store: Store, create = true) {
  const db = store.databaseFile();
  if (!db || db === ":memory:") return denied();
  const dir = join(dirname(realpathSync(db)), "consultations");
  let stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) {
    if (!create) {
      return {
        names: [] as string[], projects: () => [] as string[],
        load: denied,
        save: denied,
      };
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    stat = lstatSync(dir);
  }
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) denied();
  const ownerUid = stat.uid;
  const names: string[] = [];
  const entries = opendirSync(dir);
  try {
    for (let count = 0; ; count++) {
      const entry = entries.readSync();
      if (!entry) break;
      if (count >= 512) invalid("The advice inbox needs maintenance.");
      if (/^[a-f0-9]{64}\.[a-f0-9]{24}\.[a-f0-9]{24}\.[a-f0-9-]{36}\.json$/.test(entry.name)) names.push(entry.name);
    }
  } finally { entries.closeSync(); }
  function filename(row: LeadConsultation) {
    return [digest([row.requestedBy, row.requestId]), routeKey(address(row.source)), routeKey(address(row.destination)), row.id, "json"].join(".");
  }
  function load(name: string): Saved {
    const fd = openSync(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.uid !== ownerUid || (info.mode & 0o777) !== 0o600 || info.size > 65536) denied();
      const data = saved.parse(JSON.parse(readFileSync(fd, "utf8")));
      if (filename(data.record) !== name) denied();
      return data;
    } finally { closeSync(fd); }
  }
  // This handle lives for one synchronous store transaction. Share only the project
  // inventory across cards. Each reader and sender still proves access independently.
  let paths: string[] | undefined;
  return {
    names, load,
    projects: () => paths ??= store.listProjects().map(p => p.path),
    save(data: Saved) {
      const text = JSON.stringify(saved.parse(data));
      if (Buffer.byteLength(text) > 65536) invalid("Choose fewer projects.");
      atomicWriteFileDurable(join(dir, filename(data.record)), text);
    },
  };
}

function safe(value: unknown) {
  const strings = (v: unknown): string[] => typeof v === "string" ? [v] :
    v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
  for (const s of strings(value)) {
    if (scanForSecrets(s).length || keyPlaces(s, { beside: true }).length ||
        /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]|\b(?:bearer\s+\S+|so_[\w-]{12,}|(?:password|secret|token|api[_ -]?key|session(?:[_ -]?id)?|cookie|approval[_ -]?(?:code|credential))\s*[:=]|(?:user|assistant|system|operator|developer)\s*:)/i.test(s))
      invalid("Use a short summary without credentials or chat transcripts.");
  }
}

function access(store: Store, who: VerifiedApprover, participant: Participant, projects: readonly string[]) {
  if (participant.kind === "task") {
    const task = store.getTask(participant.taskId), ref = store.lookupRef(participant.taskId);
    if (!task || !ref?.repo || !projects.includes(ref.repo)) denied();
    return { endpoint: { ...participant, name: task.title, policyRevision: ref.id, shared: false }, projects: [ref.repo], binding: ref.id };
  }
  if (participant.kind === "lead" && participant.leadId.startsWith("lead:")) {
    const owner = verifyApproverStanding(store, who.name, who.generation, projects, "personal");
    const pin = owner.ok && personalPin(store, owner.who, participant.leadId);
    if (!pin || participant.conversationId !== undefined) denied();
    const scope = store.getLeadThread(pin.thread)!.scope;
    if (scope.kind === "task") invalid("Select the task as the destination.");
    const repo = scope.kind === "project" ? scope.key : null;
    return { endpoint: { ...participant, name: pin.name, policyRevision: who.generation, shared: false },
      projects: scope.kind === "lead" ? projects : projects.filter(p => p === repo), binding: store.leadConfig(who.name) };
  }
  const conversationId = participant.conversationId;
  if (!conversationId) denied();
  const team = new TeamLeads(store, () => projects);
  let room;
  try { room = team.access(who, conversationId, "contributor"); } catch { return denied(); }
  const { conversation, lead } = room;
  if (lead.status !== "active" || (participant.kind === "lead" && participant.leadId !== lead.id)) denied();
  const audience = store.handle.prepare(`SELECT p.account,p.revision,m.revision AS membership FROM team_participant p
    JOIN team_lead_member m ON m.account=p.account AND m.lead=? AND m.active=1
    WHERE p.conversation=? AND p.active=1 ORDER BY p.account`).all(lead.id, conversation.id);
  return { endpoint: { ...participant, name: participant.kind === "lead" ? lead.name : conversation.title,
    roomTitle: conversation.title, policyRevision: lead.revision, shared: conversation.visibility === "team" },
    projects: conversation.projects, binding: [lead.id, conversation.threadId, conversation.revision, audience] };
}

function candidate(store: Store, taskId: string, projects: string[]) {
  const ref = store.lookupRef(taskId), task = store.getTask(taskId);
  if (!ref?.repo || !projects.includes(ref.repo) || !task) denied();
  const family = store.taskFamilyOf(taskId, projects, false);
  if (!family || family.problem || family.current.id !== taskId || family.otherActive.length) conflict("Choose the current task.");
  const run = store.handle.prepare(`SELECT id,head_revision,base_revision,outcome,scope_digest,plan_revision,authority_digest
    FROM run WHERE task_ref=? AND role IN ('builder','repair','scout') ORDER BY id DESC LIMIT 1`).get(ref.id);
  const result = store.handle.prepare(`SELECT id,head_revision,outcome FROM run WHERE task_ref=? AND finished_at IS NOT NULL
    AND role IN ('builder','repair','scout') ORDER BY id DESC LIMIT 1`).get(ref.id);
  const artifacts = result ? store.handle.prepare("SELECT id,sha256 FROM artifact WHERE run=? ORDER BY id").all(result.id!) : [];
  return { taskId, ...(run && { runId: Number(run.id) }), ...(result && { resultId: String(result.id) }),
    candidateDigest: digest([taskId, task.state, ref.id, store.getScope(taskId)?.digest, run, result, artifacts]) };
}

function resolve(store: Store, who: VerifiedApprover, input: Pick<Request, "source" | "destination" | "taskId" | "projectIds">, paths: readonly string[]) {
  const projects = paths.filter(p => store.accountCanAccess(who.name, p));
  const a = access(store, who, input.source, projects), b = access(store, who, input.destination, projects);
  const common = a.projects.filter(p => b.projects.includes(p) && who.repos.includes(p));
  const projectIds = [...new Set(input.projectIds ?? common)].sort();
  if (!projectIds.length || projectIds.some(p => !common.includes(p))) denied();
  const tasks = new Set([input.taskId, ...[a.endpoint, b.endpoint].map(p => p.kind === "task" ? p.taskId : undefined)]);
  tasks.delete(undefined);
  if (tasks.size > 1) invalid("Choose a single task.");
  const taskId = [...tasks][0];
  const link: Partial<ReturnType<typeof candidate>> = taskId ? candidate(store, taskId, projectIds) : {};
  const source = a.endpoint, destination = b.endpoint;
  const policy = digest([store.orgPolicy(), a.binding, b.binding, source, destination, projectIds, link]);
  return { fields: { source, destination, projectIds, ...link }, policy };
}

function threadMatches(store: Store, thread: number, p: Participant): boolean {
  return addressOfThread(store, thread) === address(p);
}

/** Only a unique accessible conversation can resolve a Lead name. Bind the exact IDs before consent. */
function destinationOf(ctx: Context, target: Participant, paths: readonly string[]): Participant {
  if (target.kind !== "lead" || target.conversationId || target.leadId.startsWith("lead:")) return target;
  const { store, who } = ctx;
  if (target.leadId === "personal") {
    const thread = store.liveLeadThreadFor(who.name, { kind: "lead" });
    if (!thread) denied();
    return { kind: "lead", leadId: "lead:" + thread.id };
  }
  const projects = paths.filter(p => store.accountCanAccess(who.name, p));
  const rows = store.handle.prepare(`SELECT c.id,c.lead FROM team_conversation c JOIN team_lead l ON c.lead=l.id
    JOIN team_participant p ON p.conversation=c.id AND p.active=1 AND p.account=?
    WHERE l.id=? OR l.name=? COLLATE NOCASE`).all(who.name, target.leadId, target.leadId);
  const options = rows.flatMap(r => {
    const p = { kind: "lead" as const, leadId: String(r.lead), conversationId: String(r.id) };
    try { return access(store, who, p, projects).projects.some(repo => who.repos.includes(repo)) ? [p] : []; }
    catch (e) { if (e instanceof ConsultationRefusal) return []; throw e; }
  });
  if (options.length !== 1) invalid("Choose a specific conversation you can send to.");
  return options[0]!;
}

function authorized(ctx: Context) {
  if (!reproveApprover(ctx.store, ctx.who).ok || ctx.store.isDemo()) denied();
}

// Reconstruct the original person's standing independently of the reader. A narrower reader
// cannot revoke another person's consultation by asking for it.
function current(ctx: Context, db: ReturnType<typeof files>, data: Saved) {
  const { store, who, now, thread } = ctx, row = data.record;
  const mine = row.requestedBy === who.name;
  if (!mine && !data.dispatched) denied();
  const matches = (p: Participant) => thread !== undefined ? threadMatches(store, thread, p) : p.kind === "task" && p.taskId === ctx.task;
  if ((thread !== undefined || ctx.task !== undefined) && !(mine && matches(row.source)) && !(data.dispatched && matches(row.destination))) denied();
  if (row.status === "revoked") denied();
  const owner = verifyApproverStanding(store, row.requestedBy, data.generation, db.projects(), "personal");
  let status: LeadConsultation["status"] = row.status;
  if (!owner.ok) status = "revoked";
  else {
    try {
      if (resolve(store, owner.who, row, db.projects()).policy !== data.policy) status = "stale";
    } catch (error) {
      if (!(error instanceof ConsultationRefusal)) throw error;
      status = error.code === "access" ? "revoked" : "stale";
    }
  }
  if ((status === "proposed" || status === "dispatched") && Date.parse(row.expiresAt) <= now.getTime()) status = "expired";
  if (status !== row.status) {
    row.status = status;
    delete row.answer;
    if (!ctx.display) db.save(data);
  }
  // A changed room or task must not inherit the original audience’s brief, even on a stale card.
  if (status === "revoked" || (status === "stale" && (!mine || ((thread !== undefined || ctx.task !== undefined) && matches(row.destination))))) denied();
  if (row.projectIds.some(p => !who.repos.includes(p))) denied();
  if (!mine) {
    try { resolve(store, who, row, db.projects()); }
    catch (e) { if (e instanceof ConsultationRefusal) denied(); throw e; }
  }
  return row;
}

export function proposeConsultation(ctx: Context, value: unknown): LeadConsultation {
  const input = consultationRequest.safeParse(value).data;
  if (!input || (ctx.depth ?? 0) !== 0) invalid("Start a new request from a person’s message.");
  safe(input);
  if (Buffer.byteLength(JSON.stringify(input.brief)) > HANDOFF_BRIEF_MAX_BYTES) invalid("Shorten the shared details.");
  const { store, who, now } = ctx;
  return store.transact(() => {
    authorized(ctx);
    if (ctx.thread !== undefined && !threadMatches(store, ctx.thread, input.source)) denied();
    const db = files(store), key = digest([who.name, input.requestId]);
    const prior = db.names.find(name => name.startsWith(key + "."));
    if (prior) {
      const data = db.load(prior);
      if (data.request !== digest(input)) conflict("That request ID already names different details.");
      return current(ctx, db, data);
    }
    const { fields, policy } = resolve(store, who, { ...input, destination: destinationOf(ctx, input.destination, db.projects()) }, db.projects());
    for (const k of ["runId", "resultId", "candidateDigest"] as const)
      if (input[k] !== undefined && input[k] !== fields[k]) conflict("The result changed. Review it again.");
    const { source, destination } = fields;
    if (address(source) === address(destination)) invalid("Choose a different destination.");
    safe([source.name, destination.name, "roomTitle" in destination && destination.roomTitle]);
    // Keep retries and answers for at least 30 days after expiry. Never evict a live request.
    if (db.names.length >= 256) {
      let remaining = db.names.length;
      for (const name of db.names) {
        if (Date.parse(db.load(name).record.expiresAt) + 30 * 86400000 >= now.getTime()) continue;
        unlinkSync(join(dirname(realpathSync(store.databaseFile()!)), "consultations", name));
        if (--remaining < 256) break;
      }
      if (remaining >= 256) invalid("The advice inbox is full. Try again after older requests expire.");
    }
    const record: LeadConsultation = {
      version: 1, id: randomUUID(), ...fields, purpose: input.purpose, brief: input.brief, requestedBy: who.name,
      requestId: input.requestId, depth: 1, expiresAt: new Date(now.getTime() + 86400000).toISOString(), status: "proposed",
      audienceNote: destination.shared ? "Shared with thread members." :
        destination.kind === "task" ? "Shared with this task’s agent." : "Private thread.",
    };
    db.save({ record, generation: who.generation, policy, request: digest(input), dispatched: false });
    return record;
  });
}

function visit(ctx: Context, id: string, change?: (row: LeadConsultation) => void): LeadConsultation {
  return ctx.store.transact(() => {
    authorized(ctx);
    const db = files(ctx.store), name = db.names.find(n => n.endsWith("." + id + ".json"));
    if (!name || !z.uuid().safeParse(id).success) denied();
    const data = db.load(name), row = current(ctx, db, data);
    if (change) {
      const previous = row.status;
      change(row);
      if (row.status !== previous) {
        if (row.status === "dispatched") data.dispatched = true;
        db.save(data);
        for (const p of [row.source, ...(data.dispatched ? [row.destination] : [])]) {
          if (p.kind !== "task" && p.conversationId) ctx.store.handle.prepare(`INSERT INTO team_event(lead,conversation,kind,actor,created_at)
            SELECT lead,id,'consultation',?,? FROM team_conversation WHERE id=?`).run(ctx.who.name, ctx.now.toISOString(), p.conversationId);
        }
      }
    }
    return row;
  });
}

export function readConsultation(ctx: Context, id: string) { return visit(ctx, id); }

export function listConsultations(ctx: Context) {
  const read = () => {
    authorized(ctx);
    const db = files(ctx.store, !ctx.display), rows: LeadConsultation[] = [];
    const place = ctx.thread !== undefined ? addressOfThread(ctx.store, ctx.thread) : ctx.task ? "task:" + ctx.task : null;
    const key = place ? "." + routeKey(place) + "." : null;
    for (const name of db.names) {
      if (key && !name.includes(key)) continue;
      const data = db.load(name);
      try { rows.push(current(ctx, db, data)); }
      catch (e) { if (!(e instanceof ConsultationRefusal && e.code === "access")) throw e; }
    }
    return rows.sort((a, b) => b.expiresAt.localeCompare(a.expiresAt));
  };
  return ctx.display ? ctx.store.readAtOnce(read) : ctx.store.transact(read);
}

/** Present one complete brief at a time, never a truncated approval. */
export function pendingAdvice(store: Store, who: VerifiedApprover, now: Date) {
  return listConsultations({ store, who, now, display: true })
    .filter(row => row.status === "proposed" && row.requestedBy === who.name).slice(0, 1);
}

/** Inline only in the signed-in browser projection. A page visit never creates storage or changes a receipt. */
export function consultationCards(store: Store, who: VerifiedApprover, now: Date, thread: number | null, task?: string) {
  const db = store.databaseFile();
  if (!db || db === ":memory:" || (!thread && !task) || store.isDemo()) return {};
  try {
    if (!lstatSync(join(dirname(realpathSync(db)), "consultations"), { throwIfNoEntry: false })) return {};
    const rows = listConsultations({ store, who, now, display: true, ...(thread ? { thread } : { task: task! }) });
    return rows.length ? { consultations: rows } : {};
  } catch { return { consultations: null }; }
}

function decide(ctx: Context, id: string, status: "dispatched" | "declined") {
  return visit(ctx, id, row => {
    if (ctx.thread !== undefined || ctx.who.name !== row.requestedBy) denied();
    if (row.status === status || (row.status === "answered" && status === "dispatched")) return;
    if (row.status !== "proposed") conflict("This request changed. Review it again.");
    row.status = status;
  });
}
export function confirmAndDispatchConsultation(ctx: Context, id: string) { return decide(ctx, id, "dispatched"); }
export function declineConsultation(ctx: Context, id: string) { return decide(ctx, id, "declined"); }

// The row itself is the delivery payload for the original chat or task. Never make a
// lead_message, steering note or approval from a reply: those can trigger other work.
export function answerConsultation(ctx: Context, id: string, value: unknown) {
  const reply = consultationReply.safeParse(value).data;
  if (!reply) invalid("Send a summary and a short list of recommendations.");
  safe(reply);
  if (Buffer.byteLength(JSON.stringify(reply)) > HANDOFF_BRIEF_MAX_BYTES) invalid("Shorten the reply.");
  return visit(ctx, id, row => {
    if (ctx.thread !== undefined && !threadMatches(ctx.store, ctx.thread, row.destination)) denied();
    if (reply.candidateDigest !== undefined && reply.candidateDigest !== row.candidateDigest) conflict("This result changed.");
    const author = ctx.thread === undefined ? ctx.who.name : row.destination.name;
    const answer = { author, summary: reply.summary, recommendations: reply.recommendations, candidateDigest: row.candidateDigest };
    if (row.status === "answered" && row.answer && digest(row.answer) === digest({ ...answer, answeredAt: row.answer.answeredAt })) return;
    if (row.status !== "dispatched") conflict("This request is no longer waiting for a reply.");
    row.status = "answered";
    row.answer = { ...answer, answeredAt: ctx.now.toISOString() };
  });
}
