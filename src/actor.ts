/**
 * Who is acting right now, for pings that follow responsibility.
 *
 * A lead is an agent acting for one person under a lead token (`toolroll lead
 * token`, a `credential` row of kind 'lead', api-tokens.ts): it signs in as that person, and its acts are recorded as "lead for
 * <owner>". A person acting for themselves is recorded by name. Work whose
 * actor is the lead pings nobody, and nobody is pinged about their own act.
 *
 * The actor is held for one command or one console request, never for a
 * long-running service: a worker's facts are nobody's act.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type Actor = { account: string; lead: boolean; grok?: boolean };

/** The slot is mutable so a command can name its person after it has verified their password. */
const slot = new AsyncLocalStorage<{ actor: Actor | null }>();

/** Run `fn` with this actor (or an empty slot a verified sign-in may fill). */
export function withActor<T>(actor: Actor | null, fn: () => T): T {
  return slot.run({ actor }, fn);
}

export function currentActor(): Actor | null {
  return slot.getStore()?.actor ?? null;
}

/** A person verified their password inside this command: their acts are now theirs. A lead keeps its own label. */
export function claimActor(account: string): void {
  const held = slot.getStore();
  if (held !== undefined && held.actor === null) held.actor = { account, lead: false };
}

export const grokAuthor = (name: string): boolean => /^grok bot via\b/i.test(name.trimStart());

export function validAccountName(name: string): boolean {
  return name.trim() !== "" && !/[,\p{Cc}\u2028\u2029]/u.test(name) && !/^(?:program|lead) for/i.test(name.trimStart()) && !grokAuthor(name);
}

export function checkNewAccountName(name: string): void {
  if (!validAccountName(name)) throw new Error("Choose an account name without commas, control characters or a sender label.");
}

const CONFIRMED = ", confirmed";
/** Who a note's words are from when a model drafted them for this person: `by` once applied, `confirmed` when the person
 * sent the card. */
export const draftedFor = (account: string, by: "lead" | "program", confirmed: boolean): string => `${by} for ${account}${confirmed ? CONFIRMED : ""}`;
/** The author a note is saved under: a program or a Lead never as the person whose sign-in it holds, nor as confirmed by them. */
export function noteAuthor(author: string, actor: Actor | null, program: boolean): string {
  if (program) return draftedFor(actor?.account ?? author, "program", false);
  if (!actor?.lead && !actor?.grok) return author;
  if (author === actor.account || (actor.grok && author.startsWith("lead for "))) return actorLabel(actor);
  if (/^(?:lead|program) for |^Grok Bot via /.test(author)) {
    const label = author.endsWith(CONFIRMED) ? author.slice(0, -CONFIRMED.length) : author;
    return label.endsWith(CONFIRMED) ? actorLabel(actor) : label;
  }
  if (author.endsWith(CONFIRMED)) return actorLabel(actor);
  return actorLabel({ ...actor, account: author });
}
/** The person a Lead's note was sent for, and whether they confirmed it. */
export function leadNoteFor(author: string): { account: string; confirmed: boolean } | null {
  const account = /^lead for (.+)$/.exec(author)?.[1];
  if (account === undefined) return null;
  const confirmed = account.endsWith(CONFIRMED);
  return { account: confirmed ? account.slice(0, -CONFIRMED.length) : account, confirmed };
}

/** The person whose sign-in a note's saved author (noteAuthor) stands for, and whose words the note holds. */
export function noteWordsOf(author: string): { account: string; words: "own" | "lead" | "agent"; confirmed: boolean } {
  const lead = leadNoteFor(author);
  if (lead !== null) return { ...lead, words: "lead" };
  const account = /^(?:program for |Grok Bot via )(.+)$/.exec(author)?.[1];
  return account === undefined ? { account: author, words: "own", confirmed: false } : { account, words: "agent", confirmed: false };
}

/** How the ledger names an actor. */
export function actorLabel(actor: Actor): string {
  if (actor.grok === true) return `Grok Bot via ${actor.account}`;
  return actor.lead ? `lead for ${actor.account}` : actor.account;
}
