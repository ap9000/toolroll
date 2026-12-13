import type { CommandDescription } from "./commands.js";

export type CommandTarget = {
  id: string;
  href: string;
  detail?: string;
};
export type CommandNoun = {
  id: string;
  kind: "task" | "project" | "flow" | "page" | "thread" | "setting";
  title: string;
  detail: string;
  href: string;
  aliases?: string;
  needs?: boolean;
  actions: CommandTarget[];
};
export type CommandCatalog = {
  v: 1;
  partition: string;
  recentKey: string;
  commands: CommandDescription[];
  nouns: CommandNoun[];
  destinations: CommandTarget[];
};
