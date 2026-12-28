/**
 * The before/after comparisons `task.result` sends the phone (`beforeAfter`), each side one saved screenshot of one run.
 *
 * Two kinds, in this order: the family's saved evidence pairs (evidence-pair.ts: a failed build beside the newest result
 * that ran the same check, with its reading in words), then the pictures one build captured of itself before and after
 * its change (the web's caption rule, card-presentation.ts). Only the first kind has a reading: nobody checked the second.
 *
 * Two pictures are compared only when they are of the same screen, by file or by name. Anything else stays a plain
 * screenshot: a wrong pair would read as proof.
 */
import { evidenceWords, type EvidencePair } from "../evidence-pair.js";
import { normalizePairKey, pairBeforeAfterShots, sideNamed } from "../card-presentation.js";
import type { Artifact } from "../store.js";

export type SavedShot = { caption: string; path: string; artifact: Artifact };
/** A run's verified screenshots; `unread`: it has more that can't be shown. */
export type SavedShots = { shots: readonly SavedShot[]; unread: boolean };
type ShotWire = { artifact: number; caption: string; path: string; mime: string; size: number };
type Side = { run: number; shot: ShotWire };
export type BeforeAfter = {
  before: Side | null; after: Side | null; reading: EvidencePair["reading"] | null; words: string | null;
  /** The missing side's screenshots exist and couldn't be read. Left out when that build saved none. */
  unread?: true;
};

/** The most comparisons one answer carries; the rest stay on the Mac. */
const MAX_COMPARISONS = 12;

export const shotWire = (one: SavedShot): ShotWire => ({
  artifact: one.artifact.id,
  caption: one.caption,
  path: one.path,
  mime: /validated jpeg\)/.test(one.artifact.capture) ? "image/jpeg" : "image/png",
  size: one.artifact.bytesStored,
});

const sideOf = (shot: SavedShot) => sideNamed(shot.caption) ?? sideNamed(shot.path);
const captured = (shots: readonly SavedShot[]) => pairBeforeAfterShots(shots.map(shot => ({ src: "", href: "", caption: shot.caption, shot })));

/** The same screen by name, "before" and "after" aside. A name of nothing else matches only the opposite side's. */
function sameName(before: SavedShot, after: SavedShot): boolean {
  const key = normalizePairKey(after.caption);
  return normalizePairKey(before.caption) === key && (key !== "" || (sideOf(before) === "before" && sideOf(after) === "after"));
}

/** The same screen on both sides: by file, else by name. One side alone only when the other has no picture at all. */
function sameScreens(before: readonly SavedShot[], after: readonly SavedShot[]): Array<[SavedShot | null, SavedShot | null]> {
  if (before.length === 0 || after.length === 0) return before.length + after.length === 0 ? [] : [[before[0] ?? null, after[0] ?? null]];
  const left = [...before];
  return after.flatMap((shot): Array<[SavedShot, SavedShot]> => {
    const byPath = left.findIndex(one => one.path === shot.path);
    const index = byPath >= 0 ? byPath : left.findIndex(one => sameName(one, shot));
    return index < 0 ? [] : [[left.splice(index, 1)[0]!, shot]];
  });
}

/** The build whose pictures are the after side while `run` is on screen: the newest one shows its own, checked or not,
 * and never an older build's. Null when there is nothing to compare with. */
function afterRunOf(run: number, pair: EvidencePair): number | null {
  if (pair.reading === "check-changed") return null;
  const after = run === pair.latestRun ? run : pair.after?.run ?? null;
  // The same build on both sides (its check passed when run again) has one set of pictures.
  return after === pair.before.run || (run !== after && run !== pair.before.run) ? null : after;
}

/** `run`'s comparisons. `shotsOf` gives another run's verified screenshots, or none when it isn't in view. */
export function beforeAfterOf(run: number, own: SavedShots, pairs: readonly EvidencePair[], shotsOf: (run: number) => SavedShots): BeforeAfter[] {
  const known = new Map<number, SavedShots>([[run, own]]);
  const of = (id: number): SavedShots => {
    if (!known.has(id)) known.set(id, shotsOf(id));
    return known.get(id)!;
  };
  const side = (id: number, one: SavedShot | null): Side | null => one === null ? null : { run: id, shot: shotWire(one) };
  const saved = pairs.flatMap((pair): BeforeAfter[] => {
    const afterRun = afterRunOf(run, pair);
    if (afterRun === null) return [];
    const failed = of(pair.before.run), current = of(afterRun);
    // How the failed build ended up, not where it started, when it captured both.
    const starts = new Set(captured(failed.shots).pairs.map(one => one.before.shot));
    // A build's "before" pictures show what it started from, so none of them is ever how it looks now.
    return sameScreens(failed.shots.filter(shot => !starts.has(shot)), current.shots.filter(shot => sideOf(shot) !== "before"))
      .map(([one, two]) => ({
        before: side(pair.before.run, one), after: side(afterRun, two), reading: pair.reading, words: evidenceWords(pair),
        ...((one === null && failed.unread) || (two === null && current.unread) ? { unread: true as const } : {}),
      }));
  });
  const selfMade = captured(own.shots).pairs.map((pair): BeforeAfter => ({ before: side(run, pair.before.shot), after: side(run, pair.after.shot), reading: null, words: null }));
  return [...saved, ...selfMade].slice(0, MAX_COMPARISONS);
}
