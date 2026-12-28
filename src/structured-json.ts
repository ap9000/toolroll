import { allRedacted, type Held, heldIn, heldInBrokenFile, heldKey, heldTogether, NOTHING_HELD, tokenIn, valueWithoutKeys } from "./secret-shapes.js";

/** Syntax-only wrappers shared by strict agent payload parsers. */
type StructuredNormalization = {
  text: string;
  changed: boolean;
  changes: readonly ("bom" | "whitespace" | "json-fence" | "json-string")[];
};

/** Strip only unambiguous, whole-payload wrappers. */
export function normalizeStructuredJson(raw: string): StructuredNormalization {
  let text = raw;
  const changes: ("bom" | "whitespace" | "json-fence" | "json-string")[] = [];
  if (text.startsWith("\uFEFF")) {
    text = text.slice(1);
    changes.push("bom");
  }

  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  // A pair of complete fenced blocks also matches the outer anchors above
  // (the first opener and final closer). Never collapse that ambiguous
  // payload into one: the strict phase parser should reject it and ask the
  // author to emit one response. A fence marker inside JSON source cannot
  // occur on its own line without making that JSON invalid, so this is a
  // conservative false-negative rather than a semantic rewrite.
  if (fenced !== null && !(fenced[1] ?? "").includes("```")) {
    text = fenced[1] ?? "";
    changes.push("json-fence");
  } else {
    if (trimmed !== text) changes.push("whitespace");
    text = trimmed;
  }

  // Some harness/model pairs double-encode the complete JSON reply as one
  // JSON string. Unwrap exactly one layer only when the decoded value is a
  // string containing one object/array-shaped payload. No brace searching.
  try {
    const once = JSON.parse(text) as unknown;
    if (typeof once === "string") {
      const candidate = once.trim();
      // Shape alone is not enough: `"{not json}"` is content, not an
      // unambiguous transport wrapper. Verify the decoded layer is itself a
      // complete JSON object or array before removing the one string layer.
      let decoded: unknown;
      try {
        decoded = JSON.parse(candidate) as unknown;
      } catch {
        decoded = null;
      }
      if (decoded !== null && typeof decoded === "object") {
        text = candidate;
        changes.push("json-string");
      }
    }
  } catch {
    // The phase parser owns the useful error; normalization never guesses.
  }

  return { text, changed: changes.length > 0, changes };
}

/** Why a file isn't JSON. The words quote a piece of it, except when it may hold a key. */
export function whyNotJson(raw: string, error: unknown, held: Held = NOTHING_HELD): string {
  return held.beside || heldInBrokenFile(raw) !== null ? "it can't be read, and it may hold a key" : error instanceof Error ? error.message : String(error);
}

/** What an agent's file says, word for word. */
export function parsedJson(raw: string, held?: Held): unknown {
  try {
    return JSON.parse(normalizeStructuredJson(raw).text);
  } catch (error) {
    throw new SyntaxError(whyNotJson(raw, error, held));
  }
}

/**
 * What a file held, judged once from all of it, before any part is taken out or written again. Whoever hands such a part
 * on hands this on with it, since the part alone can't say it. All of it counts: reading JSON drops a part that is written twice, and what stands around
 * the JSON. Every property gets a number after its name, so none takes another's place.
 */
export function heldInFile(raw: string): Held {
  const { text } = normalizeStructuredJson(raw);
  let count = 0, all: Held;
  try {
    const every: unknown = JSON.parse(text.replace(/"([^"\\]*(?:\\[^][^"\\]*)*)"(\s*:)?/g, (whole, name: string, colon?: string) => colon === undefined ? whole : `"${name}\\u0000${count++}"${colon}`));
    all = heldIn(every, key => key.replace(/\u0000\d+$/, ""));
  } catch {
    all = { beside: heldInBrokenFile(raw) !== null, named: [] };
  }
  return all.beside || text === raw || text.length === raw.trim().length || heldKey(raw) === null ? all : { ...all, beside: true };
}

/**
 * One answer of an agent as it is read, and what every version of it held: this text, what it was taken out of or written
 * again from, and each version that was sent back before it. The readers below and the parsers take one, so a part or a
 * corrected version is never cleaned by itself alone. A bare text is an answer with nothing before it.
 */
export type Answer = { text: string; held: Held };
export const answerOf = (text: string, before: Held = NOTHING_HELD): Answer => ({ text, held: heldTogether(before, heldInFile(text)) });
export const asAnswer = (said: string | Answer): Answer => typeof said === "string" ? answerOf(said) : said;

/**
 * Read what a build's agent handed in (its result, a question, a plan revision, a proof), with keys taken out of every
 * text in it: what follows shortens those texts, and then they are kept, shown, sent and committed. Equal texts stay
 * equal. Throws as JSON.parse does.
 */
export function parseAgentJson(said: string | Answer): unknown {
  const { text, held } = asAnswer(said);
  return agentValueWithoutKeys(parsedJson(text, held), { held });
}

/** The same for what an agent handed in, once it is read, and for what quotes it. */
export function agentValueWithoutKeys<T>(said: T, from: { held?: Held; known?: ReadonlySet<string> } = {}): T {
  const clean = valueWithoutKeys(said, from);
  if (tokenIn(JSON.stringify(clean)) !== null) throw new SyntaxError("it holds a key that can't be taken out");
  // Only texts change, each into another text.
  return clean as T;
}

/** A file's JSON written again just as it reads, over lines when the file is. */
const written = (raw: string, said: unknown): string => JSON.stringify(said, null, raw.includes("\n") ? 2 : 0);
/** Whether writing a file again leaves each of its lines where it was. */
export function keepsItsLines(raw: string): boolean {
  try { return written(raw, parsedJson(raw)) === raw.trimEnd(); } catch { return false; }
}

/**
 * The same file as it is kept, or any other text of an agent's, and whether a key was hidden in it. JSON is written again
 * from what was read, since its bytes may say more: a property written twice, for one. A text that can't be read as JSON
 * stays as it is, or goes whole when it holds a key.
 */
export function agentFileWithoutKeys(said: string | Answer): { text: string; hidden: boolean } {
  const { text: raw, held: known } = asAnswer(said);
  const all = (name: string) => ({ text: allRedacted(name), hidden: true });
  let value: unknown;
  try {
    value = parsedJson(raw);
  } catch {
    const held = heldInBrokenFile(raw);
    if (held !== null) return all(held);
    const text = String(valueWithoutKeys(raw, { held: known }));
    return { text, hidden: text !== raw };
  }
  try {
    const clean = valueWithoutKeys(value, { held: known }), text = written(raw, clean), held = tokenIn(text);
    return held === null ? { text, hidden: clean !== value } : all(held);
  } catch {
    // Too deep to write.
    return all("unreadable-text");
  }
}
