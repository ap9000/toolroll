/**
 * The one file a build writes to end. An agent used to be told about a separate file for each ending: a question, a plan
 * revision, a screenshot list, an observation request, a failing-test report and the handoff itself. Now all of it goes
 * in the handoff file, and Toolroll splits it here, before settlement reads anything.
 *
 * Splitting decides nothing. Each part is written under its own per-attempt name and read back by the code that has
 * always read that file, with that file's own checks (regular file, no links, size, schema, repair turns, lease). So an
 * agent working from an older brief, which writes those files itself, settles exactly the same way, and its own file wins
 * when both exist. A part that can't be written leaves the handoff as it is, and settlement refuses it as it would any
 * status it doesn't know.
 */
import { closeSync, constants, existsSync, lstatSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseHandoff } from "./decision.js";
import { readMailbox } from "./evidence.js";
import { failingFirstReportSchema } from "./failing-first.js";
import { OBSERVATION_MAILBOX } from "./observations.js";
import { normalizeStructuredJson } from "./structured-json.js";

export type ResultFilePlaces = {
  worktree: string;
  /** A read-only run's own folder: its handoff and its question live there, not in the checkout. */
  outside?: string | undefined;
  done: string;
  mailbox: string;
  proof: string;
  /** Null when this attempt was given no plan it could revise. */
  proposal: string | null;
  /** Whether this task was sent back only to collect observations. */
  observes: boolean;
};

/** What only the result file can carry: the failing-test report has no file of its own at settlement. */
export type ResultFileExtras = { failingFirst: { test: string; output: string } | null };

const NOTHING: ResultFileExtras = { failingFirst: null };
const failingFirst = failingFirstReportSchema.omit({ key: true });

/** Create a file that wasn't there. False when it couldn't be written whole; one that exists already stays as it is. */
function writeOnce(path: string, value: unknown): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST";
  }
  try {
    writeFileSync(fd, JSON.stringify(value ?? null));
    return true;
  } catch {
    try { unlinkSync(path); } catch { /* the caller leaves the handoff in place, and settlement refuses it */ }
    return false;
  } finally {
    closeSync(fd);
  }
}

function fieldsOf(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(normalizeStructuredJson(raw).text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const present = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };

/** Split the attempt's result file into the files settlement reads. Safe to call again: nothing is written twice. */
export function splitResultFile(places: ResultFilePlaces): ResultFileExtras {
  const { worktree, outside } = places;
  const file = outside !== undefined && existsSync(join(outside, places.done)) ? join(outside, places.done) : join(worktree, places.done);
  const read = readMailbox(file);
  if (!read.ok) return NOTHING;
  const text = read.raw.toString("utf8");
  const body = fieldsOf(text);
  if (body === null) return NOTHING;

  // A question or a plan revision ends the attempt without a handoff, so the handoff file goes once its part is saved.
  const ending = body["status"] === "needs-decision" ? { path: join(outside ?? worktree, places.mailbox), value: body["decision"] }
    : body["status"] === "plan-revision" && places.proposal !== null ? { path: join(worktree, places.proposal), value: body["planRevision"] }
    : null;
  if (ending !== null) {
    if (writeOnce(ending.path, ending.value)) try { unlinkSync(file); } catch { /* both readers run before the handoff's */ }
    return NOTHING;
  }

  // Everything else travels with a handoff that stands. One that doesn't may still be corrected, so nothing is split yet.
  if (!parseHandoff(text).ok) return NOTHING;
  const shots = body["screenshots"];
  if (Array.isArray(shots) && shots.length > 0) writeOnce(join(worktree, places.proof), { version: 1, screenshots: shots });
  if (places.observes && body["observations"] !== undefined && !present(join(worktree, OBSERVATION_MAILBOX))) {
    writeOnce(join(worktree, OBSERVATION_MAILBOX), { version: 1, observations: body["observations"] });
  }
  const first = failingFirst.safeParse(body["failingFirst"]);
  return { failingFirst: first.success ? first.data : null };
}
