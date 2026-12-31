#!/usr/bin/env node
/**
 * Every word and identifier the iPhone journeys tap, wait for or read must still exist somewhere: in the app, the shared
 * package, the server's words, the test world's data, or the journey itself (what it typed). One that's gone is named
 * with the journeys that need it, in seconds and without a Simulator.
 *
 * What a journey looks for is followed from the queries themselves (`app.buttons["…"]`, `NSPredicate(format:)`,
 * `matching(identifier:)`) back through every helper that takes the words as an argument, so a new helper needs no entry
 * here. Words that only exist while the journey runs can't be judged: they are listed, never passed in silence.
 *
 * It says that a word is gone, not that it moved: "Settings" on another screen is still "Settings". For that there is
 * `--affected`: the journeys whose words are in the code a change touched. Those have to run.
 *
 * Usage: node scripts/journey-words.mjs [--root DIR] [--json] [--list] | --affected [BASE]
 *   --list      also what couldn't be judged, one line each
 *   --affected  which journeys to run for what changed since BASE (default: where this branch left origin/main)
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const JOURNEYS = "ios/ToolrollCompanionUITests";
/** Where words come from, nearest first. */
const SOURCES = [
  ["the app", ["ios/ToolrollCompanion", "ios/Shared", "ios/ToolrollShareExtension", "ios/ToolrollWidgets", "ios/Packages/ToolrollCompanionCore/Sources"], /\.swift$/],
  ["the shared package", ["swift/ToolrollShared/Sources"], /\.(swift|json)$/],
  ["the test world", ["scripts/companion-e2e-mac.mts", "scripts/companion-e2e-mac.mjs", "scripts/companion-e2e-macs.mjs", "scripts/companion-e2e-claude.sh", "scripts/fixtures", "ios/scripts"], /\.(mts|mjs|ts|sh|json)$/],
  ["the server", ["src"], /(?<!\.test)\.(ts|tsx)$/],
];
/** Every file this reads, so a copy of only these answers the same. */
export const READS = /^(?:ios\/|swift\/ToolrollShared\/Sources\/|src\/|scripts\/(?:companion-e2e-|fixtures\/)).*\.(?:swift|json|ts|tsx|mts|mjs|sh)$/;
/** Words iOS itself puts on screen. */
const APPLE = new Set(["Allow", "Allow While Using App", "Don’t Allow", "Don't Allow", "Not Now", "OK", "Cancel", "Continue", "Done", "Close", "BackButton", "Clear text", "Paste", "Select All", "Delete", "Copy", "Share",
  "Keyboard", "return", "Return", "delete", "shift", "space", "dictation", "Dictate", "Next keyboard", "Emoji", "Search", "PopoverDismissRegion", "dismiss popup", "Sheet Grabber", "ActivityListView", "Camera", "Photos"]);

// ---- Reading Swift and TypeScript ----------------------------------------------------------------------------------

/** A piece that only has a value at run time. */
const HOLE = Symbol("hole");

/** Swift as tokens: names, marks and strings (their text and holes in order). Comments are gone. */
function readSwift(text) {
  const tokens = [];
  let at = 0, line = 1;
  const string = () => {
    let raw = 0;
    while (text[at] === "#") { raw++; at++; }
    const quote = text.startsWith('"""', at) ? '"""' : '"', from = line, hash = "#".repeat(raw);
    at += quote.length;
    const parts = [], inside = [];
    let run = "";
    while (at < text.length && !text.startsWith(quote + hash, at)) {
      if (text.startsWith("\\" + hash, at)) {
        at += 1 + raw;
        const next = text[at++];
        if (next === "(") {
          const start = at;
          for (let depth = 1; at < text.length; at++) {
            if (text[at] === '"') { const keep = line; string.skip(); line = keep; at--; continue; }
            if (text[at] === "(") depth++;
            if (text[at] === ")" && --depth === 0) break;
          }
          inside.push(text.slice(start, at));
          at++;
          if (run) parts.push(run);
          run = "";
          parts.push(HOLE);
        } else if (next === "u") {
          const end = text.indexOf("}", at);
          run += String.fromCodePoint(parseInt(text.slice(at + 1, end), 16) || 32);
          at = end + 1;
        } else if (next === "\n") line++;
        else run += { n: "\n", t: "\t", r: "\r", 0: "\0" }[next] ?? next;
        continue;
      }
      if (text[at] === "\n") line++;
      run += text[at++];
    }
    at += quote.length + raw;
    if (run) parts.push(run);
    return { string: quote === '"""' ? parts.map(part => part === HOLE ? part : part.replace(/^\n|\n\s*$/g, "").replace(/\n[ \t]+/g, "\n")) : parts, inside, line: from };
  };
  string.skip = () => { string(); };
  while (at < text.length) {
    const c = text[at];
    if (c === "\n") { line++; at++; continue; }
    if (c === " " || c === "\t" || c === "\r") { at++; continue; }
    if (text.startsWith("//", at)) { while (at < text.length && text[at] !== "\n") at++; continue; }
    if (text.startsWith("/*", at)) { const end = text.indexOf("*/", at); for (; at < end + 2; at++) if (text[at] === "\n") line++; continue; }
    if (c === '"' || (c === "#" && /^#+"/.test(text.slice(at, at + 4)))) { tokens.push(string()); continue; }
    const name = /^[A-Za-z_$][\w$]*/.exec(text.slice(at, at + 80));
    if (name) { tokens.push({ name: name[0], line }); at += name[0].length; continue; }
    tokens.push({ mark: c, line });
    at++;
  }
  for (const token of [...tokens]) for (const code of token.inside ?? []) for (const deep of readSwift(code)) if (deep.string) tokens.push({ ...deep, line: token.line, deep: true });
  return tokens;
}

/** The strings of a Swift file. One that's added to something else, or that ends in a space, goes on with something unknown. */
function swiftStrings(text) {
  const tokens = readSwift(text), found = [];
  tokens.forEach((token, i) => {
    if (!token.string) return;
    const parts = [...token.string];
    let after = i + 1;
    while (tokens[after]?.mark === ")") after++;
    if ((!token.deep && tokens[i - 1]?.mark === "+") || /^\s/.test(parts[0] === HOLE ? "" : parts[0] ?? "")) parts.unshift(HOLE);
    if ((!token.deep && tokens[after]?.mark === "+") || /\s$/.test(parts.at(-1) === HOLE ? "" : parts.at(-1) ?? "")) parts.push(HOLE);
    found.push(parts);
  });
  return found;
}

/** The strings of a TypeScript, shell or JSON file, holes included, and the text between tags. */
function readStrings(text) {
  const found = [];
  let at = 0;
  const template = () => {
    const parts = [];
    let run = "";
    for (at++; at < text.length && text[at] !== "`"; at++) {
      if (text[at] === "\\") { at++; run += { n: "\n", t: "\t" }[text[at]] ?? text[at]; continue; }
      if (text.startsWith("${", at)) {
        if (run) parts.push(run);
        run = "";
        parts.push(HOLE);
        let depth = 1;
        for (at += 2; at < text.length; at++) {
          if (text[at] === "`") { template(); continue; }
          if (text[at] === '"' || text[at] === "'") { quoted(text[at]); continue; }
          if (text[at] === "{") depth++;
          if (text[at] === "}" && --depth === 0) break;
        }
        continue;
      }
      run += text[at];
    }
    if (run) parts.push(run);
    found.push(parts);
  };
  const quoted = quote => {
    let run = "";
    const from = at;
    for (at++; at < text.length && text[at] !== quote; at++) {
      if (text[at] === "\n") { at = from; return; } // An apostrophe in text, not a string.
      if (text[at] === "\\") {
        at++;
        const code = /^u([0-9a-fA-F]{4})/.exec(text.slice(at, at + 5));
        if (code) { run += String.fromCharCode(parseInt(code[1], 16)); at += 4; } else run += { n: "\n", t: "\t" }[text[at]] ?? text[at];
        continue;
      }
      run += text[at];
    }
    found.push([...(/\+\s*$/.test(text.slice(Math.max(0, from - 12), from)) ? [HOLE] : []), run, ...(/^\s*\+(?!\+)/.test(text.slice(at + 1, at + 13)) ? [HOLE] : [])]);
  };
  for (; at < text.length; at++) {
    const c = text[at];
    if (c === "/" && text[at + 1] === "/" && text[at - 1] !== ":") { while (at < text.length && text[at] !== "\n") at++; continue; }
    if (c === "/" && text[at + 1] === "*") { at = Math.max(at, text.indexOf("*/", at)) + 1; continue; }
    if (c === "`") template();
    else if (c === '"' || c === "'") quoted(c);
  }
  for (const [, words] of text.matchAll(/>([^<>{}\n;=]{2,200})</g)) found.push([words.trim()]);
  return found;
}

// ---- What the journeys look for ------------------------------------------------------------------------------------

/** The queries of XCUIElement whose subscript is a name or identifier. */
const QUERIES = new Set(["activityIndicators", "alerts", "any", "buttons", "cells", "collectionViews", "datePickers", "images", "links", "menuItems", "menus", "navigationBars", "otherElements", "pickers", "scrollViews",
  "searchFields", "secureTextFields", "segmentedControls", "sheets", "sliders", "staticTexts", "steppers", "switches", "tabBars", "tables", "textFields", "textViews", "toggles", "toolbars", "webViews"]);
const OPEN = { "(": ")", "[": "]", "{": "}" };

/** Where the bracket at `from` closes. */
function closing(tokens, from) {
  let depth = 0;
  for (let i = from; i < tokens.length; i++) {
    if (tokens[i].mark in OPEN) depth++;
    else if (tokens[i].mark === ")" || tokens[i].mark === "]" || tokens[i].mark === "}") if (--depth === 0) return i;
  }
  return tokens.length;
}
/** The comma-separated pieces between two brackets. */
function pieces(tokens, from, to) {
  const all = [[]];
  let depth = 0;
  for (let i = from; i < to; i++) {
    const { mark } = tokens[i];
    if (mark === "," && depth === 0) { all.push([]); continue; }
    if (mark in OPEN) depth++;
    if (mark === ")" || mark === "]" || mark === "}") depth--;
    all.at(-1).push(tokens[i]);
  }
  return all.filter(one => one.length > 0);
}

/** One Swift file's functions, each with its parameters, its own words and its calls. */
function functionsOf(file, text) {
  const tokens = readSwift(text), made = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].deep || tokens[i].name !== "func" || !tokens[i + 1]?.name) continue;
    let open = i + 2;
    if (tokens[open]?.mark === "<") while (tokens[open] && tokens[open].mark !== "(") open++;
    const shut = closing(tokens, open);
    let body = shut;
    while (tokens[body] && tokens[body].mark !== "{") body++;
    made.push({
      file, name: tokens[i + 1].name, line: tokens[i].line, from: body, to: closing(tokens, body), inner: [],
      takes: pieces(tokens, open + 1, shut).map(piece => {
        const colon = piece.findIndex(one => one.mark === ":");
        const names = piece.slice(0, colon).filter(one => one.name), type = piece.slice(colon + 1);
        return { label: names[0]?.name === "_" ? null : names[0]?.name ?? null, name: names.at(-1)?.name, words: type.some(one => one.name === "String"), wanted: null };
      }),
    });
  }
  // A function declared inside another one reads that one's names.
  for (const one of made) one.within = made.filter(other => other !== one && other.from < one.from && other.to >= one.to).sort((a, b) => b.from - a.from)[0] ?? null;
  return { file, tokens, functions: made };
}

/** The fixed values a name can have: `let name = "…"`, or `for name in ["…", "…"]`. Null when it isn't one of those. */
function valuesOf(tokens, name, before, after) {
  for (let i = before; i > after; i--) {
    if (tokens[i].name !== name || !["let", "var", "for", ","].includes(tokens[i - 1]?.name ?? tokens[i - 1]?.mark)) continue;
    let sign = i + 1;
    if (tokens[sign]?.mark === ":") while (tokens[sign] && tokens[sign].mark !== "=" && tokens[sign].line === tokens[i].line) sign++;
    if (tokens[sign]?.mark !== "=" && tokens[sign]?.name !== "in") continue;
    const list = tokens[sign + 1]?.mark === "[" ? tokens.slice(sign + 2, closing(tokens, sign + 1)) : null;
    if (list !== null) return list.length > 0 && list.every(one => one.string || one.mark === ",") ? list.filter(one => one.string).map(one => one.string) : null;
    let end = sign + 2;
    while (tokens[end] && tokens[end].mark !== ";" && (tokens[end].line === tokens[end - 1].line || ["+", ".", "?", ":"].includes(tokens[end].mark))) end++;
    // Only what stands before it can be part of it: a name can be made from an older one of the same name.
    return tokens[sign + 1]?.string || tokens[sign + 1]?.name ? worth(tokens, sign + 1, end, { before: i - 1, after }) : null;
  }
  return null;
}
/** What an expression can be, as strings with holes. Null: not words this reader follows. `[HOLE]`: known at run time only. */
function worth(tokens, from, to, scope = { before: from, after: 0 }) {
  const part = tokens.slice(from, to);
  let deep = 0;
  if (part.some(one => { if (one.mark in OPEN) deep++; else if (one.mark === ")" || one.mark === "]" || one.mark === "}") deep--; return one.mark === "?" && deep === 0; })) {
    const sides = part.filter(one => one.string).map(one => one.string);
    return sides.length > 0 ? sides : null;
  }
  let made = [[]];
  let depth = 0;
  for (let i = 0; i < part.length; i++) {
    const one = part[i];
    if (one.mark in OPEN) {
      if (depth === 0 && !part[i - 1]?.name) made = made.map(head => [...head, HOLE]);
      depth++;
    }
    if (one.mark === ")" || one.mark === "]" || one.mark === "}") { depth--; continue; }
    if (depth > 0 || one.mark === "+") continue;
    if (one.string) made = made.map(head => [...head, ...one.string]);
    else if (one.name && part[i - 1]?.mark !== ".") {
      const known = part[i + 1]?.mark === "." || part[i + 1]?.mark === "(" ? null : valuesOf(tokens, one.name, scope.before, scope.after);
      made = known === null ? made.map(head => [...head, HOLE]) : made.flatMap(head => known.map(value => [...head, ...value]));
    }
  }
  return made;
}

/** The quoted words of an NSPredicate about a label or identifier, and which of its arguments are. */
function predicateWords(format) {
  const words = [], args = [];
  let nth = 0;
  for (const [whole, field, how, quoted] of format.matchAll(/(\b(?:label|identifier|value|title|placeholderValue)\b)?\s*(==|=|CONTAINS|BEGINSWITH|ENDSWITH|LIKE|MATCHES|IN)?(?:\[\w+\])?\s*(?:'([^']*)'|%[@dK])/g)) {
    const exact = how === "==" || how === "=";
    const counts = (field === "label" || field === "identifier") && how !== "LIKE" && how !== "MATCHES";
    if (quoted !== undefined) { if (counts) words.push({ parts: [quoted], exact }); }
    else { if (counts) args.push({ nth, exact }); nth++; }
    void whole;
  }
  return { words, args };
}

/**
 * Everything the journeys look for: `{ parts, exact, file, line, tests }`. Follows a helper's argument to whoever calls
 * the helper until nothing new turns up.
 */
function wantedWords(files, typed = false) {
  const read = files.map(({ file, text }) => functionsOf(file, text)), wanted = new Map(), functions = read.flatMap(one => one.functions);
  const homeOf = ({ functions: own }, i) => own.filter(one => one.from <= i && i <= one.to).sort((a, b) => b.from - a.from)[0] ?? null;
  // `XCTAssertFalse(…exists)` and `waitGone` only ask that something isn't there.
  const absent = ({ tokens }, i) => { for (let at = i; at > 0 && tokens[at].line >= tokens[i].line - 1; at--) if (tokens[at].name === "XCTAssertFalse" || tokens[at].name === "waitGone") return closing(tokens, at + 1) >= i; return false; };
  const want = (source, home, i, expression, exact) => {
    const { tokens, file } = source, from = tokens.indexOf(expression[0], Math.max(0, i - 5)), to = from + expression.length;
    if (expression.length === 1 && expression[0].name) {
      for (let one = home; one !== null; one = one.within) {
        const taken = one.takes.find(take => take.name === expression[0].name);
        if (taken !== undefined) { if (!taken.words) return; if (taken.wanted === null || (taken.wanted.exact && !exact)) { taken.wanted = { exact }; again = true; } return; }
      }
    }
    for (const parts of worth(tokens, from, to, { before: from, after: home?.from ?? 0 }) ?? []) {
      if (parts.length === 0) continue;
      const key = `${file}:${expression[0].line}:${from}:${parts.map(part => part === HOLE ? "\0" : part).join("")}`;
      const seen = wanted.get(key);
      if (seen === undefined) wanted.set(key, { parts, exact, file, line: expression[0].line, home, absent: absent(source, i) });
      else seen.exact &&= exact;
    }
  };
  let again = true;
  while (again) {
    again = false;
    for (const source of read) {
      const { tokens } = source;
      for (let i = 1; i < tokens.length; i++) {
        const token = tokens[i], last = tokens[i - 1];
        if (token.deep) break;
        const home = homeOf(source, i);
        if (!typed && token.mark === "[" && (QUERIES.has(last.name) || (last.mark === ")" && /^(descendants|matching|children)$/.test(tokens[openOf(tokens, i - 1) - 1]?.name ?? "")))) {
          const inside = tokens.slice(i + 1, closing(tokens, i));
          if (inside.length > 0) want(source, home, i, inside, true);
        }
        if (token.mark !== "(") continue;
        const args = pieces(tokens, i + 1, closing(tokens, i));
        if (typed && /^(typeText|post|sendInput)$/.test(last.name ?? "")) for (const one of args) want(source, home, i, one, true);
        else if (typed && /^launch(?:Locked)?$/.test(last.name ?? "")) for (let at = i + 1; at < closing(tokens, i); at++) { if (tokens[at].string || (tokens[at].name && tokens[at - 1].mark !== ".")) want(source, home, at, [tokens[at]], true); }
        else if (!typed && last.name === "matching" && args[0]?.[0]?.name === "identifier") want(source, home, i, args[0].slice(2), true);
        else if (!typed && last.name === "NSPredicate" && args[0]?.[0]?.name === "format" && args[0][2]?.string) {
          const format = predicateWords(args[0][2].string.map(part => part === HOLE ? "%K" : part).join(""));
          for (const one of format.words) wanted.set(`${source.file}:${token.line}:${i}:${one.parts[0]}`, { ...one, file: source.file, line: args[0][2].line, home, absent: absent(source, i) });
          for (const { nth, exact } of format.args) if (args[nth + 1]) want(source, home, i, args[nth + 1], exact);
        } else if (last.name && tokens[i - 2]?.name !== "func") {
          for (const called of functions.filter(one => one.name === last.name && (one.within === null || one.file === source.file))) {
            called.takes.forEach((take, nth) => {
              if (take.wanted === null) return;
              const given = take.label === null ? args.filter(one => one[1]?.mark !== ":")[called.takes.slice(0, nth).filter(other => other.label === null).length]
                : args.find(one => one[0]?.name === take.label && one[1]?.mark === ":")?.slice(2);
              if (given !== undefined && given.length > 0) want(source, home, i, given, take.wanted.exact);
            });
          }
        }
      }
    }
  }
  // Which journeys come through each place: a test, or every test that reaches the helper.
  const calls = new Map(functions.map(one => [one, new Set()]));
  for (const source of read) source.tokens.forEach((token, i) => {
    if (token.name === undefined || source.tokens[i + 1]?.mark !== "(" || source.tokens[i - 1]?.name === "func") return;
    const home = homeOf(source, i);
    if (home !== null) for (const one of functions) if (one.name === token.name && one !== home) calls.get(one).add(home);
  });
  const testsOf = home => {
    const seen = new Set(), found = new Set(), queue = home === null ? [] : [home];
    while (queue.length > 0) {
      const one = queue.pop();
      if (seen.has(one)) continue;
      seen.add(one);
      if (one.name.startsWith("test")) { found.add(one.name); continue; }
      if (one.within !== null) queue.push(one.within);
      queue.push(...calls.get(one));
    }
    return [...found].sort((a, b) => a.localeCompare(b));
  };
  return [...wanted.values()].map(({ home, ...one }) => ({ ...one, tests: testsOf(home) }));
}
function openOf(tokens, shut) {
  let depth = 0;
  for (let i = shut; i >= 0; i--) {
    if (tokens[i].mark === ")" || tokens[i].mark === "]") depth++;
    if (tokens[i].mark === "(" || tokens[i].mark === "[") if (--depth === 0) return i;
  }
  return 0;
}

// ---- What there is -------------------------------------------------------------------------------------------------

const plain = text => text.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ").trim();
const unquoted = words => words.replace(/^“(.*)”$/, "$1");
/**
 * The ways `words` can be a piece of something made from `parts`: for each, what would have to stand in the holes, and
 * how many letters are written. Unless the match is exact, the words can begin and end in the middle of what's written.
 */
function waysToMake(words, { known, longest }, exact) {
  if (!words.includes(longest) && (exact || !(longest.includes(words.slice(0, 3)) || longest.includes(words.slice(-3))))) return [];
  const ways = [];
  const go = (at, rest, free, written, filled) => {
    if (ways.length > 60) return;
    if (rest === "") { if (!exact || known.slice(at).every(part => part === HOLE || part.trim() === "")) ways.push({ written, filled }); return; }
    if (at === known.length) { if (free) ways.push({ written, filled: [...filled, rest] }); return; }
    const part = known[at];
    if (part === HOLE) { go(at + 1, rest, true, written, filled); return; }
    for (let from = rest.indexOf(part); from !== -1; from = free ? rest.indexOf(part, from + 1) : -1) {
      if (from > 0 && !free) break;
      go(at + 1, rest.slice(from + part.length), false, written + part.length, from > 0 ? [...filled, rest.slice(0, from)] : filled);
    }
    // The words end inside this part.
    if (!exact) for (let n = Math.min(part.length - 1, rest.length); n > (written > 2 ? 0 : 2); n--) {
      const head = part.slice(0, n);
      if (free ? rest.endsWith(head) : rest === head) { ways.push({ written: written + n, filled: rest.length > n ? [...filled, rest.slice(0, -n)] : filled }); break; }
    }
  };
  for (let start = 0; start < known.length; start++) {
    if (exact && start > 0) break;
    go(start, words, false, 0, []);
    // They begin inside this part.
    const part = known[start];
    if (!exact && part !== HOLE) for (let n = Math.min(part.length - 1, words.length); n > 2; n--) if (part.endsWith(words.slice(0, n))) { go(start + 1, words.slice(n), false, n, []); break; }
  }
  return ways.filter(way => way.written > 0);
}

function* walk(path) {
  let entries;
  try { entries = readdirSync(path, { withFileTypes: true }); } catch { yield path; return; }
  for (const one of entries) if (one.name !== "node_modules") yield* one.isDirectory() ? walk(join(path, one.name)) : [join(path, one.name)];
}

function knownWords(root) {
  const swaps = [];
  const known = SOURCES.map(([name, places, kind]) => {
    const whole = new Map(), made = [];
    let all = "";
    for (const place of places) for (const path of walk(join(root, place))) {
      if (!kind.test(path)) continue;
      let text;
      try { text = readFileSync(path, "utf8"); } catch { continue; }
      const file = relative(root, path);
      if (path.endsWith(".swift")) for (const [, of, by] of text.matchAll(/replacingOccurrences\(of:\s*"([^"\\]{3,})",\s*with:\s*"([^"\\]{3,})"/g)) swaps.push([plain(of), plain(by)]);
      for (const parts of path.endsWith(".swift") ? swiftStrings(text) : path.endsWith(".sh") ? [[text]] : readStrings(text)) {
        if (parts.length === 1 && parts[0] !== HOLE) {
          const words = plain(parts[0]);
          if (words === "") continue;
          if (!whole.has(words)) { whole.set(words, new Set()); all += `${words}\n`; }
          whole.get(words).add(file);
          // A line of a page: "- [ ] Follow up" is shown as "Follow up".
          if (parts[0].includes("\n")) for (const line of parts[0].split("\n")) { const shown = plain(line.replace(/^[\s>#*-]*(?:\[[ x]\])?/, "")); if (shown !== "" && !whole.has(shown)) whole.set(shown, new Set([file])); }
        } else if (parts.some(part => part !== HOLE && part.trim() !== "")) {
          const known = parts.map(part => part === HOLE ? HOLE : part.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " "));
          made.push({ known, longest: known.filter(part => part !== HOLE).sort((a, b) => b.length - a.length)[0], parts, file });
        }
      }
    }
    return { name, whole, made, all: `${all}${made.map(one => plain(one.parts.map(part => part === HOLE ? "\0" : part).join(""))).join("\n")}` };
  });
  return { known, swaps, seen: new Map() };
}

/** What's put between one text and the next when a row is read out, or shown on one line. */
const BETWEEN = /(?:, | · |: | → |… |\n)/;
/** A number, an amount, or a terminal's four-letter code. */
const NUMBER = /^(?:[#$]?[\d.,:%+-]+|(?=.*\d)[\da-f]{4})$/;

/**
 * Where words come from: `{ from, sure }`, or null when nothing makes them. Not sure: something could make them, but what
 * it puts in its gaps isn't written anywhere.
 */
function sourceOf(want, world, own, depth = 0) {
  const text = want.parts.join(""), words = plain(text).replace(/^[,·:]\s*|\s*[,·:]$/g, "");
  if (words === "" || APPLE.has(text)) return { from: "iOS", sure: true };
  const key = `${depth} ${want.exact} ${words}`;
  if (!world.seen.has(key)) world.seen.set(key, trace(words, want.exact, world, own, depth));
  return world.seen.get(key);
}
function trace(words, exact, world, own, depth) {
  if (NUMBER.test(words)) return { from: "a number", sure: false };
  let maybe = null;
  for (const { name, whole, all, made } of world.known) {
    if (whole.has(words) || (!exact && all.includes(words))) return { from: name, sure: true };
    for (const one of made) for (const { written, filled } of waysToMake(words, one, exact)) {
      const gaps = filled.map(gap => gap.trim()).filter(gap => gap !== "" && !NUMBER.test(gap));
      if (gaps.every(gap => written >= 3 && [gap, gap.replaceAll("-", " ")].some(piece => own.includes(piece) || world.known.some(({ whole }) => whole.has(piece)) || (depth === 0 && sourceOf({ parts: [piece], exact: true }, world, own, 1)?.sure)))) return { from: name, sure: true };
      if (written >= Math.max(3, words.length * 0.4)) maybe ??= { from: name, sure: false };
    }
  }
  const said = unquoted(words);
  if (own.some(one => one === said || (!exact && one.includes(said)))) return { from: "the journey", sure: true };
  if (depth < 2) {
    // The app swaps some of the server's or the demo's words before it shows them.
    for (const [of, by] of world.swaps) if (words.includes(by)) {
      const before = sourceOf({ parts: [words.replace(by, of)], exact: exact }, world, own, 2);
      if (before !== null) return before;
    }
    const row = words.split(BETWEEN).filter(one => one !== "");
    if (row.length > 1) {
      const all = row.map((one, i) => sourceOf({ parts: [one], exact: exact && i > 0 && i < row.length - 1 }, world, own, 2));
      if (!all.includes(null)) return { from: "a row", sure: all.every(one => one.sure) };
    }
  }
  // "Shell 7A31": a name the app knows, and the code of this one.
  const code = / (\S+)$/.exec(words);
  if (maybe === null && code !== null && NUMBER.test(code[1]) && world.known.some(({ whole }) => whole.has(words.slice(0, code.index)))) return { from: "a name and its code", sure: false };
  return maybe;
}

/** What a journey writes itself: typed or sent to the Mac, by itself or through a helper, or handed to the app as it starts. */
function ownWords(files) {
  const found = new Set(wantedWords(files, true).map(one => plain(one.parts.filter(part => part !== HOLE).join(""))));
  found.delete("");
  return [...found];
}

/** Launch options a paired journey may use: what stands in for a person's passkey, camera, Siri or share sheet. */
const STANDINS = /^--(?:soft-passkey.*|pair-payload|siri-draft|roadmap-draft|bench-.*)$/;
/** Steps that pass or fail by chance: `{ file, line, why }`. */
export function chanceSteps(files) {
  const found = [];
  for (const { file, text } of files) {
    const tokens = readSwift(text).filter(one => !one.deep), helper = file.endsWith("/JourneySupport.swift");
    const say = (token, why) => found.push({ file, line: token.line, why });
    tokens.forEach((token, i) => {
      const next = tokens[i + 1]?.mark, before = tokens[i - 1]?.mark;
      if (!helper && token.name === "launch" && before === "." && next === "(" && tokens[i + 2]?.mark === ")") say(token, "opens the app on whatever tab the test before left. Use launch(on:), which says where to start");
      if (!helper && token.name === "appearance" && before === "." && next === "=" && tokens[i + 2]?.mark !== "=") say(token, "goes on before the Simulator has switched between light and dark. Use look(_:), which waits for it");
      if (token.name === "NSPredicate" && next === "(" && tokens[i + 4]?.string?.some(part => part !== HOLE && /NOT \(?(?:label|identifier) IN/.test(part))) say(token, "takes the first thing that isn't on a list, so a new button is taken for it. Name the one you want");
      if (token.name === "navigationBars") {
        // Through `["Name"]` or `.firstMatch` to `.buttons`, and what is taken from them.
        let at = i + 1;
        if (tokens[at]?.mark === "[") at = closing(tokens, at) + 1; else if (tokens[at]?.mark === "." && tokens[at + 1]?.name === "firstMatch") at += 2;
        if (tokens[at + 1]?.name === "buttons" && tokens[at + 2]?.mark === "." && ["firstMatch", "element"].includes(tokens[at + 3]?.name)) say(token, "takes the bar's first button, whichever that is. Use buttons[\"BackButton\"], or the button's name");
      }
      if (token.name === "launch" && next === "(" && before !== "." && tokens[i - 1]?.name !== "func") {
        const args = tokens.slice(i + 2, closing(tokens, i + 1)), options = args.flatMap(one => one.string?.length === 1 && String(one.string[0]).startsWith("--") ? [one.string[0]] : []);
        if (options.includes("--demo") || args.some(one => one.name === "extra")) return;
        for (const option of options) if (!STANDINS.test(option)) say(token, `starts a paired app with ${option}, which nobody's app has. Go there as a person does`);
      }
    });
  }
  return found;
}
export const chanceLine = one => `${one.file}:${one.line} ${one.why}.`;

/** `gone`: nothing makes these any more. `idle`: a journey asks that these aren't there, and they can't be. `unsure`: not judged. */
export function checkJourneyWords(root) {
  const files = [...walk(join(root, JOURNEYS))].filter(path => path.endsWith(".swift")).map(path => ({ file: relative(root, path), text: readFileSync(path, "utf8") }));
  const wanted = wantedWords(files), world = knownWords(root), own = ownWords(files), gone = [], idle = [], unsure = [];
  for (const want of wanted) {
    const fixed = want.parts.filter(part => part !== HOLE).sort((a, b) => b.length - a.length)[0] ?? "";
    if (want.parts.includes(HOLE) && plain(fixed).length < 3) { unsure.push({ ...want, why: "only known while the journey runs" }); continue; }
    const open = want.parts.includes(HOLE), source = sourceOf(open ? { parts: [fixed], exact: false } : want, world, own);
    if (source === null) (want.absent ? idle : gone).push(want);
    else if (open || !source.sure) unsure.push({ ...want, why: open ? "its fixed part exists, the rest is only known while the journey runs" : `${source.from} can make it, but one part of it isn't written anywhere` });
  }
  return { wanted, gone, idle, unsure, chance: chanceSteps(files) };
}

/** A word on more screens than this says nothing about any of them ("Done"). */
const FEW = 3;
/** A word that more journeys than this need sits on everyone's way (pairing, the tabs): the short set covers it. */
const SHARED = 12;
const SCREENS = /^(?:ios\/(?:ToolrollCompanion|Shared|ToolrollShareExtension|ToolrollWidgets|Packages\/ToolrollCompanionCore\/Sources)|swift\/ToolrollShared\/Sources)\/.*\.swift$/;

/** A Swift file's declarations by name, each with its text and the names it uses: what a change to it can reach. */
function declarationsOf(text) {
  const tokens = readSwift(text).filter(one => !one.deep), found = new Map(), open = [];
  const put = (name, slice) => {
    const one = found.get(name) ?? { said: "", names: new Set(), strings: [] };
    one.said += slice.map(token => token.name ?? token.mark ?? token.string.map(part => part === HOLE ? "\0" : part).join("") + (token.inside ?? []).join("")).join(" ");
    for (const token of slice) { if (token.name) one.names.add(token.name); if (token.string) one.strings.push(token.string); }
    found.set(name, one);
  };
  let from = 0, name = "", depth = 0;
  // A type's own members are apart; what's inside a member belongs to it.
  for (let i = 0; i < tokens.length; i++) {
    const { mark } = tokens[i], type = open.at(-1)?.type ?? true;
    if (type && depth === open.length && ["func", "var", "let", "case", "init"].includes(tokens[i].name) && tokens[i - 1]?.mark !== ".") {
      if (from < i) put(name, tokens.slice(from, i));
      from = i;
      name = [...open.map(one => one.name), tokens[i].name === "init" ? "init" : tokens[i + 1]?.name ?? ""].join(".");
    }
    if (type && depth === open.length && ["struct", "class", "enum", "extension", "actor", "protocol"].includes(tokens[i].name) && tokens[i + 1]?.name && tokens[i + 1].name !== "func" && tokens[i + 1].name !== "var") {
      if (from < i) put(name, tokens.slice(from, i));
      let at = i + 1;
      while (tokens[at] && tokens[at].mark !== "{") at++;
      open.push({ name: tokens[i + 1].name, type: true });
      put(tokens[i + 1].name, tokens.slice(i, at));
      i = at; from = at + 1; name = tokens[i]?.name ?? open.at(-1).name; depth++;
      name = open.map(one => one.name).join(".");
      continue;
    }
    if (mark === "{" || mark === "(" || mark === "[") depth++;
    if (mark === "}" || mark === ")" || mark === "]") {
      depth--;
      if (depth < open.length) { if (from < i) put(name, tokens.slice(from, i)); open.pop(); from = i + 1; name = open.map(one => one.name).join("."); }
    }
  }
  if (from < tokens.length) put(name, tokens.slice(from));
  return found;
}

/** The words a journey names on purpose: not run-time ones, and only those few screens show. Word → files. */
function placed(root, wanted, world) {
  const screens = world.known.filter(({ name }) => name === "the app" || name === "the shared package"), seen = new Map();
  for (const want of wanted) {
    if (want.parts.includes(HOLE)) continue;
    const text = wordsOf(want), words = plain(text), key = `${want.exact} ${text}`;
    if (seen.has(key)) continue;
    const files = new Set();
    for (const { whole } of screens) for (const file of whole.get(words) ?? []) files.add(file);
    if (files.size === 0) for (const { made } of screens) for (const one of made) if (waysToMake(words, one, want.exact).some(way => way.written >= Math.max(4, words.length * 0.4))) files.add(one.file);
    seen.set(key, files);
  }
  return want => { const files = seen.get(`${want.exact} ${wordsOf(want)}`); return files !== undefined && files.size > 0 && files.size <= FEW ? files : new Set(); };
}

/** Which journeys go through which app file: file → journey → the words that say so. */
export function journeyMap(root, { wanted } = checkJourneyWords(root)) {
  const map = new Map(), of = placed(root, wanted, knownWords(root));
  for (const want of wanted) for (const file of of(want)) for (const test of want.tests) {
    if (!map.has(file)) map.set(file, new Map());
    if (!map.get(file).has(test)) map.get(file).set(test, new Set());
    map.get(file).get(test).add(wordsOf(want));
  }
  return map;
}

/**
 * The journeys a change concerns. `changes`: `{ file, before, after }` with each side's text, or null when it's new or
 * gone. A word counts when the piece of code that shows it changed, or when a changed piece uses or used that piece.
 * `shared`: words on nearly every journey's way that changed. `silent`: changed app files no journey goes through.
 */
export function affectedJourneys(root, changes) {
  const checked = checkJourneyWords(root), world = knownWords(root), of = placed(root, checked.wanted, world), journeys = new Map(), shared = new Map(), silent = [];
  const add = (test, file, words) => { if (!journeys.has(test)) journeys.set(test, new Map()); journeys.get(test).set(`${file}\0${words}`, { file, words }); };
  const users = new Map();
  for (const want of checked.wanted) for (const test of want.tests) users.set(wordsOf(want), (users.get(wordsOf(want)) ?? new Set()).add(test));
  for (const { file, before, after } of changes) {
    if (new RegExp(`^${JOURNEYS}/.*\\.swift$`).test(file)) {
      const old = declarationsOf(before ?? "");
      for (const [name, one] of declarationsOf(after ?? "")) { const test = name.split(".").at(-1); if (test.startsWith("test") && old.get(name)?.said !== one.said) add(test, file, "the journey itself"); }
      continue;
    }
    if (!SCREENS.test(file)) continue;
    const [old, now] = [before, after].map(text => declarationsOf(text ?? "")), changed = new Set(), touched = new Set();
    for (const name of new Set([...old.keys(), ...now.keys()])) if (old.get(name)?.said !== now.get(name)?.said) {
      changed.add(name);
      // What came into this piece, or left it.
      const [was, is] = [old.get(name)?.names ?? new Set(), now.get(name)?.names ?? new Set()];
      for (const one of [...was, ...is]) if (!was.has(one) || !is.has(one)) touched.add(one);
    }
    const parts = [];
    for (const side of [old, now]) for (const [name, one] of side) if (changed.has(name) || touched.has(name.split(".").at(-1))) for (const string of one.strings) parts.push(string);
    const whole = new Set(parts.filter(one => one.length === 1 && one[0] !== HOLE).map(one => plain(one[0])));
    const made = parts.filter(one => one.includes(HOLE) || /^\s|\s$/.test(one[0] ?? "") || /[.-]$/.test(one[0] ?? "")).map(one => {
      const known = [...one, HOLE].map(part => part === HOLE ? HOLE : part.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " "));
      return { known, longest: known.filter(part => part !== HOLE).sort((a, b) => b.length - a.length)[0] ?? "" };
    }).filter(one => one.longest.trim().length > 2);
    let any = false;
    for (const want of checked.wanted) {
      if (want.tests.length === 0 || want.parts.includes(HOLE)) continue;
      const words = plain(wordsOf(want)), places = of(want);
      // Gone from the app altogether, or on few screens and this is one of them.
      const here = whole.has(words) || (places.size > 0 && places.has(file) && made.some(one => waysToMake(words, one, want.exact).some(way => way.written >= Math.max(4, words.length * 0.4))));
      if (!here || (places.size === 0 && world.known.slice(0, 2).some(({ whole }) => whole.has(words)))) continue;
      any = true;
      if (users.get(wordsOf(want)).size > SHARED) { shared.set(wordsOf(want), file); continue; }
      for (const test of want.tests) add(test, file, wordsOf(want));
    }
    if (!any) silent.push(file);
  }
  return { journeys, shared, silent };
}

export const wordsOf = want => want.parts.map(part => part === HOLE ? "…" : part).join("");
export const goneLine = one => `${one.file}:${one.line} looks for “${wordsOf(one)}”, which is no longer anywhere in the app, the server's words or the test world. Journeys: ${one.tests.join(", ") || "none that runs"}`;
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });

/** Every app and journey file that differs between `base` and the working tree, with both texts. */
export function changesSince(root, base) {
  const text = file => { try { return readFileSync(join(root, file), "utf8"); } catch { return null; } };
  const before = file => { try { return git(root, "show", `${base}:${file}`); } catch { return null; } };
  const files = git(root, "diff", "--name-only", "--no-renames", "-z", base, "--", "ios", "swift").split("\0").filter(Boolean);
  return files.filter(file => SCREENS.test(file) || file.startsWith(`${JOURNEYS}/`)).map(file => ({ file, before: before(file), after: text(file) }));
}

/** Journeys by name, as the names ios/scripts/run-ui-journeys.sh takes. */
export function journeyFilters(root, tests) {
  // Each test under the class above it: one file can hold several.
  const owner = new Map([...walk(join(root, JOURNEYS))].filter(path => path.endsWith(".swift")).flatMap(path => {
    let type = "";
    return [...readFileSync(path, "utf8").matchAll(/^(?:final )?class (\w+)|^\s*func (test\w+)/gm)].flatMap(([, named, test]) => { if (named) type = named; return test ? [[test, type]] : []; });
  }));
  return [...tests].sort((a, b) => a.localeCompare(b)).map(test => `ToolrollCompanionUITests/${owner.get(test)}/${test}`);
}

/** What a person reads: the journeys to run for a change, why, and how. */
export function affectedLines(root, base) {
  const changes = changesSince(root, base);
  if (changes.length === 0) return ["No screen of the iPhone app and no journey changed: no journey to run."];
  const { journeys, shared, silent } = affectedJourneys(root, changes), lines = [];
  for (const [test, why] of [...journeys].sort(([a], [b]) => a.localeCompare(b))) lines.push(`${test}: ${[...why.values()].slice(0, 4).map(one => one.words === "the journey itself" ? one.words : `“${one.words}”`).join(", ")}${why.size > 4 ? ` and ${why.size - 4} more` : ""}`);
  if (shared.size > 0) lines.push(`Nearly every journey needs ${[...shared.keys()].slice(0, 6).map(one => `“${one}”`).join(", ")}, and that changed too: run the short set as well (--smoke).`);
  for (const file of silent) lines.push(`${file}: no journey goes through what changed here.`);
  if (journeys.size > 0) lines.push(`Run ${journeys.size === 1 ? "it" : `these ${journeys.size}`}: ios/scripts/run-ui-journeys.sh <simulator> ${journeyFilters(root, journeys.keys()).join(" ")}`);
  return lines;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const value = name => { const at = process.argv.indexOf(name); return at === -1 ? null : process.argv[at + 1] ?? null; };
  const root = value("--root") ?? fileURLToPath(new URL("..", import.meta.url)), began = performance.now();
  if (process.argv.includes("--affected")) {
    const named = value("--affected"), base = named !== null && !named.startsWith("--") ? named : git(root, "merge-base", "origin/main", "HEAD").trim();
    console.log(affectedLines(root, base).join("\n"));
  } else {
    const { wanted, gone, idle, unsure, chance } = checkJourneyWords(root), list = process.argv.includes("--list");
    const line = one => ({ words: wordsOf(one), file: one.file, line: one.line, tests: one.tests, ...(one.why ? { why: one.why } : {}) });
    if (process.argv.includes("--json")) console.log(JSON.stringify({ wanted: wanted.length, gone: gone.map(line), idle: idle.map(line), unsure: unsure.map(line), chance }, null, 2));
    else {
      for (const one of gone) console.log(goneLine(one));
      for (const one of chance) console.log(chanceLine(one));
      if (list) for (const one of idle) console.log(`checks nothing: ${one.file}:${one.line} asks that “${wordsOf(one)}” isn't there, and nothing can show it`);
      if (list) for (const one of unsure) console.log(`not judged: ${one.file}:${one.line} “${wordsOf(one)}” (${one.why})`);
      console.log(gone.length === 0 ? `Every word the iPhone journeys look for exists (${wanted.length}).` : `${gone.length} of the ${wanted.length} words the iPhone journeys look for are gone.`);
      console.log(`Not judged: ${unsure.length}. Asks for the absence of something nothing can show: ${idle.length}.${list ? "" : " --list names them."} ${((performance.now() - began) / 1000).toFixed(1)} s.`);
    }
    process.exit(gone.length + chance.length === 0 ? 0 : 1);
  }
}
