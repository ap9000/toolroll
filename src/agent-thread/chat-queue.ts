import { createHash, randomBytes } from "node:crypto";
import { closeSync, copyFileSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { DirectChatQueue } from "../contracts/engine-api.js";
import { INTERRUPTED_QUEUE } from "./claude-recovery.js";
import { isDirectChatProvider, normalizeDirectChatEffort, type DirectChatEffort, type DirectChatProvider } from "./providers.js";

/**
 * What waits in each Direct Chat: messages for the next reply, and a change of agent. One object decides, and never in
 * two steps: a message either still waits and can change, or it is on its way (`take`) and can't. The turn's own save
 * pins the ids it carries (claude-recovery.ts), so the file can be behind the database but never send a message twice.
 *
 * The file is data. It may be old, cut off or written by a newer Toolroll. What it holds is never sent by itself, and
 * what can't be read is put aside and said, never guessed at.
 */
export type DirectChatQueuedSwitch = {
  provider: DirectChatProvider;
  modelId: string;
  effort: DirectChatEffort | null;
  fromProvider: DirectChatProvider;
  /** Why a queued provider switch was held instead of clearing the session without a handoff brief. */
  held?: string | null;
};
export type QueuedPart = { requestId: string; prompt: string; queuedAt: string; requiresAdmission?: true; by?: Sender };
/** Who a waiting message is from. Anything that doesn't say so isn't the person's own. */
export type Sender = "person" | "lead";
export type DirectChatQueuedFollowUp = {
  owner: string;
  /** The first message's request id; every queued message's id is in requestIds. */
  requestId: string;
  /** Every message typed while the agent worked, in order, joined with a blank line. */
  prompt: string;
  queuedAt: string;
  requestIds: string[];
  /** Each queued message on its own, in order (prompt is these joined): a send takes exactly the ones it carried. */
  parts: QueuedPart[];
  /** Why it hasn't gone out (the turn stopped or failed, or the send was refused): it goes out with the next message. */
  held?: string | null;
};
type Entry = { owner: string; parts: QueuedPart[]; held: string | null };
/** Known only to the process that took the message. A permission is never written down, so only this one sends by itself. */
type Live = { afterStopTurnId: string | null; allowed?: (phase: "queued") => boolean };
type No = { ok: false; status: number; error: string; code: string };
export type QueueChange = { act: "edit" | "remove"; id: string; text?: string } | { act: "move"; order: string[] };

export const STOPPED_QUEUE = "You stopped the agent before your queued message went out. It goes out with your next message.";
export const RESTARTED_QUEUE = "Toolroll restarted before your queued message went out. It goes out with your next message.";
export const FAILED_QUEUE = "The agent hit an error before your queued message went out. It goes out with your next message.";
/** Shown where the message would be. */
export const UNREAD_MESSAGE = "A message Toolroll couldn’t read";
const UNREAD = "Toolroll couldn’t read a message that was waiting here, so it wasn’t sent. Write it again.";
const MAYBE_UNREAD = "Toolroll couldn’t read its waiting messages. If one was waiting here, it wasn’t sent. Write it again.";
const SAVE_FAILED = "Couldn’t save that. Nothing changed.";

const VERSION = 2, HEX32 = /^[0-9a-f]{32}$/;
const COPY_KEPT = 24 * 3_600_000, NOTICE_KEPT = 7 * COPY_KEPT;
/** An older Toolroll set no limits, so more is read than is taken. */
const READ_MESSAGES = 200, READ_CHAT = 1024 * 1024;
const MAX_MESSAGES = 20, MAX_CHAT = 256 * 1024, MAX_FILE = 8 * 1024 * 1024;
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const no = (status: number, code: string, error: string): No => ({ ok: false, status, code, error });
const size = (parts: readonly QueuedPart[]) => parts.reduce((sum, one) => sum + one.prompt.length, 0);

function heldCode(words: string): NonNullable<DirectChatQueue["held"]>["code"] {
  return words === INTERRUPTED_QUEUE ? "interrupted" : words === STOPPED_QUEUE ? "stopped" : words === RESTARTED_QUEUE ? "restarted"
    : words === FAILED_QUEUE ? "failed" : words.startsWith("Your queued agent switch") ? "switch" : words.includes("Your access changed") ? "access" : "refused";
}

/** One saved chat, or null when any of it isn't what this version writes. */
function entryOf(raw: unknown): Entry | null {
  const { v, owner, prompt, requestId, requestIds, queuedAt, parts, held } = record(raw);
  if ((v !== undefined && (typeof v !== "number" || v > VERSION)) || typeof owner !== "string" || typeof prompt !== "string"
    || (held !== undefined && held !== null && (typeof held !== "string" || held.length > 4_000))) return null;
  // Saved before `parts`: the joined text rides with the first id, and every later id is kept (with no text of its own).
  const ids = Array.isArray(requestIds) && requestIds.length > 0 ? requestIds : [requestId];
  const rows = Array.isArray(parts) && parts.length > 0 ? parts.map(record) : ids.map((id, n) => ({ requestId: id, prompt: n === 0 ? prompt : "" }));
  const read: QueuedPart[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const id = row["requestId"], text = row["prompt"], at = row["queuedAt"] ?? queuedAt, by = row["by"];
    if (typeof id !== "string" || !HEX32.test(id) || typeof text !== "string" || typeof at !== "string" || !Number.isFinite(Date.parse(at))) return null;
    read.push({ requestId: id, prompt: text, queuedAt: at, ...(row["requiresAdmission"] === true ? { requiresAdmission: true } : {}), ...(by === "person" || by === "lead" ? { by } : {}) });
  }
  if (read.length > READ_MESSAGES || size(read) > READ_CHAT || new Set(read.map(one => one.requestId)).size !== read.length) return null;
  return { owner, parts: read, held: held as string | null | undefined ?? null };
}

function switchOf(raw: unknown): DirectChatQueuedSwitch | null {
  const { provider, modelId, effort, fromProvider, held } = record(raw);
  if (!isDirectChatProvider(provider) || !isDirectChatProvider(fromProvider) || typeof modelId !== "string" || !/^[^\p{Cc}]{0,200}$/u.test(modelId)
    || (effort !== null && (typeof effort !== "string" || normalizeDirectChatEffort(effort, provider) !== effort))) return null;
  return { provider, modelId, effort: effort as DirectChatEffort | null, fromProvider, ...(typeof held === "string" ? { held: held.slice(0, 4_000) } : {}) };
}

export function followUp({ owner, parts, held }: Entry): DirectChatQueuedFollowUp {
  return { owner, requestId: parts[0]!.requestId, prompt: parts.map(one => one.prompt).filter(one => one !== "").join("\n\n"), queuedAt: parts[0]!.queuedAt,
    requestIds: parts.map(one => one.requestId), parts, held };
}

export class ChatQueue {
  private entries = new Map<string, Entry>();
  private switches = new Map<string, DirectChatQueuedSwitch>();
  /** Chats with something here that couldn't be read, or `maybe`. The file as it was found is copied beside this one first. */
  private unread = new Map<string, { at: string; maybe?: true }>();
  private uncopied = false;
  private copyEnds: number | null = null;
  private readonly live = new WeakMap<QueuedPart, Live>();
  private readonly madeHere = new WeakSet<DirectChatQueuedSwitch>();
  private readonly taken = new Map<string, DirectChatQueuedFollowUp>();
  private loaded = false;

  constructor(private readonly file: string, private readonly facts: {
    ownerOf: (thread: string) => string | null;
    /** Chats used lately. */
    recent: () => string[];
    now: () => Date;
    /** Whether a turn that started already has this message. */
    went: (thread: string, request: string) => boolean;
  }) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let text = "", good = false;
    try {
      const fd = openSync(this.file, "r");
      let bytes = 0;
      try {
        bytes = fstatSync(fd).size;
        const read = Buffer.alloc(Math.min(bytes, MAX_FILE));
        text = read.toString("utf8", 0, readSync(fd, read));
      } finally { closeSync(fd); }
      const saved = record(JSON.parse(text)), { unread, switches, ...chats } = saved;
      // Another layout is a newer Toolroll's. None of it is guessed at.
      good = bytes <= MAX_FILE && text.trimStart().startsWith("{") && Object.keys(chats).every(id => HEX32.test(id));
      if (good) {
        for (const [id, raw] of Object.entries(record(unread))) {
          const { at, maybe } = record(raw);
          if (HEX32.test(id) && typeof at === "string" && this.facts.now().getTime() - Date.parse(at) < NOTICE_KEPT) this.unread.set(id, { at, ...(maybe === true ? { maybe } : {}) });
        }
        for (const [id, raw] of Object.entries(chats)) {
          const entry = entryOf(raw);
          if (entry) this.entries.set(id, entry); else this.missed(id);
        }
        for (const [id, raw] of Object.entries(record(switches))) {
          const one = switchOf(raw);
          if (HEX32.test(id) && one) this.switches.set(id, one);
        }
      }
    } catch (error) {
      good = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
    if (!good) {
      // Each chat it names says so. It may have held more, so chats used lately say it may have.
      for (const id of this.facts.recent()) this.missed(id, true);
      let named = 0;
      for (const [, id] of text.matchAll(/"([0-9a-f]{32})"\s*:\s*[[{]/g)) if (++named > 1_000) break; else if (this.facts.ownerOf(id!) !== null) this.missed(id!);
    }
    try { this.copyEnds ??= statSync(this.copy).mtimeMs + COPY_KEPT; } catch { /* There is no copy. */ }
    if (this.uncopied) this.save();
  }
  private get copy(): string { return this.file + ".unread"; }
  /** Something here can't be read. Its text stays on disk until it is copied. */
  private missed(thread: string, maybe = false): void {
    this.unread.set(thread, { at: this.facts.now().toISOString(), ...(maybe ? { maybe } : {}) });
    this.uncopied = true;
  }
  private save(): boolean {
    const chats = [...this.entries].map(([id, entry]) => [id, { v: VERSION, ...followUp(entry) }] as const);
    const text = JSON.stringify({ ...Object.fromEntries(chats), ...(this.unread.size ? { unread: Object.fromEntries(this.unread) } : {}),
      ...(this.switches.size ? { switches: Object.fromEntries(this.switches) } : {}) });
    if (Buffer.byteLength(text) > MAX_FILE) return false;
    try {
      if (this.uncopied) {
        // Without a copy, the file is all there is of those words. It isn't replaced.
        copyFileSync(this.file, this.copy);
        utimesSync(this.copy, this.facts.now(), this.facts.now());
        this.copyEnds = this.facts.now().getTime() + COPY_KEPT;
        this.uncopied = false;
      }
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, this.file);
      return true;
    } catch { return false; /* Kept in memory; the next save tries again. */ }
  }
  /** The copy can hold words a person has removed since, so it isn't kept for long. */
  tidy(): void {
    this.load();
    if (this.copyEnds !== null && this.facts.now().getTime() >= this.copyEnds) this.dropCopy();
  }
  private dropCopy(): void {
    try { rmSync(this.copy, { force: true }); this.copyEnds = null; } catch { /* The next look tries again. */ }
  }
  private put(thread: string, entry: Entry | null): void {
    if (entry && entry.parts.length > 0) this.entries.set(thread, entry); else this.entries.delete(thread);
  }
  private entry(thread: string): Entry | null {
    this.load();
    const entry = this.entries.get(thread);
    if (!entry) return null;
    if (this.facts.ownerOf(thread) !== entry.owner) {
      this.entries.delete(thread);
      this.missed(thread);
      this.save();
      return null;
    }
    // A restart can leave a sent batch in the queue file. Never attach it to a new message.
    const parts = entry.parts.filter(part => this.live.has(part) || !this.facts.went(thread, part.requestId));
    if (parts.length === entry.parts.length) return entry;
    this.put(thread, { ...entry, parts });
    return this.entries.get(thread) ?? null;
  }

  messages(thread: string): DirectChatQueuedFollowUp | null {
    const entry = this.entry(thread);
    return entry && followUp(entry);
  }
  liveOf(part: QueuedPart): Live | undefined { return this.live.get(part); }

  /** A new message joins the others instead of replacing them. */
  add(thread: string, owner: string, part: QueuedPart, live: Live): { ok: true; queued: DirectChatQueuedFollowUp } | No {
    const before = this.entry(thread), entry = before ?? { owner, parts: [], held: null };
    if (entry.parts.length >= MAX_MESSAGES) return no(409, "full", `${entry.parts.length} messages are already waiting. Remove one, or wait for the reply.`);
    if (size(entry.parts) + part.prompt.length > MAX_CHAT) return no(409, "full", "Too much is already waiting. Wait for the reply, then send this.");
    this.live.set(part, live);
    const next = { ...entry, parts: [...entry.parts, part] };
    this.put(thread, next);
    if (this.save()) return { ok: true, queued: followUp(next) };
    this.put(thread, before);
    return no(409, "unsaved", "Toolroll couldn’t save this message, so it wasn’t sent. Wait for the reply, then send it.");
  }
  hold(thread: string, words: string): void {
    const entry = this.entry(thread);
    if (entry) { this.put(thread, { ...entry, held: words }); this.save(); }
  }
  /** Everything waiting is on its way with one turn, and can't change until `sent` or `release`. Null: it already is. */
  take(thread: string): DirectChatQueuedFollowUp | null {
    const carry = this.taken.has(thread) ? null : this.messages(thread);
    if (carry) this.taken.set(thread, carry);
    return carry;
  }
  /** Whether `carry` is still what is on its way. Asked in the same save as the turn. */
  standing(thread: string, carry: DirectChatQueuedFollowUp): boolean { return this.taken.get(thread) === carry; }
  going(thread: string): boolean { return this.taken.has(thread); }
  release(thread: string, carry?: DirectChatQueuedFollowUp): void { if (!carry || this.standing(thread, carry)) this.taken.delete(thread); }
  /** The turn has them. Newer ones stay. */
  sent(thread: string, carry: DirectChatQueuedFollowUp): void {
    const ids = new Set(carry.requestIds), entry = this.entry(thread);
    this.release(thread, carry);
    this.put(thread, entry && { ...entry, parts: entry.parts.filter(one => !ids.has(one.requestId)), held: null });
    this.save();
  }
  /** Messages from before a Stop wait for the person, even when an earlier Stop let them go out. */
  stopped(thread: string): void {
    for (const part of this.entry(thread)?.parts ?? []) {
      const live = this.live.get(part);
      if (live) this.live.set(part, { ...live, afterStopTurnId: null });
    }
  }
  clear(thread: string): void {
    this.load();
    this.taken.delete(thread);
    if (this.entries.delete(thread)) this.save();
    this.dismiss(thread);
  }

  switchFor(thread: string): DirectChatQueuedSwitch | null { this.load(); return this.switches.get(thread) ?? null; }
  /** Read back after a restart: check it again before it is used. */
  restored(one: DirectChatQueuedSwitch): boolean { return !this.madeHere.has(one); }
  setSwitch(thread: string, one: DirectChatQueuedSwitch | null): void {
    this.load();
    if (one) { this.madeHere.add(one); this.switches.set(thread, one); } else if (!this.switches.delete(thread)) return;
    this.save();
  }

  private onItsWay(thread: string, id: string): boolean { return this.taken.get(thread)?.requestIds.includes(id) === true; }
  /** The one waiting message with this id, or why it can't change. */
  waiting(thread: string, id: string): { ok: true; part: QueuedPart } | No {
    const part = this.entry(thread)?.parts.find(one => one.requestId === id);
    if (this.facts.went(thread, id) && (!part || !this.live.has(part))) return no(409, "sent", "That message already went out.");
    if (!part) return no(409, "gone", "That message isn’t waiting anymore.");
    return this.onItsWay(thread, id) ? no(409, "sent", "That message is going out now.") : { ok: true, part };
  }
  /** Reads, decides and saves in one step. `left` is text that isn't waiting anymore. */
  change(thread: string, revision: string, change: QueueChange, allowed?: Live["allowed"]): { ok: true; left: string } | No {
    const before = this.entry(thread), stale = () => this.view(thread).revision === revision ? null : no(409, "stale", "The waiting messages changed. Check them and try again.");
    let parts: QueuedPart[], left = "";
    if (change.act === "move") {
      const fixed = (before?.parts ?? []).filter(one => this.onItsWay(thread, one.requestId)), free = (before?.parts ?? []).filter(one => !fixed.includes(one));
      if (free.map(one => one.requestId).join() === change.order.join()) return { ok: true, left };
      const moved = change.order.map(id => free.find(one => one.requestId === id));
      const old = stale();
      if (old) return old;
      if (moved.length !== free.length || new Set(moved).size !== free.length || moved.includes(undefined)) return no(400, "invalid", "Name each waiting message once.");
      parts = [...fixed, ...moved as QueuedPart[]];
    } else {
      const found = this.waiting(thread, change.id);
      if (!found.ok) return found;
      const { part } = found, text = change.text ?? "";
      if (change.act === "edit" && part.prompt === text) return { ok: true, left };
      const old = stale();
      if (old) return old;
      left = part.prompt;
      if (change.act === "remove") parts = before!.parts.filter(one => one !== part);
      else {
        if (part.by !== "person") return no(403, "not-yours", "You didn’t write this message. You can move or remove it.");
        if (text.length > part.prompt.length && size(before!.parts) - part.prompt.length + text.length > MAX_CHAT) return no(409, "full", "That’s too long to wait here. Shorten it.");
        // The new words are this sign-in's. A message from before a restart still waits for the person.
        const live = this.live.get(part), next: QueuedPart = { ...part, prompt: text };
        if (live) this.live.set(next, { afterStopTurnId: live.afterStopTurnId, ...(allowed ? { allowed } : {}) });
        if (allowed) next.requiresAdmission = true;
        parts = before!.parts.map(one => one === part ? next : one);
      }
    }
    this.put(thread, { ...before!, parts });
    if (this.save()) return { ok: true, left };
    this.put(thread, before);
    return no(500, "unsaved", SAVE_FAILED);
  }
  /** The person has seen that something here couldn't be read. */
  dismiss(thread: string): { ok: true; left: string } | No {
    this.load();
    const mark = this.unread.get(thread);
    if (!mark) return { ok: true, left: "" };
    this.unread.delete(thread);
    if (this.save()) {
      if (this.unread.size === 0) this.dropCopy();
      return { ok: true, left: "" };
    }
    this.unread.set(thread, mark);
    return no(500, "unsaved", SAVE_FAILED);
  }

  /** What to say about words that couldn't be read. */
  notice(thread: string): { at: string; words: string } | null {
    this.load();
    const mark = this.unread.get(thread);
    if (!mark || this.facts.now().getTime() - Date.parse(mark.at) >= NOTICE_KEPT) return null;
    return { at: mark.at, words: mark.maybe ? MAYBE_UNREAD : UNREAD };
  }

  view(thread: string): Pick<DirectChatQueue, "revision" | "items" | "held" | "unread"> {
    const entry = this.entry(thread), all = entry?.parts ?? [], words = entry?.held ?? (all.some(one => !this.live.has(one)) ? RESTARTED_QUEUE : null);
    const items = all.map(part => {
      const state = this.onItsWay(thread, part.requestId) ? "sending" as const : entry!.held || !this.live.has(part) ? "held" as const : "waiting" as const;
      return { id: part.requestId, text: part.prompt, from: part.by ?? "other" as const, queuedAt: part.queuedAt, state,
        canEdit: state !== "sending" && part.by === "person", canChange: state !== "sending" };
    });
    const revision = createHash("sha256").update(JSON.stringify([items, words])).digest("hex").slice(0, 32);
    return { revision, items, held: words === null ? null : { code: heldCode(words), words }, unread: this.notice(thread)?.words ?? null };
  }
}
