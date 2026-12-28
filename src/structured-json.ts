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

/**
 * Read what a build's agent handed in (its result, a question, a plan revision, a proof), with keys taken out of every
 * text in it: what follows shortens those texts, and then they are kept, shown, sent and committed. Throws as JSON.parse
 * does. `exact` names fields compared word for word with Toolroll's own records, which stay as written.
 */
export function parseAgentJson(raw: string, exact: readonly string[] = []): unknown {
  return JSON.parse(normalizeStructuredJson(raw).text, (key, value: unknown) => typeof value === "string" && !exact.includes(key) ? withoutKeys(value) : value);
}

/** The same file as it is kept: its own bytes when no key is in it. One that can't be read as JSON goes whole. */
export function agentFileWithoutKeys(raw: string): string {
  if (withoutKeys(raw) === raw) return raw;
  try { return JSON.stringify(parseAgentJson(raw), null, 2); } catch { return withoutKeys(raw); }
}
