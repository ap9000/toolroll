/**
 * Where a step Claude wrote may go (src/workflow-try.ts). Claude writes it from the person's words and the workflow's own
 * steps, and has never seen a request (src/workflow-ask.ts), so this only has to catch honest mistakes.
 *
 * One rule. A setting that says where something goes is allowed only when it is
 *  (a) `{{card.email}}`, whole, where an email address goes: whoever the request came from,
 *  (b) in the person's own words, or
 *  (c) exactly what a step of this workflow has in the same place already: the same setting of the same app, an email's To,
 *      or a web request's host.
 * Anything else is refused with the reason. A setting of an app is one of these unless it is known to hold words, whatever
 * its type, and so is a setting's name that isn't a plain one, and each value after the "?" of a web address. JSON written
 * as text in a setting is read as settings too, because who gets it may do the same.
 *
 * But for (a), a fill-in never says where something goes, not even in part, and not because another step has it: when the
 * step runs, a stranger's request would choose the repo, the folder or the page.
 *
 * What may be Claude's own is marked where it is shown: the rest of an address to such a host, and every address, email or
 * channel in words that the person didn't say.
 */
import { hasDisguisedText } from "./decision.js";
import { ADDRESS } from "./email-settings.js";
import { recipientsOf } from "./flow-actions.js";
import { fillFlowText, flowReviewLabel, jsonText } from "./flows.js";
import { isRecord } from "./is-record.js";

export type Stage = Record<string, unknown>;
type Card = Parameters<typeof fillFlowText>[1];
/** `parts` is the text again, where some of it is Claude's own; `note` says so in words. */
export type Filled = { text: string; parts?: { text: string; added?: true }[]; note?: string };

export const get = (value: unknown, path: string): unknown => path.split(".").reduce((at, key) =>
  Array.isArray(at) ? at[Number(key)] : isRecord(at) && Object.hasOwn(at, key) ? at[key] : undefined, value);

const FILL = /\{\{[^{}]*\}\}/g;
const SENDER = /^\{\{\s*card\.email\s*\}\}$/;
/** A name, safe to print, in quotes. */
export function quote(text: string, most = 80): string {
  const label = flowReviewLabel(text.length > most ? text.slice(0, most - 1) + "…" : text);
  return label.startsWith("“") ? label : `“${label}”`;
}

/** Lower-case letters, digits, dashes and dots, and a port. Nothing a reader and a parser could take differently. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?::\d{1,5})?$/;
/** One a reader takes for a site or a computer with nothing before it. "acme" alone, or in "acme/website", is a name. */
const written = (host: string) => /\.[a-z][a-z0-9-]*(?::\d+)?$|^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.test(host);
/** Whether a reader takes it for an address: slashes, or a host in any letters, also after the "#" or "@" of a channel. */
const addressed = (text: string) => text.includes("//") || /^[#@]*[^\s/?#@]+\.\p{L}[\p{L}\p{N}-]*(?::\d+)?(?:[/?#]|$)/u.test(text) || written(text.replace(/^[#@]+/, "").replace(/[/?#].*$/s, "").toLowerCase());
/** "." or ".." between slashes: the parser walks up the path, so it isn't the one that reads there. */
const STEPS_UP = /\/(?:\.|%2e){1,2}(?=[/?#]|$)/i;

/** A web address read once, by the parser that opens it. This is what is checked, kept and later sent. */
export class WebAddress {
  private constructor(readonly protocol: string, readonly host: string, readonly rest: string) {}

  /** Null for anything but a plain http(s) address whose host is written out as the parser reads it. */
  static read(text: string): WebAddress | null {
    const [, scheme = "", authority = "", rest = ""] = /^(https?):\/\/([^/?#]*)([/?#].*)?$/i.exec(text) ?? [];
    const host = authority.toLowerCase();
    if (!HOST.test(host) || STEPS_UP.test(rest) || /[\s\\"<>`\u0000-\u001f\u007f]/.test(text)) return null;
    const address = new WebAddress(scheme.toLowerCase() + ":", host, rest);
    try { return address.opens(rest.replace(FILL, "x")) ? address : null; } catch { return null; }
  }

  get origin() { return `${this.protocol}//${this.host}`; }
  toString() { return this.origin + this.rest; }

  private opens(rest: string): boolean {
    const url = new URL(this.origin + rest);
    return url.host === this.host && url.protocol === this.protocol && !url.username && !url.password;
  }
}

/** What the person said, ready to be asked what it names. */
class Said {
  private readonly text: string;
  private readonly emails = new Set<string>();
  private readonly words: Set<string>;
  readonly origins = new Set<string>();
  /** Each word with its dots and slashes, as they wrote it. */
  readonly whole = new Set<string>();
  /** The addresses they wrote, from the host on. */
  readonly addresses: string[] = [];
  constructor(texts: readonly string[]) {
    this.text = texts.join("\n").toLowerCase();
    this.words = new Set(this.text.match(/[\p{L}\p{N}]+/gu));
    for (const token of texts.join("\n").split(/[\s"'“”‘’<>()[\]{},;|`]+/).map(one => one.replace(/^[.:!?]+|(?<![.:!?])[.:!?]+$/g, ""))) {
      if (!token) continue;
      this.whole.add(token);
      if (ADDRESS.test(token)) this.emails.add(token.toLowerCase());
      const bare = !token.includes("://"), address = WebAddress.read(bare ? "https://" + token : token);
      if (!address || bare && !written(address.host)) continue;
      this.addresses.push(address.host + address.rest);
      // Said without a protocol, it is the safe one. A server on this computer has none to speak of.
      this.origins.add("https://" + address.host);
      if (!bare && address.protocol === "http:" || /^(?:localhost|127\.0\.0\.1)(?::|$)/.test(address.host)) this.origins.add("http://" + address.host);
    }
  }
  email(address: string) { return this.emails.has(address.toLowerCase()); }
  word(one: string) { return this.words.has(one.toLowerCase()); }
  /** The whole of it, on its own: "eve" isn't in "seven". "#Shop" and "shop" are one channel, as people write it. */
  has(value: string): boolean {
    const wanted = value.toLowerCase().trim().replace(/^[#@]/, "");
    return wanted !== "" && [wanted, wanted.replace(/[_-]+/g, " ")].some(one => {
      for (let at = this.text.indexOf(one); at >= 0; at = this.text.indexOf(one, at + 1))
        if (![this.text[at - 1], this.text[at + one.length]].some(near => near !== undefined && /[\p{L}\p{N}]/u.test(near))) return true;
      return false;
    });
  }
  /** Anyone may approve only where that is what was asked for. "Not just anyone" leaves it with the owner. */
  anyone() { return /\bany(?:one|body) (?:who )?(?:can|may) (?:approve|decide)\b/.test(this.text) && !/\b(?:not|never|don.?t|no|only|except|but|unless|without)\b/.test(this.text); }
}

/** Settings of an app that hold words. Any other might say where something goes, and is taken to. */
const WORDS = new Set(["text", "message", "body", "content", "title", "subject", "description", "comment", "note", "summary", "markdown", "html"]);
const SEARCH = new Set(["q", "query", "search"]);
const EMAILS = /(?:^|_)(?:to|cc|bcc|e?mails?|recipients?)(?:_address(?:es)?)?$/;
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
export function readObject(text: unknown): Stage | null {
  if (typeof text !== "string") return null;
  try { const read: unknown = JSON.parse(text); return isRecord(read) ? read : null; } catch { return null; }
}

/** An app's settings one value at a time, and their names, and the settings again with what `visit` makes of each. `free`
 * while every name on the way to it holds words. */
type Setting = { place: string; key: string; value: unknown; free: boolean };
function settings(value: unknown, place: string, visit: (one: Setting) => unknown, name: (place: string, name: string) => void, key = "", free = true): unknown {
  if (Array.isArray(value) && value.length > 0) return value.map(one => settings(one, place, visit, name, key, free));
  if (!isRecord(value) || Object.keys(value).length === 0) return visit({ place, key, value, free });
  return Object.fromEntries(Object.entries(value).map(([one, inner]) => {
    name(place, one);
    return [one, settings(inner, JSON.stringify([place, one]), visit, name, one, free && WORDS.has(snake(one)))];
  }));
}

class Refused extends Error {}
const refuse = (said: string): never => { throw new Refused(said); };
const filledIn = () => refuse("Where it goes can’t be filled in from the request or an earlier block. Say where it should go.");
const unread = () => refuse("Claude didn’t write what to send in a way that can be checked. Say it another way.");
const stray = (what: string) => refuse(`You didn’t say ${quote(what)}. Say where it should go.`);

/** What can lead somewhere in a text: an address with its slashes, an email, a host without them, a channel or a person.
 * No part of it reads far ahead more than once from the same place, so an odd text takes no longer than a plain one. */
const LEADS = /(?:[a-z][a-z0-9+.-]{0,30}:)?\/\/[^\s"'<>/?#]*(?:[/?#][^\s"<>]*)?|(?<![^\s<>()"',;:/@])[^\s<>()"',;:/@]+@[^\s<>()"',;:@]+\.[^\s<>()"',;:@]+|(?<![\p{L}\p{N}_-])(?:[\p{L}\p{N}_-]+\.)+(?:\p{L}{2,}|\d+)(?::\d+)?(?:[/?#][^\s"<>]*)?|(?<![\p{L}\p{N}&/.])[#@](?!\d+(?![\p{L}\p{N}_-]))[\p{L}\p{N}_-]{2,}|<![a-z]+/giu;
/** Endings of files that are never a site's. The others, like .md and .sh, are both, so they are taken for a site. */
const FILE = /\.(?:js|mjs|cjs|jsx|ts|tsx|json|csv|txt|pdf|html?|css|xml|ya?ml|png|jpe?g|gif|svg|docx?|xlsx?|pptx?|log|sql|toml|swift|java|php|rb|exe|dmg)$/i;

/** From where to where in a text. */
type Range = [number, number];

export class Destinations {
  private readonly said: Said;
  /** What the steps here have already, by the place, exactly as it is there. */
  private readonly used = new Map<string, Set<string>>();

  /** `said`: only ever the person's own words. */
  constructor(said: readonly string[], stages: readonly Stage[]) {
    this.said = new Said(said);
    for (const stage of stages) {
      for (const path of ["approver", "subagent", "tool.server"]) this.use(path, get(stage, path));
      const to = get(stage, "email.to");
      if (typeof to === "string") for (const one of recipientsOf(to)) this.use("email.to", one);
      const url = get(stage, "request.url"), address = typeof url === "string" ? WebAddress.read(url) : null;
      if (address) { this.use("request.url", address.origin); this.use("request.url =", url); }
      for (const [place, text] of [["tool " + String(get(stage, "tool.server")), get(stage, "tool.args")], ["body " + String(address?.host), get(stage, "request.body")]] as const)
        settings(readObject(text) ?? {}, place, one => { if (!one.free) this.use(one.place, one.value); }, (at, name) => this.use(at + " name", name));
    }
  }
  private use(place: string, value: unknown): void {
    if (value !== undefined) this.used.set(place, (this.used.get(place) ?? new Set()).add(JSON.stringify(value)));
  }
  private has(place: string, value: unknown): boolean { return this.used.get(place)?.has(JSON.stringify(value)) === true; }

  /** The one reading of an address to somewhere the person said, or, with `here`, that a web request here goes to: what
   * Claude added after what they wrote of it. A word of theirs isn't a path. Null when it isn't such an address. It lets an
   * address in and marks it where it is shown, and what is marked depends on nothing but the address. */
  private reads(text: string, here: boolean): Range[] | null {
    if (this.said.whole.has(text)) return [];
    const bare = WebAddress.read("https://" + text), address = WebAddress.read(text) ?? (bare && written(bare.host) ? bare : null);
    if (!address || !this.said.origins.has(address.origin) && !(here && this.has("request.url", address.origin))) return null;
    const { host, rest } = address, all = host + rest, wrote = Math.max(0, ...this.said.addresses.filter(one => all.startsWith(one)).map(one => one.length - host.length));
    return rest.length === wrote || rest === "/" || this.has("request.url =", text) ? [] : [[text.length - rest.length + wrote, text.length]];
  }

  /** The step with every destination read and held to the rule, or why not. */
  check(stage: Stage): { stage: Stage } | { refused: string } {
    try {
      const next = structuredClone(stage);
      for (const path of ["approver", "subagent", "tool.server"]) { const name = get(next, path); if (typeof name === "string") this.name(path, name); }
      if (next["kind"] === "approval" && !next["approver"] && next["toOwner"] !== true && !this.said.anyone()) next["toOwner"] = true;
      if (isRecord(next["email"])) next["email"]["to"] = this.recipients(String(next["email"]["to"]));
      if (isRecord(next["request"])) {
        const address = WebAddress.read(String(next["request"]["url"])) ?? refuse(`${quote(String(next["request"]["url"]))} isn’t a plain web address. Say the address it should go to.`);
        const url = address.toString();
        if (!this.reads(url, true)) stray(address.host);
        this.fillsIn(address.rest);
        next["request"]["url"] = url;
        if (next["request"]["body"] !== null) next["request"]["body"] = this.object("body " + address.host, next["request"]["body"]);
      }
      if (isRecord(next["tool"])) next["tool"]["args"] = this.object("tool " + String(next["tool"]["server"]), next["tool"]["args"]);
      if (/\{\{\s*secret\b/i.test(JSON.stringify(next))) refuse("A secret goes in by hand. Say the step without it, then add it under Details.");
      return { stage: next };
    } catch (error) {
      if (error instanceof Refused) return { refused: error.message };
      throw error;
    }
  }

  /** An app, a person or a subagent. An app can be saved under a longer name than people call it by: "notion" is "notion-mcp". */
  private name(place: string, value: string): void {
    if (this.has(place, value) || this.said.has(value)) return;
    if (place !== "tool.server" || !value.split(/[^\p{L}\p{N}]+/u).some(one => one.length > 2 && !/^(?:mcp|app|api|tools?|server|the|new|old)$/i.test(one) && this.said.word(one))) stray(value);
  }

  /** Read by the parser that sends it, piece by piece. A piece it would drop is a mistake, not nothing. */
  private recipients(to: string): string {
    const list = to.replace(/\{\{\s*card\.email\s*\}\}/g, "{{card.email}}").split(/[\s,;]+/).filter(Boolean);
    if (list.length === 0 || list.length > 10) refuse("Say who the email should go to.");
    for (const one of list) if (!SENDER.test(one)) this.email(one, "email.to");
    return list.join(", ");
  }
  private email(one: string, place: string): void {
    if (one.includes("{{")) filledIn();
    if (recipientsOf(one)[0] !== one || !this.said.email(one) && !this.has(place, one)) stray(one);
  }

  /** What a request fills in of a web address: what is looked for there or said to it, and who asked. Each value after the
   * "?" is a setting like an app's; a path or a part after "#" is a place. */
  private fillsIn(rest: string): void {
    const [place, ...asked] = rest.split("?"), [query, ...part] = asked.join("?").split("#");
    if (place!.includes("{{") || part.join("#").includes("{{")) filledIn();
    for (const one of query!.split("&").filter(one => one.includes("{{"))) {
      const [, name = "", value = ""] = /^([^={}]*)=(.*)$/s.exec(one) ?? [], key = snake(name);
      if (!NAME.test(name) || !(WORDS.has(key) || SEARCH.has(key) || EMAILS.test(key) && SENDER.test(value))) filledIn();
    }
  }

  /** The settings as they were read, so what was checked is what is kept. */
  private object(place: string, text: unknown): string {
    const kept = JSON.stringify(this.walk(readObject(text) ?? unread(), place, "", true));
    return hasDisguisedText(kept) ? unread() : kept;
  }
  private walk(value: object, place: string, key: string, free: boolean): unknown {
    return settings(value, place, one => this.setting(one), (at, name) => { if (!NAME.test(name) && (name.includes("{{") || !this.has(at + " name", name)) && this.setting({ place: at, key: "", value: name, free: false }) !== name) stray(name); }, key, free);
  }
  /** The value to keep, which is the one that was checked. */
  private setting({ place, key, value: raw, free }: Setting): unknown {
    const inner = typeof raw === "string" ? jsonText(raw) : null;
    if (inner && Object.keys(inner).length > 0) return JSON.stringify(this.walk(inner, place, key, free));
    // What isn't JSON may be once it is filled in: {"n": {{card.title}}}, or {{note}}{"n": 1} with no note.
    if (typeof raw === "string" && !inner && raw.includes("{{") && (/^[[{]/.test(raw.replace(FILL, "x").trim()) || jsonText(raw.replace(FILL, "")))) unread();
    if (free && typeof raw === "string") return raw;
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (typeof value === "string" && value.includes("{{")) return EMAILS.test(snake(key)) && SENDER.test(value) ? value : filledIn();
    if (this.has(place, value)) return value;
    if (typeof value === "string") {
      // What follows the host may be Claude's own. It is marked where it is shown.
      if (this.reads(value, false)) return value;
      // A piece of an address they said is another address.
      if (addressed(value)) stray(value);
      if (value.includes("@") && !value.startsWith("@")) { for (const one of value.split(/[\s,;]+/).filter(Boolean)) this.email(one, place); return value; }
    }
    const exact = typeof value === "string" ? value : JSON.stringify(value);
    if (!this.said.has(exact)) refuse(key ? `You didn’t say what ${quote(key.replace(/_/g, " "))} should be. Claude chose ${quote(exact)}. Say it, or set it yourself.` : `You didn’t say ${quote(exact)}. Say it, or set it yourself.`);
    return value;
  }

  // ---------------------------------------------------------------- what is Claude's own, where it is shown

  /** A text of the block filled in from an example, with everything that leads somewhere and nobody said marked. */
  filled(raw: string, card: Card, encode: (value: string) => string = value => value): Filled {
    // Each letter Claude added, by where it is in the text as it is kept: what the example fills in is never marked.
    const added = new Array<boolean>(raw.length).fill(false), names: string[] = [];
    const mark = (at: number, ranges: Range[]) => {
      for (const [from, to] of ranges) { added.fill(true, at + from, at + to); names.push(raw.slice(at + from, at + to).replace(FILL, "…")); }
    };
    // A whole setting, all of this text or a value in quotes in it, is read as it was when it was let in (JSON changes
    // nothing in an address). Only in what is left are addresses looked for.
    const whole = (value: string, at: number) => { const ranges = this.reads(value, true); if (ranges) mark(at, ranges); return ranges !== null; };
    // In JSON an escape is no letter: "\n" before a host isn't part of it.
    const blank = (one: string) => " ".repeat(one.length), text = jsonText(raw) ? raw.replace(/(?<!\\)\\+(?:u[0-9a-f]{4}|[^\\])/gi, blank) : raw;
    const rest = whole(raw, 0) ? "" : text.replace(/"([^"\\]*)"/g, (all, value: string, at: number) => whole(value, at + 1) ? blank(all) : all)
      .replace(FILL, one => "\ufffc".repeat(one.length));
    for (const found of rest.matchAll(LEADS)) mark(found.index, this.own(found[0].replace(/(?<![.,:;!?)\]*_~'’”])[.,:;!?)\]*_~'’”]+$/, "")));
    const parts: NonNullable<Filled["parts"]> = [];
    const add = (text: string, own: boolean) => {
      const last = parts.at(-1);
      if (last && Boolean(last.added) === own) last.text += text; else if (text) parts.push({ text, ...(own ? { added: true as const } : {}) });
    };
    let at = 0;
    const literal = (to: number) => { for (; at < to; at++) add(raw[at]!, added[at]!); };
    for (const fill of raw.matchAll(FILL)) {
      literal(fill.index);
      let value: string = fill[0];
      fillFlowText(fill[0], card, one => { value = encode(one.trim()); return ""; });
      add(value, false);
      at = fill.index + fill[0].length;
    }
    literal(raw.length);
    const shown = parts.map(one => one.text).join(""), unique = [...new Set(names)];
    return names.length === 0 ? { text: shown } : { text: shown, parts,
      note: `Claude added ${unique.slice(0, 6).map(one => quote(one)).join(", ")}${unique.length > 6 ? ` and ${unique.length - 6} more` : ""}. Check ${unique.length === 1 ? "it" : "them"} before you keep this.` };
  }

  /** What Claude added of one lead in words: all of it unless the person said it. */
  private own(lead: string): Range[] {
    const all: Range[] = [[0, lead.length]];
    if (/^[#@<]/.test(lead)) return this.said.has(lead.replace("<!", "")) ? [] : all;
    if (!/^[^/]*\/\//.test(lead)) {
      const [host, rest] = [lead.replace(/[/?#].*$/s, ""), lead.search(/[/?#]/) >= 0];
      if (host.includes("@")) return !rest && (this.said.email(lead) || this.has("email.to", lead)) ? [] : all;
      // "Node.js", "9.30" and "v1.2.3" lead nowhere.
      if (!written(host.toLowerCase()) && /^[\w.:]+$/.test(host) || FILE.test(host) && !rest || /^(?:\p{L}\.)+\p{L}$/u.test(host)) return [];
    }
    // A fill-in is as long as what it is kept as, so every place in the lead stays where it is.
    return this.reads(lead.replaceAll("\ufffc", "x"), true) ?? all;
  }
}
