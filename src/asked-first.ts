import { channel } from "node:diagnostics_channel";

type Answer = { value: unknown } | { error: unknown };
type Answers = Map<string, Answer>;
type Attempt = { answers: Answers; missing: Map<string, () => unknown> };
let active: Attempt | undefined;
let prepared: Answers | undefined;
const replay = channel("toolroll.save.replay");
const MAX_ATTEMPTS = 8;
const unfinished = new Error("Unfinished save");

export class SaveChanged extends Error {
  constructor() {
    super("The work changed while saving. Try again.");
    this.name = "SaveChanged";
  }
}

function askOnce(ask: () => unknown): Answer {
  try { return { value: ask() }; }
  catch (error) { return { error }; }
}

/** Only ask questions the database lock cannot protect. Include every input in the key. */
export function answerTo<T>(question: () => readonly unknown[], ask: () => T): T {
  const answers = active?.answers ?? prepared;
  if (!answers) return ask();
  const key = JSON.stringify(question());
  let answer = answers.get(key);
  if (!answer) {
    if (active) {
      if (!active.missing.has(key)) active.missing.set(key, ask);
      throw new Error("This question needs the database unlocked.");
    }
    answer = askOnce(ask);
    answers.set(key, answer);
  }
  if ("error" in answer) throw answer.error;
  return answer.value as T;
}

/** Only the outer save can release the lock. A translated or swallowed miss must still abort the whole attempt. */
export function saving<T>(write: (body: () => T) => T, body: () => T): T {
  if (active) return write(body);
  const answers = prepared ?? new Map<string, Answer>();
  prepared = undefined;
  for (let pass = 1; pass <= MAX_ATTEMPTS; pass++) {
    const missing = new Map<string, () => unknown>();
    try {
      return write(() => {
        active = { answers, missing };
        try {
          const result = body();
          if (!missing.size) return result;
        } catch (error) {
          if (!missing.size) throw error;
        } finally { active = undefined; }
        if (replay.hasSubscribers) replay.publish(pass);
        throw unfinished;
      });
    } catch (error) {
      if (error !== unfinished) throw error;
    }
    if (pass === MAX_ATTEMPTS) break;
    for (const [key, ask] of missing) answers.set(key, askOnce(ask));
  }
  throw new SaveChanged();
}

/** Optional batching for common saves. The first outer write takes ownership of the batch. */
export function askingFirst<T>(db: object, ask: () => void, save: () => T): T {
  if (active || (db as { isTransaction?: boolean }).isTransaction) return save();
  const owns = !prepared;
  prepared ??= new Map();
  try {
    try { ask(); } catch { /* The save handles errors for questions it still needs. */ }
    return save();
  } finally { if (owns) prepared = undefined; }
}
