// Canvas project ids are "p" followed by 16 hex digits. This key is never a project.
export const ALL_PROJECTS = "all projects";
export type Level = "off" | "watch" | "control";
export type Choice = Level | "inherit";
export type Grant = { level: Level; relay: string | null };
export type GrantOption = {
  project: string; name: string; principal: string; revision: number;
  before: Level; previousRelay: string | null; approvedRelay: string | null; inherited: boolean;
};

const rank = { off: 0, watch: 1, control: 2 };
export function isLevel(value: unknown): value is Level {
  return typeof value === "string" && Object.hasOwn(rank, value);
}

export function widens(row: GrantOption, next: Grant) {
  return rank[next.level] > rank[row.before] || (next.relay !== null && next.relay !== row.previousRelay);
}

// An exception changes the level only: "Use away from home" is one switch for every project.
// With the default off there is no switch, so an existing exception keeps its own route and a new one is direct-only.
export function projectGrant(row: GrantOption, choice: Choice, all: Grant): Grant {
  if (choice === "inherit") return all;
  if (choice === "off") return { level: "off", relay: null };
  if (all.level !== "off") return { level: choice, relay: all.relay };
  const keepRelay = !row.inherited && row.before !== "off" && row.previousRelay === row.approvedRelay;
  return { level: choice, relay: keepRelay ? row.previousRelay : null };
}
