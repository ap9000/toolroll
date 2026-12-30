// Static checks for views. Keep legacy counts in the same ratchet as the other clean gates.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-parser";
import { loadThemes } from "./design-tokens.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const kit = "src/browser/ui/kit";
const kitDirectory = resolve(root,kit);
const components = new Set(readdirSync(kitDirectory).filter(name => name.endsWith(".tsx")).flatMap(name => {
  const source = readFileSync(resolve(kitDirectory,name),"utf8");
  return Array.from(source.matchAll(/export (?:function|const) (K[A-Z]\w*|RowStatusGlyph)\b/g), match => match[1]);
}));
const raw = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\s*\(/gi;

// Only treat a named color as paint when used as a color value. Text may name a color.
const paint = /^(?:color|background(?:Color)?|borderColor|fill|stroke|outlineColor)$/i;
const keywords = new Set(`aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey
darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey
darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite
gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon
lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue
lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid
mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip
peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell
sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white
whitesmoke yellow yellowgreen`.split(/\s+/));

// A render path can contain both siblings, but only one arm of a conditional.
// Count only explicit literal variants. A child component or callback owns its own render.
function primaries(node) {
  if (ts.isFunctionLike(node)) return 0;
  if (ts.isConditionalExpression(node)) return Math.max(primaries(node.whenTrue), primaries(node.whenFalse));
  let count = 0;
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
    for (const prop of node.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || prop.name.getText() !== "variant" || !prop.initializer) continue;
      const value = ts.isJsxExpression(prop.initializer) ? prop.initializer.expression : prop.initializer;
      if (value && ts.isStringLiteralLike(value) && value.text === "primary") count++;
    }
  }
  ts.forEachChild(node, child => { count += primaries(child); });
  return count;
}

/** @param {string} path @param {string} source */
export function designIssues(path, source) {
  /** @type {{path: string, rule: string, line: number}[]} */
  const issues = [];
  const report = (rule, at) => issues.push({path,rule,line:source.slice(0,at).split("\n").length});
  const scan = (text, pattern, offset = 0) => {
    for (const hit of text.matchAll(pattern)) {
      if (/^#\d+$/.test(hit[0]) && /order $/i.test(text.slice(0,hit.index))) continue;
      report("raw-color",offset+hit.index);
    }
  };
  if (/\.[cm]?tsx?$/.test(path)) {
    if (!/(?:\b(?:color|background|fill|stroke|backgroundColor|borderColor|outlineColor)\s*[:=]|#[a-f\d]{3}|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\s*\(|\bK[A-Z]|RowStatusGlyph|\/kit\/|variant)/i.test(source)) return issues;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const visit = node => {
      if ((ts.isJsxAttribute(node) || ts.isPropertyAssignment(node)) && node.name.getText() === "variant") {
        const value = node.initializer;
        if (value && /["'`]outline["'`]/.test(value.getText())) report("outline-button", value.getStart());
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        const link = ts.isJsxAttribute(node.parent) && node.parent.name.getText() === "href";
        if (!link) scan(node.getText(),raw,node.getStart());
      }
      if ((ts.isPropertyAssignment(node) || ts.isJsxAttribute(node)) && paint.test(node.name.getText())) {
        // A flow zone stores a category such as "blue", resolved by the view.
        const container = node.parent.parent;
        const zone = ts.isPropertyAssignment(container) && container.name.getText() === "zone";
        const value = zone ? undefined : node.initializer;
        if (value && ts.isStringLiteralLike(value) && keywords.has(value.text.toLowerCase())) report("raw-color",value.getStart());
      }
      if (path.startsWith("src/browser/") && !path.startsWith(kit+"/")) {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          const module = node.moduleSpecifier?.text;
          if (module) {
            const target = posix.normalize(posix.join(posix.dirname(path),module)).replace(/\.js$/,"");
            const bindings = node.importClause?.namedBindings ?? node.exportClause;
            const usesKit = bindings?.elements?.some(item => components.has((item.propertyName ?? item.name).text));
            if ((usesKit || /\/kit\/k-/.test(module)) && target !== kit+"/index") report("kit-import",node.getStart());
          }
        }
        if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node) || ts.isClassDeclaration(node)) &&
            node.name && components.has(node.name.getText())) report("kit-import",node.getStart());
      }
      if (ts.isReturnStatement(node) || (ts.isArrowFunction(node) && !ts.isBlock(node.body))) {
        const expression = node.expression ?? node.body;
        if (expression && primaries(expression) > 1) report("multiple-primary",node.getStart());
      }
      ts.forEachChild(node,visit);
    };
    visit(file);
  } else {
    const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, comment => comment.replace(/[^\n]/g," "));
    if (path.endsWith(".swift")) scan(text,/\b(?:NS|UI)?Color\s*\(\s*(?:srgbRed|red|hue|white):|(?<!\bEventHotKeyID\s*\(\s*signature:\s*)\b0x(?:[\da-f]{6}|[\da-f]{8})\b|#[\da-f]{6,8}\b/gi);
    else if (path.endsWith(".rs")) scan(text.split("#[cfg(test)]\nmod tests")[0],/\b(?:Color::Rgb|Rgb)\(\s*\d|"#[\da-f]{3,8}"/gi);
    else {
      scan(text,raw);
      for (const hit of text.matchAll(/(?:^|[;{])\s*(?:[\w-]*color|background|fill|stroke)\s*:\s*([a-z]+)\b/gi)) {
        if (keywords.has(hit[1].toLowerCase())) report("raw-color",hit.index + hit[0].length - hit[1].length);
      }
    }
  }
  return issues;
}

const generated = new Set(["src/design/tokens.css","src/design/themes.css","src/design/theme.css",
  "swift/ToolrollShared/Sources/ToolrollSharedUI/DesignTokens.swift","tui/crates/toolroll-tui/src/theme_defaults.rs",
  "src/design/palettes.ts"]);

export function designFindings() {
  loadThemes(); // Schema errors, including chrome overrides, cannot be baselined.
  const findings = [];
  function walk(folder) {
    for (const entry of readdirSync(resolve(root,folder),{withFileTypes:true})) {
      const path = folder+"/"+entry.name;
      if (entry.isDirectory()) walk(path);
      if (!entry.isFile() || generated.has(path) || /\.test\.|\.d\.ts$/.test(path)) continue;
      if (/\.(?:css|tsx?|swift|rs)$/.test(path)) {
        findings.push(...designIssues(path,readFileSync(resolve(root,path),"utf8")));
      }
    }
  }
  for (const folder of ["src","mac/Sources","ios/ToolrollCompanion","swift/ToolrollShared/Sources","tui/crates/toolroll-tui/src"]) walk(folder);
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const issues = designFindings();
  const baseline = JSON.parse(readFileSync(resolve(root,"scripts/clean-baseline.json"),"utf8")).design ?? {};
  for (const rule of new Set([...Object.keys(baseline),...issues.map(i => i.rule)])) {
    const hits = issues.filter(i => i.rule === rule);
    console.log(`design: ${rule} ${hits.length} (ceiling ${baseline[rule] ?? 0})`);
    if (hits.length > (baseline[rule] ?? 0)) process.exitCode = 1;
    if (process.exitCode || process.argv.includes("--list")) {
      for (const hit of hits) console.log(`${hit.path}:${hit.line} ${rule}`);
    }
  }
}
