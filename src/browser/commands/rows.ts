import { COMMAND_TITLES } from "../../contracts/command-titles.js";
import type { CommandDescription } from "../../contracts/commands.js";
import type { CommandCatalog, CommandNoun, CommandTarget } from "../../contracts/command-catalog.js";
import type { BrowserWorkspace } from "../../browser-workspace.js";
import { searchIndex } from "../search.js";
import { type Match, rank, type Recent } from "./rank.js";

type Symbol = CommandDescription["symbol"];
export type Row = Match & {
  symbol: Symbol;
  command?: CommandDescription;
  noun?: CommandNoun;
  href?: string;
  disabled?: boolean;
};
export type Chip = { kind: "verb" | "object"; key: string; title: string; query: string };
const nounKey = (noun: CommandNoun) => noun.kind + ":" + noun.id;
const symbols: Record<CommandNoun["kind"], Symbol> = {
  task: "thread", project: "projects", page: "folder", thread: "chat", flow: "refresh", setting: "general",
};

const localAddress = (href: string) => typeof href === "string" && /^\/(?![\\/])/.test(href) && !/\p{Cc}/u.test(href);

export function checkCatalog(data: CommandCatalog) {
  if (data.v !== 1 || !data.partition || !data.recentKey || !Array.isArray(data.commands) || !Array.isArray(data.nouns) || !Array.isArray(data.destinations) ||
    data.commands.some(c => c.v !== 1 || !Object.hasOwn(COMMAND_TITLES, c.id) ||
      COMMAND_TITLES[c.id as keyof typeof COMMAND_TITLES] !== c.title || !c.transports.includes("web-local") ||
      !Array.isArray(c.aliases) || !["available", "open-in-browser", "unavailable"].includes(c.availability.state)) ||
    data.nouns.some(n => !localAddress(n.href) || !Object.hasOwn(symbols, n.kind) || typeof n.title !== "string" ||
      typeof n.detail !== "string" || !Array.isArray(n.actions) || n.actions.some(action => !localAddress(action.href))) ||
    data.destinations.some(action => !localAddress(action.href))) {
    throw Error("Update Toolroll to use this command.");
  }
  return data;
}

function actionRow(command: CommandDescription, target: CommandTarget, noun: CommandNoun, picking: boolean): Row {
  const title = picking ? noun.title : command.title;
  const disabled = command.availability.state !== "available";
  const proof = command.availability.state !== "available" ? command.availability.reason ?? "Open in browser"
    : [target.detail, command.protected && command.consequence].filter(Boolean).join(" · ");
  const identity = noun.kind === "task" ? noun.title + " · " + noun.id : noun.title;
  return { key: [command.id, nounKey(noun), target.href].join("|"), title, command, disabled, href: target.href,
    symbol: picking ? symbols[noun.kind] : command.symbol, aliases: [noun.id, ...command.aliases].join("|"),
    sub: [picking ? noun.detail : identity, proof].filter(Boolean).join(" · ") };
}

export function paletteRows(workspace: BrowserWorkspace, catalog: CommandCatalog | null, recent: Recent[], chip: Chip | null,
  text: string, focused: string | null): Row[] {
  const query = text.trim();
  const commands = new Map(catalog?.commands.map(one => [one.id, one]));
  const nouns = catalog?.nouns ?? [];
  const rows: Row[] = [];
  const open = (noun: CommandNoun): Row => ({
    key: nounKey(noun), title: noun.title, symbol: symbols[noun.kind], sub: noun.detail,
    aliases: [noun.id, noun.aliases].join("|"), weight: noun.needs ? 12 : 0,
    ...(noun.actions.length ? { noun } : { href: noun.href }),
  });
  if (chip) {
    if (chip.key === "nav.open") return rank(nouns.map(noun => {
      const { noun: _, ...row } = open(noun);
      return { ...row, href: noun.href };
    }), query);
    if (chip.key === "nav.find" || chip.key === "chat.ask") {
      if (!query || !commands.has(chip.key)) return [];
      const ask = chip.key === "chat.ask";
      return [{ key: chip.key, title: query, sub: ask ? "Open draft in Chat" : "See all results", symbol: ask ? "chat" : "search",
        href: (ask ? "/chat?draft=" : "/search?q=") + encodeURIComponent(query), command: commands.get(chip.key)! }];
    }
    for (const noun of nouns) {
      const picking = chip.kind === "verb";
      if (!picking && chip.key !== nounKey(noun)) continue;
      if (!picking) rows.push({ key: "open", title: "Open " + noun.title, sub: noun.detail, symbol: "next", href: noun.href, weight: 20 });
      for (const target of noun.actions) {
        if (picking && target.id !== chip.key) continue;
        const command = commands.get(target.id);
        if (command) rows.push(actionRow(command, target, noun, picking));
      }
    }
    return rank(rows, query);
  }

  const destinations = new Map(catalog?.destinations.map(one => [one.id, one.href]));
  const focus = focused ? nouns.find(one => one.kind === "task" && (one.id === focused || one.aliases === focused)) : undefined;
  for (const command of commands.values()) {
    const { id, title, symbol, group, availability } = command;
    if (!query && (command.protected || availability.state !== "available")) continue;
    const target = focus?.actions.find(action => action.id === id);
    const past = recent.findIndex(one => one.id === id);
    const weight = target ? 50 : past >= 0 ? 35 - past : command.suggest;
    if (!query && !weight) continue;
    if (target && focus && (!query || !focus.actions.some(one => one.id === id && one.href !== target.href))) {
      rows.push({ ...actionRow(command, target, focus, false), weight });
      continue;
    }
    const href = destinations.get(id);
    const disabled = availability.state !== "available";
    rows.push({ key: id, title, command, symbol, aliases: [id, ...command.aliases].join("|"), weight, disabled,
      sub: disabled ? availability.reason ?? "Open in browser" : command.provenance?.label ?? command.consequence ?? group,
      ...(href && !["nav.open", "nav.find", "chat.ask"].includes(id) ? { href } : {}) });
  }
  for (const noun of nouns) if (query || noun.needs) rows.push(open(noun));
  const linked = new Set(rows.map(row => row.href));
  for (const item of searchIndex(workspace)) {
    if (!query && !(item.needs || item.kind === "page" && !item.legacy)) continue;
    if (item.kind === "setting" || item.legacy || (catalog && (item.kind === "project" || item.kind === "task"))) continue;
    if (item.kind === "page" && item.href !== workspace.sharedThreadsHref && !workspace.navigation.some(page => page.href === item.href)) continue;
    if (linked.has(item.href)) continue;
    linked.add(item.href);
    rows.push({ key: item.kind + ":" + (item.also || item.href), title: item.title, sub: item.sub, href: item.href,
      aliases: item.also ?? "", symbol: item.kind === "chat" ? "chat" : item.kind === "task" ? "thread" : "next" });
  }
  const hits = rank(rows, query);
  if (query) {
    if (destinations.has("nav.library")) hits.push({ key: "library-search", title: "Search Library", sub: query, symbol: "folder", href: "/library?q=" + encodeURIComponent(query) });
    const ask = commands.get("chat.ask");
    if (ask && !hits.some(row => row.command?.id === ask.id)) hits.push({ key: "ask", title: ask.title, sub: query,
      command: ask, symbol: ask.symbol, href: "/chat?draft=" + encodeURIComponent(query) });
  }
  return hits;
}
