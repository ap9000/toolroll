import { Parser } from "htmlparser2";

// Check the file format and declared resources only. Script can construct arbitrary
// requests at runtime, so even a valid document still needs the client sandbox.
export function validPageApp(html: string, closingSlashes?: number[]): boolean {
  if (!/^\s*(?:<!doctype\s+html\s*>\s*)?<html[\s>]/i.test(html) || html.includes("\0")) return false;
  let root = false, closed = false, depth = 0, tag = "";
  const invalid = () => { throw Error("Invalid app document"); };
  const css = (text: string) => {
    if (/\\|\/\*|@import|(?:url|image-set|image|src)\s*\(/i.test(text)) invalid();
  };
  const parser = new Parser({
    onopentagname(name) {
      if (++depth > 128 || closed) invalid();
      if (name === "html") {
        if (root) invalid();
        root = true;
      }
      if (/^(?:base|link|frame|frameset|iframe|fencedframe|form|object|embed|applet|portal)$/.test(name)) invalid();
      tag = name;
    },
    onattribute(name, value) {
      if (tag === "img" && name === "src" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i.test(value)) return;
      if (/^(?:src|srcdoc|srcset|href|xlink:href|poster|background|ping|action|formaction|manifest|http-equiv|attributionsrc)$/.test(name)) invalid();
      if (name === "style") css(value);
    },
    ontext(text) {
      if (tag === "style") css(text);
    },
    onclosetag(name, implied) {
      if (!implied && html.startsWith("</", parser.startIndex) && /^[a-z][a-z0-9]*$/.test(name)) {
        closingSlashes?.push(parser.startIndex + 1);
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

// A closing tag looks like an absolute path to the Lead. Mask only its
// syntactic slash, never slashes in attributes, text or scripts. NUL cannot
// occur in a valid app, so the replacement is reversible after redaction.
export function maskClosingTags(html: string): string {
  const offsets: number[] = [];
  if (!validPageApp(html, offsets)) throw Error("Read this app again.");
  const text = html.split("");
  for (const index of offsets) text[index] = "\0";
  return text.join("");
}
