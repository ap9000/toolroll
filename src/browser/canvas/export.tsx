import { createPortal, flushSync } from "react-dom";
import type { ReactPortal } from "react";
import type { PageRecord } from "../../contracts/canvas-page.js";
import { pageReferences } from "../../contracts/page-blocks.js";
import { slides } from "./slides.js";
import { DirectChatMarkdown } from "../direct-chat/markdown.js";

// Render the saved source in isolation. The reader may contain private rows,
// unsaved changes, or only one of several options.
export function PageCopy({ title, body, deck }: { title: string; body: string; deck?: boolean }) {
  const lines = body.split(/\r\n?|\n/);
  for (const { line, content, standalone } of pageReferences(body)) {
    if (standalone && /^(?:live|roadmap):/.test(content.trim())) lines[line] = "";
  }
  if (deck) return <article>{slides(title, lines.join("\n")).map((text, i) =>
    <section key={i}><div>
      {!i && <><h1>{title}</h1><p>Live data is not included.</p></>}
      <DirectChatMarkdown text={text} />
    </div></section>)}</article>;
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
  const deck = page.frontmatter.genre === "deck";
  if (deck) style.textContent += `
    @page { size: letter landscape; margin: 0.5in }
    section + section { break-before: page }
    section { display: flow-root }
    @media screen {
      html { scroll-snap-type: y proximity }
      body { padding-block: 0 }
      section { min-height: 100svh; scroll-snap-align: start; display: grid; align-items: center }
      section > div { min-width: 0 }
    }
    @media print {
      body { max-width: none; font-size: 16pt }
      .fitted section { position: relative; height: 7.4in; overflow: hidden }
      .fitted section > div { position: absolute; width: 100%; transform-origin: top left; transform: scale(var(--fit, 1)) }
    }
  `;
  file.head.append(style);
  const holder = document.createElement("div");
  try {
    flushSync(() => mount(createPortal(<PageCopy title={title} body={page.body} deck={deck} />, holder)));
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
    if (page.frontmatter.genre === "deck") {
      // Measure all slides in one layout at their print width. Only shrink
      // overflowing slides. The downloaded HTML remains responsive.
      const css = print.document.createElement("style");
      css.textContent = "body{max-width:none;width:10in;padding:0;font-size:16pt} section{display:flow-root;min-height:0} section>div{display:flow-root}";
      print.document.head.append(css);
      const sizes = Array.from(print.document.querySelectorAll<HTMLElement>("section > div"), node =>
        ({ node, scale: Math.min(1, 7.35 * 96 / node.scrollHeight, node.clientWidth / node.scrollWidth) }));
      for (const {node, scale} of sizes) node.style.setProperty("--fit", String(scale));
      css.remove();
      print.document.body.classList.add("fitted");
    }
    print.focus();
    print.print();
    return;
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(["<!doctype html>", file.documentElement.outerHTML], { type: "text/html;charset=utf-8" }));
  link.download = page.slug + ".html";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
}
