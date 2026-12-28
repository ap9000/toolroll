import { allRedacted, heldInBrokenFile, heldKey, valueWithoutKeys } from "./secret-shapes.js";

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

/** Why a file isn't JSON. The words quote a piece of it, except when it holds a key. */
export function whyNotJson(raw: string, error: unknown): string {
  return heldInBrokenFile(raw) !== null ? "it can't be read, and it holds a key" : error instanceof Error ? error.message : String(error);
}

function parsedJson(raw: string): unknown {
  try {
    return JSON.parse(normalizeStructuredJson(raw).text);
  } catch (error) {
    throw new SyntaxError(whyNotJson(raw, error));
  }
}

/** A file's text as the last check reads it: with room between two texts, so the end of one and the start of the next
 * aren't one word. valueWithoutKeys has already read them together. */
const spaced = (json: string): string => json.replace(/",(?=")/g, '", ');

/**
 * Read what a build's agent handed in (its result, a question, a plan revision, a proof), with keys taken out of every
 * text in it: what follows shortens those texts, and then they are kept, shown, sent and committed. Equal texts stay
 * equal. Throws as JSON.parse does, and when a key still shows. `document` names a field that holds a whole document.
 */
export function parseAgentJson(raw: string, document: string | null = null): unknown {
  return agentValueWithoutKeys(parsedJson(raw), document);
}

/** The same for what an agent handed in, once it is read. */
export function agentValueWithoutKeys<T>(said: T, document: string | null = null): T {
  const clean = valueWithoutKeys(said, document);
  if (heldKey(spaced(JSON.stringify(clean))) !== null) throw new SyntaxError("it holds a key that can't be taken out");
  // Only texts change, each into another text.
  return clean as T;
}

/**
 * The same file as it is kept, or any other text of an agent's: its own bytes when neither they nor what they say hold a
 * key. One that can't be read as JSON goes whole.
 */
export function agentFileWithoutKeys(raw: string): string {
  let kept: string;
  try {
    const said = parsedJson(raw), clean = valueWithoutKeys(said);
    kept = clean === said && heldKey(spaced(raw)) === null ? raw : JSON.stringify(clean, null, 2);
  } catch (error) {
    if (error instanceof RangeError) return allRedacted("unreadable-text");
    const held = heldInBrokenFile(raw);
    return held === null ? raw : allRedacted(held);
  }
  const held = heldKey(spaced(kept));
  return held === null ? kept : allRedacted(held);
}
