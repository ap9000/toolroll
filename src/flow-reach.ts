/** Where steps lead. No imports, so the browser's editor and the engine say the same thing. */
type Links = { id: string; next: string | null; onFail: string | null; limit?: { to: string | null } | undefined;
  sort: { answers: { to: string }[] } | null; routes?: { to: string }[] | undefined; options?: { to: string }[] | undefined };

/** A choice's options that lead to a step. "end" closes the card, and only here: elsewhere it is a step's id like any other. */
export const linksOf = <O extends { to: string }>(options: readonly O[] = []): O[] => options.filter(one => one.to !== "end");

/** Every way on from a step, whoever or whatever takes it. */
export const waysOn = (stage: Links): (string | null | undefined)[] =>
  [stage.next, stage.onFail, stage.limit?.to, ...[...stage.sort?.answers ?? [], ...stage.routes ?? [], ...linksOf(stage.options)].map(one => one.to)];

/** The steps a card can reach from `start` without passing through a step `stop` picks (those steps aren't included). */
export function reachableWithout<S extends Links>(stages: readonly S[], start: string, stop: (stage: S) => boolean): Set<string> {
  const seen = new Set<string>();
  const queue: (string | null | undefined)[] = [start];
  while (queue.length > 0) {
    const id = queue.shift();
    const stage = stages.find(one => one.id === id);
    if (stage === undefined || seen.has(stage.id) || stop(stage)) continue;
    seen.add(stage.id);
    queue.push(...waysOn(stage));
  }
  return seen;
}

/** What starts cards, as a sentence names it. */
export const startName = ({ kind, name }: { kind: string; name: string }): string => kind === "button" ? `The “${name}” button` : `“${name}”`;
/** Why a step can't be deleted while something starts cards in it. The Mac and iPhone apps say so too, and name the web, where it can be changed. */
export const startsThere = (from: { kind: string; name: string }, where: string): string =>
  `${startName(from)} starts ${where}. Under Starts, remove it or choose another step first.`;

/** The ways on that lead a step straight back to itself. Waiting again when no reply comes is the one that makes sense. */
export const selfLinks = (stage: Pick<Links, "id" | "next" | "onFail"> & { kind: string }): ("next" | "onFail")[] =>
  (["next", "onFail"] as const).filter(path => stage[path] === stage.id && !(path === "onFail" && stage.kind === "wait"));

/** The steps nothing leads to, from the first step or from where a trigger starts. */
export function unreached<S extends Links>(stages: readonly S[], starts: readonly (string | null | undefined)[]): S[] {
  const reached = new Set(starts.flatMap(start => start ? [...reachableWithout(stages, start, () => false)] : []));
  return stages.filter(one => !reached.has(one.id));
}
