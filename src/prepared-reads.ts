/**
 * Slow reads (git, saved files) for a write that must rest on them: taken with no transaction open, then given again
 * inside one short transaction, so nobody waits for the database while git runs (scripts/guard-checks.mjs rule 12).
 *
 * The same body runs twice. First it only gathers: nothing is written, and whatever it throws doesn't count. Then it
 * runs whole under the write lock and decides from the database as it is at that moment, with the gathered answers in
 * place of git. A question that wasn't asked the first time means something it depended on changed: the write is rolled
 * back and both passes start again.
 */
import type { Store } from "./store.js";

const ATTEMPTS = 3;
export class InputsChanged extends Error {
  constructor() { super("What this run's context rests on kept changing. Try again."); }
}

export class PreparedReads {
  private readonly answers = new Map<string, { value: unknown } | { error: unknown }>();
  private replaying = false;
  /** Kept apart from the error thrown: a caller that treats a failed read as "none" must not write that. */
  private changed = false;

  /** `take()`'s answer or failure, once per question; under the write lock only what was gathered before it. Name
   * everything the answer depends on in `question`: a different value there is a different question. */
  read<T>(question: readonly unknown[], take: () => T): T {
    const key = JSON.stringify(question);
    let answer = this.answers.get(key);
    if (answer === undefined) {
      if (this.replaying) this.refuse();
      try { answer = { value: take() }; } catch (error) { answer = { error }; }
      this.answers.set(key, answer);
    }
    if ("error" in answer) throw answer.error;
    return answer.value as T;
  }

  /** A fact cheap enough to read both times (a folder's identity): under the lock it must be what it was. */
  unchanged(name: readonly unknown[], fact: string): void {
    const key = JSON.stringify(name), held = this.answers.get(key);
    if (!this.replaying) this.answers.set(key, { value: fact });
    else if (held === undefined || "error" in held || held.value !== fact) this.refuse();
  }

  /** From now on only what was gathered is given: any other question throws. */
  seal(): void { this.replaying = true; }

  /** Run `body` to gather, then again in a transaction to write. It writes only when `writing`, and keeps nothing it
   * worked out from one pass to the next. Inside a caller's transaction the lock is already held, and only the caller
   * can roll back or try again: there the body runs once, writing, and reads git and files as it goes. */
  write<T>(store: Store, body: (writing: boolean) => T, save: (write: () => T) => T = write => store.transact(write)): T {
    // A read that failed for earlier work gets another try.
    for (const [key, answer] of this.answers) if ("error" in answer) this.answers.delete(key);
    if ((store.handle as { isTransaction?: boolean }).isTransaction === true) return store.transact(() => body(true));
    for (let attempt = 1; ; attempt++) {
      try { body(false); } catch { /* the pass under the lock decides, and fails the same way if it must */ }
      this.replaying = true;
      this.changed = false;
      try {
        return save(() => {
          try {
            const result = body(true);
            if (!this.changed) return result;
          } catch (error) { if (!this.changed) throw error; }
          throw new InputsChanged();
        });
      } catch (error) {
        if (!(error instanceof InputsChanged) || attempt === ATTEMPTS) throw error;
        this.answers.clear();
      } finally { this.replaying = false; }
    }
  }

  private refuse(): never {
    this.changed = true;
    throw new InputsChanged();
  }
}
