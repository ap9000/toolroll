/** Whether anything in a workflow is a secret, or could hide one, so a phone neither shows nor saves it.
 *
 * A setting may itself be JSON (a web request's body, a tool's arguments), written with any quoting, escapes and nesting.
 * So text that parses as JSON is read as the value it stands for, and names are compared by their letters alone. Text
 * that doesn't parse is read as loose words: "Authorization: …", "password = …". */
import { hasDisguisedText } from "./decision.js";
import { scanForSecrets } from "./evidence.js";

const NAMES = "authorization|cookie|apikey|password|accesstoken";
/** What can follow a name when a key is about the secret, not the secret. Any other ending counts as the secret. */
const ABOUT = "banner|changed|consent|count|enabled|expires|field|help|length|link|notice|page|policy|required|reset|rules|settings|status|strength|url";
const NAMED = new RegExp(`(?:${NAMES})`);
const SECRET = new RegExp(`(?:${NAMES})(?!s?(?:${ABOUT})+$)`);
/** A link with something in its query, fragment or sign-in, or a run of characters long enough to be a key. */
const CARRIES = /:\/\/\S*[?#@]|[?#&][\w.-]+=|[\w+=~-]{20,}/;
/** Whether a key names a secret, or is about one but its value could still be it ("password_reset_link": a link that signs in). */
function named(key: string, value: unknown): boolean {
  if (!NAMED.test(key)) return false;
  if (value === null || typeof value === "boolean" || typeof value === "number") return key !== "cookies" && SECRET.test(key);
  return SECRET.test(key) || typeof value !== "string" || CARRIES.test(value.normalize("NFKC"));
}
const ASSIGNED = new RegExp(`(?:${NAMES})[:=]`);
/** Letters and digits in one case and one form, with ":" and "=": quotes, spaces, punctuation, accents and invisible characters gone. */
const letters = (text: string) => text.normalize("NFKD").toLowerCase().replace(/\p{Default_Ignorable_Code_Point}|[^\p{L}\p{N}:=]/gu, "");
const unsafeWords = (text: string) => hasDisguisedText(text) || scanForSecrets(text).length > 0
  || /\{\{\s*secret\s*\./i.test(text) || ASSIGNED.test(letters(text));

/** Loose text as written, then with each layer of escapes undone. Text still changing after a few is refused. */
function unsafeText(text: string): boolean {
  for (let layer = 0; layer < 6; layer++) {
    if (unsafeWords(text)) return true;
    const plain = text.replace(/(?<!\\)\\+(?:u([0-9a-f]{4})|([bfnrt])|(["'/]))/gi, (_, code: string | undefined, space: string | undefined, mark: string) =>
      code ? String.fromCharCode(parseInt(code, 16)) : space ? "\n" : mark);
    if (plain === text) return false;
    text = plain;
  }
  return true;
}

/** Too deep or too large to read is unsafe too. */
export function unsafeOnPhone(value: unknown): boolean {
  let left = 50_000;
  const spend = (text: string) => (left -= text.length >> 6) < 0;
  const unsafe = (item: unknown, depth: number): boolean => {
    if (--left < 0 || depth > 40) return true;
    if (typeof item === "string") {
      if (spend(item) || unsafeText(item)) return true;
      if (!/^\s*[[{"]/.test(item)) return false;
      let decoded: unknown;
      try { decoded = JSON.parse(item); } catch { return false; }
      return unsafe(decoded, depth + 1);
    }
    if (item === null || typeof item !== "object") return false;
    if (Array.isArray(item)) return item.some(one => unsafe(one, depth + 1));
    return Object.entries(item).some(([key, one]) => spend(key) || named(letters(key), one) || unsafeText(key)
      || one !== null && typeof one !== "object" && !spend(String(one)) && unsafeText(key + ": " + String(one)) || unsafe(one, depth + 1));
  };
  // The whole as one text as well: nothing it catches is allowed for being read in pieces.
  return unsafe(value, 0) || unsafeWords(JSON.stringify(value) ?? "");
}
