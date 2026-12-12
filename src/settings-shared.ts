/** Pure browser-safe settings helpers and choices (zero Node built-ins). */
import { SETTINGS_GROUPS } from "./design/kit.js";
import { START_BUILDER_HREF } from "./needs-you.js";
import type { SettingsFacts, SettingsGroup } from "./settings-data.js";
import type { ResultScreenshots } from "./store.js";

/** The choices in the order Settings and the CLI show them. */
export const RESULT_SHOT_CHOICES: readonly (readonly [ResultScreenshots, string])[] = [
  ["off", "Off"],
  ["first", "First one"],
  ["all", "Up to 4"],
];


/** Display only. Routes still check every read and change. */
export const settingsNavFor = (operator: boolean, approver: boolean, advanced: boolean) =>
  operator && advanced ? "all" : operator || approver ? "system" : "basic";
export type SettingsNav = ReturnType<typeof settingsNavFor>;

const groupLabel = (slug: string): string =>
  SETTINGS_GROUPS.find(([, one]) => one === slug)?.[0] ?? "Settings";

export const groupTitle = (group: SettingsGroup): string =>
  group === "hub" ? "Settings" : groupLabel(group);

export type NeedsItem = {
  group: string;
  title: string;
  text: string;
  action: readonly [label: string, href: string];
};

export type NeedsFacts = Pick<SettingsFacts, "workers" | "approver" | "backup"> & {
  telegram: Pick<SettingsFacts["telegram"], "failing" | "delivery">;
};

export function settingsNeeds(facts: NeedsFacts): NeedsItem[] {
  const out: NeedsItem[] = [];
  if (facts.workers !== null && facts.approver && !facts.workers.some((one) => one.tone === "ok")) {
    out.push({
      group: "computers",
      title: facts.workers.length === 0 ? "Nothing is taking work" : "Nothing is taking work right now",
      text: "Approved work waits until a computer builds it. Run toolroll up on the computer with your projects.",
      action: ["Start taking work", START_BUILDER_HREF],
    });
  }
  if (facts.telegram.failing) {
    out.push({
      group: "alerts",
      title: "Telegram isn’t delivering",
      text: facts.telegram.delivery ?? "Alerts to your phone are failing.",
      action: ["Open Telegram", "/settings/telegram"],
    });
  }
  if (facts.backup?.failed) {
    out.push({
      group: "system",
      title: "The last backup failed",
      text: facts.backup.words,
      action: ["Open backups", "/settings/backups"],
    });
  }
  return out;
}

export function needsByGroup(items: readonly NeedsItem[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const item of items) out[item.group] = (out[item.group] ?? 0) + 1;
  return out;
}

export const flagsOf = (counts: Record<string, number>): Record<string, boolean> =>
  Object.fromEntries(Object.keys(counts).map((key) => [key, true]));

/** A limit Settings flags as Needs you: one that pauses work and is at or near its limit. */
export const limitNeedsYou = (budget: { hardStop: boolean; percent: number }): boolean => budget.hardStop && budget.percent >= 90;

export const money = (microusd: number): string =>
  microusd > 0 && microusd < 10_000
    ? "<$0.01"
    : `$${(microusd / 1_000_000).toFixed(microusd !== 0 && Math.abs(microusd) < 10_000_000 ? 2 : 0)}`;
