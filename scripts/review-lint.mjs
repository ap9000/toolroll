import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript-parser";
import { baseGates, baseOf } from "./gate-premerge.mjs";
import { branchMessages } from "./quick-check.mjs";
import { countChanges } from "./clean-gates.mjs";
import { lex, reviewBaselinePath as baselinePath, reviewBaselineProblem } from "./guard-checks.mjs";

const sections = new Set(["New", "Changed", "Fixed", "Action needed"]);
const maintainer = /\b(?:ci|github actions|release (?:tooling|automation|pipeline|scripts?)|build pipeline|test suite)\b/i;

export function changelog(text) {
  const errors = [], versions = new Set(), seen = new Set();
  const fail = (line, fix) => errors.push(`CHANGELOG.md:${line} ${fix}`);
  let version, first, item;
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  for (const [i, raw] of lines.entries()) {
    const line = i + 1, value = raw.trimEnd();
    const heading = /^##\s+(.+)$/.exec(value);
    if (heading) {
      first ??= line;
      // Dates can differ on duplicates. The original and npm editions of 0.5.0 have distinct titles.
      version = heading[1].split(/\s+[—–-]\s+|\s+\(/)[0];
      if (versions.has(version)) fail(line, `Merge the duplicate ## ${version} headings.`);
      if (version === "Unreleased" && first !== line && !versions.has(version)) fail(line, "Move ## Unreleased above the first release.");
      versions.add(version);
      seen.clear();
      item = undefined;
      continue;
    }
    const section = /^###\s+(.+)$/.exec(value)?.[1];
    if (section) {
      if (seen.has(section)) fail(line, `Merge the duplicate ### ${section} sections in ${version}.`);
      seen.add(section);
      const legacy = version !== "Unreleased" && ["Improved", "For developers", "Safety"].includes(section);
      if (!sections.has(section) && !legacy) fail(line, "Use New, Changed, Fixed or Action needed.");
      item = undefined;
      continue;
    }
    if (version !== "Unreleased") continue;
    if (/^\s*[-*+](?:\s|$)/.test(value)) {
      item = line;
      const title = /^\s*[-*+]\s+\*\*(.+?)\*\*/.exec(value)?.[1].trim();
      if (!title) fail(line, "Start the item with a **bold title**.");
      else if (maintainer.test(title)) fail(line, "Move maintainer notes to the GitHub release.");
    } else if (!value) item = undefined;
    else if (item && line === item + 2) fail(line, "Shorten the item to two lines.");
  }
  return errors;
}

export function production(file) {
  return /^src\/.*\.[cm]?[jt]sx?$/.test(file) && !file.startsWith("src/browser/")
    && !/(?:\/(?:__tests__|tests?|fixtures?|__fixtures__|_?test-?kit)\/|\.(?:test|spec)\.|[./_-](?:_?test-?kit|fixtures?)\.)|\.d\.ts$/.test(file);
}

// A bound passed as an ID list or a possible key comparison is ambiguous without the schema.
function unbounded(literal) {
  const sql = literal.replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
  if (!/^\s*select\b[\s\S]*\bfrom\b/i.test(sql)
    || /\b(?:limit|json_each|sqlite_master|sqlite_sequence|pragma_\w+|schema_version)\b/i.test(sql)
    || /\b(?:sum|total|avg|min|max|count|group_concat|string_agg|json_group_array|json_group_object)\s*\(/i.test(sql)) return false;
  const predicate = (sql.split(/\bwhere\b/i)[1] ?? "").replace(/\b(?:state|status|role|outcome|action)\s*==?/gi, " ");
  return !/(?<![<>!])=|\bis\s+(?!not\b|null\b)|\bin\s*\(\s*\?\s*\)/i.test(predicate);
}

function nameOf(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return "";
}
const io = new Set(["spawn", "spawnSync", "exec", "execFile", "execSync", "execFileSync", "fetch"]);

const locks = new Set(["transact", "savepoint"]);
const synchronous = new Set(["map", "flatMap", "forEach", "filter", "find", "findLast", "findIndex", "findLastIndex",
  "reduce", "reduceRight", "some", "every", "sort", "toSorted"]);
const childProcess = name => name === "node:child_process" || name === "child_process";

function checkTransactions(tree, calls, fail) {
  // Bind only this file so shadowed callback names resolve without loading a project or following imports.
  const options = { noLib: true, noResolve: true, allowJs: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = file => file === tree.fileName ? tree : undefined;
  const checker = ts.createProgram([tree.fileName], options, host).getTypeChecker();
  const declaration = node => checker.getSymbolAtLocation(node)?.declarations?.[0];
  const visited = new Set();

  function childBinding(node) {
    if (ts.isCallExpression(node)) return nameOf(node.expression) === "require" && childProcess(node.arguments[0]?.text);
    if (!ts.isIdentifier(node)) return false;
    const def = declaration(node);
    if (!def) return false;
    if (ts.isVariableDeclaration(def)) return def.initializer && ts.isCallExpression(def.initializer) && childBinding(def.initializer);
    const clause = ts.isNamespaceImport(def) ? def.parent : def;
    return ts.isImportClause(clause) && childProcess(clause.parent.moduleSpecifier.text);
  }

  function external(fn) {
    const name = nameOf(fn);
    if (ts.isIdentifier(fn)) {
      const def = declaration(fn);
      if (def && ts.isImportSpecifier(def) && childProcess(def.parent.parent.parent.moduleSpecifier.text)) {
        return (def.propertyName ?? def.name).text;
      }
      if (def && ts.isBindingElement(def) && ts.isVariableDeclaration(def.parent.parent)
        && def.parent.parent.initializer && childBinding(def.parent.parent.initializer)) return (def.propertyName ?? def.name).text;
    }
    if (name !== "exec") return name;
    return ts.isPropertyAccessExpression(fn) && childBinding(fn.expression) ? name : "";
  }

  function callback(arg) {
    while (ts.isParenthesizedExpression(arg) || ts.isAsExpression(arg)) arg = arg.expression;
    const name = external(arg);
    if (io.has(name)) return fail(arg, `Move ${name} outside the transaction.`);
    if (ts.isIdentifier(arg)) {
      const def = declaration(arg);
      if (!def) return;
      arg = ts.isVariableDeclaration(def) ? def.initializer : def;
    }
    if (!arg || !ts.isFunctionLike(arg) || visited.has(arg)) return;
    visited.add(arg);
    if (arg.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) fail(arg, "Make the transaction callback synchronous.");
    ts.forEachChild(arg, inside);
  }

  function inside(node) {
    if (ts.isFunctionLike(node)) return;
    if (ts.isAwaitExpression(node)) fail(node, "Move await outside the transaction.");
    if (ts.isCallExpression(node)) {
      const fn = node.expression, name = external(fn);
      if (io.has(name)) fail(node, `Move ${name} outside the transaction.`);
      if (ts.isPropertyAccessExpression(fn)) {
        if (synchronous.has(name) && node.arguments[0]) callback(node.arguments[0]);
        if ((name === "replace" || name === "replaceAll" || name === "from") && node.arguments[1]) callback(node.arguments[1]);
      }
      if (ts.isParenthesizedExpression(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) callback(fn);
    }
    ts.forEachChild(node, inside);
  }
  for (const call of calls) call.arguments.forEach(callback);
}

function clockDefault(node) {
  const arrow = node.parent;
  if (!ts.isArrowFunction(arrow) || arrow.parameters.length || arrow.body !== node) return false;
  let value = arrow;
  while (ts.isParenthesizedExpression(value.parent)) value = value.parent;
  const parent = value.parent;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return /^(?:clock|now|nowMs)$/.test(nameOf(parent.left));
  }
  if (ts.isParameter(parent) || ts.isBindingElement(parent)) return parent.initializer === value;
  return false;
}

export function inspect(file, source) {
  const errors = [], clock = [], reads = [], allowed = new Set();
  const fail = (line, fix) => errors.push(`${file}:${line} ${fix}`);
  const { tokens, oversized, comments } = lex(source);
  for (const line of oversized) fail(line, "Split the line to 4 KiB or less so the guards can read it.");
  for (const [line, comment] of comments) {
    const match = /^\/\/\s*wall-clock:(.*)$/.exec(comment);
    if (!match) continue;
    if (match[1].trim()) allowed.add(line);
    else fail(line, "Give a reason after // wall-clock: or remove it.");
  }
  if (tokens.some(t => t.kind === "code" && (locks.has(t.value) || t.value === "Date" || t.value === "prepare"))) {
    // Syntax distinguishes a default parameter from a call in its body, and a deferred closure from direct I/O.
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const lineOf = node => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    const calls = [];
    function visit(node) {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const fn = node.expression, name = nameOf(fn);
        if (name === "all" && ts.isPropertyAccessExpression(fn)) {
          const statement = fn.expression;
          if (ts.isCallExpression(statement) && nameOf(statement.expression) === "prepare" && statement.arguments.length === 1) {
            const sql = statement.arguments[0];
            if (ts.isStringLiteralLike(sql) && unbounded(sql.text)) reads.push(lineOf(sql));
          }
        }
        if (locks.has(name) && ts.isCallExpression(node)) calls.push(node);
        const now = ts.isPropertyAccessExpression(fn) && ts.isIdentifier(fn.expression) && fn.expression.text === "Date" && name === "now";
        const date = ts.isNewExpression(node) && ts.isIdentifier(fn) && name === "Date";
        if ((now || date) && !node.arguments?.length && !clockDefault(node) && !allowed.has(lineOf(node))) clock.push(lineOf(node));
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (calls.length) checkTransactions(tree, calls, (node, fix) => fail(lineOf(node), fix));
  }
  return { errors, clock, reads };
}

const rules = {
  clock: { label: "Wall-clock calls", fix: "Inject a clock or explain the exception with // wall-clock: <reason>." },
  reads: { label: "Unbounded reads", fix: "Bound the SELECT with LIMIT and page the results." },
};

export function compare(results, baseline) {
  const errors = [], notes = [];
  for (const result of results.values()) errors.push(...result.errors);
  for (const [rule, { label, fix }] of Object.entries(rules)) {
    const before = baseline[rule];
    if (!before || typeof before !== "object" || Array.isArray(before)
      || Object.values(before).some(n => !Number.isSafeInteger(n) || n < 1)) throw Error("Invalid review baseline");
    const counts = Object.fromEntries(Array.from(results, ([file, result]) => [file, result[rule].length]));
    for (const { key, was, is } of countChanges(counts, before)) {
      if (is > was) {
        const line = results.get(key)[rule][was];
        errors.push(`${key}:${line} ${label} rose from ${was} to ${is}. ${fix}`);
      } else {
        notes.push(`${key}:1 Lower ${rule} from ${was} to ${is} in ${baselinePath}${is ? "." : " by removing the entry."}`);
      }
    }
  }
  return { errors, notes };
}

export function reviewInput(file) {
  return [baselinePath, "scripts/review-lint.mjs", "scripts/guard-checks.mjs", "scripts/clean-gates.mjs"].includes(file);
}

export function localPolicy(ref) {
  return { messages: branchMessages(ref), before: baseGates(process.cwd(), ref, baselinePath) };
}

function checkoutPolicy() {
  // Source archives and shallow CI checkouts have no comparison branch. The base-run guard judges the PR there.
  if (!lstatSync(".git", { throwIfNoEntry: false })) return;
  const { ref } = baseOf(process.cwd());
  if (ref !== "HEAD~1") return localPolicy(ref);
}

/** The checkout this runs in. A caller that judges a commit gives that commit's files instead. */
const checkout = {
  list: () => readdirSync("src", { recursive: true }).map(file => "src/" + file.replaceAll("\\", "/")),
  text(file) {
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isFile()) throw Error("Expected a source file");
    return readFileSync(file, "utf8");
  },
};

export function review(changed, policy = checkoutPolicy(), from = checkout) {
  const candidate = from.text(baselinePath);
  const problem = policy && reviewBaselineProblem(policy.before, candidate, policy.messages);
  const baseline = JSON.parse(problem && policy.before ? policy.before : candidate);
  const all = !changed || changed.some(reviewInput);
  const results = new Map();
  for (const file of (all ? from.list() : changed).filter(production)) {
    const text = from.text(file);
    if (text !== null) results.set(file, inspect(file, text));
  }
  if (!all) {
    const scope = new Set(changed);
    for (const counts of Object.values(baseline)) {
      for (const file of Object.keys(counts)) if (!scope.has(file)) delete counts[file];
    }
  }
  const verdict = compare(results, baseline);
  if (problem) verdict.errors.unshift(`${baselinePath}:1 ${problem}`);
  return verdict;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { errors, notes } = review();
  errors.push(...changelog(readFileSync("CHANGELOG.md", "utf8")));
  for (const line of [...errors, ...notes]) console.error(line);
  if (errors.length) process.exitCode = 1;
  else console.log("Review rules and changelog passed.");
}
