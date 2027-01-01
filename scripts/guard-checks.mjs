#!/usr/bin/env node
/** Advisory source guards. Run the BASE revision's copy, never import candidate code.
 * node scripts/guard-checks.mjs check --root <checkout> --base <full sha> --head <full sha>
 * --all inventories HEAD without failing (no base/head required). Comparative rules need --base to show changes.
 * Matching is lexical, not a type checker: comments and literal text aren't executable code.
 */
import { randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { objectsOf, readGit } from "./deploy-git.mjs";
import { parseChanges, parseTrailers, globMatches, TRAILERS_MAX } from "./gate-changes.mjs";

export const LINE_MAX = 4096;
export const FIXES = Object.freeze({
  1: "remove the leftover short-circuit or focused test; restore the real condition and run every test",
  2: "wait on a fact (state, event, file), never a fixed sleep — see AGENTS.md flaky-test rule",
  3: "wait on a fact (state, event, file), never a fixed sleep — see AGENTS.md flaky-test rule; fix the wait instead of raising its timeout",
  4: "pass the value explicitly or use a per-test env map; parallel Rust tests share the environment",
  5: "compare in the platform's own mode_t (u16 on macOS, u32 on Linux)",
  6: "lower the ceiling or disclose the increase with a Gate-change: <file> — <reason> trailer in the commit's final trailer block; disclosure is not approval",
  8: "print values through gate-changes.mjs printed() (the existing stop-commands wrapper) so untrusted text cannot become workflow commands",
  9: "renumber the new schema migration to the next free version — see AGENTS.md Database migrations",
  10: "name the behaviour under test, not a version or review finding; add one case to the rule's table test — see docs/TESTING.md Unit tests",
  11: "assert what the page shows or does, not mock calls — see docs/TESTING.md implementation checks",
  12: "move synchronous subprocess or git I/O out of the SQLite write transaction (BEGIN IMMEDIATE, transact, savepoint): run it before the transaction begins, so the write lock isn't held across it",
  13: "keep screenshots and other check evidence out of the branch: put them in the run's evidence/ folder (ignored by git) and share them from there; product images belong under docs/media/, test/fixtures/ or an app's assets",
  14: "remove the product analytics SDK or foreign CLI identity hash; use provider status only for local execution",
});
// Check dependency declarations and production imports without executing candidate code.
// Matching the module specifier keeps e.g. the optional PostHog MCP URL out of this rule.
const dependencyFile = path => /(?:^|\/)(?:package(?:-lock)?\.json|Cargo\.toml|Package\.(?:swift|resolved)|project\.pbxproj)$/.test(path);
const privacySource = path => dependencyFile(path) || /\.(?:[cm]?[jt]sx?|swift|rs)$/.test(path);
const analytics = /^(?:@(?:posthog|segment|amplitude|mixpanel)\/|(?:posthog(?:swift)?|mixpanel(?:swift)?|amplitude(?:swift)?|segment(?:-analytics)?|analytics-node)(?:$|[-./_]))/i;
const authFile = /(?:^|[\\/])(?:\.claude\.json|\.?credentials\.json|auth\.json|oauth_creds\.json|google_accounts\.json)$/i;
const hasher = /^(?:createHash|createHmac|hash|hashSync|sha(?:1|256|512)|digest|fingerprint|hashIdentity|hashIdentifier)$/i;

function checkPrivacy(path, tokens, changed, emit) {
  if (!privacySource(path)) return;
  const manifest = dependencyFile(path);
  let foreign, hash;
  for (const [at, token] of tokens.entries()) {
    const prev = tokens[at - 1]?.value;
    if (token.kind === "string") {
      const name = token.value.slice(1, -1);
      const specifier = manifest ? name.split(/node_modules\/|github\.com\/|^npm:/i).at(-1) : name;
      const imported = prev === "from" || prev === "import" ||
        (prev === "(" && ["import", "require", "resolve"].includes(tokens[at - 2]?.value));
      if ((manifest || imported) && analytics.test(specifier)) emit(14, token.line);
      if (authFile.test(name) && (!foreign || changed(token.line))) foreign = token.line;
    } else {
      if ((prev === "import" || prev === "use" || manifest) && analytics.test(token.value)) emit(14, token.line);
      if (hasher.test(token.value) && ["(", ".", "::"].includes(tokens[at + 1]?.value) && (!hash || changed(token.line))) hash = token.line;
    }
  }
  // Include unchanged sources when a hash is added later (and vice versa).
  if (!manifest && foreign && hash) emit(14, changed(hash) ? hash : foreign);
}

const sourcePath = path => ["src/", "scripts/", "test/", "tui/"].some(prefix => path.startsWith(prefix));
const shellPath = path => path.endsWith(".sh") || path.endsWith(".bash") || path.endsWith(".zsh") || path.startsWith(".github/workflows/");
const rustTestsPath = path => path.startsWith("tui/") && path.split("/").includes("tests");
const testPath = path => path.endsWith(".test.ts") || rustTestsPath(path);
const jsTestPath = path => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
const browserTestPath = path => path.startsWith("src/browser/") && jsTestPath(path);
/** Journey scripts and the end-to-end contract suite; test/e2e/*.test.ts already fall under rule 2 for sleep/setTimeout. */
const journeyPath = path => path.startsWith("test/e2e/") || path === "scripts/e2e-kit.mjs"
  || (path.startsWith("scripts/") && /\.[cm]?js$/.test(path) && (/(?:^|\/)[^/]*(?:e2e|journey)[^/]*\.[cm]?js$/.test(path)
    || path.startsWith("scripts/settings-journey/") || path.startsWith("scripts/flows/")));
const migrationTestPath = path => /(?:^|\/)(?:migration-[^/]*|[^/]*-schema|[^/]*migrations?|store-baseline)[^/]*\.test\.[cm]?[jt]sx?$/.test(path);
const MOCK_CALLS = new Set(["toHaveBeenCalled", "toHaveBeenCalledWith", "toHaveBeenCalledTimes", "toHaveBeenCalledOnce",
  "toHaveBeenLastCalledWith", "toHaveBeenNthCalledWith"]);
export const reviewBaselinePath = "scripts/review-baseline.json";
const ceilingPath = path => path === reviewBaselinePath || path === "test/click-path-ceilings.json" || (path.startsWith("test/perf/") && !path.slice(10).includes("/") && path.endsWith("ceilings.json"));
const ciPath = path => path === "scripts/gate-changes.mjs" || (path.startsWith("scripts/ci-") && path.endsWith(".mjs"));
const wordStart = c => c !== undefined && /[A-Za-z_$]/.test(c);
const word = c => c !== undefined && /[A-Za-z0-9_$]/.test(c);

/** Only run: scalar contents are shell, not a workflow's YAML conditions or metadata. */
function workflowShellLines(lines) {
  const out = new Set();
  let blockIndent = -1;
  lines.forEach((raw, at) => {
    if (Buffer.byteLength(raw) > LINE_MAX) return;
    const trimmed = raw.trimStart(), indent = raw.length - trimmed.length;
    if (trimmed === "") return;
    if (blockIndent >= 0 && indent > blockIndent) { out.add(at + 1); return; }
    blockIndent = -1;
    const field = trimmed.startsWith("- ") ? trimmed.slice(2) : trimmed;
    if (!field.startsWith("run:")) return;
    const value = field.slice(4).trim();
    if (value.startsWith("|") || value.startsWith(">")) blockIndent = indent + (trimmed.startsWith("- ") ? 2 : 0);
    else out.add(at + 1);
  });
  return out;
}

/** One forward pass, bounded lines before matching. No regex searches with ambiguous repetitions.
 * Strings retain their spelling for test identities, but never match executable rules. */
export function lex(text, rust = false) {
  const lines = text.split("\n"), oversized = [];
  const safe = lines.map((line, at) => {
    if (Buffer.byteLength(line, "utf8") <= LINE_MAX) return line;
    oversized.push(at + 1);
    return "";
  }).join("\n");
  const tokens = [], comments = new Map();
  let i = 0, line = 1, braces = 0;
  const interpolations = [];
  const push = (value, kind = "code", at = line) => tokens.push({ value, kind, line: at });
  const templateChunk = opening => {
    const start = i, at = line;
    if (opening) i++;
    while (i < safe.length) {
      const one = safe[i++];
      if (one === "\n") line++;
      if (one === "\\") { if (safe[i] === "\n") line++; i++; }
      else if (one === "`") break;
      else if (one === "$" && safe[i] === "{") {
        i++;
        push(safe.slice(start, i), "string", at);
        push("{", "code", line);
        interpolations.push(++braces);
        return;
      }
    }
    push(safe.slice(start, i), "string", at);
  };
  while (i < safe.length) {
    const c = safe[i], next = safe[i + 1];
    if (c === "\n") { line++; i++; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && next === "/") {
      const start = i;
      while (i < safe.length && safe[i] !== "\n") i++;
      comments.set(line, safe.slice(start, i));
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < safe.length && !(safe[i] === "*" && safe[i + 1] === "/")) { if (safe[i++] === "\n") line++; }
      i += 2; continue;
    }
    if (!rust && c === "}") {
      if (interpolations.at(-1) === braces) {
        push("}"); i++; braces--; interpolations.pop(); templateChunk(false); continue;
      }
    }
    if (!rust && c === "`") { templateChunk(true); continue; }
    // Rust lifetimes ('a) are identifiers; a closing quote still makes 'word' a JS string.
    let lifetimeEnd = i + 1;
    if (rust && c === "'" && wordStart(next)) while (word(safe[lifetimeEnd])) lifetimeEnd++;
    if (rust && c === "r" && (next === "#" || next === '"')) {
      let quote = i + 1;
      while (safe[quote] === "#") quote++;
      if (safe[quote] === '"') {
        const start = i, at = line, delimiter = '"' + "#".repeat(quote - i - 1);
        const close = safe.indexOf(delimiter, quote + 1);
        i = close < 0 ? safe.length : close + delimiter.length;
        const literal = safe.slice(start, i);
        for (const one of literal) if (one === "\n") line++;
        push(literal, "string", at); continue;
      }
    }
    if ((c === "'" && !(rust && wordStart(next) && safe[lifetimeEnd] !== "'")) || c === '"') {
      const start = i++, at = line;
      while (i < safe.length) {
        const one = safe[i++];
        if (one === "\n") line++;
        if (one === "\\") { if (safe[i] === "\n") line++; i++; }
        else if (one === c) break;
      }
      push(safe.slice(start, i), "string", at); continue;
    }
    // JS regex literals can contain quotes and braces. Skip them without interpreting the pattern.
    if (!rust && c === "/" && (!tokens.length || ["=", "(", ",", ":", "return", "=>", "!", "[", "&&", "||", "?"].includes(tokens.at(-1).value))) {
      const start = i++, at = line;
      let characterClass = false;
      while (i < safe.length && safe[i] !== "\n") {
        const one = safe[i++];
        if (one === "\\") i++;
        else if (one === "[") characterClass = true;
        else if (one === "]") characterClass = false;
        else if (one === "/" && !characterClass) break;
      }
      while (word(safe[i])) i++;
      push(safe.slice(start, i), "string", at); continue;
    }
    if (/[0-9]/.test(c)) {
      const start = i++;
      while (word(safe[i])) i++;
      if (safe[i] === "." && /[0-9]/.test(safe[i + 1] ?? "")) { i++; while (word(safe[i])) i++; }
      if (["e", "E"].includes(safe[i - 1]) && ["+", "-"].includes(safe[i])) { i++; while (word(safe[i])) i++; }
      push(safe.slice(start, i)); continue;
    }
    if (wordStart(c)) {
      const start = i++;
      while (word(safe[i])) i++;
      push(safe.slice(start, i)); continue;
    }
    const pair = safe.slice(i, i + 2);
    if (["||", "&&", "=>", "::"].includes(pair)) { push(pair); i += 2; }
    else {
      if (c === "{") braces++;
      else if (c === "}") braces = Math.max(0, braces - 1);
      push(c); i++;
    }
  }
  return { tokens, oversized, lines, comments };
}

const isCode = token => token?.kind === "code";
function sequence(tokens, at, values) {
  return values.every((value, offset) => isCode(tokens[at + offset]) && tokens[at + offset].value === value);
}

/** Balanced delimiter mates, computed once. Used for multiline calls, test scopes and function declarations. */
function mates(tokens) {
  const out = new Map(), stack = [], closes = { ")": "(", "]": "[", "}": "{" };
  tokens.forEach((token, at) => {
    if (!isCode(token)) return;
    if (["(", "[", "{"].includes(token.value)) stack.push(at);
    else if (Object.hasOwn(closes, token.value)) {
      const start = stack.pop();
      if (start !== undefined && tokens[start].value === closes[token.value]) { out.set(start, at); out.set(at, start); }
    }
  });
  return out;
}

/** Numeric test configuration and third test/it argument, keyed by property or exact test title.
 * Only literal numbers count; expressions aren't interpreted or executed. */
function timeouts(tokens, pairs) {
  const out = new Map();
  const add = (key, token) => {
    if (token && isCode(token) && /^[0-9]/.test(token.value) && Number.isFinite(Number(token.value.replaceAll("_", "")))) {
      const list = out.get(key) ?? [];
      list.push({ number: Number(token.value.replaceAll("_", "")), line: token.line }); out.set(key, list);
    }
  };
  tokens.forEach((token, at) => {
    const key = token.kind === "string" ? token.value.slice(1, -1) : token.value;
    if (["testTimeout", "hookTimeout"].includes(key) && tokens[at + 1]?.value === ":") add(key, tokens[at + 2]);
    if (!isCode(token) || !["test", "it"].includes(token.value) || tokens[at + 1]?.value !== "(") return;
    const end = pairs.get(at + 1);
    if (end === undefined) return;
    let arg = 0;
    for (let j = at + 2; j < end; j++) {
      if (!isCode(tokens[j])) continue;
      if (["(", "[", "{"].includes(tokens[j].value) && pairs.has(j)) { j = pairs.get(j); continue; }
      if (tokens[j].value === "," && ++arg === 2 && (j + 2 === end || (j + 3 === end && tokens[j + 2].value === ","))) {
        const title = tokens[at + 2];
        add(`test:${title?.kind === "string" ? title.value.slice(1, -1) : title?.value}`, tokens[j + 1]);
      }
    }
  });
  return out;
}

/** Rust unit test modules and #[test]/#[tokio::test] bodies, including cfg(test) attributes. */
function rustTestRanges(tokens, pairs) {
  const ranges = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!sequence(tokens, i, ["#", "["])) continue;
    const end = pairs.get(i + 1);
    if (end === undefined) continue;
    const attr = tokens.slice(i + 2, end).map(t => t.value);
    if (!attr.includes("test")) continue;
    let j = end + 1;
    while (j < tokens.length && tokens[j].value !== "{" && tokens[j].value !== ";") j++;
    const close = pairs.get(j);
    if (close !== undefined) ranges.push([j, close]);
    i = end;
  }
  return ranges;
}

const jsPath = path => /\.(?:[cm]?[jt]sx?)$/.test(path);
/** Diff hunks only provide line membership; source comes from git blobs, so +++ inside a hunk is ordinary text. */
export function addedLines(diff) {
  const added = new Set();
  let line = 0, hunk = false;
  for (const raw of diff.split("\n")) {
    if (Buffer.byteLength(raw) > LINE_MAX + 1) { if (hunk && raw[0] === "+") added.add(line++); else if (hunk && raw[0] === " ") line++; continue; }
    if (raw.startsWith("@@ ")) {
      const plus = raw.indexOf("+");
      const digits = raw.slice(plus + 1).split(/[ ,]/, 1)[0];
      line = Number(digits); hunk = true; continue;
    }
    if (!hunk) continue;
    if (raw[0] === "+") added.add(line++);
    else if (raw[0] === " ") line++;
  }
  return added;
}

function raisedNumbers(before, after, countNew = false) {
  const raised = [], stack = [[before, after, "$"]];
  while (stack.length) {
    const [old, next, key] = stack.pop();
    if (typeof old === "number" && typeof next === "number" && next > old) raised.push(key);
    else if (old && next && typeof old === "object" && typeof next === "object") {
      for (const field of Object.keys(next)) {
        const known = Object.hasOwn(old, field);
        if (!known && !countNew) continue;
        const initial = typeof next[field] === "number" ? 0 : {};
        stack.push([known ? old[field] : initial, next[field], `${key}.${field}`]);
      }
    }
  }
  return raised;
}

function disclosures(messages) {
  const trailers = [];
  for (const message of messages) {
    if (message.split("\n").some(line => Buffer.byteLength(line) > LINE_MAX)) continue;
    for (const trailer of parseTrailers(message).trailers) if (trailers.length < TRAILERS_MAX) trailers.push(trailer);
  }
  return trailers;
}

function ceilingProblem(path, before, after, trailers) {
  try {
    const review = path === reviewBaselinePath;
    const old = review && !before ? {} : JSON.parse(before);
    const raises = raisedNumbers(old, JSON.parse(after), review);
    if (raises.length && !trailers.some(one => globMatches(one.pattern, path))) {
      const detail = review && raises.length > 1 ? `${raises[0]} and ${raises.length - 1} more` : raises.join(", ");
      return `${FIXES[6]} (${detail})`;
    }
    return null;
  } catch { return `${FIXES[6]}; repair the ceiling JSON so its numeric changes can be compared`; }
}

export function reviewBaselineProblem(before, after, messages) {
  return ceilingProblem(reviewBaselinePath, before, after, disclosures(messages));
}

const EXPR_CONTINUATION = new Set(["+", "-", "*", "/", "%", "&", "|", "^", "&&", "||", "?", ":", ".", "(", "["]);

/**
 * Lexical read of top-level `export const SCHEMA_VERSION = <int>`.
 * Returns `{ version, line }` or null when absent, non-literal, or ambiguous.
 * If SCHEMA_VERSION stops being a plain integer literal, this returns null so
 * rule 9 stays silent rather than guessing.
 */
function schemaVersionFromTokens(tokens) {
  const matches = [];
  let depth = 0;
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (!isCode(token)) continue;
    if (token.value === "{") { depth++; continue; }
    if (token.value === "}") { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    if (!sequence(tokens, at, ["export", "const", "SCHEMA_VERSION"])) continue;
    const eq = tokens[at + 3], val = tokens[at + 4], next = tokens[at + 5];
    let parsed = null;
    if (isCode(eq) && eq.value === "=" && isCode(val) && /^[0-9]+$/.test(val.value)) {
      const version = Number(val.value);
      const continues = isCode(next) && (
        EXPR_CONTINUATION.has(next.value) ||
        (next.line === val.line && next.value !== ";" && next.value !== ",")
      );
      if (!continues && Number.isSafeInteger(version) && version > 0) {
        parsed = { version, line: val.line };
      }
    }
    matches.push(parsed);
  }
  return matches.length === 1 ? matches[0] : null;
}

/** Lexical read of `export const SCHEMA_VERSION = <int>` with its line number, or null when absent or ambiguous. */
export function schemaVersionLocation(text) {
  if (typeof text !== "string" || text === "") return null;
  return schemaVersionFromTokens(lex(text, false).tokens);
}

/** Lexical read of `export const SCHEMA_VERSION = <int>`, or null when absent or ambiguous. */
export function schemaVersionOf(text) {
  return schemaVersionLocation(text)?.version ?? null;
}

/**
 * Lexical read of top-level `import { ..., V<N>_STEPS [as ...] } from "..."` specifiers.
 * Returns `{ version, module, line }[]`. Comments, strings, type-only imports, and nested
 * blocks are skipped; unreadable syntax returns an empty list so rule 9 stays silent.
 */
function migrationRegistrationsFromTokens(tokens, pairs = mates(tokens)) {
  const out = [];
  let depth = 0;
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (!isCode(token)) continue;
    if (token.value === "{") { depth++; continue; }
    if (token.value === "}") { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || token.value !== "import") continue;
    if (isCode(tokens[at - 1]) && tokens[at - 1].value === ".") continue;
    let j = at + 1;
    // Skip `import type { ... }` declarations: they carry no runtime migration steps.
    if (isCode(tokens[j]) && tokens[j].value === "type" && isCode(tokens[j + 1]) && tokens[j + 1].value === "{") {
      const close = pairs.get(j + 1);
      if (close === undefined) return [];
      at = close;
      continue;
    }
    // Optional default binding before named specifiers: `import def, { ... } from "..."`.
    if (isCode(tokens[j]) && wordStart(tokens[j].value[0]) && isCode(tokens[j + 1]) && tokens[j + 1].value === ",") {
      j += 2;
    }
    if (!isCode(tokens[j]) || tokens[j].value !== "{") continue;
    const close = pairs.get(j);
    if (close === undefined) return [];
    const fromKw = tokens[close + 1], fromMod = tokens[close + 2];
    if (!isCode(fromKw) || fromKw.value !== "from" || fromMod?.kind !== "string" || fromMod.value.length < 2) {
      at = close;
      continue;
    }
    const quote = fromMod.value[0];
    if ((quote !== '"' && quote !== "'") || fromMod.value.at(-1) !== quote) {
      at = close + 2;
      continue;
    }
    const modulePath = fromMod.value.slice(1, -1);
    if (modulePath === "") {
      at = close + 2;
      continue;
    }
    const groups = [];
    let current = [];
    for (let k = j + 1; k < close; k++) {
      if (isCode(tokens[k]) && tokens[k].value === ",") {
        groups.push(current);
        current = [];
      } else {
        current.push(tokens[k]);
      }
    }
    if (current.length > 0) groups.push(current);
    for (const group of groups) {
      if (group.length === 0) return [];
      // Inline type-only specifier: `type Name` or `type Name as Alias` (not `type as Alias`).
      if (isCode(group[0]) && group[0].value === "type" && group.length >= 2 && !(isCode(group[1]) && group[1].value === "as")) {
        continue;
      }
      let exported = null;
      if (group.length === 1 && isCode(group[0]) && wordStart(group[0].value[0])) {
        exported = group[0];
      } else if (group.length === 3 && isCode(group[0]) && wordStart(group[0].value[0])
        && isCode(group[1]) && group[1].value === "as" && isCode(group[2]) && wordStart(group[2].value[0])) {
        exported = group[0];
      } else if (group.length === 3 && group[0].kind === "string"
        && isCode(group[1]) && group[1].value === "as" && isCode(group[2]) && wordStart(group[2].value[0])) {
        continue;
      } else {
        return [];
      }
      const match = /^V([0-9]+)_STEPS$/.exec(exported.value);
      if (!match) continue;
      const version = Number(match[1]);
      if (!Number.isSafeInteger(version) || version <= 0 || String(version) !== match[1]) continue;
      out.push({ version, module: modulePath, line: exported.line });
    }
    at = close + 2;
  }
  return out;
}

/** Lexical read of top-level `import { ..., V<N>_STEPS } from "..."` migration registrations. */
export function migrationRegistrations(text) {
  if (typeof text !== "string" || text === "") return [];
  const tokens = lex(text, false).tokens;
  return migrationRegistrationsFromTokens(tokens, mates(tokens));
}

const STEP_EXPRESSION = "\0expr:";

/**
 * Lexical read of top-level `export const V<N>_STEPS = ...` step arrays.
 * Recognizes `Object.freeze([...])`, `Object.freeze([... ] as const)`, `[...] as const`, and `[...]`.
 * A single- or double-quoted string element yields its content; any other element (a constant,
 * `...SPREAD`, member access, call or template) yields an opaque STEP_EXPRESSION-prefixed key of
 * its source tokens. Opaque keys match by source text only, so changing the value of an existing
 * constant without touching the array is not seen. A malformed array skips that definition; any
 * other right-hand-side shape returns `[]` so rule 9 stays silent rather than guessing.
 */
function migrationStepDefinitionsFromTokens(tokens, pairs = mates(tokens)) {
  const out = [];
  let depth = 0;
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (!isCode(token)) continue;
    if (token.value === "{") { depth++; continue; }
    if (token.value === "}") { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0 || !sequence(tokens, at, ["export", "const"])) continue;
    const name = tokens[at + 2];
    if (!isCode(name)) continue;
    const match = /^V([0-9]+)_STEPS$/.exec(name.value);
    if (!match) continue;
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version) || version <= 0 || String(version) !== match[1]) continue;
    let eq = at + 3;
    // Allow an optional TypeScript type annotation before `=`, skipping balanced delimiters.
    if (isCode(tokens[eq]) && tokens[eq].value === ":") {
      eq++;
      while (eq < tokens.length) {
        const cur = tokens[eq];
        if (isCode(cur) && cur.value === "=") break;
        if (isCode(cur) && (cur.value === ";" || ["export", "const", "let", "var", "function"].includes(cur.value))) return [];
        if (isCode(cur) && ["(", "[", "{"].includes(cur.value)) {
          const close = pairs.get(eq);
          if (close === undefined) return [];
          eq = close + 1;
          continue;
        }
        eq++;
      }
    }
    if (!isCode(tokens[eq]) || tokens[eq].value !== "=") return [];
    const rhs = eq + 1;
    let arrStart = -1, arrEnd = -1, exprEnd = -1;
    if (sequence(tokens, rhs, ["Object", ".", "freeze", "("])) {
      const closeParen = pairs.get(rhs + 3);
      if (closeParen === undefined) return [];
      arrStart = rhs + 4;
      if (!isCode(tokens[arrStart]) || tokens[arrStart].value !== "[") return [];
      arrEnd = pairs.get(arrStart);
      if (arrEnd === undefined || arrEnd >= closeParen) return [];
      let tail = arrEnd + 1;
      if (sequence(tokens, tail, ["as", "const"])) tail += 2;
      if (isCode(tokens[tail]) && tokens[tail].value === ",") tail++;
      if (tail !== closeParen) return [];
      exprEnd = closeParen + 1;
    } else if (isCode(tokens[rhs]) && tokens[rhs].value === "[") {
      arrStart = rhs;
      arrEnd = pairs.get(arrStart);
      if (arrEnd === undefined) return [];
      exprEnd = arrEnd + 1;
    } else {
      return [];
    }
    if (sequence(tokens, exprEnd, ["as", "const"])) exprEnd += 2;
    const next = tokens[exprEnd];
    const prevLine = tokens[exprEnd - 1].line;
    const continues = isCode(next) && (
      EXPR_CONTINUATION.has(next.value) ||
      (next.line === prevLine && next.value !== ";" && next.value !== ",")
    );
    if (continues) return [];
    // Split the array into top-level elements, skipping balanced nested delimiters. A quoted
    // string element keys by its content; any other element (identifier, spread, member access,
    // call, template) keys by its source tokens behind STEP_EXPRESSION, so a branch adding a
    // non-literal step is still compared with the before and main versions instead of the whole
    // definition being dropped. Holes or unbalanced delimiters skip only this definition.
    const steps = [];
    const stepLines = [];
    let wellFormed = true;
    for (let k = arrStart + 1; k < arrEnd;) {
      const parts = [];
      while (k < arrEnd && !(isCode(tokens[k]) && tokens[k].value === ",")) {
        const item = tokens[k];
        if (isCode(item) && ["(", "[", "{"].includes(item.value)) {
          const close = pairs.get(k);
          if (close === undefined || close >= arrEnd) { wellFormed = false; break; }
          for (let j = k; j <= close; j++) parts.push(tokens[j]);
          k = close + 1;
          continue;
        }
        if (isCode(item) && [")", "]", "}"].includes(item.value)) { wellFormed = false; break; }
        parts.push(item);
        k++;
      }
      if (!wellFormed || parts.length === 0) { wellFormed = false; break; }
      const first = parts[0];
      const quote = first.value[0];
      const literal = parts.length === 1 && first.kind === "string" && first.value.length >= 2
        && (quote === '"' || quote === "'") && first.value.at(-1) === quote;
      steps.push(literal ? first.value.slice(1, -1) : STEP_EXPRESSION + parts.map(one => one.value).join(" "));
      stepLines.push(first.line);
      if (k < arrEnd) k++;
    }
    at = exprEnd - 1;
    if (wellFormed) out.push({ version, steps, stepLines, line: name.line });
  }
  return out;
}

/** Lexical read of top-level `export const V<N>_STEPS = ...` step definitions (non-literal elements get opaque keys). */
export function migrationStepDefinitions(text) {
  if (typeof text !== "string" || text === "") return [];
  const tokens = lex(text, false).tokens;
  return migrationStepDefinitionsFromTokens(tokens, mates(tokens)).map(({ version, steps, line }) => ({ version, steps, line }));
}

const TEST_DECLARATIONS = new Set(["describe", "it", "test", "suite"]);
/** Titles of describe/it/test/suite calls, including .each/.skip/.only chains and tagged-template .each tables. */
function testTitles(tokens, pairs) {
  const out = [];
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (!isCode(token) || !TEST_DECLARATIONS.has(token.value) || tokens[at - 1]?.value === ".") continue;
    let j = at + 1;
    while (isCode(tokens[j]) && tokens[j].value === "." && isCode(tokens[j + 1])) {
      const modifier = tokens[j + 1].value;
      j += 2;
      if (modifier === "each") {
        if (isCode(tokens[j]) && tokens[j].value === "(") {
          const end = pairs.get(j);
          if (end === undefined) { j = tokens.length; break; }
          j = end + 1;
        } else if (tokens[j]?.kind === "string" && tokens[j].value.startsWith("`")) {
          // A tagged template table can span tokens when it interpolates; skip to the chunk that closes it.
          while (j < tokens.length && !(tokens[j].kind === "string" && tokens[j].value.endsWith("`"))) j++;
          j++;
        }
      }
    }
    if (!(isCode(tokens[j]) && tokens[j].value === "(")) continue;
    const title = tokens[j + 1];
    if (title?.kind !== "string") continue;
    out.push({ line: title.line, text: title.value.slice(1, -1) });
  }
  return out;
}

/** A version or finding label: "(v69)", "v123: ...", "finding 12", "Finding C", "arc 2".
 * Protocol and format versions (v1, v2, browser.v1, "Canvas v2") are one digit and not labels, unless
 * parenthesised beside a review ("(v4 review, finding 1)"). Migration tests name schema versions on purpose. */
function versionOrFindingName(text, path) {
  if (/\(\s*v\d{2,}\b/i.test(text) || /\(\s*v\d+\s+review\b/i.test(text)) return true;
  if (/\bfindings?\s*#?\s*\d+/i.test(text) || /\b[Ff]indings?\s+[A-Z]\b/.test(text)) return true;
  if (/\barc\s+\d+\b/i.test(text)) return true;
  if (/^v\d{2,}\b/i.test(text) && !migrationTestPath(path)
    && !/\b(?:migrat\w*|upgrad\w*|schema|database|baseline)\b/i.test(text)) return true;
  return false;
}
/** Rule 12: synchronous subprocess calls. */
const SYNC_SUBPROCESS = new Set(["execFileSync", "spawnSync", "execSync"]);
/** Imported git helpers that run git as a synchronous subprocess. */
const SYNC_GIT_HELPERS = new Set(["runTrustedCloneGit", "runHardenedMainGit", "checkoutGitSync", "viewedGitSync", "readGit"]);
/** Calls whose callback argument runs inside a SQLite write transaction. */
const TRANSACTION_CALLBACKS = new Set(["transact", "transactRoadmap", "savepoint", "transaction"]);
const BEGIN_IMMEDIATE = /^["'`]\s*BEGIN(\s+(IMMEDIATE|EXCLUSIVE))?\s*;?\s*["'`]$/i;
const END_TRANSACTION = /^["'`]\s*(COMMIT|END|ROLLBACK)(\s+TRANSACTION)?\s*;?\s*["'`]$/i;

/**
 * Rule 12 spans and calls, lexically. Returns [{ line, call, opener }] for each synchronous subprocess call (directly,
 * through an import alias, or through a function in the same file that reaches one) that sits inside a
 * `BEGIN IMMEDIATE` block (from that statement to the next COMMIT/END/ROLLBACK in the same block or function, or the
 * end of its block) or inside the callback of transact/transactRoadmap/savepoint/transaction (or a same-file callback
 * passed to one of those). `opener` is the line that opened the transaction.
 */
function subprocessesInTransactions(ts, pairs) {
  const n = ts.length;
  const code = at => isCode(ts[at]);
  // Brace depth before each token: a transaction never reaches past the block it began in.
  const depth = new Int32Array(n);
  { let d = 0; for (let at = 0; at < n; at++) { if (code(at) && ts[at].value === "}") d = Math.max(0, d - 1); depth[at] = d; if (code(at) && ts[at].value === "{") d++; } }
  // Names bound to a synchronous subprocess function by import or alias.
  const syncNames = new Set(SYNC_SUBPROCESS);
  for (let at = 0; at < n; at++) {
    if (!code(at)) continue;
    // import { execFileSync as run } / const run = spawnSync / const run = cp.execFileSync
    if (SYNC_SUBPROCESS.has(ts[at].value) && code(at + 1) && ts[at + 1].value === "as" && code(at + 2)) syncNames.add(ts[at + 2].value);
    if (code(at + 1) && ts[at + 1].value === "=" && code(at + 2)) {
      const direct = SYNC_SUBPROCESS.has(ts[at + 2].value) && !(code(at + 3) && ts[at + 3].value === "(");
      const prop = ts[at + 2].value !== undefined && code(at + 3) && ts[at + 3].value === "." && code(at + 4) && SYNC_SUBPROCESS.has(ts[at + 4].value);
      if ((direct || prop) && (ts[at - 1]?.value === "const" || ts[at - 1]?.value === "let" || ts[at - 1]?.value === "var")) syncNames.add(ts[at].value);
    }
  }
  const isSyncCall = at => {
    if (!code(at) || !(code(at + 1) && ts[at + 1].value === "(")) return false;
    if (!(at > 0 && code(at - 1) && ts[at - 1].value === ".") && ts[at - 1]?.value === "function") return false;
    if (syncNames.has(ts[at].value)) return true;
    if (SYNC_GIT_HELPERS.has(ts[at].value)) return true;
    return false;
  };
  // Same-file functions: name -> body [start, end] of braces, and the calls inside.
  const functions = new Map();
  const addFunction = (name, open) => { const close = pairs.get(open); if (close !== undefined && !functions.has(name)) functions.set(name, [open, close]); };
  for (let at = 0; at < n; at++) {
    if (!code(at)) continue;
    if (ts[at].value === "function" && code(at + 1) && code(at + 2) && ts[at + 2].value === "(") {
      const close = pairs.get(at + 2);
      if (close !== undefined && code(close + 1) && ts[close + 1].value === "{") addFunction(ts[at + 1].value, close + 1);
    }
    // const name = (...) => { / const name = function (...) {
    if ((ts[at].value === "const" || ts[at].value === "let") && code(at + 1) && code(at + 2) && ts[at + 2].value === "=" ) {
      let k = at + 3;
      if (ts[k]?.value === "async") k++;
      if (ts[k]?.value === "function") { k++; if (code(k) && ts[k].value !== "(") k++; }
      if (ts[k]?.value === "(") { const close = pairs.get(k); if (close !== undefined) { let b = close + 1; if (ts[b]?.value === "=>") b++; if (ts[b]?.value === "{") addFunction(ts[at + 1].value, b); } }
      else if (code(k) && ts[k + 1]?.value === "=>" && ts[k + 2]?.value === "{") addFunction(ts[at + 1].value, k + 2);
    }
    // method name(...) {
    if (code(at + 1) && ts[at + 1].value === "(" && !(at > 0 && ts[at - 1]?.value === ".") && !["if", "for", "while", "switch", "catch", "function", "return"].includes(ts[at].value)) {
      const close = pairs.get(at + 1);
      if (close !== undefined && ts[close + 1]?.value === "{") addFunction(ts[at].value, close + 1);
    }
  }
  const syncFunctions = new Set();
  const bodyHasSync = ([open, close], names) => {
    for (let at = open; at < close; at++) {
      if (isSyncCall(at)) return true;
      if (code(at) && ts[at + 1]?.value === "(" && names.has(ts[at].value) && ts[at - 1]?.value !== "function") return true;
    }
    return false;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, body] of functions) if (!syncFunctions.has(name) && bodyHasSync(body, syncFunctions)) { syncFunctions.add(name); changed = true; }
  }
  const syncCallName = at => {
    if (isSyncCall(at)) return ts[at].value;
    if (code(at) && ts[at + 1]?.value === "(" && syncFunctions.has(ts[at].value) && ts[at - 1]?.value !== "function"
      && !(at > 0 && ts[at - 1]?.value === "." && !functions.has(ts[at].value))) {
      // A method call this.helper() counts when the file defines that method.
      return ts[at].value;
    }
    return null;
  };
  const spans = [];
  for (let at = 0; at < n; at++) {
    const token = ts[at];
    if (token.kind === "string" && BEGIN_IMMEDIATE.test(token.value)) {
      const d = depth[at];
      let end = at + 1;
      while (end < n && depth[end] >= d && !(ts[end].kind === "string" && END_TRANSACTION.test(ts[end].value))) end++;
      spans.push({ start: at + 1, end, opener: token.line });
      continue;
    }
    if (!code(at) || !TRANSACTION_CALLBACKS.has(token.value) || ts[at + 1]?.value !== "(") continue;
    if (ts[at - 1]?.value === "function") continue;
    const close = pairs.get(at + 1);
    if (close === undefined) continue;
    // A definition (`transact<T>(body: () => T): T {`) is not a call that opens a transaction.
    if (ts[close + 1]?.value === "{" || ts[close + 1]?.value === ":") continue;
    let found = false;
    for (let k = at + 2; k < close && !found; k++) {
      // Inline arrow or function: its body is the transaction.
      if (ts[k].value === "=>" || ts[k].value === "function") {
        let b = k + 1;
        if (ts[k].value === "function") { while (b < close && ts[b].value !== ")") b++; b = (pairs.get(k + 1) ?? b) + 1; }
        if (ts[b]?.value === "{") { const end = pairs.get(b); if (end !== undefined) spans.push({ start: b, end, opener: token.line }); }
        else spans.push({ start: b, end: close, opener: token.line });
        found = true;
      }
    }
    if (found) continue;
    // A named callback defined in this file: store.transact(write).
    for (let k = at + 2; k < close; k++) if (code(k) && functions.has(ts[k].value)) { const [open, end] = functions.get(ts[k].value); spans.push({ start: open, end, opener: token.line }); }
  }
  const hits = [];
  for (const span of spans) {
    for (let at = span.start; at < span.end; at++) {
      const name = syncCallName(at);
      if (name !== null) hits.push({ line: ts[at].line, call: name, opener: span.opener });
    }
  }
  return hits;
}

// Rule 13: image files a branch adds outside the folders that hold product images are committed check evidence.
const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif)$/i;
const PRODUCT_IMAGE_DIRS = ["docs/media/", "test/fixtures/", "assets/", "mac/Assets/", "ios/"];
const committedEvidence = path => IMAGE_FILE.test(path) && !PRODUCT_IMAGE_DIRS.some(dir => path.startsWith(dir));

/** Pure rule contract. Files: {path,before,after,added:Set<number>}; messages: PR non-merge commits only.
 * all changes severity to report, never exit failure. Rules 3/6/7/9 need history even in inventory mode.
 * @param {{ files: { path: string, before: string | null, after: string | null, added: Set<number> }[], messages?: string[], all?: boolean, mainSchemaVersion?: number | null, mainStore?: string | null, mainFiles?: Record<string, string> | null, addedPaths?: string[] }} input
 */
export function checkFiles({ files, messages = [], all = false, mainSchemaVersion = null, mainStore = null, mainFiles = {}, addedPaths = [] }) {
  const findings = [], trailers = disclosures(messages);
  for (const path of addedPaths) {
    if (committedEvidence(path)) findings.push({ rule: 13, path, line: 0, severity: all ? "report" : "error", message: FIXES[13] });
  }
  const mainTokens = typeof mainStore === "string" && mainStore !== "" ? lex(mainStore, false).tokens : null;
  const mainRegs = mainTokens ? migrationRegistrationsFromTokens(mainTokens) : [];
  const mainVerFromStore = mainTokens ? schemaVersionFromTokens(mainTokens)?.version ?? null : null;
  const mainVer = typeof mainSchemaVersion === "number" && Number.isSafeInteger(mainSchemaVersion)
    ? mainSchemaVersion
    : mainVerFromStore;
  const highestMainReg = mainRegs.reduce((max, one) => Math.max(max, one.version), 0);
  const mainMax = Math.max(mainVer ?? 0, highestMainReg);
  const hasMainSchema = mainVer !== null || mainRegs.length > 0;
  const mainVersions = new Set(mainRegs.map(one => one.version));
  const nextFree = mainMax + 1;
  const mainLabel = mainVer ?? mainMax;
  const versionUsedOnMain = version => mainVersions.has(version) || (mainVer !== null && version <= mainVer);
  for (const file of files) {
    const { path, before = "", after = "", added = new Set() } = file;
    const now = lex(after, path.endsWith(".rs")), old = lex(before, path.endsWith(".rs")), ts = now.tokens, pairs = mates(ts);
    const workflowLines = path.startsWith(".github/workflows/") ? workflowShellLines(now.lines) : null;
    const shellAllowed = line => {
      if (!shellPath(path) || (workflowLines !== null && !workflowLines.has(line))) return false;
      const raw = now.lines[line - 1] ?? "", marker = raw.indexOf("# guard: allow ");
      return marker >= 0 && raw.slice(marker + 15).trim().length > 0;
    };
    const changed = line => all || added.has(line);
    // Constant-time changed-line lookup for nested calls; never rescan each enclosing call's full body.
    const nextChanged = new Int32Array(ts.length + 1);
    nextChanged[ts.length] = ts.length;
    for (let at = ts.length - 1; at >= 0; at--) nextChanged[at] = changed(ts[at].line) ? at : nextChanged[at + 1];
    const changedSpan = (start, end, fallback) => {
      const at = nextChanged[Math.max(0, start)] ?? ts.length;
      return at < end ? ts[at].line : fallback;
    };
    const seen = new Set();
    const emit = (rule, line, detail = "") => {
      if (!changed(line)) return;
      const key = `${rule}:${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ rule, path, line, severity: all ? "report" : rule === 8 ? "warning" : "error", message: `${FIXES[rule]}${detail}` });
    };
    checkPrivacy(path, ts, changed, emit);
    if (privacySource(path) && !sourcePath(path) && path !== "vitest.config.ts") {
      for (const line of now.oversized) if (changed(line)) emit(14, line, " (split this oversized line for inspection)");
    }
    if (!(sourcePath(path) || shellPath(path) || ceilingPath(path) || path === "vitest.config.ts")) continue;
    for (const line of now.oversized) if (changed(line)) findings.push({ rule: 0, path, line, severity: all ? "report" : "error", message: "split this source line to at most 4 KiB so guard checks can inspect it whole" });
    const rustRanges = path.endsWith(".rs") ? rustTestRanges(ts, pairs) : [];
    const rustEvents = new Int32Array(ts.length + 1);
    for (const [start, end] of rustRanges) { rustEvents[start]++; rustEvents[end + 1]--; }
    const printEvents = new Int32Array(ts.length + 1);
    if (ciPath(path)) ts.forEach((token, at) => {
      const end = pairs.get(at + 1);
      if (sequence(ts, at, ["printed", "("]) && end !== undefined) { printEvents[at]++; printEvents[end + 1]--; }
    });
    let rustDepth = 0, printDepth = 0;
    ts.forEach((token, at) => {
      rustDepth += rustEvents[at];
      printDepth += printEvents[at];
      // CI scripts also carry shell commands as strings. A dynamic echo still prints untrusted values.
      if (ciPath(path) && printDepth === 0 && token.kind === "string" && /\becho\b/.test(token.value)
        && (token.value.includes("$") || ts[at + 1]?.value === "+")) emit(8, token.line);
      if (!isCode(token)) return;
      const line = token.line, value = token.value;
      let hitLine = line;
      const seq = (...values) => {
        const matched = sequence(ts, at, values);
        if (matched) hitLine = changedSpan(at, at + values.length, line);
        return matched;
      };
      if (sourcePath(path)) {
        const short = seq("if", "false") || seq("if", "(", "false", ")") || seq("&&", "false") || seq("debugger", ";")
          // Focused-test calls are JavaScript's; dbg!/todo! are Rust's. Each language's patterns only in its own files,
          // so a Rust helper named fit() is not a focused test.
          || (jsPath(path) && (seq(".", "only", "(") || (["fit", "fdescribe"].includes(value) && seq(value, "("))
            || (["describe", "it", "test"].includes(value) && seq(value, ".", "only"))))
          || (path.endsWith(".rs") && ["dbg", "todo"].includes(value) && seq(value, "!", "("));
        if (short) emit(1, hitLine);
      }
      if ((sourcePath(path) || shellPath(path)) && seq("||", "true")) {
        if (!shellAllowed(hitLine)) emit(1, hitLine, "; shell exceptions require # guard: allow <reason> on that shell command line");
      }
      const boundMarker = line => {
        const raw = now.lines[line - 1] ?? "", marker = raw.indexOf("// guard: bound ");
        return marker >= 0 && raw.slice(marker + 16).trim().length > 0;
      };
      if (testPath(path) && (["setTimeout", "sleep"].includes(value) && seq(value, "("))) {
        if (!boundMarker(hitLine)) emit(2, hitLine);
      }
      // Journeys outside *.test.ts: the same fixed-sleep rule, plus Playwright's waitForTimeout.
      if (journeyPath(path) && !testPath(path) && ["setTimeout", "sleep"].includes(value) && seq(value, "(") && !boundMarker(hitLine)) emit(2, hitLine);
      if (journeyPath(path) && value === "waitForTimeout" && seq(value, "(") && !boundMarker(hitLine)) emit(2, hitLine);
      if (browserTestPath(path) && MOCK_CALLS.has(value)) emit(11, line);
      if (path.endsWith(".rs")) {
        if ((path.startsWith("test/") || path.split("/").includes("tests") || rustDepth > 0)
          && (seq("std", "::", "env", "::", "set_var") || seq("std", "::", "env", "::", "remove_var"))) emit(4, hitLine);
        if (seq("libc", "::") && (ts[at + 2]?.value.startsWith("S_I") || ts[at + 2]?.value === "mode_t")) {
          let end = at + 3;
          while (ts[end]?.value === ")") end++;
          const directCast = sequence(ts, end, ["as", "u32"]), fromCast = sequence(ts, at - 4, ["u32", "::", "from", "("]);
          if (directCast || fromCast) {
            emit(5, changedSpan(fromCast ? at - 4 : at, directCast ? end + 2 : at + 3, line));
          }
        }
      }
      if (ciPath(path) && (seq("console", ".", "log", "(") || seq("echo", "("))) {
        const start = at + (value === "console" ? 4 : 2), end = pairs.get(start - 1);
        const argument = ts[start];
        const literal = argument?.kind === "string" && !argument.value.includes("${") && end === start + 1;
        const wrapped = sequence(ts, start, ["printed", "("]) && pairs.get(start + 1) === end - 1;
        if (!literal && !wrapped) emit(8, changedSpan(at, end === undefined ? at + 1 : end + 1, line));
      }
    });
    // Shell is deliberately line-based: its quoting/interpolation rules differ from TS and Rust.
    if (shellPath(path)) now.lines.forEach((raw, at) => {
      if (Buffer.byteLength(raw) > LINE_MAX) return;
      if (raw.includes("|| true")) {
        if (!shellAllowed(at + 1)) emit(1, at + 1, "; shell exceptions require # guard: allow <reason> on that shell command line");
      }
    });
    const previous = timeouts(old.tokens, mates(old.tokens)), current = timeouts(ts, pairs);
    for (const [key, values] of current) values.forEach((entry, at) => {
      const was = previous.get(key)?.[at];
      if (was && entry.number > was.number) emit(3, entry.line);
    });
    if (ceilingPath(path) && (path === reviewBaselinePath || (before !== "" && after !== ""))) {
      const message = ceilingProblem(path, before, after, trailers);
      // Deleting a line can restore an older count, with no added line to emit against.
      if (message) findings.push({ rule: 6, path, line: added.values().next().value ?? 1, severity: all ? "report" : "error", message });
    }
    if (jsPath(path) && sourcePath(path)) {
      for (const hit of subprocessesInTransactions(ts, pairs)) {
        // Diff-only: the call itself, or the statement that opened the transaction around it, is an added line.
        if (!changed(hit.line) && !changed(hit.opener)) continue;
        const line = changed(hit.line) ? hit.line : hit.opener;
        const key = `12:${line}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({ rule: 12, path, line, severity: all ? "report" : "error", message: `${FIXES[12]} (${hit.call} at line ${hit.line}, transaction opened at line ${hit.opener})` });
      }
    }
    if (jsTestPath(path) && sourcePath(path) && !migrationTestPath(path)) {
      for (const title of testTitles(ts, pairs)) if (versionOrFindingName(title.text, path)) emit(10, title.line);
    }
    if (hasMainSchema && path === "src/store.ts") {
      const pairKey = one => `${one.version}\0${one.module}`;
      const knownPairs = new Set([
        ...mainRegs.map(pairKey),
        ...migrationRegistrationsFromTokens(old.tokens).map(pairKey),
      ]);
      const ownRegs = migrationRegistrationsFromTokens(ts, pairs).filter(one => !knownPairs.has(pairKey(one)));
      const colliding = ownRegs.filter(one => versionUsedOnMain(one.version));
      if (colliding.length > 0) {
        const addedVersions = new Set(ownRegs.map(one => one.version)).size;
        const count = Math.max(colliding.length, addedVersions);
        const target = count > 1 ? `v${nextFree}..v${nextFree + count - 1}` : `v${nextFree}`;
        for (const one of colliding) {
          emit(9, one.line, `; v${one.version} is already used on main (v${mainLabel}); take ${target}`);
        }
      }
    }
    if (hasMainSchema && path.startsWith("src/") && jsPath(path) && !testPath(path)) {
      const afterDefs = migrationStepDefinitionsFromTokens(ts, pairs);
      const usedAfterDefs = afterDefs.filter(def => versionUsedOnMain(def.version));
      if (usedAfterDefs.length > 0) {
        const knownSteps = new Map();
        const recordKnown = defs => {
          for (const def of defs) {
            let set = knownSteps.get(def.version);
            if (!set) { set = new Set(); knownSteps.set(def.version, set); }
            for (const step of def.steps) set.add(step);
          }
        };
        recordKnown(migrationStepDefinitionsFromTokens(old.tokens, mates(old.tokens)));
        const mainText = mainFiles && Object.hasOwn(mainFiles, path) && typeof mainFiles[path] === "string" ? mainFiles[path] : "";
        if (mainText !== "") {
          const mainFileTokens = lex(mainText, false).tokens;
          recordKnown(migrationStepDefinitionsFromTokens(mainFileTokens, mates(mainFileTokens)));
        }
        const collidingHits = [];
        const collidingVersions = new Set();
        for (const def of usedAfterDefs) {
          const known = knownSteps.get(def.version);
          def.steps.forEach((step, idx) => {
            if (known?.has(step)) return;
            collidingVersions.add(def.version);
            const stepLine = def.stepLines[idx];
            collidingHits.push({ version: def.version, line: changed(stepLine) ? stepLine : def.line });
          });
        }
        if (collidingHits.length > 0) {
          const target = collidingVersions.size > 1
            ? `v${nextFree}..v${nextFree + collidingVersions.size - 1}`
            : `v${nextFree}`;
          for (const hit of collidingHits) {
            emit(9, hit.line, `; v${hit.version} is already used on main (v${mainLabel}); take ${target}`);
          }
        }
      }
    }
  }
  return { ok: !findings.some(one => one.severity === "error"), findings };
}

/** The files of a commit by path, each with its blob's id and text. One read lists them; `load` reads any number at once. */
function filesAt(git, objects, rev) {
  const ids = new Map(git(["ls-tree", "-r", "-z", rev]).split("\0").filter(Boolean).map(entry => {
    const tab = entry.indexOf("\t");
    return [entry.slice(tab + 1), entry.slice(0, tab).split(" ")[2]];
  }));
  const texts = new Map();
  const load = paths => {
    const wanted = [...new Set(paths.map(path => ids.get(path)).filter(Boolean))].filter(id => !texts.has(id));
    if (wanted.length > 0) for (const [id, { bytes }] of objects(wanted)) texts.set(id, bytes.toString("utf8"));
  };
  return {
    paths: () => [...ids.keys()],
    id: path => ids.get(path),
    load,
    /** null when the commit has no such file. */
    text(path) { load([path]); return ids.has(path) ? texts.get(ids.get(path)) : null; },
  };
}

/** Each changed file's own part of one diff, by the ids of its two blobs: a name can be quoted, an id can't. Every line
 * inside a hunk starts with a mark, so no file's text can pass for the start of the next part. */
function diffsByBlobs(diff) {
  const parts = new Map();
  for (const part of `\n${diff}`.split("\ndiff --git ").slice(1)) {
    const ids = /\nindex ([0-9a-f]+)\.\.([0-9a-f]+)/.exec(part);
    if (ids) parts.set(`${ids[1]}..${ids[2]}`, part);
  }
  return parts;
}

/** Injectable read boundary lets the contract prove the head never supplies executable rules. A release changes hundreds
 * of files and each read starts several programs, so files are read together, never one by one. */
export function readGuardInput(root, base, head, all = false, {
  git = args => readGit(["-C", root], args, { PATH: process.env.PATH ?? "/usr/bin:/bin" }),
  objects = ids => objectsOf(["-C", root], ids, { PATH: process.env.PATH ?? "/usr/bin:/bin" }),
} = {}) {
  if (![base, head].every(sha => /^[0-9a-f]{40}$/.test(sha ?? ""))) throw Error("provide --base and --head as full commit ids");
  const from = git(["merge-base", base, head]).trim();
  if (!/^[0-9a-f]{40}$/.test(from)) throw Error("fetch the base and head history so their merge base can be read");
  const compared = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames"];
  const changes = parseChanges(git(["diff", ...compared, "--name-status", "-z", from, head, "--"]));
  if (!changes) throw Error("fetch the complete diff so guard checks can inspect every changed file");
  const commits = new Map();
  const at = rev => commits.get(rev) ?? commits.set(rev, filesAt(git, objects, rev)).get(rev);
  const paths = all ? at(head).paths() : changes.filter(one => one.status !== "D").map(one => one.path);
  // Rule 13 looks at paths only, so it also sees added images, which the source-file filter below skips.
  const addedPaths = all ? paths : changes.filter(one => one.status === "A").map(one => one.path);
  // A stale branch can still carry a higher allowance even when it never edited that file.
  if (!all && from !== base && !paths.includes(reviewBaselinePath) && at(head).id(reviewBaselinePath) !== undefined) paths.push(reviewBaselinePath);
  const read = paths.filter(path => privacySource(path) || sourcePath(path) || shellPath(path) || ceilingPath(path) || path === "vitest.config.ts");
  const previous = path => path === reviewBaselinePath ? base : from;
  if (read.length > 0) at(head).load(read);
  for (const rev of new Set(read.map(previous))) at(rev).load(read.filter(path => previous(path) === rev));
  const diffs = all || read.length === 0 ? new Map() : diffsByBlobs(git(["diff", ...compared, "--full-index", "--unified=0", from, head, "--"]));
  const none = "0".repeat(40), retyped = new Set(changes.filter(one => one.status === "T").map(one => one.path));
  const files = read.map(path => {
    const after = at(head).text(path);
    if (after === null) throw Error(`fetch the complete history so ${path} can be read`);
    // A file that became a link is shown as removed, then added.
    const old = retyped.has(path) ? none : at(from).id(path) ?? none;
    return { path, before: at(previous(path)).text(path) ?? "", after, added: addedLines(diffs.get(`${old}..${at(head).id(path)}`) ?? "") };
  });
  const stepFiles = files.filter(one => one.path.startsWith("src/") && jsPath(one.path) && !testPath(one.path) && one.after.includes("_STEPS"));
  const mainStore = stepFiles.length > 0 || files.some(one => one.path === "src/store.ts") ? at(base).text("src/store.ts") : null;
  const mainSchemaVersion = mainStore === null ? null : schemaVersionOf(mainStore);
  const mainFiles = {};
  if (mainStore !== null) {
    at(base).load(stepFiles.map(one => one.path));
    for (const { path } of stepFiles) {
      const text = at(base).text(path);
      if (text !== null || from === base) mainFiles[path] = text ?? "";
    }
  }
  const log = git(["log", "-z", "--no-merges", "--no-notes", "--no-show-signature", "--format=%B", `${base}..${head}`]);
  return { files, messages: log.split("\0").filter(Boolean), all, mainSchemaVersion, mainStore, mainFiles, addedPaths };
}

/** All candidate-controlled paths and details are inside the command suppression block. */
export function printedGuards(verdict, token = randomBytes(16).toString("hex")) {
  const lines = verdict.findings.map(one => `${one.severity}: ${JSON.stringify(one.path)}:${one.line} rule ${one.rule}: ${one.message}`);
  return `::stop-commands::${token}\n${lines.join("\n") || "guard checks: no findings"}\n::${token}::\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), flag = name => { const at = args.indexOf(`--${name}`); return at < 0 ? undefined : args[at + 1]; };
  if (args[0] !== "check" && !args.includes("--all")) {
    process.stderr.write("usage: guard-checks.mjs check --root <checkout> --base <sha> --head <sha> [--all] [--summary <file>]\n"); process.exit(2);
  }
  try {
    const root = flag("root") ?? ".", all = args.includes("--all");
    const head = flag("head") ?? (all ? readGit(["-C", root], ["rev-parse", "--verify", "HEAD^{commit}"], { PATH: process.env.PATH ?? "/usr/bin:/bin" }).trim() : undefined);
    const base = flag("base") ?? (all ? head : undefined);
    const verdict = checkFiles(readGuardInput(root, base, head, all));
    const summary = flag("summary");
    if (summary) appendFileSync(summary, `### Guard checks\n\n${verdict.findings.length} findings; ${verdict.ok ? "advisory check passed" : "apply the fixes in the job log"}.\n`);
    process.stdout.write(printedGuards(verdict));
    process.exit(verdict.ok ? 0 : 1);
  } catch (error) {
    process.stdout.write(printedGuards({ findings: [{ severity: "error", path: "", line: 0, rule: 0, message: `restore readable base/head history and retry: ${String(error?.message ?? error).slice(0, 300)}` }] }));
    process.exit(1);
  }
}
