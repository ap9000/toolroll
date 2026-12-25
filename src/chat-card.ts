/**
 * From a checked spec to a card (docs/plans/toolroll-cards.md): Toolroll fills every data part from its records and every
 * button from its own tables. Nothing the model wrote reaches a card except a Text part, and every app labels that as
 * the lead's note, never as one of Toolroll's records (card-render.ts).
 */
import type { Store } from "./store.js";
import type { CardPlan, CardSourceName } from "./card-catalog.js";
import { readActivity, readCardSource, type CardData, type CardQuery, type CardReader } from "./card-sources.js";
import { publicChatText } from "./chat-display.js";
import { CARD_LIMITS, readChatCard, type ChatCard, type ChatCardBlock } from "./contracts/chat-card.js";

/** How a Button becomes a page or a proposal: the lead's own checks, so a card can't reach what show_control can't. */
export type CardButtons = (props: Record<string, unknown>) => { ok: true; button?: ChatCard["buttons"][number]; action?: ChatCard["actions"][number] } | { ok: false; message: string };

const queryOf = (props: Record<string, unknown>, repoOf: (id: unknown) => string | null): CardQuery | null => {
  const repo = props["repo"] === undefined ? null : repoOf(props["repo"]);
  if (props["repo"] !== undefined && repo === null) return null;
  return { repo, ...(props["includeOffline"] === true ? { includeOffline: true } : {}), ...(props["task"] === undefined ? {} : { task: String(props["task"]) }), ...(props["state"] === undefined ? {} : { state: String(props["state"]) }), ...(props["limit"] === undefined ? {} : { limit: Number(props["limit"]) }),
    ...(props["flow"] === undefined ? {} : { flow: Number(props["flow"]) }), ...(props["days"] === undefined ? {} : { days: Number(props["days"]) }) };
};

function tableOf(data: CardData, wanted: unknown): ChatCardBlock | string {
  const ids = Array.isArray(wanted) ? wanted.map(String) : data.columns.slice(0, CARD_LIMITS.columns).map(one => one.id);
  const columns = ids.map(id => data.columns.find(one => one.id === id));
  const missing = ids.filter((_, index) => columns[index] === undefined);
  if (missing.length > 0) return `No column ${missing.join(", ")}. This source has: ${data.columns.map(one => one.id).join(", ")}.`;
  return { kind: "table", heading: data.heading, origin: data.origin ?? "records", columns: columns.map(one => ({ label: one!.label, numeric: one!.numeric === true })), rows: data.rows.map(row => ids.map(id => row[id] ?? "")), more: data.more };
}

function factsOf(data: CardData, wanted: unknown): ChatCardBlock | string {
  const ids = Array.isArray(wanted) ? wanted.map(String) : data.facts.map(one => one.id);
  const items = ids.flatMap(id => data.facts.filter(one => one.id === id));
  if (items.length !== ids.length) return `This source's facts are: ${data.facts.map(one => one.id).join(", ")}.`;
  if (items.length === 0) return "This source has no facts to show now.";
  return { kind: "facts", heading: data.heading, items: items.slice(0, CARD_LIMITS.facts).map(({ label, value }) => ({ label, value })) };
}

/** A plan as a card, read now, or why it can't be one. */
export function buildChatCard(reader: CardReader, plan: CardPlan, repoOf: (id: unknown) => string | null, buttons: CardButtons): { ok: true; card: ChatCard } | { ok: false; message: string } {
  const blocks: ChatCardBlock[] = [];
  const repos = new Set<string>();
  let title: string | null = null;
  const parts = plan.parts.filter(part => part.type !== "Divider");
  const [first, second] = parts;
  const paired = plan.buttons.length === 0 && parts.length === 2 && parts.every(part => part.type === "Table" && part.props["columns"] === undefined)
    && first?.props["source"] === "builders" && second?.props["source"] === "projects" && first.props["repo"] === second.props["repo"];
  let overview;
  if (paired) {
    const computers = queryOf(first.props, repoOf), projects = queryOf(second.props, repoOf);
    if (!computers || !projects) return { ok: false, message: "repo must be one of the ids from list_repos." };
    overview = readActivity(reader, computers, projects);
    if ("problem" in overview) return { ok: false, message: overview.problem };
  }
  for (const part of plan.parts) {
    if (part.type === "Divider") { blocks.push({ kind: "divider" }); continue; }
    if (part.type === "Text") {
      const text = publicChatText(String(part.props["text"]), CARD_LIMITS.text);
      if (text !== "") blocks.push({ kind: "text", text });
      continue;
    }
    let data: CardData;
    if (overview) {
      data = part === first ? overview.builders : overview.projects;
    } else {
      const query = queryOf(part.props, repoOf);
      if (query === null) return { ok: false, message: "repo must be one of the ids from list_repos." };
      const read = readCardSource(reader, part.props["source"] as CardSourceName, query);
      if ("problem" in read) return { ok: false, message: read.problem };
      data = read;
    }
    title ??= data.heading;
    for (const repo of data.repos) repos.add(repo);
    if (part.type === "Notes") {
      if (data.notes === undefined || data.notes.length === 0) return { ok: false, message: "There are no saved words to show here. Try a Table." };
      const items = data.notes.slice(0, CARD_LIMITS.notes);
      blocks.push({ kind: "notes", heading: data.heading, origin: data.origin ?? "records", items, more: data.notes.length - items.length });
      continue;
    }
    if (part.type === "Chart") {
      if (data.points.length === 0) return { ok: false, message: "There are no numbers to chart yet: show a Table or Fields instead." };
      blocks.push({ kind: "chart", heading: data.heading, chart: part.props["chart"] as "bar", points: [...data.points] });
      continue;
    }
    const block = part.type === "Table" ? tableOf(data, part.props["columns"]) : factsOf(data, part.props["facts"]);
    if (typeof block === "string") return { ok: false, message: block };
    blocks.push(block);
  }
  const links: ChatCard["buttons"] = [], actions: ChatCard["actions"] = [];
  for (const props of plan.buttons) {
    const made = buttons(props);
    if (!made.ok) return made;
    if (made.button !== undefined) links.push(made.button);
    if (made.action !== undefined) actions.push(made.action);
  }
  const made = { version: 1 as const, title: title ?? "Toolroll", asOf: reader.now.toISOString(), repos: [...repos], blocks, buttons: links.slice(0, CARD_LIMITS.buttons), actions: actions.slice(0, CARD_LIMITS.actions) };
  // More computers or projects than the overview holds: the two tables still answer.
  const card = (overview && readChatCard({ ...made, activity: overview.activity })) ?? readChatCard(made);
  return card === null ? { ok: false, message: "That card doesn't fit. Show fewer parts." } : { ok: true, card };
}

/** A card kept on a `control` proposal, as its marker says. */
export const CARD_CONTROL = "card";
export function cardOfProposal(proposal: { kind: string; payload: Record<string, unknown> }): ChatCard | null {
  return proposal.kind === "control" && proposal.payload["control"] === CARD_CONTROL ? readChatCard(proposal.payload["card"]) : null;
}
export function isCardProposal(proposal: { kind: string; payload: Record<string, unknown> }): boolean {
  return proposal.kind === "control" && proposal.payload["control"] === CARD_CONTROL;
}
/** Check even an older card's scope before allowing its saved text through. */
export function cardInReach(proposal: { kind: string; payload: Record<string, unknown> }, repos: readonly string[]): boolean {
  if (!isCardProposal(proposal)) return true;
  const raw = proposal.payload["card"];
  if (!raw || typeof raw !== "object" || !("repos" in raw)) return false;
  return Array.isArray(raw.repos) && cardWithin({ repos: raw.repos }, repos);
}

/** Keep the existing engine shape for older clients. Project paths stay on the server. */
export function publicCard(card: ChatCard, id: number): ChatCard {
  return { ...card, repos: [], buttons: card.buttons.map((button, index) => {
    // Skills and Tools normally encode a local path. Refer back to the saved destination instead.
    if (!/[?&]repo=/.test(button.path)) return button;
    return { ...button, path: `${button.path.split("?")[0]}?cardButton=${id}.${index}` };
  }) };
}

/** Resolve only this person's original button, on the same screen, within today's visible projects. */
export function cardButtonProject(store: Store, name: string, projects: readonly string[], url: URL): string | null {
  const ref = /^(\d+)\.(\d+)$/.exec(url.searchParams.get("cardButton") ?? "");
  if (!ref || !Number.isSafeInteger(Number(ref[1]))) return null;
  const proposal = store.getLeadProposal(Number(ref[1]));
  if (!proposal || proposal.state === "drafting" || store.getLeadThread(proposal.thread)?.approver !== name) return null;
  const card = cardOfProposal(proposal);
  if (!card || !cardWithin(card, projects)) return null;
  const button = card.buttons[Number(ref[2])];
  if (!button || !button.path.startsWith(url.pathname + "?")) return null;
  const repo = new URLSearchParams(button.path.slice(url.pathname.length)).get("repo");
  return repo && projects.includes(repo) ? repo : null;
}

/** The plain version kept beside a card, for when the card itself can't be read. */
export const cardPlainOf = (proposal: { payload: Record<string, unknown> }): string =>
  typeof proposal.payload["plain"] === "string" ? proposal.payload["plain"] : "This card can't be shown.";
/** Cards before the proposals they lead to, so each Confirm sits under its card. */
export function cardsFirst<T extends { kind: string; payload: Record<string, unknown> }>(proposals: readonly T[]): T[] {
  // A Start card goes last (docs/plans/one-step-chat.md C5): nothing Toolroll sends for the turn comes after it.
  const start = (one: T) => one.kind === "action" && one.payload["operation"] === "task_start";
  const rest = proposals.filter(one => !start(one));
  return [...rest.filter(isCardProposal), ...rest.filter(one => !isCardProposal(one)), ...proposals.filter(start)];
}
/** A card goes only where every project behind it is still reachable. */
export const cardWithin = (card: Pick<ChatCard, "repos">, repos: readonly string[]): boolean => card.repos.every(one => repos.includes(one));
