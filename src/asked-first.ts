/**
 * Answers that take a program (git, the engine), asked before a save and given again inside it: everyone waits for the
 * database while a save runs one (test/no-programs-in-saves.ts). prepared-reads.ts does this for one body that knows all
 * its questions; this is for a save made of many functions, where the one that asks is far from the one that saves.
 *
 * Only an answer that is as good a moment later belongs here: one the database lock never protected, or one that can only
 * err on the careful side. A question nobody asked first is asked when it comes up, slowly but rightly.
 */
let known: Map<string, unknown> | null = null;

let writing = false;

/** A changed process question must keep custody until a later look, even in an unprepared outer save. */
export function duringStoreWrite<T>(body: () => T): T {
  const outer = writing;
  writing = true;
  try { return body(); }
  finally { writing = outer; }
}

/** The answer asked before this save, or `ask()`'s. Name everything it depends on in `question`. */
export function answerTo<T>(question: () => readonly unknown[], ask: () => T, unknownDuringWrite?: () => T): T {
  if (known === null) return writing && unknownDuringWrite ? unknownDuringWrite() : ask();
  const key = JSON.stringify(question());
  if (known.has(key)) return known.get(key) as T;
  if (writing && unknownDuringWrite) return unknownDuringWrite();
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
