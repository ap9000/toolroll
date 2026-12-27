/**
 * Where a step Claude wrote may go (src/workflow-try.ts). Claude writes it from the person's words and the workflow's own
 * steps, and has never seen a request (src/workflow-ask.ts), so this only has to catch honest mistakes.
 *
 * One rule. A setting that says where something goes is allowed only when it is
 *  (a) `{{card.email}}`, whole, where an email address goes: whoever the request came from,
 *  (b) in the person's own words, or
 *  (c) exactly what a step of this workflow has in the same place already: the same setting of the same app, an email's To,
 *      or a web request's host.
 * Anything else is refused with the reason, a fill-in too. A setting of an app is one of these unless it is known to hold
 * words, whatever its type, and so is a setting's name that isn't a plain one.
 *
 * What may be Claude's own is marked where it is shown: the rest of an address to such a host, and every address, email or
 * channel in words that the person didn't say.
 */
import { hasDisguisedText } from "./decision.js";
import { ADDRESS } from "./email-settings.js";
import { recipientsOf } from "./flow-actions.js";
import { fillFlowText, flowReviewLabel } from "./flows.js";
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
/** "." or ".." between slashes: the parser walks up the path, so it isn't the one that reads there. */
const STEPS_UP = /\/(?:\.|%2e){1,2}(?=[/?#]|$)/i;

/** A web address read once, by the parser that opens it. This is what is checked, kept and later sent. */
export class WebAddress {
  private constructor(readonly protocol: string, readonly host: string, readonly rest: string) {}

  /** Null for anything but a plain http(s) address whose host is written out as the parser reads it. */
  static read(text: string): WebAddress | null {
    const [, scheme = "", authority = "", rest = ""] = /^(https?):\/\/([^/?#]*)([/?#].*)?$/i.exec(text) ?? [];
    const host = authority.toLowerCase();
    if (!HOST.test(host) || STEPS_UP.test(rest) || /[\s\\\u0000-\u001f\u007f]/.test(text)) return null;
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

/** The same site, with "www." or without. */
const site = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** What the person said, ready to be asked what it names. */
class Said {
  private readonly text: string;
  private readonly emails = new Set<string>();
  private readonly words: Set<string>;
  readonly origins = new Set<string>();
  /** The addresses they wrote, from the host on. */
  readonly addresses: string[] = [];
  constructor(texts: readonly string[]) {
    this.text = texts.join("\n").toLowerCase();
    this.words = new Set(this.text.match(/[\p{L}\p{N}]+/gu));
    for (const token of texts.join("\n").split(/[\s"'“”‘’<>()[\]{},;|`]+/).map(one => one.replace(/^[.:!?]+|[.:!?]+$/g, ""))) {
      if (ADDRESS.test(token)) this.emails.add(token.toLowerCase());
      const bare = !token.includes("://"), address = WebAddress.read(bare ? "https://" + token : token);
      if (address) this.addresses.push(site(address.host) + address.rest);
      // Said without a protocol, it is the safe one. A server on this computer has none to speak of.
      if (address) this.origins.add("https://" + address.host);
      if (address && (!bare && address.protocol === "http:" || /^(?:localhost|127\.0\.0\.1)(?::|$)/.test(address.host))) this.origins.add("http://" + address.host);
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
const EMAILS = /(?:^|_)(?:to|cc|bcc|e?mails?|recipients?)(?:_address(?:es)?)?$/;
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const snake = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
export function readObject(text: unknown): Stage | null {
  if (typeof text !== "string") return null;
  try { const read: unknown = JSON.parse(text); return isRecord(read) ? read : null; } catch { return null; }
}

/** An app's settings one value at a time, and their names. `free` while every name on the way to it holds words. */
type Setting = { place: string; key: string; value: unknown; free: boolean };
function settings(value: unknown, place: string, visit: (one: Setting) => void, name: (place: string, name: string) => void, key = "", free = true): void {
  if (Array.isArray(value) && value.length > 0) for (const one of value) settings(one, place, visit, name, key, free);
  else if (isRecord(value) && Object.keys(value).length > 0) for (const [one, inner] of Object.entries(value)) {
    name(place, one);
    settings(inner, JSON.stringify([place, one]), visit, name, one, free && WORDS.has(snake(one)));
  } else visit({ place, key, value, free });
}

class Refused extends Error {}
const refuse = (said: string): never => { throw new Refused(said); };
const stray = (what: string) => refuse(`You didn’t say ${quote(what)}. Say where it should go.`);

/** What can lead somewhere in a text: an address with its slashes, an email, a host without them, a channel or a person. */
const LEADS = /(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s"'<>]+|[^\s<>()"',;:/]+@[^\s<>()"',;:]+\.[^\s<>()"',;:]+|(?:[\p{L}\p{N}_-]+\.)+(?:\p{L}{2,}|\d+)(?::\d+)?(?:[/?#][^\s"'<>]*)?|(?<![\p{L}\p{N}&/.])[#@](?!\d+(?![\p{L}\p{N}_-]))[\p{L}\p{N}_-]{2,}|<![a-z]+/giu;
/** Endings of files that are never a site's. The others, like .md and .sh, are both, so they are taken for a site. */
const FILE = /\.(?:js|mjs|cjs|jsx|ts|tsx|json|csv|txt|pdf|html?|css|xml|ya?ml|png|jpe?g|gif|svg|docx?|xlsx?|pptx?|log|sql|toml|swift|java|php|rb|exe|dmg)$/i;
const NUMBER = /^[\d.]+$/, IP = /^\d{1,3}(?:\.\d{1,3}){3}$/;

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
      this.use("email.to =", to);
      if (typeof to === "string") for (const one of recipientsOf(to)) this.use("email.to", one);
      const url = get(stage, "request.url"), address = typeof url === "string" ? WebAddress.read(url) : null;
      if (address) { this.use("request.url", address.origin); this.use("request.url =", address.toString()); }
      for (const [place, text] of [["tool " + String(get(stage, "tool.server")), get(stage, "tool.args")], ["body " + String(address?.host), get(stage, "request.body")]] as const)
        settings(readObject(text) ?? {}, place, one => { if (!one.free) this.use(one.place, one.value); }, (at, name) => this.use(at + " name", name));
    }
  }
  private use(place: string, value: unknown): void {
    if (value !== undefined) this.used.set(place, (this.used.get(place) ?? new Set()).add(JSON.stringify(value)));
  }
  private has(place: string, value: unknown): boolean { return this.used.get(place)?.has(JSON.stringify(value)) === true; }
  private host(address: WebAddress): boolean { return this.said.origins.has(address.origin) || this.has("request.url", address.origin); }

  /** The step with every destination read and held to the rule, or why not. */
  check(stage: Stage): { stage: Stage } | { refused: string } {
    try {
      const next = structuredClone(stage);
      for (const path of ["approver", "subagent", "tool.server"]) { const name = get(next, path); if (typeof name === "string") this.name(path, name); }
      if (next["kind"] === "approval" && !next["approver"] && next["toOwner"] !== true && !this.said.anyone()) next["toOwner"] = true;
      if (isRecord(next["email"])) next["email"]["to"] = this.recipients(String(next["email"]["to"]));
      if (isRecord(next["request"])) {
        const address = WebAddress.read(String(next["request"]["url"])) ?? refuse(`${quote(String(next["request"]["url"]))} isn’t a plain web address. Say the address it should go to.`);
        if (!this.host(address)) stray(address.host);
        next["request"]["url"] = address.toString();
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
    if (this.has("email.to =", to)) return to;
    const list = to.replace(/\{\{\s*card\.email\s*\}\}/g, "{{card.email}}").split(/[\s,;]+/).filter(Boolean);
    if (list.length === 0 || list.length > 10) refuse("Say who the email should go to.");
    for (const one of list) if (!SENDER.test(one)) this.email(one, "email.to");
    return list.join(", ");
  }
  private email(one: string, place: string): void {
    if (one.includes("{{")) refuse("Where it goes can’t be filled in from the request or an earlier block. Say where it should go.");
    if (recipientsOf(one)[0] !== one || !this.said.email(one) && !this.has(place, one)) stray(one);
  }

  /** The settings as they were read, so what was checked is what is kept. */
  private object(place: string, text: unknown): string {
    const unread = "Claude didn’t write what to send in a way that can be checked. Say it another way.";
    const read = readObject(text) ?? refuse(unread);
    settings(read, place, one => this.setting(one), (at, name) => { if (!NAME.test(name) && !this.has(at + " name", name)) this.setting({ place: at, key: "", value: name, free: false }); });
    const kept = JSON.stringify(read);
    return hasDisguisedText(kept) ? refuse(unread) : kept;
  }
  private setting({ place, key, value, free }: Setting): void {
    if (free && typeof value === "string" || this.has(place, value)) return;
    if (typeof value === "string") {
      if (EMAILS.test(snake(key)) && SENDER.test(value)) return;
      const bare = WebAddress.read("https://" + value), address = WebAddress.read(value) ?? (bare && this.said.origins.has(bare.origin) ? bare : null);
      // What follows the host may be Claude's own. It is marked where it is shown.
      if (address) return this.said.origins.has(address.origin) ? undefined : stray(address.host);
      if (value.includes("{{") || value.includes("@") && !value.startsWith("@")) { for (const one of value.split(/[\s,;]+/).filter(Boolean)) this.email(one, place); return; }
    }
    const written = typeof value === "string" ? value : JSON.stringify(value);
    if (!this.said.has(written)) refuse(key ? `You didn’t say what ${quote(key.replace(/_/g, " "))} should be. Claude chose ${quote(written)}. Say it, or set it yourself.` : `You didn’t say ${quote(written)}. Say it, or set it yourself.`);
  }

  // ---------------------------------------------------------------- what is Claude's own, where it is shown

  /** A text of the block filled in from an example, with everything that leads somewhere and nobody said marked. */
  filled(raw: string, card: Card, encode: (value: string) => string = value => value): Filled {
    // Each letter Claude added, by where it is in the text as it is kept: what the example fills in is never marked.
    const added = new Array<boolean>(raw.length).fill(false), names: string[] = [];
    for (const found of raw.replace(FILL, one => "\ufffc".repeat(one.length)).matchAll(LEADS)) {
      const lead = found[0].replace(/[.,:;!?)\]*_~]+$/, "");
      for (const [from, to] of this.own(lead, raw.slice(found.index, found.index + lead.length))) {
        added.fill(true, found.index + from, found.index + to);
        names.push(raw.slice(found.index + from, found.index + to).replace(FILL, "…"));
      }
    }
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
    const text = parts.map(one => one.text).join(""), unique = [...new Set(names)];
    return names.length === 0 ? { text } : { text, parts,
      note: `Claude added ${unique.slice(0, 6).map(one => quote(one)).join(", ")}${unique.length > 6 ? ` and ${unique.length - 6} more` : ""}. Check ${unique.length === 1 ? "it" : "them"} before you keep this.` };
  }

  /** The stretches of one lead that neither the person said nor a step here has. Of an address, only as much as they wrote
   * as that address: a word of theirs isn't a path. */
  private own(lead: string, raw: string): [number, number][] {
    const all: [number, number][] = [[0, lead.length]];
    if (this.has("request.url =", raw)) return [];
    const [, slashes = "", scheme = "", authority = "", rest = ""] = /^(([a-z][a-z0-9+.-]*:)?\/\/)?([^/?#]*)(.*)$/is.exec(lead)!;
    if (/^[#@<]/.test(lead)) return this.said.has(lead.replace("<!", "")) ? [] : all;
    if (!slashes && authority.includes("@")) return rest === "" && (this.said.email(lead) || this.has("email.to", lead)) ? [] : all;
    // "Node.js", "9.30" and "v1.2.3" lead nowhere.
    if (!slashes && (FILE.test(authority) && rest === "" || NUMBER.test(authority) && !IP.test(authority) || /^v?\d+(?:\.\d+)+$/i.test(authority) && !IP.test(authority) || /^(?:\p{L}\.)+\p{L}$/u.test(authority))) return [];
    const host = site(authority), at = lead.length - rest.length;
    const known = [...this.said.origins, ...[...this.used.get("request.url") ?? []].map(one => JSON.parse(one) as string)];
    if (!known.some(one => site(one.replace(/^https?:\/\//, "")) === host)) return all;
    // The host is one of theirs. What is around it may not be.
    const plain = scheme === "" || /^https:$/i.test(scheme) || known.includes(scheme.toLowerCase() + "//" + authority.toLowerCase());
    const wrote = Math.max(0, ...this.said.addresses.filter(one => (host + rest).startsWith(one)).map(one => one.length - host.length));
    return [...(plain ? [] : [[0, scheme.length] as [number, number]]), ...(rest.length === wrote || rest === "/" ? [] : [[at + wrote, lead.length] as [number, number]])];
  }
}
