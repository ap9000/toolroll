/**
 * Answers that take a program (git, the engine), asked before a save and given again inside it: everyone waits for the
 * database while a save runs one (test/no-programs-in-saves.ts). prepared-reads.ts does this for one body that knows all
 * its questions; this is for a save made of many functions, where the one that asks is far from the one that saves.
 *
 * Only an answer that is as good a moment later belongs here: one the database lock never protected, or one that can only
 * err on the careful side. A changed question must wait until the lock is released.
 */
let known: Map<string, unknown> | null = null;

let writing = false;
let decision: { changed: boolean } | null = null;

export class SaveChanged extends Error {
  constructor() { super("The work changed while saving. Try again."); }
}

/** Only a decision whose effects roll back with its transaction may be replayed. */
export function retryingSave<T>(db: object, save: () => T, deferred?: () => T): T {
  if ((db as { isTransaction?: boolean }).isTransaction) return save();
  const outer = decision, previous = known;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      known = new Map();
      decision = { changed: false };
      try { return save(); }
      catch (error) { if (!(error instanceof SaveChanged)) throw error; }
    }
  } finally { decision = outer; known = previous; }
  if (deferred) return deferred();
  throw new SaveChanged();
}

/** A changed process question must keep custody until a later look, even in an unprepared outer save. */
export function duringStoreWrite<T>(body: () => T): T {
  const outer = writing;
  writing = true;
  try {
    const result = body();
    if (!decision?.changed) return result;
  } catch (error) {
    if (!decision?.changed) throw error;
  } finally { writing = outer; }
  // A caller may have translated a missing answer into a refusal. Roll back that refusal and any earlier writes.
  throw new SaveChanged();
}

/** The answer asked before this save, or `ask()`'s. Name everything it depends on in `question`. */
export function answerTo<T>(question: () => readonly unknown[], ask: () => T, unknownDuringWrite: () => T): T {
  if (known === null) return writing ? unknownDuringWrite() : ask();
  let key: string;
  try { key = JSON.stringify(question()); }
  catch (error) {
    if (!writing) throw error;
    if (decision) decision.changed = true;
    return unknownDuringWrite();
  }
  if (known.has(key)) return known.get(key) as T;
  if (writing) {
    if (decision) decision.changed = true;
    return unknownDuringWrite();
  }
  const answer = ask();
  known.set(key, answer);
  return answer;
}

/** Run `ask` with no transaction open, then `save` with its answers, forgotten when the save ends. Inside a caller's
 * transaction there is no "before" left: the save just runs. */
export function askingFirst<T>(db: object, ask: () => void, save: () => T): T {
  if ((db as { isTransaction?: boolean }).isTransaction === true) return save();
  const outer = known;
  known ??= new Map();
  try {
    try { ask(); } catch { /* the save asks again, and fails the same way if it must */ }
    return save();
  } finally { known = outer; }
}
