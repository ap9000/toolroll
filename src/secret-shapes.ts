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
  { name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/ },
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
  const whole = (kind === "private-key" ? /^[^]*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/ : /^[^]*?Private-MAC: \S+/).exec(block)?.[0]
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

const GLOBAL = new Map(SECRET_PATTERNS.map(({ name, pattern }) => [name, new RegExp(pattern.source, `${pattern.flags}g`)]));
/** Every place in a text where a shape matches, as its pattern finds them. An address with a password is found from its
 * "://" back to where its scheme starts: trying a scheme at each letter reads a long dashed word over and over. */
export function* matchesOf(name: string, text: string): Generator<RegExpExecArray> {
  if (name !== "password-in-url") { yield* text.matchAll(GLOBAL.get(name)!) as Iterable<RegExpExecArray>; return; }
  let after = 0;
  for (const match of text.matchAll(/:\/\/[^\s:@/]+:[^\s:@/]{3,}@[^\s/]/g)) {
    let start = -1;
    for (let at = match.index - 1; at >= after && /[a-z0-9+.-]/i.test(text[at]!); at -= 1) if (/[a-z]/i.test(text[at]!) && !/\w/.test(text[at - 1] ?? "")) start = at;
    if (start < 0) continue;
    after = match.index + match[0].length;
    yield Object.assign([text.slice(start, after)], { index: start, input: text }) as unknown as RegExpExecArray;
  }
}

export type SecretHit = { name: string; line: number };

export const SECRET_NOTE_REFUSAL = "That looks like it contains a password or key, so it wasn't sent or saved. Remove it and send again.";

/** Scan text line by line; every hit names its pattern and line. */
export function scanForSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    for (const { name, pattern } of SECRET_PATTERNS) {
      if (name === "password-in-url" ? !matchesOf(name, lines[index]!).next().done : pattern.test(lines[index]!)) {
        hits.push({ name, line: index + 1 });
        break;
      }
    }
  }
  return hits;
}

/** An address with a password, found from its "://". Looking for the scheme first reads a long dashed word over and over. */
function* addresses(text: string) {
  for (const match of text.matchAll(/:\/\/[^\s:@/]+:[^\s:@/]{3,}@[^\s/]/g)) {
    const scheme = /[a-z][a-z0-9+.-]*$/i.exec(text.slice(Math.max(0, match.index - 40), match.index))?.[0];
    if (scheme) yield Object.assign([scheme + match[0]], { index: match.index - scheme.length, input: text }) as unknown as RegExpExecArray;
  }
}

/** The example keys AWS prints in its own documentation, by their whole value. */
const DOCUMENTED = new Set([["AKIAIOSFODNN7", ""], ["AKIAI44QH8DHB", ""], ["wJalrXUtnFEMI/K7MDENG/bPxRfiCY", "KEY"], ["je7MtGbClwBF/2Zp9Utk/h3yCo8nvb", "KEY"]].map(([start = "", end = ""]) => `${start}EXAMPLE${end}`));
/** Words that stand where a password goes, never one that opens anything. */
const NOT_A_PASSWORD = /^(?:pass(?:word|wd)?|pwd|secret|postgres|root|admin|user|test|guest|changeme|example|placeholder|dummy|\*+)$/i;
/** The name of a secret, written where its value will go: $NAME, ${NAME} or <name>. */
const VARIABLE = /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Z_][A-Z0-9_]*\}|<[a-z_-]+>)$/;

/**
 * Whether a match may stay in text that is kept or sent. Judged by the secret's own value only: whoever wrote the text
 * wrote the words around it too. Narrower than isPlaceholderSecret, which only spares a person an alert.
 */
function harmless(name: string, text: string, match: RegExpExecArray): boolean {
  const end = match.index + match[0].length;
  if (name === "password-in-url") {
    const password = /:([^:@]*)@[^@]$/.exec(match[0])?.[1] ?? "";
    if (VARIABLE.test(password)) return true;
    // The whole host: more than one, or anything unusual in it, is no reserved host. What a backslash hides is read next.
    const host = /^(\[::1\]|[a-z0-9.-]+)(?::\d{1,5})?(?=$|[\s/?#"'`)\]>;\\]|[.,](?:\s|$))/i.exec(text.slice(end - 1, end + 300))?.[1];
    return host !== undefined && NOT_A_PASSWORD.test(password) && reservedHost(host.replace(/\.$/, ""));
  }
  // Code gives it a value too: null, or what a call returns.
  if (name === "npm-auth-token") return !longRunIn(match[0].slice("_authToken".length));
  const value = name === "aws-secret-key" ? match[0].slice(-40) : match[0];
  return DOCUMENTED.has(value) && !/[A-Za-z0-9/+=]/.test(text.charAt(end));
}

/** A long run with a digit, as a secret's value has. */
const longRunIn = (text: string): boolean => (text.match(/[\w+/.-]{16,}/g) ?? []).some(one => /\d/.test(one));

/** Every shape, a private key's first: it takes the whole text with it. */
const EVERY = [...SECRET_PATTERNS].sort((a, b) => Number(isPrivate(b.name)) - Number(isPrivate(a.name))).map(({ name, pattern }) => ({ name, all: new RegExp(pattern.source, `${pattern.flags}g`) }));
function isPrivate(name: string): boolean { return name.endsWith("private-key"); }
/** The shapes nothing else can look like. The others need words around them, so they are only read inside one text. */
const TOKENS = EVERY.filter(({ name }) => !["password-in-url", "npm-auth-token", "aws-secret-key"].includes(name));

function* keysIn(text: string, shapes = EVERY): Generator<{ name: string; start: number; end: number }> {
  for (const { name, all } of shapes) {
    for (const match of name === "password-in-url" ? addresses(text) : text.matchAll(all)) {
      if (!harmless(name, text, match)) yield { name, start: match.index, end: match.index + match[0].length };
    }
  }
}
/** The first key that stands in this text just as it is written. */
const keyNameIn = (text: string, shapes = EVERY): string | null => keysIn(text, shapes).next().value?.name ?? null;
export const tokenIn = (text: string): string | null => keyNameIn(text, TOKENS);

/** What a screen or a terminal doesn't draw: colours, controls, joiners, marks. Lines and tabs do show. */
const UNSEEN = /\u001b?\[[0-9;]*m|\u001b\[[0-?]*[ -/]*[@-~]|[^\P{Default_Ignorable_Code_Point}\t\n\r]|[^\P{Cf}\t\n\r]|[^\P{Cc}\t\n\r]/gu;
export const SAID: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", e: "\u001b", "033": "\u001b", "33": "\u001b" };
const character = (code: number): string => code <= 0x10ffff ? String.fromCodePoint(code) : "";
/** One layer of escapes read: JSON's and a terminal's, a web address's and a page's. */
const oneLayerRead = (text: string): string => text.replace(/\\(?:u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\}|x([0-9a-fA-F]{2})|(0?33|.))|%([0-9a-fA-F]{2})|&#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}));/g,
  (_whole, unit?: string, point?: string, short?: string, one?: string, byte?: string, hex?: string, decimal?: string) => one !== undefined ? SAID[one] ?? one : character(decimal !== undefined ? Number(decimal) : Number.parseInt(unit ?? point ?? short ?? byte ?? hex ?? "", 16)));
/** More layers of escapes than anyone writes. Reading stops here, so the time grows only with the text. */
const LAYERS = 8;

const withoutUnseen = (text: string): string => text.replace(UNSEEN, "");

/** The text as anyone could read it: as it stands, without what nobody sees, and behind each layer of escapes.
 * Returns true when text is still unread after the last layer. */
function* readings(text: string): Generator<string, boolean> {
  let read = text;
  for (let layer = 0; ; layer += 1) {
    yield read;
    const seen = withoutUnseen(read);
    if (seen !== read) yield seen;
    const next = oneLayerRead(seen);
    if (next === seen) return false;
    if (layer === LAYERS) return true;
    read = next;
  }
}

/**
 * The last check on exactly the text about to be kept or sent: the first key anyone reading it could find, as it stands,
 * without the characters nobody sees, and behind each layer of escapes. Null when there is none. Text still unread after
 * the last layer counts as one.
 */
export function heldKey(text: string): string | null {
  const all = readings(text);
  for (let one = all.next(); ; one = all.next()) {
    if (one.done) return one.value ? "unreadable-text" : null;
    const name = keyNameIn(one.value);
    if (name !== null) return name;
  }
}

/** Extra shapes beside the evidence scanner's: this installation's own tokens and password hashes, and bearer headers. */
const EXTRA_SHAPES: RegExp[] = [
  /\bso_[a-f0-9]{12}_[A-Za-z0-9_-]{43}/g,
  /\bsor_[a-f0-9]{12}_[A-Za-z0-9_-]{43}/g,
  /\blt_[a-f0-9]{12}_[A-Za-z0-9_-]{43}/g,
  /\bscrypt\$[^\s"',;]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /\blin_(?:api|wh)_[A-Za-z0-9]{20,}/g,
];
/** A whole private key, from its first line to the end line of its own kind, or to the end of the text without one: it
 * goes first, before the scanner's header-only shape can take the header and leave the key's body behind. */
const PRIVATE_KEY_BLOCK = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)|PuTTY-User-Key-File-\d+:[\s\S]*?(?:(?:\n|\\[nr])[^\w\n]*Private-MAC:[^\n]*|$)/g;
/** The lines private keys take up in a text, counted from 0, also where a key's first or last line only shows without
 * unseen characters or behind escapes. A line still unread after the last layer counts too. Whoever shows only part of a
 * text asks this about all of it: a line of a key says nothing about itself. */
export function privateKeyLines(text: string): Set<number> {
  const lines = new Set<number>();
  const mark = (one: string): void => {
    let line = 0, at = 0;
    for (const { 0: block, index } of one.matchAll(PRIVATE_KEY_BLOCK)) {
      line += one.slice(at, index).split("\n").length - 1;
      const last = line + block.split("\n").length - 1;
      for (let n = line; n <= last; n += 1) lines.add(n);
      [line, at] = [last, index + block.length];
    }
  };
  mark(text);
  // Each line is read on its own, so its number is its place here and nothing it spells out can move another.
  const rows = text.split("\n");
  let unread = rows.flatMap((row, n) => withoutUnseen(row) !== row || oneLayerRead(row) !== row ? [n] : []);
  for (let layer = 0; unread.length > 0; layer += 1) {
    for (const n of unread) rows[n] = withoutUnseen(rows[n]!);
    mark(rows.map(row => row.replaceAll("\n", "\\n")).join("\n"));
    if (layer === LAYERS) { for (const n of unread) if (oneLayerRead(rows[n]!) !== rows[n]) lines.add(n); break; }
    unread = unread.filter(n => { const seen = rows[n]!; rows[n] = oneLayerRead(seen); return rows[n] !== seen; });
  }
  return lines;
}
const SHAPES: RegExp[] = [PRIVATE_KEY_BLOCK, ...SECRET_PATTERNS.map(({ pattern }) => new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`)), ...EXTRA_SHAPES];

/** Every key- or token-shaped run in `text` replaced by "[redacted]". */
export function redactKeyShapes(text: string): string {
  let out = text;
  for (const shape of SHAPES) out = out.replace(shape, "[redacted]");
  return out;
}

/** Whether any reading passes the test. Text still unread after the last layer passes too: nobody can say what it holds. */
function inAnyReading(text: string, test: (one: string) => boolean): boolean {
  const all = readings(text);
  for (let one = all.next(); ; one = all.next()) {
    if (one.done) return one.value;
    if (test(one.value)) return true;
  }
}
/** Whether any reading of this text holds a run that redactKeyShapes would take out. */
export const holdsKeyShape = (text: string): boolean => inAnyReading(text, one => redactKeyShapes(one) !== one);
const PRIVATE = EVERY.filter(({ name }) => isPrivate(name));

/** The text with its keys out, or null when a part of one could be left: then the text without them reads differently, at
 * some layer of escapes, from what is read there with its keys out. Null too when it can't be read to its end. */
function wholeKeysOut(text: string): string | null {
  const out = redactKeyShapes(text);
  let read = text, left = out;
  for (let layer = 0; layer <= LAYERS; layer += 1) {
    const seen = withoutUnseen(read), next = oneLayerRead(seen);
    left = withoutUnseen(left);
    if (redactKeyShapes(seen) !== left) return null;
    if (next === seen) return out;
    [read, left] = [next, oneLayerRead(left)];
  }
  return null;
}

/** The text without its keys, also those that only show without unseen characters or behind escapes. Such a key takes its
 * line, and a private key, which runs over many, the whole text. Text with no such key is unchanged, so joined emoji and
 * scripts stay whole. */
export function redactKeys(text: string): string {
  if (!holdsKeyShape(text)) return text;
  const seen = withoutUnseen(text), from = holdsKeyShape(seen) ? seen : text;
  const whole = wholeKeysOut(from);
  if (whole !== null) return whole;
  const rest = from.replace(PRIVATE_KEY_BLOCK, "[redacted]");
  if (inAnyReading(rest, one => keyNameIn(one, PRIVATE) !== null || one.search(PRIVATE_KEY_BLOCK) !== -1)) return "[redacted]";
  const lines = rest.split("\n").map(line => wholeKeysOut(line) ?? "[redacted]").join("\n");
  return holdsKeyShape(lines) ? "[redacted]" : lines;
}

/** For words agents pass to each other: a documented example is refused too, since nobody needs one there. */
export const carriesKey = (text: string): boolean => heldKey(text) !== null || holdsKeyShape(text);

/** The same for a file that should be JSON and isn't, so nothing says which text belongs to which name. */
export function heldInBrokenFile(raw: string): string | null {
  const named = /secret_?access_?key|_authToken|_token(?![A-Za-z0-9_])|PRIVATE ?KEY|PuTTY-User-Key/i.test(oneLayerRead(raw));
  return heldKey(raw) ?? (named && longRunIn(raw) ? "named-key" : null);
}

export const allRedacted = (name: string): string => `[redacted: ${name} detected on this line]`;

/** Where a found key ends: with its address, or with whatever is joined to it, also where a line's end cuts it. */
function endOf(name: string, text: string, from: number): number {
  const next = (rest: RegExp, at: number): string => { rest.lastIndex = at; return rest.exec(text)?.[0] ?? ""; };
  if (name === "password-in-url") return from + next(/[^\s"'`<>\\]*/y, from).length;
  let end = from + next(/[\w/+=-]*/y, from).length;
  for (let more; /\d/.test(more = next(/[ \t]*\r?\n[ \t]*[\w/+=-]{8,}/y, end)); ) end += more.length;
  return end;
}

/** Beside a key, a long unbroken run in mixed case is taken for its other half. A commit id isn't one. */
const longRuns = (text: string, from: number): Hidden[] => [...text.matchAll(/[\w+/=-]{40,}/g)].filter(([run]) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run))
  .map(({ 0: run, index }) => ({ start: from + index, end: from + index + run.length, shown: "[redacted: long-value]" }));

/** A place in a text that is not shown, and what stands there instead. */
export type Hidden = { start: number; end: number; shown: string };

/** The places in order, none over another. Where two overlap they are one, under the longer one's words. */
function inOrder(places: readonly Hidden[]): Hidden[] {
  const joined: (Hidden & { length: number })[] = [];
  for (const { start, end, shown } of [...places].sort((a, b) => a.start - b.start)) {
    const last = joined.at(-1), length = end - start;
    if (last === undefined || start >= last.end) { joined.push({ start, end, shown, length }); continue; }
    if (length > last.length) Object.assign(last, { shown, length });
    last.end = Math.max(last.end, end);
  }
  return joined;
}

/** The text without its hidden places. */
export function without(text: string, places: readonly Hidden[]): string {
  let rest = "", at = 0;
  for (const { start, end, shown } of inOrder(places)) { rest += text.slice(at, start) + shown; at = end; }
  return rest + text.slice(at);
}

/**
 * Where the keys are in one text an agent wrote, as it was written. A key that only shows behind escapes or unseen
 * characters takes its line, and a private key, which runs over many, the whole text. A documented example stays, and so
 * does a word like "password" in an address of this computer. `beside`: a key is in what was written with it.
 * `apart`: places already hidden, each in its own way, so an address whose password is one of them needs no more.
 */
export function keyPlaces(text: string, { beside = false, apart = [] }: { beside?: boolean; apart?: readonly Hidden[] } = {}): Hidden[] {
  const held = heldKey(text), whole = (name: string): Hidden[] => [{ start: 0, end: text.length, shown: allRedacted(name) }];
  if (held === null && !beside) return [...apart];
  if (held !== null && isPrivate(held)) return whole(held);
  const places: Hidden[] = [], byStart = [...apart].sort((a, b) => a.start - b.start);
  let nextApart = 0;
  for (const { name, start, end } of [...keysIn(text)].sort((a, b) => a.start - b.start)) {
    while (nextApart < byStart.length && byStart[nextApart]!.start < start) nextApart += 1;
    let within = name === "password-in-url" ? nextApart : byStart.length;
    while (within < byStart.length && byStart[within]!.start < end && byStart[within]!.end > end) within += 1;
    if (within < byStart.length && byStart[within]!.end <= end) continue;
    const last = places.at(-1);
    if (last === undefined || start >= last.end) places.push({ start, end: endOf(name, text, end), shown: `[redacted: ${name}]` });
    else if (end > last.end) last.end = endOf(name, text, end);
  }
  places.push(...apart);
  let from = 0;
  for (const { start, end } of [...places, { start: text.length, end: text.length }].sort((a, b) => a.start - b.start)) {
    if (start > from) places.push(...longRuns(text.slice(from, start), from));
    from = Math.max(from, end);
  }
  const rest = without(text, places), left = heldKey(rest);
  if (left === null) return places;
  // Each line as it was, read as it is shown now. A place that runs over lines joins them. Both are walked once, in order.
  const ordered = inOrder(places), lineEnd = /[\n\r\u2028\u2029]|$/g;
  const endFrom = (at: number): number => { lineEnd.lastIndex = at; return lineEnd.exec(text)!.index; };
  for (let start = 0, next = 0; start < text.length; ) {
    let end = endFrom(start);
    const inside: Hidden[] = [];
    for (let one; (one = ordered[next]) !== undefined && one.start <= end; next += 1) {
      inside.push({ ...one, start: one.start - start, end: one.end - start });
      if (one.end > end) end = endFrom(one.end);
    }
    const line = text.slice(start, end), bullet = /^[ \t]*(?:[-*]|\d+[.)])[ \t]+(?=.)/.exec(line)?.[0].length ?? 0;
    const name = heldKey(without(line, inside).slice(bullet));
    if (name !== null) places.push({ start: start + bullet, end, shown: allRedacted(name) });
    start = end + 1;
  }
  return isPrivate(left) || heldKey(without(text, places)) !== null ? whole(left) : places;
}

/** One text without the keys in it, and with every other word kept. Runs before anything shortens the text: part of a key no longer looks like one. */
export const withoutKeys = (text: string): string => without(text, keyPlaces(text));

/** Whether a name is a secret's. Only the ends of a long one are read. */
const namesSecret = (name: string): boolean => {
  const whole = name.trim(), short = whole.length > 128 ? `${whole.slice(0, 64)} ${whole.slice(-64)}` : whole;
  return /secret_?access_?key|_authToken|_token$/i.test(short);
};
/** One word that may be a secret's value: long, and more than an identifier. */
const mayBeValue = (text: string): boolean => /^\S{16,}$/.test(text.trim()) && !/^[A-Za-z_]+$/.test(text.trim());
/** Properties that name the value beside them, as environment variables are written. */
const NAMING = /^(?:name|key|variable|env)$/i;
/** Properties that point at something. What is beside them says nothing about them. */
const POINTING = /^(?:id|ref|path|file|commit|target|recommendation)$/i;

/** Whether one property of an object is a secret's value: by its own name, or by a name beside it. */
function secretsIn(one: object, nameOf = (key: string): string => key): (key: string, inside: unknown) => boolean {
  const naming = Object.entries(one).filter(([key, text]) => NAMING.test(nameOf(key)) && typeof text === "string" && /^\S+$/.test(text.trim()) && namesSecret(text)).map(([key]) => key);
  return (key, inside) => typeof inside === "string" && (namesSecret(nameOf(key)) || (!POINTING.test(nameOf(key)) && naming.some(name => name !== key))) && mayBeValue(inside);
}

/** How many levels deep a value is read. What sits deeper is hidden: no answer needs it, and it can be made too deep to read at all. */
const LEVELS_READ = 100;

/** What a file an agent wrote was found to hold, judged once from the whole file: whether a key was anywhere in it, and
 * each word that was a secret only by the name it had there. Whatever is kept of that file, or quotes it, is cleaned with
 * this, since what is kept may no longer have the part, or the name, that told. */
export type Held = { beside: boolean; named: readonly string[] };
export const NOTHING_HELD: Held = { beside: false, named: [] };
/** What a text held, and what stood around it where it was taken from. */
export const heldTogether = (one: Held, other: Held): Held => ({ beside: one.beside || other.beside, named: [...new Set([...one.named, ...other.named])] });

/** `nameOf`: a property's name as it was written. */
export function heldIn(value: unknown, nameOf = (key: string): string => key): Held {
  let beside = false;
  const named = new Set<string>();
  const look = (one: unknown, level: number): void => {
    if (typeof one === "string") beside ||= heldKey(one) !== null;
    if (one === null || typeof one !== "object") return;
    if (level > LEVELS_READ) { beside = true; return; }
    if (Array.isArray(one)) { for (const inside of one) look(inside, level + 1); return; }
    const secret = secretsIn(one, nameOf);
    for (const [key, inside] of Object.entries(one)) {
      if (secret(key, inside)) { beside = true; named.add(String(inside).trim()); }
      beside ||= heldKey(nameOf(key)) !== null;
      look(inside, level + 1);
    }
  };
  look(value, 0);
  return { beside, named: [...named] };
}

/** The first 16 letters say which word a text may repeat; what it shares is compared up to 64, so a long text is read once. */
const [NAMED_START, NAMED_COMPARED] = [16, 64];

/** Every place a text repeats one of those words, also cut short. Another name stays only when what it shares is short
 * plain words up to a mark between words, and at most half of the shortest word that starts so. Anything else is hidden. */
export function namedPlaces(named: readonly string[]): (text: string) => Hidden[] {
  const starts = new Set<string>(), shortest = new Map<string, number>();
  for (const one of named) {
    const first = one.slice(0, NAMED_START);
    shortest.set(first, Math.min(one.length, shortest.get(first) ?? Infinity));
    for (let to = NAMED_START; to <= Math.min(NAMED_COMPARED, one.length); to += 1) starts.add(one.slice(0, to));
  }
  /** The longest start of a word that stands here. Every shorter one stands here too, so half of them are left out each time. */
  const sharedAt = (text: string, at: number): string => {
    let from = NAMED_START, to = Math.min(NAMED_COMPARED, text.length - at);
    while (from < to) {
      const middle = Math.ceil((from + to) / 2);
      if (starts.has(text.slice(at, at + middle))) from = middle; else to = middle - 1;
    }
    return text.slice(at, at + from);
  };
  const anotherName = (text: string, at: number): boolean => {
    const shared = sharedAt(text, at);
    return shared.length < NAMED_COMPARED && shared.length * 2 <= shortest.get(shared.slice(0, NAMED_START))!
      && /^(?:[a-z]{1,12}[-_./])+$/.test(shared) && /[a-z\d]/i.test(text.charAt(at + shared.length));
  };
  return text => {
    const places: Hidden[] = [], space = /\s|$/g;
    for (let at = 0; starts.size > 0 && at + NAMED_START <= text.length; at += 1) {
      if (!starts.has(text.slice(at, at + NAMED_START)) || anotherName(text, at)) continue;
      space.lastIndex = at;
      const end = space.exec(text)!.index;
      places.push({ start: at, end, shown: "[redacted: named-secret]" });
      at = end;
    }
    return places;
  };
}

/** Whether a name was cleaned, so it no longer says which file it meant. It is never used to find one. */
export const cleanedName = (name: string): boolean => name.includes("[redacted: ");

/**
 * Everything in a file an agent wrote, without the keys in it. Each text and each name is read by itself, and one word
 * also by the secret it is named for. Once anything in the file holds a key, long runs in its other texts go too: an
 * access key's other half has no shape of its own. The value itself when nothing does. `held`: what the file this came
 * from held. `known`: files that are shown anyway, such as those a change touches. Where one is named, by itself, a long
 * run in its name is no key.
 */
export function valueWithoutKeys(value: unknown, { held = NOTHING_HELD, known }: { held?: Held; known?: ReadonlySet<string> } = {}): unknown {
  const own = heldIn(value);
  if (!own.beside && !held.beside) return value;
  const again = namedPlaces([...new Set([...own.named, ...held.named])]);
  const words = (one: string, names = false): string => without(one, names && known?.has(one) === true ? keyPlaces(one) : keyPlaces(one, { beside: true, apart: again(one) }));
  const clean = (one: unknown, level: number, names: boolean): unknown => {
    if (typeof one === "string") return words(one, names);
    if (one === null || typeof one !== "object") return one;
    if (level > LEVELS_READ) return allRedacted("unreadable-text");
    if (Array.isArray(one)) return one.map(inside => clean(inside, level + 1, true));
    const secret = secretsIn(one);
    return Object.fromEntries(Object.entries(one).map(([key, inside]) => [words(key), secret(key, inside) ? "[redacted: named-secret]" : clean(inside, level + 1, POINTING.test(key))]));
  };
  return clean(value, 0, true);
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
