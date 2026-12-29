import { Parser } from "htmlparser2";
import { createRequire } from "node:module";
import type ts from "typescript-parser";

// Only mask regex delimiters and complete closing tags in literals. Other
// slashes in the very same script can be private paths.
function scriptSlashes(script: string, start: number, offsets: number[]) {
  if (!script.includes("/")) return;
  const t = createRequire(import.meta.url)("typescript-parser") as typeof ts;
  const source = t.createSourceFile("app.js", script, t.ScriptTarget.Latest);
  if ((source as ts.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return;
  function visit(node: ts.Node) {
    if (t.isRegularExpressionLiteral(node) && /\/[dgimsuvy]*$/.test(node.text)) {
      const open = start + node.getStart(source);
      offsets.push(open, open + node.text.lastIndexOf("/"));
    } else if (t.isStringLiteral(node) || t.isTemplateLiteralToken(node)) {
      // Escapes change the length of the decoded text. Use source offsets.
      const from = node.getStart(source);
      for (const tag of script.slice(from, node.end).matchAll(/<\/[a-z][a-z0-9-]*\s*>/gi)) {
        offsets.push(start + from + tag.index + 1);
      }
    }
    t.forEachChild(node, visit);
  }
  visit(source);
}

// Check the file format and declared resources only. Script can construct arbitrary
// requests at runtime, so even a valid document still needs the client sandbox.
export function validPageApp(html: string, slashes?: number[]): boolean {
  if (!/^\s*(?:<!doctype\s+html\s*>\s*)?<html[\s>]/i.test(html) || html.includes("\0")) return false;
  let root = false, closed = false, depth = 0, styleDepth = 0, foreignDepth = 0, tag = "";
  const invalid = () => { throw Error("Invalid app document"); };
  const css = (text: string) => {
    if (/\\|\/\*|@import|(?:url|image-set|image|src)\s*\(/i.test(text)) invalid();
  };
  const parser = new Parser({
    onopentagname(name) {
      if (++depth > 128 || closed) invalid();
      if (name === "svg" || name === "math") foreignDepth++;
      // Browsers decode character references in foreign styles that the parser leaves raw.
      if (name === "style" && foreignDepth) invalid();
      if (name === "html") {
        if (root) invalid();
        root = true;
      }
      if (/^(?:base|link|frame|frameset|iframe|fencedframe|form|object|embed|applet|portal)$/.test(name)) invalid();
      tag = name;
    },
    onopentag(name) {
      // Browsers keep reading raw text after a self-closing style or script.
      if ((name === "style" || name === "script") && /\/\s*>$/.test(html.slice(parser.startIndex, parser.endIndex + 1))) invalid();
      if (name === "style") styleDepth++;
    },
    onattribute(name, value) {
      if (tag === "img" && name === "src" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i.test(value)) {
        // Of the allowed images only a JPEG signature starts with a base64
        // slash. Keep path-shaped text inside a fake data URL private.
        if (slashes && value.includes(",/9j/")) {
          const at = html.slice(parser.startIndex, parser.endIndex + 1).indexOf(value);
          if (at >= 0) slashes.push(parser.startIndex + at + value.indexOf(",") + 1);
        }
        return;
      }
      if (/^(?:src|srcdoc|srcset|href|xlink:href|poster|background|ping|action|formaction|manifest|http-equiv|attributionsrc)$/.test(name)) invalid();
      if (name === "style") css(value);
    },
    ontext(text) {
      // Inside a drawing a browser decodes references and drops tags in a style, and it decides for itself where the
      // drawing ends. So no style may hold either, wherever it stands.
      if (styleDepth) { if (/&[#a-z0-9]|<[a-z!/?]/i.test(text)) invalid(); css(text); }
      if (slashes && tag === "script") scriptSlashes(text, parser.startIndex, slashes);
    },
    onclosetag(name, implied) {
      if (name === "svg" || name === "math") foreignDepth--;
      if (name === "style") styleDepth--;
      if (!implied && html.startsWith("</", parser.startIndex) && /^[a-z][a-z0-9-]*$/.test(name)) {
        slashes?.push(parser.startIndex + 1);
      }
      depth--;
      tag = "";
      if (name === "html") {
        if (implied || !/^>\s*$/.test(html.slice(parser.endIndex))) invalid();
        closed = true;
      }
    },
  });
  try { parser.end(html); } catch { return false; }
  return root && closed;
}

// NUL cannot occur in a valid app, so masking is reversible after redaction.
export function maskAppSlashes(html: string): string {
  const offsets: number[] = [];
  if (!validPageApp(html, offsets)) return html;
  const text = html.split("");
  for (const index of offsets) text[index] = "\0";
  return text.join("");
}
