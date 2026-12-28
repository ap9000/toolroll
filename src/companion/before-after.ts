/**
 * The before/after comparisons `task.result` sends the phone (`beforeAfter`), each side one saved screenshot of one run.
 *
 * Two kinds, in this order: the family's saved evidence pairs (evidence-pair.ts: a failed build beside the newest result
 * that ran the same check, with its reading in words), then the pictures one build captured of itself before and after
 * its change (the web's caption rule, card-presentation.ts). Only the first kind has a reading: nobody checked the second.
 */
import { evidenceWords, type EvidencePair } from "../evidence-pair.js";
import { normalizePairKey, pairBeforeAfterShots } from "../card-presentation.js";
import type { Artifact } from "../store.js";

export type SavedShot = { caption: string; path: string; artifact: Artifact };
type ShotWire = { artifact: number; caption: string; path: string; mime: string; size: number };
type Side = { run: number; shot: ShotWire };
export type BeforeAfter = { before: Side | null; after: Side | null; reading: EvidencePair["reading"] | null; words: string | null };

/** The most comparisons one answer carries; the rest stay on the Mac. */
const MAX_COMPARISONS = 12;

export const shotWire = (one: SavedShot): ShotWire => ({
  artifact: one.artifact.id,
  caption: one.caption,
  path: one.path,
  mime: /validated jpeg\)/.test(one.artifact.capture) ? "image/jpeg" : "image/png",
  size: one.artifact.bytesStored,
});

const captured = (shots: readonly SavedShot[]) => pairBeforeAfterShots(shots.map(shot => ({ src: "", href: "", caption: shot.caption, shot })));

/** What a build looked like when it finished: its own "before" pictures show the state it started from, so they're out. */
function finished(shots: readonly SavedShot[]): SavedShot[] {
  const starts = new Set(captured(shots).pairs.map(pair => pair.before.shot));
  return shots.filter(shot => !starts.has(shot));
}

/** The same screen on both sides: by file, else by name. With no match, the first of each, as the web pairs them. */
function sameScreens(before: readonly SavedShot[], after: readonly SavedShot[]): Array<[SavedShot | null, SavedShot | null]> {
  const left = [...before];
  const matched = after.flatMap((shot): Array<[SavedShot, SavedShot]> => {
    const key = normalizePairKey(shot.caption);
    const byPath = left.findIndex(one => one.path === shot.path);
    const index = byPath >= 0 ? byPath : left.findIndex(one => key !== "" && normalizePairKey(one.caption) === key);
    return index < 0 ? [] : [[left.splice(index, 1)[0]!, shot]];
  });
  if (matched.length > 0) return matched;
  return before.length + after.length === 0 ? [] : [[before[0] ?? null, after[0] ?? null]];
}

/** `run`'s comparisons. `shotsOf` gives another run's verified screenshots, or none when it isn't in view. */
export function beforeAfterOf(run: number, own: readonly SavedShot[], pairs: readonly EvidencePair[], shotsOf: (run: number) => readonly SavedShot[]): BeforeAfter[] {
  const known = new Map<number, readonly SavedShot[]>([[run, own]]);
  const of = (id: number): SavedShot[] => {
    if (!known.has(id)) known.set(id, shotsOf(id));
    return finished(known.get(id)!);
  };
  const side = (id: number, one: SavedShot | null): Side | null => one === null ? null : { run: id, shot: shotWire(one) };
  const saved = pairs.flatMap((pair): BeforeAfter[] => {
    const after = pair.after;
    // The same build on both sides (its check passed when run again) has one set of pictures: nothing to compare.
    if (after === null || after.run === pair.before.run || ![pair.before.run, after.run, pair.latestRun].includes(run)) return [];
    return sameScreens(of(pair.before.run), of(after.run))
      .map(([one, two]) => ({ before: side(pair.before.run, one), after: side(after.run, two), reading: pair.reading, words: evidenceWords(pair) }));
  });
  const selfMade = captured(own).pairs.map((pair): BeforeAfter => ({ before: side(run, pair.before.shot), after: side(run, pair.after.shot), reading: null, words: null }));
  return [...saved, ...selfMade].slice(0, MAX_COMPARISONS);
}
