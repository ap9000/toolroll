import { createPortal, flushSync } from "react-dom";
import type { ReactPortal } from "react";
import type { PageRecord } from "../../contracts/canvas-page.js";
import { pageReferences } from "../../contracts/page-blocks.js";
import { DirectChatMarkdown } from "../direct-chat/markdown.js";

// Render the saved source in isolation. The reader may contain private rows,
// unsaved changes, or only one of several options.
export function PageCopy({ title, body }: { title: string; body: string }) {
  const lines = body.split(/\r\n?|\n/);
  for (const { line, content, standalone } of pageReferences(body)) {
    if (standalone && /^(?:live|roadmap):/.test(content.trim())) lines[line] = "";
  }
  if (lines[0] === "# " + title) lines.shift();
  return <article><h1>{title}</h1><p>Live data is not included.</p>
    <DirectChatMarkdown text={lines.join("\n")} /></article>;
}

type Mount = (copy: ReactPortal | null) => void;

function portablePage(page: PageRecord, mount: Mount) {
  const title = page.frontmatter.title;
  const file = document.implementation.createHTMLDocument(title);
  const meta = (attributes: Record<string, string>) => {
    const node = file.createElement("meta");
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    file.head.prepend(node);
  };
  meta({ name: "viewport", content: "width=device-width, initial-scale=1" });
  meta({ "http-equiv": "Content-Security-Policy", content: "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'" });
  meta({ charset: "utf-8" });
  const style = file.createElement("style");
  style.textContent = `
    body { max-width: 68ch; margin: auto; padding: 1rem; font: 1rem/1.6 system-ui; overflow-wrap: anywhere }
    h1,h2,h3,h4 { line-height: 1.2; break-after: avoid }
    pre { white-space: pre-wrap }
    table { border-collapse: collapse; width: 100% }
    td,th { text-align: start; padding: .4em; border-bottom: 1px solid }
    tr { break-inside: avoid }
    @media screen { .tc-scroll { overflow-x: auto } }
    @media print { body { padding: 0; font-size: 11pt } }
  `;
  file.head.append(style);
  const holder = document.createElement("div");
  try {
    flushSync(() => mount(createPortal(<PageCopy title={title} body={page.body} />, holder)));
    if (!holder.firstElementChild) throw Error("Empty export");
    file.body.append(holder.firstElementChild.cloneNode(true));
  } finally { mount(null); }
  file.querySelectorAll("button").forEach(node => node.remove());
  return file;
}

export function exportPage(page: PageRecord, print: Window | null, mount: Mount) {
  const file = portablePage(page, mount);
  if (print) {
    if (print.closed) return;
    print.document.documentElement.replaceChildren(file.head, file.body);
    print.focus();
    print.print();
    return;
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(["<!doctype html>", file.documentElement.outerHTML], { type: "text/html;charset=utf-8" }));
  link.download = page.slug + ".html";
  link.click();
  requestAnimationFrame(() => URL.revokeObjectURL(link.href));
}
