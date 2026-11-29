/**
 * A release runs itself to the end (docs/plans/self-healing.md, items 10–17): `toolroll release` runs the coordinator
 * (release.ts runRelease) again from its journal when it stopped for a reason release-stops.ts lets it run again by
 * itself — GitHub not answering at a step boundary, Toolroll's own git on the checkout, an earlier operation's process
 * still ending, CI or npm still catching up — instead of printing "rerun" for a person to type.
 *
 * Nothing here adds authority. Each run re-proves everything before acting: the approval, the scope, the lease and its
 * epoch, every open operation, the candidate. A stop a person must decide (a failed check, a changed candidate, a
 * revoked approval, a write GitHub's record didn't prove, a publication hold) ends supervision at once. A run again is
 * never `--new`.
 *
 * The budget is kept in the journal itself (`heal`), bound to that journal's id and candidate: counted and written
 * before each pause, so a crash, a restart or another command on the same journal continues it; only a new journal or a
 * new candidate starts over. A stop before any journal exists (preflight) changed nothing, and gets a small budget of
 * this command's own.
 */
import type { ReleaseJournal, ReleaseOutcome } from "./release.js";
import { stopPolicy, type HealBudget, type StopPolicy } from "./release-stops.js";

/** No automatic run of one journal and candidate after this long from its first. */
export const HEAL_DEADLINE_MS = 6 * 60 * 60_000;
/** At most this many automatic runs of one journal and candidate, whatever they were for. */
export const HEAL_MAX_TOTAL = 30;
/** At most this many for each reason. */
export const HEAL_MAX: Readonly<Record<string, number>> = {
  "network": 10, "checkout-busy": 12, "github-unreadable": 5,
  "operation-in-flight": 6, "ci-missing": 4, "deploy-busy": 8, "superseding": 6, "timeout": 4,
  // Published, the tap's change still waiting for its checks or for npm's tarball.
  "homebrew-pending": 6,
};
/** Before a stop with no journal yet: nothing was changed, and this command alone counts. */
export const HEAL_PREFLIGHT_MAX = 5;
/** The pause before each run again: short for a transient failure, longer for something that clears with time. */
const PAUSE_MS: Readonly<Record<Exclude<StopPolicy, "person">, readonly number[]>> = {
  "auto-resume": [30_000, 60_000, 120_000, 300_000],
  "auto-wait": [120_000, 300_000],
};

export type SuperviseDeps = {
  /** Run the release again from its journal (never `--new`). */
  again: () => Promise<ReleaseOutcome>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  say: (line: string) => void;
  read: (file: string) => ReleaseJournal | null;
  write: (file: string, journal: ReleaseJournal) => void;
  /** Stop supervising (and hand the outcome back) before deciding: the deployed build takes over, say. */
  handOver?: (outcome: ReleaseOutcome) => boolean;
};

/** What an outcome calls for: run it again, and why (a budget key and its policy), or nothing. */
export function nextRun(outcome: ReleaseOutcome): { key: string; policy: Exclude<StopPolicy, "person"> } | null {
  if (outcome.ok) {
    const j = outcome.journal;
    // Published with Homebrew still pending (its checks running, or npm's tarball not served yet): finished by a run
    // that waits for the tap within its limit. A failed tap change is a person's.
    return j.step === "homebrew" && j.published !== null && j.homebrew?.state === "pending" ? { key: "homebrew-pending", policy: "auto-wait" } : null;
  }
  const policy = stopPolicy(outcome.reason, outcome.waited ?? null);
  return policy === "person" ? null : { key: outcome.reason, policy };
}

/** The budget for this journal and candidate: the one it keeps, or a new one when it keeps another's (or none). */
export function budgetFor(journal: ReleaseJournal, now: Date): HealBudget {
  const kept = journal.heal;
  if (kept != null && kept.journal === journal.id && kept.candidate === journal.candidate.sha) return kept;
  return { journal: journal.id, candidate: journal.candidate.sha, since: now.toISOString(), deadline: new Date(now.getTime() + HEAL_DEADLINE_MS).toISOString(), counts: {}, total: 0, last: null };
}

/** Why a budget allows no more automatic runs for `key`, or null when it allows one. */
export function exhausted(budget: HealBudget, key: string, now: Date): string | null {
  if (now.getTime() >= Date.parse(budget.deadline)) return `it has been running itself again since ${budget.since}, up to its ${Math.round(HEAL_DEADLINE_MS / 3_600_000)}-hour limit`;
  if (budget.total >= HEAL_MAX_TOTAL) return `it already ran itself again ${budget.total} times`;
  const max = HEAL_MAX[key] ?? 0;
  if ((budget.counts[key] ?? 0) >= max) return max === 0 ? "this stop is never run again by itself" : `it already ran itself again ${max} times for this`;
  return null;
}

/**
 * Supervise one release from its first outcome: run it again while its stops allow it and its budget lasts. Returns the
 * last outcome (a person's stop, the end of the budget, success, or a hand-over).
 */
export async function superviseRelease(first: ReleaseOutcome, deps: SuperviseDeps): Promise<ReleaseOutcome> {
  let outcome = first;
  let preflight = 0;
  for (;;) {
    if (deps.handOver?.(outcome) === true) return outcome;
    const next = nextRun(outcome);
    if (next === null) return outcome;
    const now = deps.now();
    let tries: number, deadline: number | null = null;
    if (outcome.journal === null) {
      // Preflight: no journal, nothing changed; only this command counts.
      if (preflight >= HEAL_PREFLIGHT_MAX) { deps.say(`  Toolroll stopped running it again by itself: it already tried ${preflight} times before anything began.`); return outcome; }
      tries = ++preflight;
    } else {
      // The journal as it is on disk now (the run that stopped just wrote it), never a copy from before that run.
      const journal = deps.read(outcome.file);
      if (journal === null || journal.id !== outcome.journal.id) return outcome;
      const budget = budgetFor(journal, now);
      const why = exhausted(budget, next.key, now);
      if (why !== null) { deps.say(`  Toolroll stopped running it again by itself: ${why}.`); return outcome; }
      budget.counts = { ...budget.counts, [next.key]: (budget.counts[next.key] ?? 0) + 1 };
      budget.total += 1;
      budget.last = { reason: next.key, step: journal.step, at: now.toISOString() };
      journal.heal = budget;
      // Counted before the pause: a crash or restart from here continues this count, never a new one.
      deps.write(outcome.file, journal);
      tries = budget.counts[next.key]!;
      deadline = Date.parse(budget.deadline);
    }
    const pauses = PAUSE_MS[next.policy];
    // Never a pause past the budget's deadline (Codex final review, finding 5).
    const pause = Math.max(0, Math.min(pauses[Math.min(tries - 1, pauses.length - 1)]!, deadline === null ? Infinity : deadline - now.getTime()));
    deps.say(outcome.ok
      ? `  Homebrew is still pending; Toolroll finishes it by itself in ${Math.round(pause / 60_000)} min.`
      : `  ${outcome.message.split("\n")[0]} Toolroll goes on by itself from ${outcome.step} in ${pause >= 60_000 ? `${Math.round(pause / 60_000)} min` : `${Math.round(pause / 1000)} s`}.`);
    await deps.sleep(pause);
    // The deadline the journal keeps, read again right before the run: one that passed during the pause runs nothing.
    if (outcome.journal !== null) {
      const kept = deps.read(outcome.file)?.heal;
      const until = kept != null && kept.journal === outcome.journal.id ? Date.parse(kept.deadline) : deadline;
      if (until !== null && !(deps.now().getTime() < until)) { deps.say(`  Toolroll stopped running it again by itself: its ${Math.round(HEAL_DEADLINE_MS / 3_600_000)}-hour limit passed.`); return outcome; }
    }
    outcome = await deps.again();
  }
}
