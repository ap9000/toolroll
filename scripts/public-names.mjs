/** What may not reach the public repository: a real person's home folder, computer, worker or tailnet name. Read by
 * src/public-hygiene.test.ts for every tracked file and by ready-commit.mjs for what a push adds, its messages too. */

/** The account names a home path may use. Generic placeholders and fixture people, plus three real system accounts:
 * `runner` (GitHub's macOS runners), `linuxbrew` (Homebrew on Linux) and `toolroll` (the team-server service user the
 * docs create). Anything else under /Users, /home or C:\Users is someone's real folder. */
const PLACEHOLDER_ACCOUNTS = new Set([
  "a", "b", "o", "me", "you", "someone", "nobody", "example", "fixture", "private", "check", "owner", "operator",
  "alex", "sam", "rosa",
  "runner", "linuxbrew", "toolroll",
]);
/** Fixture tailnets: these suffixes are made up. */
const PLACEHOLDER_TAILNETS = new Set(["tail1234", "tail0000"]);

/** @type {{ name: string, pattern: RegExp, allowed?: (match: RegExpExecArray) => boolean }[]} */
const RULES = [
  { name: "home folder", pattern: /(?:\/(?:Users|home)\/|\b[A-Za-z]:\\{1,2}Users\\{1,2})([A-Za-z0-9._-]+)/g,
    allowed: match => PLACEHOLDER_ACCOUNTS.has(match[1]) },
  { name: "computer name", pattern: /\b[A-Za-z]+s-?(?:mac-?(?:book|studio|mini|pro)|imac)\b/gi },
  // macOS's own spelling of a computer name, as Settings shows it: a first name, 's, then the model.
  { name: "computer name", pattern: /\b[A-Za-z]+['’]s (?:MacBook|iMac|Mac (?:Studio|mini|Pro))\b/g },
  { name: "worker name", pattern: /\b[a-z0-9][a-z0-9-]*-localdomain\b/gi },
  { name: "tailnet name", pattern: /\b(tail[0-9a-f]{3,})\.ts\.net\b/gi, allowed: match => PLACEHOLDER_TAILNETS.has(match[1].toLowerCase()) },
];

/** @param {string} text @returns {string[]} */
export function namesIn(text) {
  return RULES.flatMap(rule => [...text.matchAll(rule.pattern)].filter(match => !(rule.allowed?.(match) ?? false)).map(match => `${rule.name}: ${match[0]}`));
}
