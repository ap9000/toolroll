import { channel } from "node:diagnostics_channel";

type Answer = { value: unknown } | { error: unknown };
type Answers = { byKey: Map<string, Answer>; subjects: Set<string> };
type Missing = { key: string; subject: string; ask: () => unknown; error: MissingAnswer };
type Attempt = { answers: Answers; missing?: Missing; undo: (() => void)[] };
const newAnswers = (): Answers => ({ byKey: new Map(), subjects: new Set() });
let active: Attempt | undefined;
let prepared: { db: object; answers: Answers } | undefined;
const replay = channel("toolroll.save.replay");
const MAX_CHANGES = 8;
const MAX_ATTEMPTS = 512;

class MissingAnswer extends Error {
  override name = "MissingAnswer";
}

export function requireAnswers(control?: string): void {
  const missing = active?.missing;
  if (!missing) return;
  // SQLite still needs to unwind the outer transaction and any nested savepoints.
  if (control === "ROLLBACK" || (control && /^(?:ROLLBACK TO|RELEASE) sp_\d+$/.test(control))) return;
  throw missing.error;
}

/** Savepoints undo only what was spent since they opened. */
export function rollbackMark(): number { return active?.undo.length ?? 0; }
export function onRollback(undo: () => void): void { active?.undo.push(undo); }
export function undoSince(mark: number, attempt = active): void {
  if (!attempt || attempt.undo.length === mark) return;
  const errors: unknown[] = [];
  while (attempt.undo.length > mark) {
    try { attempt.undo.pop()!(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Could not undo the save.");
}

export class SaveChanged extends Error {
  readonly code = "changed";
  constructor() {
    super("The work changed while saving. Try again.");
    this.name = "SaveChanged";
  }
}

function askOnce(ask: () => unknown): Answer {
  try { return { value: ask() }; }
  catch (error) { return { error }; }
}

/** Every input belongs in the key. The stable subject only counts changes, never selects an answer. */
export function answerTo<T>(question: () => readonly unknown[], ask: () => T, subject?: readonly unknown[]): T {
  requireAnswers();
  const answers = active?.answers ?? prepared?.answers;
  if (!answers) return ask();
  const key = JSON.stringify(question());
  let answer = answers.byKey.get(key);
  if (!answer) {
    const identity = subject ? JSON.stringify(subject) : key;
    if (active) {
      const error = new MissingAnswer("This question needs the database unlocked.");
      active.missing = { key, subject: identity, ask, error };
      throw error;
    }
    answer = askOnce(ask);
    answers.subjects.add(identity);
    answers.byKey.set(key, answer);
  }
  if ("error" in answer) throw answer.error;
  return answer.value as T;
}

/** Only the outer save can release the lock. Even a translated or swallowed miss aborts the whole attempt. */
export function saving<T>(db: object, write: (body: () => T, keep: () => void) => T, body: () => T): T {
  if (active || (prepared && prepared.db !== db)) throw new Error("Cannot save a second store inside this save.");
  const answers = prepared?.answers ?? newAnswers();
  prepared = undefined;
  let changes = 0;
  for (let pass = 1; pass <= MAX_ATTEMPTS; pass++) {
    const attempt: Attempt = { answers, undo: [] };
    try {
      return write(() => {
        active = attempt;
        try {
          const result = body();
          requireAnswers();
          return result;
        } catch (error) {
          if (attempt.missing) {
            undoSince(0, attempt);
            if (replay.hasSubscribers) replay.publish(pass);
            throw attempt.missing.error;
          }
          throw error;
        } finally { active = undefined; }
      }, () => { attempt.undo.length = 0; });
    } catch (error) {
      undoSince(0, attempt);
      const miss = attempt.missing;
      if (!miss || error !== miss.error) throw error;
      if (pass === MAX_ATTEMPTS || (answers.subjects.has(miss.subject) && ++changes >= MAX_CHANGES)) break;
      answers.subjects.add(miss.subject);
      answers.byKey.set(miss.key, askOnce(miss.ask));
    }
  }
  throw new SaveChanged();
}

/** Optional batching for common saves. The first outer write takes ownership of the batch. */
export function askingFirst<T>(db: object, ask: () => void, save: () => T): T {
  if (active || (db as { isTransaction?: boolean }).isTransaction) return save();
  const owns = !prepared;
  prepared ??= { db, answers: newAnswers() };
  try {
    try { ask(); } catch { /* The save handles errors for questions it still needs. */ }
    return save();
  } finally { if (owns) prepared = undefined; }
}
