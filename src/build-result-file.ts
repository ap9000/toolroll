/**
 * The one file a build writes to end. An agent used to be told about a separate file for each ending: a question, a plan
 * revision, a screenshot list, an observation request, a failing-test report and the handoff itself. Now all of it goes
 * in the handoff file, and Toolroll splits it here, before settlement reads anything.
 *
 * Splitting decides nothing. Each part is written under its own per-attempt name and read back by the code that has
 * always read that file, with that file's own checks (regular file, no links, size, schema, repair turns, lease). So an
 * agent working from an older brief, which writes those files itself, settles exactly the same way.
 *
 * The result file says how the attempt ended. A part already there that says the same stays; one that differs is moved to
 * quarantine and named to the caller, never used; and when it can't be moved, the whole ending is refused. A part that
 * can't be written leaves the handoff as it is, and settlement refuses it as it would any status it doesn't know.
 */
import { closeSync, constants, existsSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseHandoff } from "./decision.js";
import { quarantineMailbox, readMailbox } from "./evidence.js";
import { failingFirstReportSchema } from "./failing-first.js";
import { OBSERVATION_MAILBOX } from "./observations.js";
import type { Held } from "./secret-shapes.js";
import { agentValueWithoutKeys, answerOf, normalizeStructuredJson } from "./structured-json.js";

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
  /** Where a part that differs is kept: this run's evidence. */
  evidence: { root: string; runId: number } | null;
  /** What the versions sent back before this one held. */
  held?: Held | undefined;
};

export type ResultFileSplit = {
  /** What only the result file can carry: the failing-test report has no file of its own at settlement. */
  failingFirst: { test: string; output: string } | null;
  /** Parts that were already there and said something else, now in quarantine. */
  setAside: string[];
  /** A part that says something else and couldn't be moved: nothing of this ending may be used. */
  refused: string | null;
};

const failingFirst = failingFirstReportSchema.omit({ key: true });

function createNew(path: string, text: string): "written" | "exists" | "failed" {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "failed";
  }
  try {
    writeFileSync(fd, text);
    return "written";
  } catch {
    try { unlinkSync(path); } catch { /* the caller leaves the handoff in place, and settlement refuses it */ }
    return "failed";
  } finally {
    closeSync(fd);
  }
}

function saysTheSame(path: string, text: string): boolean {
  const there = readMailbox(path);
  if (!there.ok) return false;
  try { return isDeepStrictEqual(JSON.parse(there.raw.toString("utf8")), JSON.parse(text)); } catch { return false; }
}

/** Put one part in its file, cleaned with all the result file held (`said`: the part as written). True when that file now holds it. */
function place(path: string, said: unknown, value: unknown, { evidence, held }: ResultFilePlaces, split: ResultFileSplit): boolean {
  const text = JSON.stringify(value ?? null);
  let made = createNew(path, text);
  if (made === "exists") {
    if (saysTheSame(path, text) || saysTheSame(path, JSON.stringify(said ?? null))) return true;
    if (quarantineMailbox(path, evidence?.root ?? null, evidence?.runId ?? null, held)) {
      split.setAside.push(basename(path));
      made = createNew(path, text);
    }
    if (made === "exists") split.refused = basename(path);
  }
  return made === "written";
}

function fieldsOf(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(normalizeStructuredJson(raw).text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Whether a result names pictures of its own. */
export function listsPictures(raw: string): boolean {
  const shots = fieldsOf(raw)?.["screenshots"];
  return Array.isArray(shots) && shots.length > 0;
}

/** Split the attempt's result file into the files settlement reads. Safe to call again: nothing is written twice. */
export function splitResultFile(places: ResultFilePlaces): ResultFileSplit {
  const { worktree, outside } = places;
  const split: ResultFileSplit = { failingFirst: null, setAside: [], refused: null };
  const file = outside !== undefined && existsSync(join(outside, places.done)) ? join(outside, places.done) : join(worktree, places.done);
  const read = readMailbox(file);
  if (!read.ok) return split;
  const text = read.raw.toString("utf8");
  const body = fieldsOf(text);
  if (body === null) return split;
  const { held } = answerOf(text, places.held), whole = { ...places, held };
  // A part leaves behind what else the file held, so it is cleaned before it does, as its reader would clean all of it.
  let kept: Record<string, unknown>;
  try { kept = agentValueWithoutKeys(body, { held }); } catch { return split; }

  // A question or a plan revision ends the attempt without a handoff, so the handoff file goes once its part is saved.
  const ending = body["status"] === "needs-decision" ? { path: join(outside ?? worktree, places.mailbox), field: "decision" }
    : body["status"] === "plan-revision" && places.proposal !== null ? { path: join(worktree, places.proposal), field: "planRevision" }
    : null;
  if (ending !== null) {
    if (place(ending.path, body[ending.field], kept[ending.field], whole, split)) try { unlinkSync(file); } catch { /* both readers run before the handoff's */ }
    return split;
  }

  // Everything else travels with a handoff that stands. One that doesn't may still be corrected, so nothing is split yet.
  if (!parseHandoff({ text, held }).ok) return split;
  const shots = body["screenshots"];
  if (Array.isArray(shots) && shots.length > 0) {
    // A picture is found by the name it was given, so that stays as written until settlement has read it.
    const cleaned = kept["screenshots"] as unknown[];
    const listed = shots.map((shot: unknown, at) => shot !== null && typeof shot === "object" && "path" in shot ? { ...(cleaned[at] as object), path: shot.path } : cleaned[at]);
    place(join(worktree, places.proof), { version: 1, screenshots: shots }, { version: 1, screenshots: listed }, whole, split);
  }
  if (places.observes && body["observations"] !== undefined) place(join(worktree, OBSERVATION_MAILBOX), { version: 1, observations: body["observations"] }, { version: 1, observations: kept["observations"] }, whole, split);
  const first = failingFirst.safeParse(kept["failingFirst"]);
  if (first.success) split.failingFirst = first.data;
  return split;
}
