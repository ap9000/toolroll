import type { StepChoice, StepKey, StepRow, StepSlot } from "./settings-data.js";

type Choice = StepChoice | null;
type DraftRow = StepSlot & { key: StepKey; slots: StepSlot[] };
const sameModel = (a: Choice, b: Choice) => a?.provider === b?.provider && a?.model === b?.model;
const same = (a: Choice, b: Choice) => sameModel(a, b) && a?.effort === b?.effort;
const direct = (slot: StepSlot) => slot.own ?? slot.installation;
const automatic = (choice: Choice) => choice && { ...choice, effort: null };
const rowOf = (rows: StepRow[], key: StepKey) => rows.find(row => row.key === key)!;
// Size alone never triggers strong review (see DEMANDS in phase-routing).
export const sizeName = (key: string) => key === "review-strong" ? "Strong review" : key.endsWith("-light") ? "Small" : "Large or risky";

/** Both first paint and local edits resolve from the actual rows, including hidden equal tiers. */
export function resolveSteps(rows: DraftRow[]): StepRow[] {
  const at = (key: StepKey) => direct(rows.find(row => row.key === key)!);
  const planner = at("plan");
  const build = rows.find(row => row.key === "build")!;
  const routine = routineBuilder(build);
  const builder = automatic(routine);
  const sizedBuild = build.slots.some(slot => direct(slot) && !same(direct(slot), routine));
  return rows.map(row => {
    // A project may need an explicit pin to mask a different installation repair.
    const pinned = row.key === "repair" && row.installation && !sizedBuild && same(direct(row), builder);
    const follows = pinned ? "build" : row.own ? null : row.installation ? "installation" :
      row.key === "repair" ? "build" : row.key === "review" && planner?.provider !== "gemini" ? "plan" : null;
    const effective = follows === "build" ? builder : follows === "plan" ? planner : row.key === "build" ? routine : direct(row);
    const baseline = sizeDefault(row, build, effective);
    const sizes = row.slots.flatMap(slot => {
      const choice = direct(slot) ?? (row.key === "review" ? strongPlanner(rows) : null);
      return choice && !same(choice, baseline) ? [{ key: slot.key, label: sizeName(slot.key), choice }] : [];
    });
    return { ...row, follows, effective, sizes };
  });
}

export function isSingle(rows: StepRow[]): boolean {
  const build = rowOf(rows, "build").effective;
  return rows.every(row => !row.sizes.length && (row.key === "repair"
    ? row.follows === "build"
    : same(row.effective, build)));
}

// Routing borrows the strong planner if neither scope specifies a strong reviewer.
function strongPlanner(rows: { key: StepKey; slots: StepSlot[] }[]): Choice {
  const slot = (scope: "own" | "installation") => rows.find(row => row.key === "plan")?.slots[0]?.[scope];
  return [slot("own"), slot("installation")].find(choice => choice && choice.provider !== "gemini") ?? null;
}

/** A clear at project scope exposes the installation row. Pin only when that would change the result. */
function override(slot: StepSlot, desired: Choice, rows: StepRow[]): Choice {
  const inherited = slot.installation ?? (slot.key === "review-strong" ? strongPlanner(rows) : null);
  return inherited && !same(inherited, desired) ? desired : null;
}

function copySteps(rows: StepRow[]) {
  return rows.map(row => ({ ...row, slots: row.slots.map(slot => ({ ...slot })) }));
}

export function singleSteps(rows: StepRow[], choice: Choice): StepRow[] {
  const next = copySteps(rows);
  for (const row of next) {
    const repair = row.key === "repair";
    const desired = repair ? automatic(choice) : choice;
    row.own = repair ? override(row, desired, next) : choice;
    for (const slot of row.slots) slot.own = override(slot, desired, next);
  }
  return resolveSteps(next);
}

export function editStep(rows: StepRow[], key: StepKey, choice: Choice, size?: string): StepRow[] {
  const next = copySteps(rows);
  const row = rowOf(next, key);
  if (size) row.slots.find(slot => slot.key === size)!.own = choice;
  else row.own = choice;

  // Repair resumes the builder's session. Reflect the server's provider reconciliation before consent.
  if (key === "build") {
    const repair = rowOf(next, "repair");
    const builder = routineBuilder(row);
    const old = rowOf(rows, "build").effective;
    if (builder && (direct(repair)?.provider !== builder.provider ||
      (repair.installation && same(direct(repair), automatic(old))))) {
      repair.own = override(repair, automatic(builder), next);
    }
  }
  // When the routine model or effort changes, matching size rows travel with it.
  // A different model or effort is a visible exception, even when inherited.
  for (const changed of resolveSteps(next)) {
    if (changed.key === "repair") continue; // Its large-task default can change independently of routine.
    const before = rowOf(rows, changed.key).effective;
    if (same(before, changed.effective)) continue;
    for (const slot of changed.slots) {
      if (slot.key === size) continue;
      const oldSlot = rowOf(rows, changed.key).slots.find(item => item.key === slot.key)!;
      const previous = direct(oldSlot) ?? (changed.key === "review" ? strongPlanner(rows) : null);
      if (previous && same(previous, before)) slot.own = override(slot, changed.effective, next);
    }
  }
  return reconcileRepair(rows, next);
}

// With no routine choice, resolveRouteCandidates promotes strong first, then light.
function routineBuilder(row: DraftRow) {
  return direct(row) ?? direct(row.slots.find(slot => slot.key === "build-strong")!)
    ?? direct(row.slots.find(slot => slot.key === "build-light")!);
}

function strongBuilder(row: DraftRow) {
  return direct(row.slots.find(slot => slot.key === "build-strong")!) ?? routineBuilder(row);
}

function sizeDefault(row: DraftRow, build: DraftRow, effective: Choice) {
  return row.key === "repair" && !direct(row) ? automatic(strongBuilder(build)) : effective;
}

export function sizeChoice(row: StepRow, key: string, build: StepRow) {
  return row.sizes.find(size => size.key === key)?.choice ?? sizeDefault(row, build, row.effective);
}

export function sameAsBuild(rows: StepRow[]): StepRow[] {
  if (!rowOf(rows, "repair").installation) return editStep(rows, "repair", null);
  // A routine pin also covers large tasks unless we name their builder separately.
  const build = rowOf(rows, "build");
  const routine = automatic(build.effective);
  const strong = automatic(strongBuilder(build));
  const next = editStep(rows, "repair", routine);
  return same(strong, routine) ? next : editStep(next, "repair", strong, "repair-strong");
}

function reconcileRepair(rows: StepRow[], next: StepRow[]): StepRow[] {
  const repair = rowOf(next, "repair");
  const strong = strongBuilder(rowOf(next, "build"));
  const slot = repair.slots[0]!;
  const before = rowOf(rows, "repair");
  const desired = direct(repair) ?? automatic(strong);
  const previous = direct(before.slots[0]!);
  if (previous && !before.sizes.length && !same(previous, desired)) {
    slot.own = override(slot, desired, next);
  }
  const largeRepair = direct(slot) ?? direct(repair);
  if (strong && largeRepair && largeRepair.provider !== strong.provider) {
    const fallback = slot.installation ?? direct(repair);
    slot.own = fallback && fallback.provider !== strong.provider ? automatic(strong) : null;
  }
  return resolveSteps(next);
}

export function sameSizes(rows: StepRow[], key: StepKey): StepRow[] {
  const next = copySteps(rows);
  const row = rowOf(next, key);
  if (key === "build" && !direct(row)) row.own = row.effective;
  const desired = sizeDefault(row, rowOf(next, "build"), row.effective);
  for (const slot of row.slots) slot.own = override(slot, desired, next);
  return reconcileRepair(rows, next);
}

export function stepFields(rows: StepRow[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const row of rows) {
    for (const { key, own } of [row, ...row.slots]) {
      fields[key] = own ? `${own.provider}|${own.model}` : "clear";
      fields[`${key}-effort`] = own?.effort ?? "auto";
    }
  }
  return fields;
}
