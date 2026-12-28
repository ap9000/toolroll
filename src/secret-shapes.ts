// What a key looks like, with nothing from Node, so the browser can use it too. evidence.ts scans with the same list.

/**
 * High-confidence secret shapes ONLY (audit IV-7): a detector that cries
 * wolf trains people to approve wolves. Each pattern is a format no
 * ordinary source line matches by accident; generic "password=" shapes
 * are deliberately absent — test fixtures would drown the signal.
 */
// A key whose alphabet has "-" may end with one (base64url): it ends at a word boundary, or where its alphabet does
// (a plain `\b` misses "AIza…-" followed by a space, since "-" and " " are both non-word).
export const SECRET_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "github-token", pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|github_pat_[A-Za-z0-9_]{22,}/ },
  { name: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}(?:\b|(?![\w-]))/ },
  { name: "npm-auth-token", pattern: /_authToken\s*=\s*[^\s$][^\s]*/ },
  { name: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{32,}(?:\b|(?![\w-]))/ },
  // v99: the other keys a team pastes most.
  { name: "stripe-key", pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,}\b|\bwhsec_[A-Za-z0-9]{24,}\b/ },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}(?:\b|(?![\w-]))/ },
  { name: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}(?:\b|(?![\w-]))/ },
  { name: "telegram-bot-token", pattern: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?:\b|(?![\w-]))/ },
  { name: "discord-bot-token", pattern: /\b[MN][A-Za-z\d]{23,25}\.[\w-]{6}\.[\w-]{27,}(?:\b|(?![\w-]))/ },
  { name: "password-in-url", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s:@/]{3,}@[^\s/]/i },
  // T2 review: a PuTTY private key's first line, and an AWS secret key assigned on its own (its 40 characters).
  { name: "putty-private-key", pattern: /PuTTY-User-Key-File-\d+:/ },
  // (The name may be quoted, as in JSON, a dict literal or quoted YAML; SecretAccessKey is the AWS CLI's and STS's JSON.)
  { name: "aws-secret-key", pattern: /\b(?:aws_secret_access_key|SecretAccessKey)\b["']?\s*[=:]\s*["']?[A-Za-z0-9/+]{40}/i },
];

/** Hosts the DNS standards reserve for examples and loopback (RFC 2606,
 * RFC 6761): a URL with a password on one of these reaches nothing real. */
function reservedHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (name === "127.0.0.1" || name === "::1") return true;
  if (/(?:^|\.)example\.(?:com|net|org)$/.test(name)) return true;
  return /(?:^|\.)(?:example|test|invalid|localhost)$/.test(name);
}

/** Mostly one character, e.g. "sk-" and forty a's: a fixture, not a key. */
function repeatedFiller(value: string): boolean {
  const longest = value.split(/[^A-Za-z0-9]+/).reduce((best, part) => (part.length > best.length ? part : best), "");
  if (longest.length < 8) return false;
  const counts = new Map<string, number>();
  for (const char of longest) counts.set(char, (counts.get(char) ?? 0) + 1);
  return Math.max(...counts.values()) * 2 > longest.length;
}

/**
 * Whether one matched secret shape is a documented or reserved placeholder:
 * anything spelling EXAMPLE (AWS's own AKIAIOSFODNN7EXAMPLE), a password on
 * a reserved example host, or a value that is mostly one repeated character.
 */
export function isPlaceholderSecret(name: string, line: string, match: RegExpExecArray): boolean {
  if (name === "private-key") return false;
  if (/example/i.test(match[0])) return true;
  if (name !== "password-in-url") return repeatedFiller(match[0]);
  const host = /^(\[[^\]\s]*\]|[^\s/:?#'"`]+)/.exec(line.slice(match.index + match[0].length - 1))?.[1] ?? "";
  const password = /:([^\s:@/]+)@[^@]*$/.exec(match[0])?.[1] ?? "";
  return reservedHost(host) || repeatedFiller(password);
}

/** A message with one kind of line ending. A form sends CR LF where its text field holds LF, so a place or a yes for one is wrong for the other. */
export const plainLines = (text: string): string => text.replace(/\r\n?/g, "\n");

/** Where one key sits in a message, in UTF-16 units. */
export type SecretSpot = { kind: string; start: number; end: number };

const FILLER = /1234567890|abcdefghij|your[-_]|placeholder|redacted|dummy|xxxx/i;
// What people write where a password goes: a variable, a slot, or the default of a local database.
const SLOT = /^(?:\$.*|<.*|\{.*|\[.*|%.*|\*+|pass(?:word|wd)?|pwd|secret|postgres|root|admin|user|test|guest|changeme)$/i;

/** A private key from its first line, up to the next one: a line someone only quotes is a key of its own, or none. */
function privateKeyIn(kind: string, block: string, from: number, head: number): SecretSpot | null {
  const whole = (kind === "private-key" ? /^[^]*?-----END [A-Z ]*PRIVATE KEY-----/ : /^[^]*?Private-MAC: \S+/).exec(block)?.[0]
    ?? /^.*(?:(?:\r\n?|\n)(?:[A-Za-z-]+: .*|[ \t]*(?:[A-Za-z0-9+/=]+[ \t]*)?)(?=[\r\n]|$))*/.exec(block)![0].trimEnd();
  return /[A-Za-z0-9+/]{40}/.test(whole.slice(head)) ? { kind, start: from, end: from + whole.length } : null;
}

/** The key itself inside one match, or null when the words around it only talk about one. */
function keyIn(kind: string, text: string, match: RegExpExecArray): SecretSpot | null {
  const from = match.index, found = match[0];
  if (isPlaceholderSecret(kind, text, match)) return null;
  if (kind === "password-in-url") {
    const [, user = "", password = ""] = /\/\/([^:]*):([^@]*)@/.exec(found) ?? [];
    if (SLOT.test(password) || password.toLowerCase() === user.toLowerCase()) return null;
    // Words around a link may close it, but only after its password: a bracket in there is the password's own.
    const host = from + found.length;
    return { kind, start: from, end: host + /^[^\s"'`<>)\]},;]*/.exec(text.slice(host))![0].length };
  }
  // An assignment: the value alone.
  const value = kind === "aws-secret-key" ? /[A-Za-z0-9/+]{40}$/.exec(found)?.[0]
    : kind === "npm-auth-token" ? /^_authToken\s*=\s*["']?([\w+/=.-]{16,})["']?$/.exec(found)?.[1] : found;
  if (value === undefined || FILLER.test(value)) return null;
  // Class names and settings can share these prefixes. A real key holds a digit.
  if (/^(?:openai|slack|npm)/.test(kind) && !/\d/.test(value)) return null;
  const start = from + found.lastIndexOf(value);
  return { kind, start, end: start + value.length };
}

/** An address with a password, found from its "://". Looking for the scheme first reads a long dashed word over and over. */
function* addresses(text: string) {
  for (const match of text.matchAll(/:\/\/[^\s:@/]+:[^\s:@/]{3,}@[^\s/]/g)) {
    const scheme = /[a-z][a-z0-9+.-]*$/i.exec(text.slice(Math.max(0, match.index - 40), match.index))?.[0];
    if (scheme) yield Object.assign([scheme + match[0]], { index: match.index - scheme.length, input: text }) as unknown as RegExpExecArray;
  }
}

/** Keys whose format fixes their length. */
const EXACT = /^(?:(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36}|AIza[0-9A-Za-z_-]{35})$/;

/** The example keys AWS prints in its own documentation, by their whole value. */
const DOCUMENTED = new Set([["AKIAIOSFODNN7", ""], ["AKIAI44QH8DHB", ""], ["wJalrXUtnFEMI/K7MDENG/bPxRfiCY", "KEY"], ["je7MtGbClwBF/2Zp9Utk/h3yCo8nvb", "KEY"]].map(([start = "", end = ""]) => `${start}EXAMPLE${end}`));
/** Words that stand where a password goes, never one that opens anything. */
const NOT_A_PASSWORD = /^(?:pass(?:word|wd)?|pwd|secret|postgres|root|admin|user|test|guest|changeme|example|placeholder|dummy|\*+)$/i;

/**
 * Whether a match may stay in text that is kept or sent. Judged by the secret's own value only: whoever wrote the text
 * wrote the words around it too. Narrower than isPlaceholderSecret, which only spares a person an alert.
 */
function knownExample(name: string, text: string, match: RegExpExecArray): boolean {
  const end = match.index + match[0].length;
  if (name === "password-in-url") {
    const password = /:([^:@]*)@[^@]$/.exec(match[0])?.[1] ?? "";
    // The whole host: more than one, or anything unusual in it, is no reserved host. What a backslash hides is read next.
    const host = /^(\[::1\]|[a-z0-9.-]+)(?::\d{1,5})?(?=$|[\s/?#"'`)\]>;\\]|[.,](?:\s|$))/i.exec(text.slice(end - 1, end + 300))?.[1];
    return host !== undefined && NOT_A_PASSWORD.test(password) && reservedHost(host.replace(/\.$/, ""));
  }
  const value = name === "aws-secret-key" ? match[0].slice(-40) : match[0];
  return DOCUMENTED.has(value) && !/[A-Za-z0-9/+=]/.test(text.charAt(end));
}

const EVERY = SECRET_PATTERNS.map(({ name, pattern }) => ({ name, all: new RegExp(pattern.source, `${pattern.flags}g`) }));
type FoundKey = { name: string; start: number; key: string; example: boolean };
const keysIn = (text: string): FoundKey[] => EVERY.flatMap(({ name, all }) => {
  const found: FoundKey[] = [];
  for (const match of name === "password-in-url" ? addresses(text) : text.matchAll(all)) found.push({ name, start: match.index, key: match[0], example: knownExample(name, text, match) });
  return found;
});
const keyNameIn = (text: string): string | null => keysIn(text).find(one => !one.example)?.name ?? null;

/** What a screen or a terminal doesn't draw: colours, controls, joiners, marks. Lines and tabs do show. */
const UNSEEN = /\u001b\[[0-?]*[ -/]*[@-~]|[^\P{Default_Ignorable_Code_Point}\t\n\r]|[^\P{Cf}\t\n\r]|[^\P{Cc}\t\n\r]/gu;
const SAID: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" };
const character = (code: number): string => code <= 0x10ffff ? String.fromCodePoint(code) : "";
/** One layer of escapes read: JSON's, a web address's and a page's. */
const oneLayerRead = (text: string): string => text.replace(/\\(?:u([0-9a-fA-F]{4})|(.))|%([0-9a-fA-F]{2})|&#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}));/g,
  (_whole, unit?: string, one?: string, byte?: string, hex?: string, decimal?: string) => one !== undefined ? SAID[one] ?? one : character(decimal !== undefined ? Number(decimal) : Number.parseInt(unit ?? byte ?? hex ?? "", 16)));
/** More layers of escapes than anyone writes. Reading stops here, so the time grows only with the text. */
const LAYERS = 8;

/**
 * The last check on exactly the text about to be kept or sent: the first key anyone reading it could find, as it stands,
 * without the characters nobody sees, and behind each layer of escapes. Null when there is none. Text still unread after
 * the last layer counts as one.
 */
export function heldKey(text: string): string | null {
  let read = text;
  for (let layer = 0; ; layer += 1) {
    const seen = read.replace(UNSEEN, "");
    const name = keyNameIn(read) ?? (seen === read ? null : keyNameIn(seen));
    if (name !== null) return name;
    const next = oneLayerRead(seen);
    if (next === seen) return null;
    if (layer === LAYERS) return "unreadable-text";
    read = next;
  }
}

/** Texts put together: "localhost:4180" beside "@types/node" is no address with a password. */
const portless = (joined: string): string => joined.replace(/:\d{1,5}(?==?@)/g, " ");

/** The same for a file that should be JSON and isn't, so nothing says which text belongs to which name. */
export function heldInBrokenFile(raw: string): string | null {
  const read = oneLayerRead(raw), named = /(?:secret_?access_?key|_authToken|PRIVATE ?KEY|PuTTY-User-Key)/i.exec(read.replace(/[\s"[\]{},]+/g, " "))?.[0];
  const run = (read.match(/[A-Za-z0-9/+_=-]{20,}/g) ?? []).some(one => /\d/.test(one));
  return heldKey(raw) ?? heldKey(portless(read.replace(/[\s"[\]{},]+/g, ""))) ?? (named !== undefined && run ? "named-key" : null);
}

export const allRedacted = (name: string): string => `[redacted: ${name} detected on this line]`;

/**
 * One text an agent wrote, without the keys in it. Runs before anything shortens the text: part of a key no longer looks
 * like one. A documented example key stays, and so does a word like "password" in an address of this computer.
 *
 * Only the key itself goes when it's certain that is all of it: a key of fixed length, standing alone, in text with no
 * other unbroken run that could be the rest or its other half. Otherwise the whole text goes.
 */
export function withoutKeys(text: string): string {
  const found = keysIn(text).filter(one => !one.example).sort((a, b) => b.start - a.start);
  let rest = text;
  for (const { name, start, key } of found) {
    const alone = /(?:^|[\s"'`([=:,])$/.test(text.slice(Math.max(0, start - 1), start)) && /^(?:$|[\s"'`)\],;:!?]|\.(?:\s|$))/.test(text.slice(start + key.length, start + key.length + 2));
    if (!EXACT.test(key) || !alone || found.length > 20) return allRedacted(name);
    rest = `${rest.slice(0, start)}[redacted: ${name}]${rest.slice(start + key.length)}`;
  }
  if (found.length > 0 && (rest.match(/[A-Za-z0-9/+_=-]{20,}/g) ?? []).some(one => /\d/.test(one))) return allRedacted(found[0]!.name);
  const held = heldKey(rest);
  return held === null ? rest : allRedacted(held);
}

/** A long unbroken run in mixed case: what a private key's lines and an access key's other half look like, and a commit id doesn't. */
const longRun = (text: string): boolean => (text.match(/[A-Za-z0-9+/=]{40,}/g) ?? []).some(one => /[A-Z]/.test(one) && /[a-z]/.test(one) && /\d/.test(one));

/** A whole document loses the lines with a key, not everything: unless the key, or its other half, may run on. */
export function documentWithoutKeys(text: string): string {
  const all = withoutKeys(text);
  if (all === text || /private-key/.test(all)) return all;
  const lines = text.replace(/^([ \t]*(?:[-*]|\d+[.)])[ \t]+)?(.*)$/gm, (_line, bullet: string | undefined, words: string) => (bullet ?? "") + withoutKeys(words));
  return heldKey(lines) !== null || longRun(lines) ? all : lines;
}

/** Texts written side by side (a list, one object's values), as one: a key may be cut across them, or named in one and
 * written in the next. */
function keyAcross(texts: readonly string[]): string | null {
  if (texts.length < 2) return null;
  // An example's own address ends where its text does.
  const plain = texts.map(text => {
    let from = 0, left = "";
    for (const one of keysIn(text).filter(key => key.example).sort((a, b) => a.start - b.start)) { left += `${text.slice(from, Math.max(from, one.start))} `; from = Math.max(from, one.start + one.key.length); }
    return (left + text.slice(from)).trim();
  });
  const cut = heldKey(portless(plain.join("")));
  if (cut !== null) return cut;
  const paired = portless(plain.join("=")), named = heldKey(paired);
  // Any word after "_authToken" would look like one.
  return named === "npm-auth-token" && !/_authToken=[\w+/=.-]{16,}/.test(paired) ? null : named;
}

/** How many levels deep a value is read. What sits deeper is hidden: no answer needs it, and it can be made too deep to read at all. */
const LEVELS_READ = 100;

/**
 * Everything in a file an agent wrote, without the keys in it: its texts and its names, a name and its value together, and
 * texts side by side. Once anything in it holds a key, a long run elsewhere may be the rest, so that goes too. The value
 * itself when nothing does. `document` names a field that holds a whole document.
 */
export function valueWithoutKeys(value: unknown, document: string | null = null): unknown {
  let held = false;
  const underName = (name: string | null, text: string): string | null => name === null ? null : heldKey(`${name}=${text.trim()}`);
  /** The lists and objects whose texts only show a key together. */
  const together = new Map<object, string>();
  const look = (one: unknown, name: string | null, level: number): void => {
    if (typeof one === "string") held ||= heldKey(one) !== null || underName(name, one) !== null;
    if (one === null || typeof one !== "object") return;
    if (level > LEVELS_READ) { held = true; return; }
    const texts = Object.values(one).filter(text => typeof text === "string"), left = texts.map(withoutKeys);
    const across = keyAcross(left) ?? underName(name, portless(left.map(text => text.trim()).join("")))
      // A private key, one line to a text: its last lines are short.
      ?? (Array.isArray(one) && texts.some(text => /private-key/.test(heldKey(text) ?? "")) && longRun(texts.join("")) ? "private-key" : null);
    if (across !== null) together.set(one, across);
    for (const [key, inside] of Object.entries(one)) {
      held ||= across !== null || (!Array.isArray(one) && heldKey(key) !== null);
      look(inside, Array.isArray(one) ? name : key, level + 1);
    }
  };
  look(value, null, 0);
  if (!held) return value;
  const clean = (one: unknown, name: string | null, across: string | undefined, level: number): unknown => {
    if (typeof one === "string") {
      const all = across ?? underName(name, one);
      if (name !== null && name === document) return documentWithoutKeys(one);
      const own = withoutKeys(one);
      return all !== null && own === one ? allRedacted(all) : longRun(own) ? allRedacted("long-value") : own;
    }
    if (one === null || typeof one !== "object") return one;
    if (level > LEVELS_READ) return allRedacted("unreadable-text");
    const all = together.get(one);
    return Array.isArray(one) ? one.map(inside => clean(inside, name, all, level + 1))
      : Object.fromEntries(Object.entries(one).map(([key, inside]) => [withoutKeys(key), clean(inside, key, all, level + 1)]));
  };
  return clean(value, null, undefined, 0);
}

/** The first key in text a person is about to send. Stricter than a scan for alerts: a false alarm here stops someone mid-sentence. */
export function findSecret(text: string): SecretSpot | null {
  let first: SecretSpot | null = null;
  for (const { name, pattern } of SECRET_PATTERNS) {
    const matches = name === "password-in-url" ? [...addresses(text)] : [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))];
    for (const [at, match] of matches.entries()) {
      const spot = name.endsWith("private-key") ? privateKeyIn(name, text.slice(match.index, matches[at + 1]?.index), match.index, match[0].length) : keyIn(name, text, match);
      if (spot && (!first || spot.start < first.start)) first = spot;
      if (spot) break;
    }
  }
  return first;
}

/** Someone put the key where its name goes. */
export const looksLikeValue = (text: string): boolean =>
  findSecret(text) !== null || (text.length >= 16 && /\d/.test(text) && !text.includes("_"));

export const NAME_WORDS = "Use a name like STRIPE_KEY: up to 40 capital letters, numbers and underscores. Some names are taken by the agent.";

/** `/secret [NAME]`. `extra` says something followed the name. It may be the value itself, so it is never handed on.
 * `long`: what stands where the name goes is written like one and is too long to be one. */
export function secretCommand(input: string): { name: string | null; extra: boolean; long?: true } | null {
  const match = /^\s*\/secret(?:$|[\s:=]+([^]*)$)/i.exec(input);
  if (!match) return null;
  const rest = (match[1] ?? "").trim(), word = /^[A-Z][A-Z0-9_]*(?=$|[\s:=])/.exec(rest)?.[0];
  if (word === undefined || looksLikeValue(word)) return { name: null, extra: rest !== "" };
  return word.length > 40 ? { name: null, extra: true, long: true } : { name: word, extra: rest !== word };
}
