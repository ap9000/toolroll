/**
 * Where a step Claude wrote may go (src/workflow-try.ts). Claude has read a request from a stranger, so where something
 * goes is never its choice. One rule: a destination is allowed only when it is
 *  (a) `{{card.email}}`, whole, where an email address goes: whoever the request came from,
 *  (b) named in the person's own words, or
 *  (c) used already by a step of this workflow in the same kind of place: the same setting of the same app, an email's To,
 *      or a web request's host. One with a fill-in in it counts only as exactly the same setting.
 * Anything else is refused with the reason, a fill-in too. Both sides are read by the parser that will use them and
 * compared as what it made of them, never as text. A setting of an app is a destination unless it is known to hold
 * words, whatever its type.
 *
 * Words that are sent or handed to an agent aren't a destination, but an address, a channel or a secret's name in them can
 * lead somewhere, so those are held to the same rule, with the words of the other steps as the same kind of place. Finding
 * them in words is never sure, so nothing above leans on it: a host with anything to do with the request is refused, and any
 * other nobody named is kept but said beside the words (`unnamed`). The rest of a web address may be Claude's own where neither the
 * person nor the request has it, and is shown as such. What is only in the request is refused in there as well.
 */
import { ADDRESS } from "./email-settings.js";
import { recipientsOf } from "./flow-actions.js";
import { fillFlowText, fillJson, flowReviewLabel } from "./flows.js";
import { isRecord } from "./is-record.js";

export type Stage = Record<string, unknown>;
type Card = Parameters<typeof fillFlowText>[1];
export type Part = { text: string; added?: true };

export const get = (value: unknown, path: string): unknown => path.split(".").reduce((at, key) =>
  Array.isArray(at) ? at[Number(key)] : isRecord(at) && Object.hasOwn(at, key) ? at[key] : undefined, value);

const FILL = /\{\{[^{}]*\}\}/g;
const SENDER = /^\{\{\s*card\.email\s*\}\}$/;
const plain = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\p{Default_Ignorable_Code_Point}/gu, "");
/** A name from outside, safe to print, in quotes. */
export function quote(text: string, most = 80): string {
  const label = flowReviewLabel(text.length > most ? text.slice(0, most - 1) + "…" : text);
  return label.startsWith("“") ? label : `“${label}”`;
}

// ------------------------------------------------------------------ a web address

/** Lower-case letters, digits, dashes and dots, and a port. Nothing a reader and a parser could take differently. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?$/;

/** A web address read once, by the parser that opens it. This is what is checked, shown and later sent. */
export class WebAddress {
  private constructor(readonly protocol: string, readonly host: string, readonly rest: string) {}

  /** Null for anything but a plain http(s) address whose host is written out as the parser reads it. */
  static read(text: string): WebAddress | null {
    const [, scheme = "", authority = "", rest = ""] = /^(https?):\/\/([^/?#]*)([/?#].*)?$/i.exec(text) ?? [];
    const host = authority.toLowerCase();
    if (!HOST.test(host) || /[\s\\\u0000-\u001f\u007f]/.test(text)) return null;
    const address = new WebAddress(scheme.toLowerCase() + ":", host, rest);
    try { return address.opens(rest.replace(FILL, "x")) ? address : null; } catch { return null; }
  }

  /** The address for one request. Throws rather than go to another host. */
  fill(card: Card): URL {
    const url = this.opens(fillFlowText(this.rest, card, encodeURIComponent));
    if (!url) throw Error("The address changed.");
    return url;
  }

  get origin() { return `${this.protocol}//${this.host}`; }
  secure() { return new WebAddress("https:", this.host, this.rest); }
  toString() { return this.origin + this.rest; }

  private opens(rest: string): URL | null {
    const url = new URL(this.origin + rest);
    return url.host === this.host && url.protocol === this.protocol && !url.username && !url.password ? url : null;
  }
}

// ------------------------------------------------------------------ words, and what is in them

/** As a reader's app may take it: one form of each letter and dot, and nothing that can't be seen. */
const seen = (text: string) => text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/[\u3002\uff61]/g, ".");
/** Endings of files that are never a site's. The others, like .md and .sh, are both, so they are taken for a site. */
const FILE = /^(?:js|mjs|cjs|jsx|ts|tsx|json|csv|txt|pdf|html?|css|xml|ya?ml|png|jpe?g|gif|svg|docx?|xlsx?|pptx?|log|sql|toml|swift|java|php|rb|exe|dmg)$/;
/** Every host a text could be read to have, by its parts. The text is cut at whatever can't be in one. */
function hostsIn(text: string): string[][] {
  return (seen(text).replace(FILL, " ").toLowerCase().match(/[\p{L}\p{N}\p{M}.-]+/gu) ?? []).flatMap(one => {
    const parts = one.split(".").map(part => part.replace(/^-+|-+$/g, "")).filter(Boolean), last = parts.at(-1) ?? "";
    const number = parts.length >= 4 && parts.slice(-4).every(part => /^\d{1,3}$/.test(part) && Number(part) < 256);
    return parts.length >= 2 && (number || /^(?:xn--[a-z0-9-]+|[\p{L}\p{M}]{2,})$/u.test(last) && !FILE.test(last)) ? [parts] : [];
  });
}
/** Whether one is the other, above it or below it, or they are in the same place. */
function related(a: string[], b: string[]): boolean {
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.some((_, at) => short.every((part, n) => long[at + n] === part)) || a.at(-1) === b.at(-1) && a.at(-2) === b.at(-2);
}
/** The same site, with "www." or without. */
const site = (host: string[]) => (host[0] === "www" && host.length > 2 ? host.slice(1) : host).join(".");

/** Runs of letters and digits, undone from any encoding, in one form. */
function pieces(text: string): string[] {
  let read = text;
  for (let layer = 0; layer < 4; layer++) {
    const next = read.replace(/(?:%[0-9a-f]{2})+/gi, code => { try { return decodeURIComponent(code); } catch { return code; } });
    if (next === read) break;
    read = next;
  }
  return plain(read).match(/[\p{L}\p{N}]+/gu) ?? [];
}
const tokens = (text: string) => text.split(/[\s"'“”‘’<>()[\]{},;|`]+/).map(one => one.replace(/^[.:!?]+|[.:!?]+$/g, "")).filter(Boolean);

/** Something someone wrote, ready to be asked what it names. */
class Words {
  private readonly text: string;
  private readonly emails = new Set<string>();
  private readonly hosts = new Set<string>();
  private readonly runs = new Set<string>();
  private readonly named: string[][];
  constructor(texts: readonly string[]) {
    this.text = plain(texts.join("\n"));
    this.named = texts.flatMap(hostsIn);
    for (const token of tokens(texts.join("\n"))) {
      if (ADDRESS.test(token)) this.emails.add(token.toLowerCase());
      const bare = !token.includes("://"), address = WebAddress.read(bare ? "https://" + token : token);
      if (address) {
        this.hosts.add("https://" + address.host);
        if (!bare && address.protocol === "http:" || /^(?:localhost|127\.0\.0\.1)(?::|$)/.test(address.host)) this.hosts.add("http://" + address.host);
      }
    }
    for (const token of this.text.split(/\s+/)) {
      const read = pieces(token);
      read.forEach(one => this.runs.add(one));
      if (read.length > 1) this.runs.add(read.join(""));
    }
  }
  email(address: string) { return this.emails.has(address.toLowerCase()); }
  opens(address: WebAddress) { return this.hosts.has(address.origin); }
  site(host: string[]) { return this.named.some(one => site(one) === site(host)); }
  near(host: string[]) { return this.named.some(one => related(one, host)); }
  run(piece: string) { return this.runs.has(piece); }
  /** Whether it holds something this has that can't be there by chance: a long word, or one with a digit in it. */
  within(piece: string) { return [...this.runs].some(one => one.length > (/\d/.test(one) ? 3 : 7) && piece.includes(one)); }
  /** The whole of it, on its own: "eve" isn't in "seven". */
  has(value: string): boolean {
    const wanted = named(value);
    if (!wanted) return false;
    return [wanted, wanted.replace(/[_-]+/g, " ")].some(one => {
      for (let at = this.text.indexOf(one); at >= 0; at = this.text.indexOf(one, at + 1))
        if (![this.text[at - 1], this.text[at + one.length]].some(near => near !== undefined && /[\p{L}\p{N}]/u.test(near))) return true;
      return false;
    });
  }
}
/** A name as people write it: "#Shop" and "shop" are one channel. */
const named = (value: string) => plain(value).trim().replace(/^[#@]/, "");

/** One setting's value as it is compared with another step's. A fill-in is only ever itself. */
const same = (value: unknown) => typeof value === "string" && !value.includes("{{") ? "name " + named(value) : JSON.stringify(value);

/** What can lead somewhere in a text: anything a reader's app would open or notify, however it is written. */
const LINK = /(?:[a-z][a-z0-9+.-]*:)?[\\/]{2,}[^\s"'<>\\/][^\s"'<>]*|\bhttps?:[^\s"'<>]+/gi;
const EMAIL = /[^\s<>()"',;:]+@[^\s<>()"',;:]+/g;
const MENTION = /(?<![\p{L}\p{N}&/.@])[#@](?!\d+(?![\p{L}\p{N}_-]))[\p{L}\p{N}_-]{2,}|(?<=<)![a-z]+/gu;
const SECRET = /(?<![A-Za-z0-9_])[A-Z][A-Z0-9]*_[A-Z0-9_]+(?![A-Za-z0-9_])/g;
function leads(text: string) {
  const all = (pattern: RegExp, from: string) => [...from.matchAll(pattern)].map(one => one[0].replace(/^[_*~]+|[.,:;!?)\]'"_*~]+$/g, ""));
  // A fill-in keeps its place, so nothing on either side of one reads as a whole.
  const read = seen(text), links = all(LINK, read), rest = links.reduce((left, link) => left.replace(link, " "), read).replace(FILL, "\ufffc");
  return { links, emails: all(EMAIL, rest).filter(one => !/^[#@]/.test(one)), names: [...all(MENTION, rest), ...all(SECRET, rest)] };
}

// ------------------------------------------------------------------ the rule

/** Settings of an app that hold words. Any other might say where something goes, and is taken to. */
const WORDS = new Set(["text", "message", "body", "content", "title", "subject", "description", "comment", "note", "summary", "markdown", "html"]);
const EMAILS = /(?:^|_)(?:to|cc|bcc|e?mails?|recipients?)(?:_address(?:es)?)?$/;
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
export function readObject(text: unknown): Stage | null {
  if (typeof text !== "string") return null;
  try { const read: unknown = JSON.parse(text); return isRecord(read) ? read : null; } catch { return null; }
}

class Refused extends Error {}
const refuse = (said: string): never => { throw new Refused(said); };
const elsewhere = "Where it goes can’t be filled in from the request or an earlier block. Say where it should go.";

/** One setting inside an app's settings, a value at a time. `free` while every name on the way to it holds words. */
function settings(value: unknown, visit: (key: string, path: string, value: unknown, free: boolean) => void, key = "", path = "", free = true): void {
  // Words may themselves be settings, written as text.
  const inner = typeof value === "string" && /^\s*[[{]/.test(value) ? (() => { try { return JSON.parse(value) as unknown; } catch { return value; } })() : value;
  if (Array.isArray(inner) && inner.length > 0) for (const one of inner) settings(one, visit, key, path, free);
  else if (isRecord(inner) && Object.keys(inner).length > 0) for (const [name, one] of Object.entries(inner)) settings(one, visit, snake(name), `${path}.${name}`, free && WORDS.has(snake(name)));
  else visit(key, path, value, free);
}

export class Destinations {
  private readonly said: Words;
  private readonly request: Words;
  /** What the steps here use already, by the kind of place. */
  private readonly used = new Map<string, Set<string>>();
  /** The words of the steps here, for what is only mentioned in words. */
  private readonly written: Words;

  /** `said`: only ever the person's own words. `request`: everything that came from outside, an app's answers too. */
  constructor(said: readonly string[], request: readonly string[], stages: readonly Stage[]) {
    this.said = new Words(said);
    this.request = new Words(request);
    const written: string[] = [];
    const use = (place: string, value: string) => this.used.set(place, (this.used.get(place) ?? new Set()).add(value));
    for (const stage of stages) {
      for (const path of ["instructions", "message", "email.subject", "email.body"]) { const text = get(stage, path); if (typeof text === "string") written.push(text); }
      for (const path of ["approver", "subagent", "tool.server"]) { const name = get(stage, path); if (typeof name === "string") use(path, named(name)); }
      if (stage["kind"] === "approval" && !stage["approver"] && stage["toOwner"] !== true) use("anyone decides", "");
      const to = get(stage, "email.to");
      if (typeof to === "string") { use("email.to =", to); for (const one of recipientsOf(to)) use("email.to", one.toLowerCase()); }
      const url = get(stage, "request.url"), address = typeof url === "string" ? WebAddress.read(url) : null;
      if (address) { use("request.url", address.origin); use("request.url " + address.host, address.rest); }
      for (const [place, text] of [["tool " + String(get(stage, "tool.server")), get(stage, "tool.args")], ["body " + String(address?.host), get(stage, "request.body")]] as const) {
        const read = readObject(text);
        if (read) settings(read, (_key, path, value, free) => { if (free && typeof value === "string") written.push(value); else use(place + path, same(value)); });
      }
    }
    this.written = new Words(written);
  }

  /** Whether an app, a person or a subagent is one the person named, or one used here already. An app can be saved under
   * a longer name than people call it by: "notion" is "notion-mcp". */
  private name(place: string, value: string): void {
    if (this.used.get(place)?.has(named(value)) || this.said.has(value)) return;
    if (place !== "tool.server" || !pieces(value).some(one => one.length > 2 && !/^(?:mcp|app|api|tools?|server|the|new|old)$/.test(one) && this.said.run(one))) this.stray(value);
  }

  private stray(what: string): never {
    return refuse(this.request.email(what) || hostsIn(what).some(host => this.request.near(host)) || this.request.has(what)
      ? `${quote(what)} is in the request, not in what you said. To use it, say it yourself.`
      : `You didn’t say ${quote(what)}. Say where it should go.`);
  }

  /** An address in a setting or in words, to a host that was said or that `here` has in the same kind of place. What
   * follows the host may be Claude's own, but not the request's. */
  private address(text: string, here: (address: WebAddress) => boolean): WebAddress {
    const address = WebAddress.read(text) ?? refuse(`${quote(text)} isn’t a plain web address. Say the address it should go to.`);
    if (!this.said.opens(address) && !here(address)) this.stray(this.said.opens(address.secure()) ? address.origin : address.host);
    const known = this.rest(address), mine = (piece: string) => this.said.run(piece) || known.has(piece);
    // With the names of its values and without: a value cut in two has a name in between.
    for (const parts of [address.rest, address.rest.replace(/([?&])[^=&#]*=/g, "$1")].map(rest => rest.split(FILL).flatMap(pieces))) for (let from = 0; from < parts.length; from++) for (let to = from + 1, run = ""; to <= Math.min(parts.length, from + 6); to++) {
      run += parts[to - 1]!;
      // A short word on its own is nobody's. Cut in two or run together, what the request has is still what it has.
      const least = to - from > 1 ? 4 : /\d/.test(run) ? 2 : 3;
      if (run.length >= least && !mine(run) && (this.request.run(run) || to - from === 1 && this.request.within(run) && !this.said.within(run)))
        refuse(`${quote(run)} is in the request, not in what you said. To use it, say it yourself.`);
    }
    return address;
  }
  private rest(address: WebAddress) { return new Set([...this.used.get("request.url " + address.host) ?? []].flatMap(rest => rest.split(FILL).flatMap(pieces))); }

  /** Words to send or to work from. */
  words(text: string): void {
    if (/\{\{\s*secret\b/i.test(text)) refuse("A secret goes in by hand. Say the step without it, then add it under Details.");
    const { links, emails, names } = leads(text);
    for (const host of hostsIn(text)) if (!this.known(host) && this.request.near(host)) this.stray(host.join("."));
    // A host nobody named is said beside the words. One that was is reached the way it was named.
    for (const one of links) this.address(one, address => this.written.opens(address) || hostsIn(address.host).some(host => !this.known(host)));
    for (const one of emails) if (!this.said.email(one) && !this.written.email(one)) this.stray(one);
    for (const one of names) if (!this.said.has(one) && !this.written.has(one)) this.stray(one);
  }
  private known(host: string[]) { return this.said.site(host) || this.written.site(host); }

  /** What to say beside words that name a host nobody did. `words` has refused those from the request. */
  unnamed(text: string): { note?: string } {
    const hosts = [...new Set(hostsIn(text).filter(host => !this.known(host)).map(host => host.join(".")))];
    return hosts.length === 0 ? {} : { note: `Nobody named ${hosts.map(host => quote(host)).join(", ")}. Check ${hosts.length === 1 ? "it" : "them"} before you keep this.` };
  }

  names(name: string) { return this.said.has(name); }

  /** Whether words Claude says to the person name nothing they shouldn't. */
  plain(text: string): boolean {
    try { this.words(text); return true; } catch { return false; }
  }

  /** A choice to tap says itself, so nothing in one may come from the request. */
  offers(option: string): boolean {
    return leads(option).links.every(one => WebAddress.read(one)) && pieces(option).every(piece => piece.length < 3 && !/\d/.test(piece) || LITTLE.has(piece) || !this.request.run(piece) || this.said.run(piece));
  }

  private settings(place: string, read: Stage): void {
    settings(read, (key, path, value, free) => {
      if (free) { if (typeof value === "string") this.words(value); return; }
      if (this.used.get(place + path)?.has(same(value))) return;
      if (typeof value === "string") {
        if (EMAILS.test(key) && SENDER.test(value.trim())) return;
        if (/^\s*[a-z][a-z0-9+.-]*:|[\\/]{2}/i.test(value)) return void this.address(value.trim(), () => false);
        if (value.includes("{{")) refuse(elsewhere);
        // Compared in one form, so it has to be in that form.
        if (plain(value) !== value.toLowerCase()) this.stray(value);
        if (value.includes("@") && !/^\s*@/.test(value)) { for (const one of value.split(/[\s,;]+/).filter(Boolean)) if (recipientsOf(one)[0] !== one || !this.said.email(one)) this.stray(one); return; }
      }
      const written = typeof value === "string" ? value : JSON.stringify(value);
      if (this.request.has(written) && !this.said.has(written)) this.stray(written);
      if (!this.said.has(written)) refuse(`You didn’t say what ${quote(key.replace(/_/g, " "))} should be. Claude chose ${quote(written)}. Say it, or set it yourself.`);
    });
  }

  /** The step with every destination read and held to the rule, or why not. `ownWords`: its instructions are the
   * person's words, not Claude's. */
  check(stage: Stage, ownWords: boolean): { stage: Stage; address: WebAddress | null } | { refused: string } {
    try {
      const next = structuredClone(stage);
      let address: WebAddress | null = null;
      const server = get(next, "tool.server");
      for (const path of ["approver", "subagent", "tool.server"] as const) { const name = get(next, path); if (typeof name === "string") this.name(path, name); }
      // The owner decides, unless someone else was named. Letting anyone decide is never Claude's idea.
      if (next["kind"] === "approval" && !next["approver"] && next["toOwner"] !== true && !this.said.has("anyone") && !this.said.has("anybody") && !this.used.has("anyone decides")) next["toOwner"] = true;
      const action = get(next, "tool.name");
      if (typeof action === "string" && this.request.has(action) && !this.said.has(action)) this.stray(action);
      if (isRecord(next["email"])) next["email"]["to"] = this.recipients(String(next["email"]["to"]));
      if (isRecord(next["request"])) {
        address = this.address(String(next["request"]["url"]), one => this.used.get("request.url")?.has(one.origin) === true);
        next["request"]["url"] = address.toString();
        if (next["request"]["body"] !== null) next["request"]["body"] = this.object("body " + address.host, next["request"]["body"]);
      }
      if (isRecord(next["tool"])) next["tool"]["args"] = this.object("tool " + String(server), next["tool"]["args"]);
      const { id: _id, kind: _kind, email, request: _request, tool: _tool, instructions, ...rest } = next;
      fillJson([rest, get(email, "subject"), get(email, "body"), ownWords ? null : instructions], text => { this.words(text); return text; });
      return { stage: next, address };
    } catch (error) {
      if (error instanceof Refused) return { refused: error.message };
      throw error;
    }
  }

  /** Read by the parser that sends it, piece by piece. A piece it would drop is a mistake, not nothing. */
  private recipients(to: string): string {
    if (this.used.get("email.to =")?.has(to)) return to;
    const list = to.replace(/\{\{\s*card\.email\s*\}\}/g, "{{card.email}}").split(/[\s,;]+/).filter(Boolean);
    for (const one of list) {
      if (SENDER.test(one)) continue;
      if (one.includes("{{")) refuse(elsewhere);
      if (recipientsOf(one)[0] !== one || !this.said.email(one) && !this.used.get("email.to")?.has(one.toLowerCase())) this.stray(one);
    }
    if (list.length === 0 || list.length > 10) refuse("Say who the email should go to.");
    return list.join(", ");
  }

  /** The settings as they were read, so what was checked is what is kept. */
  private object(place: string, text: unknown): string {
    const read = readObject(text) ?? refuse("Claude didn’t write what to send in a way that can be checked. Say it another way.");
    this.settings(place, read);
    return JSON.stringify(read);
  }

  /** The whole address for this example, with what neither the person nor the workflow has marked. */
  shown(address: WebAddress, card: Card): { text: string; parts: Part[]; note?: string } {
    const text = address.fill(card).href, known = this.rest(address), added: string[] = [];
    const literal = (chunk: string): Part[] => (chunk.match(/[\p{L}\p{N}]+|[^\p{L}\p{N}]+/gu) ?? []).map(one => {
      if (!/[\p{L}\p{N}]/u.test(one) || this.said.run(plain(one)) || known.has(plain(one))) return { text: one };
      added.push(one);
      return { text: one, added: true };
    });
    const fills = address.rest.match(FILL) ?? [];
    const parts: Part[] = [{ text: address.origin }, ...address.rest.split(FILL).flatMap((chunk, n) =>
      [...literal(chunk), ...(fills[n] === undefined ? [] : [{ text: fillFlowText(fills[n], card, encodeURIComponent) }])])];
    const names = [...new Set(added)];
    return { text, parts: parts.map(one => one.text).join("") === text ? parts : [{ text }], ...(names.length === 0 ? {} : {
      note: `You didn’t say ${names.slice(0, 6).map(one => quote(one)).join(", ")}${names.length > 6 ? ` and ${names.length - 6} more` : ""}. Claude added ${names.length === 1 ? "it" : "them"}.` }) };
  }
}
/** Words that name nothing, so a choice may share them with the request. */
const LITTLE = new Set("the and for with from this that them they their you your yes not only each all both when what who how send email post ask tell write use make add keep does has have was are into about after before".split(" "));
