import { isDeepStrictEqual } from "node:util";
import { withoutKeys } from "./secret-shapes.js";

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

/** A whole document loses the lines with a key, not everything: unless the key itself, or its other half, may run on. */
function documentWithoutKeys(text: string): string {
  const all = withoutKeys(text), lines = text.replace(/^([ \t]*(?:[-*]|\d+[.)])[ \t]+)?(.*)$/gm, (_line, bullet: string | undefined, words: string) => (bullet ?? "") + withoutKeys(words));
  if (all === text || /private-key/.test(all)) return all;
  return withoutKeys(lines) !== lines || (lines.match(/[A-Za-z0-9/+=]{40,}/g) ?? []).some(one => /\d/.test(one)) ? all : lines;
}

/** Every text and every property name, without the keys in it. */
function cleaned(value: unknown, document: string | null = null): unknown {
  if (typeof value === "string") return withoutKeys(value);
  if (Array.isArray(value)) return value.map(one => cleaned(one));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [withoutKeys(key), key === document && typeof one === "string" ? documentWithoutKeys(one) : cleaned(one)]));
}

/** As JSON.parse, but what it throws never quotes a file that holds a key. */
function parsedJson(raw: string): unknown {
  try {
    return JSON.parse(normalizeStructuredJson(raw).text);
  } catch (error) {
    throw withoutKeys(raw) === raw ? error : new SyntaxError("it can't be read, and it holds a key");
  }
}

/**
 * Read what a build's agent handed in (its result, a question, a plan revision, a proof), with keys taken out of every
 * text in it: what follows shortens those texts, and then they are kept, shown, sent and committed. Equal texts stay
 * equal. Throws as JSON.parse does. `document` names a field that holds a whole document.
 */
export function parseAgentJson(raw: string, document: string | null = null): unknown {
  return cleaned(parsedJson(raw), document);
}

/** The same file as it is kept: its own bytes when neither they nor the texts they say hold a key. One that can't be
 * read as JSON goes whole. */
export function agentFileWithoutKeys(raw: string): string {
  try {
    const said = parsedJson(raw), clean = cleaned(said);
    return withoutKeys(raw) === raw && isDeepStrictEqual(said, clean) ? raw : JSON.stringify(clean, null, 2);
  } catch {
    return withoutKeys(raw);
  }
}
